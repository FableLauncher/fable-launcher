// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha1::{Digest, Sha1};
use std::cmp::Ordering;
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};
use tokio::sync::watch;
use url::Url;

const MANIFEST_URL: &str = "https://piston-meta.mojang.com/mc/game/version_manifest_v2.json";
const MANIFEST_CACHE_TTL: Duration = Duration::from_secs(60 * 60 * 6);
const MANIFEST_RETRY_INTERVAL: Duration = Duration::from_secs(60 * 5);
const MAX_SERVER_RETRY_DELAY: Duration = Duration::from_secs(60 * 60 * 24 * 7);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MinecraftVersion {
    pub id: String,
    pub version_type: String,
    pub url: String,
    pub time: String,
    pub release_time: String,
}

#[derive(Debug, Deserialize)]
struct ManifestDocument {
    #[serde(default)]
    latest: Option<Value>,
    versions: Vec<Value>,
}

#[derive(Debug, Clone)]
struct VersionManifest {
    versions: Vec<ManifestVersion>,
    latest: Option<LatestVersions>,
}

#[derive(Debug, Clone)]
struct LatestVersions {
    release: Option<String>,
    snapshot: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
struct ManifestVersion {
    id: String,
    #[serde(rename = "type")]
    version_type: String,
    url: String,
    time: String,
    #[serde(rename = "releaseTime")]
    release_time: String,
}

#[derive(Default)]
struct ManifestParseDiagnostics {
    unsupported_types: BTreeMap<String, usize>,
    unsafe_identifiers: usize,
    unsafe_urls: usize,
    incomplete_records: usize,
    malformed_records: usize,
}

impl ManifestParseDiagnostics {
    fn summary(&self) -> Option<String> {
        let mut categories = Vec::new();
        let unsupported_count = self.unsupported_types.values().sum::<usize>();
        if unsupported_count > 0 {
            let types = self
                .unsupported_types
                .iter()
                .map(|(version_type, count)| format!("{version_type}={count}"))
                .collect::<Vec<_>>()
                .join(", ");
            categories.push(format!(
                "{unsupported_count} record(s) with unsupported types ({types})"
            ));
        }
        if self.unsafe_identifiers > 0 {
            categories.push(format!(
                "{} record(s) with unsafe version identifiers",
                self.unsafe_identifiers
            ));
        }
        if self.unsafe_urls > 0 {
            categories.push(format!(
                "{} record(s) with unsafe metadata URLs",
                self.unsafe_urls
            ));
        }
        if self.incomplete_records > 0 {
            categories.push(format!(
                "{} record(s) with incomplete metadata",
                self.incomplete_records
            ));
        }
        if self.malformed_records > 0 {
            categories.push(format!("{} malformed record(s)", self.malformed_records));
        }
        if categories.is_empty() {
            None
        } else {
            Some(format!(
                "Skipped Minecraft manifest records: {}.",
                categories.join("; ")
            ))
        }
    }
}

static REPORTED_MANIFEST_DIAGNOSTICS: OnceLock<Mutex<HashSet<[u8; 20]>>> = OnceLock::new();

fn should_report_manifest_diagnostics(
    reported: &mut HashSet<[u8; 20]>,
    fingerprint: [u8; 20],
) -> bool {
    reported.insert(fingerprint)
}

fn manifest_fingerprint(bytes: &[u8]) -> [u8; 20] {
    Sha1::digest(bytes).into()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RefreshPolicy {
    Cached,
    Force,
    Startup,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ManifestCheck {
    etag: Option<String>,
    last_modified: Option<String>,
    retry_after_epoch: Option<u64>,
}

type ManifestLoadResult = Result<(VersionManifest, Option<String>), String>;

#[derive(Default)]
struct ManifestRequestState {
    in_flight: bool,
    startup_attempted: bool,
    generation: u64,
    last_result: Option<ManifestLoadResult>,
}

pub(crate) struct ManifestRequestCoordinator {
    state: Mutex<ManifestRequestState>,
    changed: watch::Sender<u64>,
}

impl Default for ManifestRequestCoordinator {
    fn default() -> Self {
        let (changed, _) = watch::channel(0);
        Self {
            state: Mutex::default(),
            changed,
        }
    }
}

struct RefreshPermit<'a> {
    coordinator: &'a ManifestRequestCoordinator,
    generation: u64,
    startup: bool,
    finished: bool,
}

enum RefreshClaim<'a> {
    Owner(RefreshPermit<'a>),
    Joined(ManifestLoadResult),
}

enum ClaimAttempt<'a> {
    Owner(RefreshPermit<'a>),
    Joined(ManifestLoadResult),
    Wait(u64),
}

impl ManifestRequestCoordinator {
    async fn claim(&self, policy: RefreshPolicy) -> Result<RefreshClaim<'_>, String> {
        let mut changed = self.changed.subscribe();
        loop {
            let generation = match self.try_claim(policy) {
                ClaimAttempt::Owner(permit) => return Ok(RefreshClaim::Owner(permit)),
                ClaimAttempt::Joined(result) => return Ok(RefreshClaim::Joined(result)),
                ClaimAttempt::Wait(generation) => generation,
            };
            while *changed.borrow() == generation {
                changed
                    .changed()
                    .await
                    .map_err(|error| format!("Manifest request coordination failed: {error}"))?;
            }

            let mut state = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if state.generation != generation && !state.in_flight {
                if policy == RefreshPolicy::Startup {
                    state.startup_attempted = true;
                }
                return Ok(RefreshClaim::Joined(
                    state.last_result.clone().unwrap_or_else(|| {
                        Err("Minecraft metadata refresh completed without a result.".to_string())
                    }),
                ));
            }
        }
    }

    fn try_claim(&self, policy: RefreshPolicy) -> ClaimAttempt<'_> {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if policy == RefreshPolicy::Startup && state.startup_attempted && !state.in_flight {
            return ClaimAttempt::Joined(state.last_result.clone().unwrap_or_else(|| {
                Err("Minecraft metadata refresh was already attempted this startup.".to_string())
            }));
        }
        if state.in_flight {
            return ClaimAttempt::Wait(state.generation);
        }
        state.in_flight = true;
        state.generation = state.generation.wrapping_add(1);
        if policy == RefreshPolicy::Startup {
            state.startup_attempted = true;
        }
        self.changed.send_replace(state.generation);
        ClaimAttempt::Owner(RefreshPermit {
            coordinator: self,
            generation: state.generation,
            startup: policy == RefreshPolicy::Startup,
            finished: false,
        })
    }
}

impl RefreshPermit<'_> {
    fn finish(mut self, result: ManifestLoadResult) {
        let mut state = self
            .coordinator
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.in_flight && state.generation == self.generation {
            state.in_flight = false;
            state.generation = state.generation.wrapping_add(1);
            state.last_result = Some(result);
            self.coordinator.changed.send_replace(state.generation);
        }
        self.finished = true;
    }
}

impl Drop for RefreshPermit<'_> {
    fn drop(&mut self) {
        if self.finished {
            return;
        }
        let mut state = self
            .coordinator
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.in_flight && state.generation == self.generation {
            state.in_flight = false;
            state.generation = state.generation.wrapping_add(1);
            state.last_result = Some(Err("Minecraft metadata refresh was cancelled.".to_string()));
            if self.startup {
                state.startup_attempted = false;
            }
            self.coordinator.changed.send_replace(state.generation);
        }
    }
}
fn cache_path(app: &AppHandle) -> Result<PathBuf, String> {
    let cache_directory = app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?
        .join("cache");
    fs::create_dir_all(&cache_directory).map_err(|error| error.to_string())?;
    Ok(cache_directory.join("minecraft-version-manifest.json"))
}

fn file_is_fresh(path: &Path, ttl: Duration) -> bool {
    fs::metadata(path)
        .and_then(|metadata| metadata.modified())
        .ok()
        .and_then(|modified| SystemTime::now().duration_since(modified).ok())
        .is_some_and(|age| age < ttl)
}

fn check_path(cache: &Path) -> PathBuf {
    cache.with_file_name("minecraft-version-manifest-check.json")
}

fn read_manifest_check(cache: &Path) -> ManifestCheck {
    fs::read(check_path(cache))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn write_manifest_check(cache: &Path, check: &ManifestCheck) -> Result<(), String> {
    let path = check_path(cache);
    let temporary_path =
        path.with_file_name(format!("manifest-check-{}.tmp", uuid::Uuid::new_v4()));
    let bytes = serde_json::to_vec(check).map_err(|error| error.to_string())?;
    fs::write(&temporary_path, bytes).map_err(|error| error.to_string())?;
    if let Err(error) = crate::system::atomic_replace(&temporary_path, &path) {
        let _ = fs::remove_file(temporary_path);
        return Err(error.to_string());
    }
    Ok(())
}

pub async fn get_versions(
    app: &AppHandle,
    include_snapshots: bool,
) -> Result<Vec<MinecraftVersion>, String> {
    get_versions_with_refresh(app, include_snapshots, false).await
}

pub async fn get_versions_with_refresh(
    app: &AppHandle,
    include_snapshots: bool,
    force_refresh: bool,
) -> Result<Vec<MinecraftVersion>, String> {
    let policy = if force_refresh {
        RefreshPolicy::Force
    } else {
        RefreshPolicy::Cached
    };
    let (manifest, _) = load_manifest(app, policy).await?;
    select_versions(&manifest, include_snapshots)
}

pub struct ManagedMinecraftVersions {
    pub release: Result<MinecraftVersion, String>,
    pub snapshot: Result<MinecraftVersion, String>,
    pub warning: Option<String>,
    pub snapshot_used_fallback: bool,
    pub(crate) versions: Vec<MinecraftVersion>,
}

impl ManagedMinecraftVersions {
    pub(crate) fn is_version_newer_than(
        &self,
        candidate: &MinecraftVersion,
        installed_id: &str,
    ) -> Option<bool> {
        if candidate.id == installed_id {
            return Some(false);
        }
        let candidate = self.versions.iter().find(|version| {
            version.id == candidate.id && version.version_type == candidate.version_type
        })?;
        let installed = self.versions.iter().find(|version| {
            version.id == installed_id && version.version_type == candidate.version_type
        })?;
        let candidate_time = parse_release_timestamp(&candidate.release_time)?;
        let installed_time = parse_release_timestamp(&installed.release_time)?;
        Some(candidate_time > installed_time)
    }
}

pub(crate) fn managed_version_for_policy(
    latest: &ManagedMinecraftVersions,
    policy: crate::instances::MinecraftVersionPolicy,
) -> Result<&MinecraftVersion, &str> {
    match policy {
        crate::instances::MinecraftVersionPolicy::LatestRelease => {
            latest.release.as_ref().map_err(String::as_str)
        }
        crate::instances::MinecraftVersionPolicy::LatestSnapshot => {
            latest.snapshot.as_ref().map_err(String::as_str)
        }
        crate::instances::MinecraftVersionPolicy::Pinned => {
            Err("Pinned instances do not follow managed Minecraft versions.")
        }
    }
}

pub async fn get_latest_managed_versions(
    app: &AppHandle,
) -> Result<ManagedMinecraftVersions, String> {
    get_latest_managed_versions_with_refresh(app, false).await
}

pub(crate) async fn get_latest_managed_versions_with_refresh(
    app: &AppHandle,
    force_refresh: bool,
) -> Result<ManagedMinecraftVersions, String> {
    let policy = if force_refresh {
        RefreshPolicy::Force
    } else {
        RefreshPolicy::Cached
    };
    get_latest_managed_versions_with_policy(app, policy).await
}

pub(crate) async fn get_latest_managed_versions_at_startup(
    app: &AppHandle,
) -> Result<ManagedMinecraftVersions, String> {
    get_latest_managed_versions_with_policy(app, RefreshPolicy::Startup).await
}

async fn get_latest_managed_versions_with_policy(
    app: &AppHandle,
    policy: RefreshPolicy,
) -> Result<ManagedMinecraftVersions, String> {
    let (manifest, warning) = load_manifest(app, policy).await?;
    let release = select_latest_release(&manifest).map(to_public_version);
    let (snapshot, snapshot_used_fallback) = select_latest_snapshot(&manifest)
        .map(|(version, used_fallback)| (to_public_version(version), used_fallback))
        .map_or_else(
            |error| (Err(error), false),
            |(version, used_fallback)| (Ok(version), used_fallback),
        );
    Ok(ManagedMinecraftVersions {
        release,
        snapshot,
        warning,
        snapshot_used_fallback,
        versions: manifest
            .versions
            .iter()
            .filter(|version| valid_manifest_version(version))
            .map(to_public_version)
            .collect(),
    })
}

fn select_latest_release(manifest: &VersionManifest) -> Result<&ManifestVersion, String> {
    let release_id = manifest
        .latest
        .as_ref()
        .and_then(|latest| latest.release.as_deref())
        .ok_or_else(|| {
            "Minecraft version manifest does not identify a valid latest stable release."
                .to_string()
        })?;
    manifest
        .versions
        .iter()
        .find(|version| version.id == release_id && version.version_type == "release")
        .filter(|version| valid_manifest_version(version))
        .ok_or_else(|| "Minecraft version manifest has no valid latest stable release.".to_string())
}

fn select_latest_snapshot(manifest: &VersionManifest) -> Result<(&ManifestVersion, bool), String> {
    if let Some(snapshot_id) = manifest
        .latest
        .as_ref()
        .and_then(|latest| latest.snapshot.as_deref())
    {
        if let Some(snapshot) = manifest
            .versions
            .iter()
            .find(|version| version.id == snapshot_id && version.version_type == "snapshot")
            .filter(|version| valid_manifest_version(version))
        {
            return Ok((snapshot, false));
        }
    }

    manifest
        .versions
        .iter()
        .filter(|version| version.version_type == "snapshot" && valid_manifest_version(version))
        .filter_map(|version| {
            parse_release_timestamp(&version.release_time).map(|timestamp| (version, timestamp))
        })
        .max_by(|(_, left), (_, right)| left.cmp(right))
        .map(|(version, _)| (version, true))
        .ok_or_else(|| {
            "Minecraft version manifest has no valid latest snapshot or safe snapshot fallback."
                .to_string()
        })
}

fn select_versions(
    manifest: &VersionManifest,
    include_snapshots: bool,
) -> Result<Vec<MinecraftVersion>, String> {
    let versions = manifest
        .versions
        .iter()
        .filter(|version| {
            (version.version_type == "release"
                || (include_snapshots && version.version_type == "snapshot"))
                && valid_manifest_version(version)
        })
        .map(to_public_version)
        .collect::<Vec<_>>();
    if versions.is_empty() {
        return Err(
            "Minecraft version manifest contains no usable supported versions.".to_string(),
        );
    }
    Ok(versions)
}

async fn load_manifest(app: &AppHandle, policy: RefreshPolicy) -> ManifestLoadResult {
    let path = cache_path(app)?;
    let coordinator = app.state::<ManifestRequestCoordinator>();
    load_manifest_from(&path, MANIFEST_URL, policy, &coordinator).await
}

async fn load_manifest_from(
    cache: &Path,
    url: &str,
    policy: RefreshPolicy,
    coordinator: &ManifestRequestCoordinator,
) -> ManifestLoadResult {
    let cached = match read_manifest(cache) {
        Ok(manifest) => Some(manifest),
        Err(error) => {
            if cache.exists() {
                eprintln!("Cached Minecraft version manifest is invalid: {error}");
            }
            None
        }
    };
    if policy == RefreshPolicy::Cached
        && cached.is_some()
        && file_is_fresh(cache, MANIFEST_CACHE_TTL)
    {
        return Ok((cached.expect("checked above"), None));
    }

    let check = read_manifest_check(cache);
    if policy == RefreshPolicy::Cached && file_is_fresh(&check_path(cache), MANIFEST_RETRY_INTERVAL)
    {
        return cached_result(
            cached,
            "Unable to check for Minecraft version updates. Keeping the last verified version.",
        );
    }

    let claim = match coordinator.claim(policy).await {
        Ok(claim) => claim,
        Err(error) => return cached_result(cached, &error),
    };
    match claim {
        RefreshClaim::Joined(result) => result,
        RefreshClaim::Owner(permit) => {
            let result = refresh_manifest(cache, url, cached, check).await;
            permit.finish(result.clone());
            result
        }
    }
}

async fn refresh_manifest(
    cache: &Path,
    url: &str,
    cached: Option<VersionManifest>,
    mut check: ManifestCheck,
) -> ManifestLoadResult {
    if retry_after_is_active(&check) {
        return cached_result(
            cached,
            "Minecraft metadata refresh is temporarily delayed by the official server.",
        );
    }

    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(12))
        .user_agent(concat!("Fable Launcher/", env!("CARGO_PKG_VERSION")))
        .build()
    {
        Ok(client) => client,
        Err(error) => {
            return refresh_failed(
                cache,
                cached,
                check,
                format!("Unable to initialize the Minecraft metadata request: {error}"),
                None,
            )
        }
    };

    let response = match send_manifest_request(&client, url, &check, cached.is_some()).await {
        Ok(response) => response,
        Err(error) => {
            return refresh_failed(cache, cached, check, error, None);
        }
    };
    if response.status() == reqwest::StatusCode::NOT_MODIFIED {
        if let Some(manifest) = cached {
            check.retry_after_epoch = None;
            if let Err(error) = write_manifest_check(cache, &check) {
                eprintln!("Unable to store Minecraft manifest check metadata: {error}");
            }
            return Ok((manifest, None));
        }
        let response = match send_manifest_request(&client, url, &check, false).await {
            Ok(response) => response,
            Err(error) => return refresh_failed(cache, None, check, error, None),
        };
        return process_manifest_response(cache, response, None, check).await;
    }
    process_manifest_response(cache, response, cached, check).await
}

async fn send_manifest_request(
    client: &reqwest::Client,
    url: &str,
    check: &ManifestCheck,
    conditional: bool,
) -> Result<reqwest::Response, String> {
    let mut request = client.get(url);
    if conditional {
        if let Some(etag) = check.etag.as_deref() {
            if let Ok(value) = reqwest::header::HeaderValue::from_str(etag) {
                request = request.header(reqwest::header::IF_NONE_MATCH, value);
            }
        }
        if let Some(last_modified) = check.last_modified.as_deref() {
            if let Ok(value) = reqwest::header::HeaderValue::from_str(last_modified) {
                request = request.header(reqwest::header::IF_MODIFIED_SINCE, value);
            }
        }
    }
    request
        .send()
        .await
        .map_err(|error| format!("Minecraft version manifest request failed: {error}"))
}

async fn process_manifest_response(
    cache: &Path,
    response: reqwest::Response,
    cached: Option<VersionManifest>,
    mut check: ManifestCheck,
) -> ManifestLoadResult {
    if !response.status().is_success() {
        let retry_after = retry_after_epoch(response.headers());
        return refresh_failed(
            cache,
            cached,
            check,
            format!(
                "Minecraft version manifest returned HTTP {}.",
                response.status().as_u16()
            ),
            retry_after,
        );
    }
    if !response_has_json_content_type(&response) {
        return refresh_failed(
            cache,
            cached,
            check,
            "Minecraft version manifest returned an unexpected content type.".to_string(),
            None,
        );
    }
    let etag = response
        .headers()
        .get(reqwest::header::ETAG)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let last_modified = response
        .headers()
        .get(reqwest::header::LAST_MODIFIED)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let bytes = match response.bytes().await {
        Ok(bytes) if bytes.len() <= 32 * 1024 * 1024 => bytes,
        Ok(_) => {
            return refresh_failed(
                cache,
                cached,
                check,
                "Minecraft version manifest response exceeded the size limit.".to_string(),
                None,
            )
        }
        Err(error) => {
            return refresh_failed(
                cache,
                cached,
                check,
                format!("Unable to read Minecraft version manifest: {error}"),
                None,
            )
        }
    };
    let manifest = match parse_manifest(&bytes) {
        Ok(manifest) => manifest,
        Err(error) => {
            return refresh_failed(
                cache,
                cached,
                check,
                format!("Invalid Minecraft version manifest: {error}"),
                None,
            )
        }
    };

    if let Err(error) = atomic_write(cache, &bytes) {
        return refresh_failed(
            cache,
            cached,
            check,
            format!("Unable to store verified Minecraft version metadata: {error}"),
            None,
        );
    }
    check.etag = etag;
    check.last_modified = last_modified;
    check.retry_after_epoch = None;
    if let Err(error) = write_manifest_check(cache, &check) {
        eprintln!("Unable to store Minecraft manifest check metadata: {error}");
    }
    Ok((manifest, None))
}

fn response_has_json_content_type(response: &reqwest::Response) -> bool {
    response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(|value| {
            let media_type = value.split(';').next().unwrap_or("").trim();
            media_type.eq_ignore_ascii_case("application/json")
                || (media_type
                    .strip_prefix("application/")
                    .is_some_and(|subtype| subtype.to_ascii_lowercase().ends_with("+json")))
        })
        .unwrap_or(false)
}

fn retry_after_epoch(headers: &reqwest::header::HeaderMap) -> Option<u64> {
    let value = headers.get(reqwest::header::RETRY_AFTER)?.to_str().ok()?;
    let retry_at = if let Ok(seconds) = value.parse::<u64>() {
        SystemTime::now().checked_add(Duration::from_secs(seconds))?
    } else {
        httpdate::parse_http_date(value).ok()?
    };
    let retry_at = SystemTime::now()
        .checked_add(MAX_SERVER_RETRY_DELAY)
        .map_or(retry_at, |maximum| retry_at.min(maximum));
    retry_at
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|duration| duration.as_secs())
}

fn retry_after_is_active(check: &ManifestCheck) -> bool {
    let Some(now) = unix_time_seconds() else {
        return false;
    };
    check.retry_after_epoch.is_some_and(|until| {
        until > now && until.saturating_sub(now) <= MAX_SERVER_RETRY_DELAY.as_secs()
    })
}

fn unix_time_seconds() -> Option<u64> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|duration| duration.as_secs())
}

fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let temporary_path = path.with_file_name(format!("manifest-{}.tmp", uuid::Uuid::new_v4()));
    fs::write(&temporary_path, bytes).map_err(|error| error.to_string())?;
    if let Err(error) = crate::system::atomic_replace(&temporary_path, path) {
        let _ = fs::remove_file(temporary_path);
        return Err(error.to_string());
    }
    Ok(())
}

fn refresh_failed(
    cache: &Path,
    cached: Option<VersionManifest>,
    mut check: ManifestCheck,
    error: String,
    retry_after: Option<u64>,
) -> ManifestLoadResult {
    eprintln!("{error}");
    check.retry_after_epoch = retry_after;
    if let Err(write_error) = write_manifest_check(cache, &check) {
        eprintln!("Unable to store Minecraft manifest check metadata: {write_error}");
    }
    let warning = if error.contains("Invalid Minecraft version manifest") {
        "Unable to refresh Minecraft versions. Keeping the last verified version."
    } else {
        "Unable to check for Minecraft version updates. Keeping the last verified version."
    };
    cached_result(cached, warning)
}

fn cached_result(cached: Option<VersionManifest>, warning: &str) -> ManifestLoadResult {
    cached
        .map(|manifest| (manifest, Some(warning.to_string())))
        .ok_or_else(|| {
            "Unable to retrieve Minecraft version information. Check your internet connection and try again."
                .to_string()
        })
}

fn read_manifest(path: &Path) -> Result<VersionManifest, String> {
    let bytes = fs::read(path).map_err(|error| error.to_string())?;
    parse_manifest(&bytes)
}

fn parse_manifest(bytes: &[u8]) -> Result<VersionManifest, String> {
    let (manifest, diagnostics) = parse_manifest_with_diagnostics(bytes)?;
    if let Some(summary) = diagnostics.summary() {
        let reported = REPORTED_MANIFEST_DIAGNOSTICS.get_or_init(|| Mutex::new(HashSet::new()));
        let mut reported = reported
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let should_report =
            should_report_manifest_diagnostics(&mut reported, manifest_fingerprint(bytes));
        if should_report {
            eprintln!("{summary}");
        }
    }
    if manifest.versions.is_empty() {
        return Err(
            "Minecraft version manifest contains no usable supported version records.".to_string(),
        );
    }
    Ok(manifest)
}

fn parse_manifest_with_diagnostics(
    bytes: &[u8],
) -> Result<(VersionManifest, ManifestParseDiagnostics), String> {
    let document: ManifestDocument =
        serde_json::from_slice(bytes).map_err(|error| error.to_string())?;
    let latest = document.latest.as_ref().and_then(|value| {
        let latest = value.as_object()?;
        Some(LatestVersions {
            release: latest
                .get("release")
                .and_then(Value::as_str)
                .map(str::to_string),
            snapshot: latest
                .get("snapshot")
                .and_then(Value::as_str)
                .map(str::to_string),
        })
    });
    let mut versions = Vec::new();
    let mut diagnostics = ManifestParseDiagnostics::default();
    for value in document.versions {
        let has_missing_field = value.is_object()
            && ["id", "type", "url", "time", "releaseTime"]
                .iter()
                .any(|field| value.get(*field).map_or(true, Value::is_null));
        match serde_json::from_value::<ManifestVersion>(value) {
            Ok(version) if !matches!(version.version_type.as_str(), "release" | "snapshot") => {
                *diagnostics
                    .unsupported_types
                    .entry(version.version_type)
                    .or_default() += 1;
            }
            Ok(version)
                if !version.time.trim().is_empty() && !version.release_time.trim().is_empty() =>
            {
                if super::version::safe_version_identifier(&version.id).is_err() {
                    diagnostics.unsafe_identifiers += 1;
                } else if !safe_manifest_url(&version.url) {
                    diagnostics.unsafe_urls += 1;
                } else {
                    versions.push(version);
                }
            }
            Ok(_) => {
                diagnostics.incomplete_records += 1;
            }
            Err(_) => {
                if has_missing_field {
                    diagnostics.incomplete_records += 1;
                } else {
                    diagnostics.malformed_records += 1;
                }
            }
        }
    }
    let manifest = VersionManifest { latest, versions };
    Ok((manifest, diagnostics))
}

fn valid_manifest_version(version: &ManifestVersion) -> bool {
    matches!(version.version_type.as_str(), "release" | "snapshot")
        && super::version::safe_version_identifier(&version.id).is_ok()
        && safe_manifest_url(&version.url)
        && !version.time.is_empty()
        && !version.release_time.is_empty()
}

fn safe_manifest_url(value: &str) -> bool {
    Url::parse(value).is_ok_and(|url| {
        url.scheme() == "https"
            && url.host_str() == Some("piston-meta.mojang.com")
            && url.username().is_empty()
            && url.password().is_none()
            && url.port_or_known_default() == Some(443)
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ReleaseTimestamp {
    seconds: i64,
    fraction: String,
}

impl Ord for ReleaseTimestamp {
    fn cmp(&self, other: &Self) -> Ordering {
        self.seconds.cmp(&other.seconds).then_with(|| {
            let width = self.fraction.len().max(other.fraction.len());
            let left = self
                .fraction
                .chars()
                .chain(std::iter::repeat('0'))
                .take(width);
            let right = other
                .fraction
                .chars()
                .chain(std::iter::repeat('0'))
                .take(width);
            left.cmp(right)
        })
    }
}

impl PartialOrd for ReleaseTimestamp {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

fn parse_release_timestamp(value: &str) -> Option<ReleaseTimestamp> {
    let bytes = value.as_bytes();
    if bytes.len() < 20
        || bytes.get(4) != Some(&b'-')
        || bytes.get(7) != Some(&b'-')
        || !matches!(bytes.get(10), Some(b'T' | b't'))
        || bytes.get(13) != Some(&b':')
        || bytes.get(16) != Some(&b':')
    {
        return None;
    }
    let year = parse_digits(bytes, 0, 4)? as i64;
    let month = parse_digits(bytes, 5, 2)? as u32;
    let day = parse_digits(bytes, 8, 2)? as u32;
    let hour = parse_digits(bytes, 11, 2)? as i64;
    let minute = parse_digits(bytes, 14, 2)? as i64;
    let second = parse_digits(bytes, 17, 2)? as i64;
    if !(1..=12).contains(&month)
        || day == 0
        || day > days_in_month(year, month)
        || hour > 23
        || minute > 59
        || second > 59
    {
        return None;
    }

    let mut position = 19;
    let mut fraction = String::new();
    if bytes.get(position) == Some(&b'.') {
        position += 1;
        let start = position;
        while bytes.get(position).is_some_and(u8::is_ascii_digit) {
            position += 1;
        }
        if start == position {
            return None;
        }
        fraction = value[start..position].trim_end_matches('0').to_string();
    }

    let offset_seconds = match bytes.get(position) {
        Some(b'Z' | b'z') if position + 1 == bytes.len() => 0,
        Some(sign @ (b'+' | b'-')) if position + 6 == bytes.len() => {
            if bytes.get(position + 3) != Some(&b':') {
                return None;
            }
            let offset_hour = parse_digits(bytes, position + 1, 2)? as i64;
            let offset_minute = parse_digits(bytes, position + 4, 2)? as i64;
            if offset_hour > 23 || offset_minute > 59 {
                return None;
            }
            let magnitude = offset_hour * 3600 + offset_minute * 60;
            if *sign == b'+' {
                magnitude
            } else {
                -magnitude
            }
        }
        _ => return None,
    };

    let days = days_from_civil(year, month, day);
    Some(ReleaseTimestamp {
        seconds: days * 86_400 + hour * 3600 + minute * 60 + second - offset_seconds,
        fraction,
    })
}

fn parse_digits(bytes: &[u8], start: usize, length: usize) -> Option<u32> {
    let digits = bytes.get(start..start + length)?;
    digits.iter().try_fold(0u32, |value, digit| {
        digit
            .is_ascii_digit()
            .then(|| value * 10 + u32::from(*digit - b'0'))
    })
}

fn days_in_month(year: i64, month: u32) -> u32 {
    match month {
        2 if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let year = year - i64::from(month <= 2);
    let era = if year >= 0 {
        year / 400
    } else {
        (year - 399) / 400
    };
    let year_of_era = year - era * 400;
    let adjusted_month = i64::from(month) + if month > 2 { -3 } else { 9 };
    let day_of_year = (153 * adjusted_month + 2) / 5 + i64::from(day) - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

fn to_public_version(version: &ManifestVersion) -> MinecraftVersion {
    MinecraftVersion {
        id: version.id.clone(),
        version_type: version.version_type.clone(),
        url: version.url.clone(),
        time: version.time.clone(),
        release_time: version.release_time.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::{
        check_path, load_manifest_from, managed_version_for_policy, manifest_fingerprint,
        parse_manifest, parse_manifest_with_diagnostics, parse_release_timestamp,
        select_latest_release, select_latest_snapshot, select_versions,
        should_report_manifest_diagnostics, unix_time_seconds, write_manifest_check,
        ManagedMinecraftVersions, ManifestCheck, ManifestRequestCoordinator, MinecraftVersion,
        RefreshPolicy,
    };
    use serde_json::{json, Value};
    use std::fs;
    use std::path::PathBuf;
    use std::sync::Arc;
    use std::time::Duration;

    struct TestDirectory(PathBuf);

    impl TestDirectory {
        fn new() -> Self {
            let path =
                std::env::temp_dir().join(format!("fable-manifest-test-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        fn cache(&self) -> PathBuf {
            self.0.join("minecraft-version-manifest.json")
        }
    }

    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    async fn serve_responses(
        responses: Vec<String>,
        delay: Duration,
    ) -> (
        String,
        tokio::sync::oneshot::Receiver<Vec<String>>,
        tokio::task::JoinHandle<()>,
    ) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (request_sender, request_receiver) = tokio::sync::oneshot::channel();
        let task = tokio::spawn(async move {
            let mut requests = Vec::new();
            for response in responses {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut bytes = vec![0; 8192];
                let length = stream.read(&mut bytes).await.unwrap();
                requests.push(String::from_utf8_lossy(&bytes[..length]).to_string());
                if !delay.is_zero() {
                    tokio::time::sleep(delay).await;
                }
                stream.write_all(response.as_bytes()).await.unwrap();
                stream.flush().await.unwrap();
            }
            let _ = request_sender.send(requests);
        });
        (format!("http://{address}/manifest"), request_receiver, task)
    }

    fn http_response(status: &str, body: &str, headers: &str) -> String {
        format!(
            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n{headers}\r\n{body}",
            body.len()
        )
    }

    fn manifest(release: &str, snapshot: &str, entries: &[(&str, &str)]) -> String {
        let versions = entries
            .iter()
            .map(|(id, version_type)| {
                serde_json::json!({
                    "id": id,
                    "type": version_type,
                    "url": format!("https://piston-meta.mojang.com/v1/packages/{id}.json"),
                    "time": "2025-01-01T00:00:00+00:00",
                    "releaseTime": "2025-01-01T00:00:00+00:00"
                })
            })
            .collect::<Vec<_>>();
        serde_json::json!({
            "latest": { "release": release, "snapshot": snapshot },
            "versions": versions
        })
        .to_string()
    }

    fn version(id: &str, version_type: &str, release_time: &str) -> Value {
        json!({
            "id": id,
            "type": version_type,
            "url": format!("https://piston-meta.mojang.com/v1/packages/{id}.json"),
            "time": release_time,
            "releaseTime": release_time
        })
    }

    fn manifest_value(latest: Value, versions: Vec<Value>) -> String {
        json!({
            "latest": latest,
            "versions": versions
        })
        .to_string()
    }

    fn valid_manifest(release_id: &str) -> String {
        manifest_value(
            json!({ "release": release_id, "snapshot": release_id }),
            vec![version(release_id, "release", "2025-01-01T00:00:00Z")],
        )
    }

    #[test]
    fn manifest_diagnostics_distinguish_unsupported_and_unsafe_records() {
        let incomplete = json!({
            "id": "1.21.1",
            "type": "release",
            "url": "https://piston-meta.mojang.com/1.21.1.json",
            "time": "2025-01-01T00:00:00Z"
        });
        let malformed = json!({
            "id": 121,
            "type": "release",
            "url": "https://piston-meta.mojang.com/1.21.json",
            "time": "2025-01-01T00:00:00Z",
            "releaseTime": "2025-01-01T00:00:00Z"
        });
        let response = manifest_value(
            json!({ "release": "1.21", "snapshot": "26.4.1-rc-4" }),
            vec![
                version("1.21", "release", "2025-01-01T00:00:00Z"),
                version("26.4.1-rc-4", "snapshot", "2025-01-02T00:00:00Z"),
                version("old-alpha", "old_alpha", "2024-01-01T00:00:00Z"),
                version("3D Shareware v1.34", "snapshot", "2019-04-01T00:00:00Z"),
                json!({
                    "id": "safe-id",
                    "type": "snapshot",
                    "url": "https://example.com/version.json",
                    "time": "2025-01-01T00:00:00Z",
                    "releaseTime": "2025-01-01T00:00:00Z"
                }),
                incomplete,
                malformed,
            ],
        );
        let (parsed, diagnostics) = parse_manifest_with_diagnostics(response.as_bytes()).unwrap();

        assert!(parsed
            .versions
            .iter()
            .any(|entry| entry.id == "26.4.1-rc-4"));
        assert_eq!(diagnostics.unsupported_types.get("old_alpha"), Some(&1));
        assert_eq!(diagnostics.unsafe_identifiers, 1);
        assert_eq!(diagnostics.unsafe_urls, 1);
        assert_eq!(diagnostics.incomplete_records, 1);
        assert_eq!(diagnostics.malformed_records, 1);
        assert_eq!(
            diagnostics.summary().as_deref(),
            Some("Skipped Minecraft manifest records: 1 record(s) with unsupported types (old_alpha=1); 1 record(s) with unsafe version identifiers; 1 record(s) with unsafe metadata URLs; 1 record(s) with incomplete metadata; 1 malformed record(s).")
        );
    }

    #[test]
    fn unchanged_manifest_diagnostics_are_reported_only_once() {
        let mut reported = std::collections::HashSet::new();
        let manifest = b"unchanged manifest";
        let fingerprint = manifest_fingerprint(manifest);

        assert!(should_report_manifest_diagnostics(
            &mut reported,
            fingerprint
        ));
        assert!(!should_report_manifest_diagnostics(
            &mut reported,
            fingerprint
        ));
        assert!(should_report_manifest_diagnostics(
            &mut reported,
            manifest_fingerprint(b"updated manifest")
        ));
    }

    #[test]
    fn selects_manifest_latest_ids_only_when_their_types_match() {
        let response = manifest(
            "1.22",
            "26w01a",
            &[
                ("1.22-rc1", "pre-release"),
                ("26w01a", "snapshot"),
                ("1.22", "release"),
                ("25w52a", "snapshot"),
            ],
        );
        let parsed = parse_manifest(response.as_bytes()).unwrap();
        let release = select_latest_release(&parsed).unwrap();
        let (snapshot, used_fallback) = select_latest_snapshot(&parsed).unwrap();
        assert_eq!(release.id, "1.22");
        assert_eq!(release.version_type, "release");
        assert_eq!(snapshot.id, "26w01a");
        assert_eq!(snapshot.version_type, "snapshot");
        assert!(!used_fallback);
    }

    #[test]
    fn rejects_latest_release_ids_marked_as_snapshots_or_prereleases() {
        let response = manifest(
            "1.22-rc1",
            "26w01a",
            &[("1.22-rc1", "pre-release"), ("26w01a", "snapshot")],
        );
        let parsed = parse_manifest(response.as_bytes()).unwrap();
        assert!(select_latest_release(&parsed).is_err());
        assert_eq!(select_latest_snapshot(&parsed).unwrap().0.id, "26w01a");
    }

    #[test]
    fn rejects_invalid_mojang_version_metadata_urls() {
        let response = serde_json::json!({
            "latest": { "release": "1.22", "snapshot": "26w01a" },
            "versions": [
                { "id":"1.22", "type":"release", "url":"https://example.com/version.json", "time":"t", "releaseTime":"t" },
                { "id":"26w01a", "type":"snapshot", "url":"https://piston-meta.mojang.com/version.json", "time":"t", "releaseTime":"t" }
            ]
        })
        .to_string();
        let parsed = parse_manifest(response.as_bytes()).unwrap();
        assert!(select_latest_release(&parsed).is_err());
        assert_eq!(
            parsed
                .versions
                .iter()
                .map(|entry| entry.id.as_str())
                .collect::<Vec<_>>(),
            vec!["26w01a"]
        );
    }

    #[test]
    fn falls_back_to_newest_timestamped_snapshot_when_latest_snapshot_is_a_release() {
        let response = manifest_value(
            json!({ "release": "1.22", "snapshot": "1.22" }),
            vec![
                version("1.22", "release", "2025-01-01T00:00:00Z"),
                version("26w02a", "snapshot", "2025-02-01T00:00:00Z"),
                version("26w01a", "snapshot", "2025-03-01T00:00:00Z"),
            ],
        );

        let parsed = parse_manifest(response.as_bytes()).unwrap();
        let (snapshot, used_fallback) = select_latest_snapshot(&parsed).unwrap();
        assert_eq!(snapshot.id, "26w01a");
        assert_eq!(snapshot.version_type, "snapshot");
        assert!(used_fallback);
    }

    #[test]
    fn malformed_individual_record_does_not_reject_other_usable_versions() {
        let response = manifest_value(
            json!({ "release": "1.22" }),
            vec![
                version("1.22", "release", "2025-01-01T00:00:00Z"),
                json!({ "id": "bad-entry", "type": "snapshot" }),
                version("26w01a", "snapshot", "2025-02-01T00:00:00Z"),
            ],
        );

        let parsed = parse_manifest(response.as_bytes()).unwrap();
        assert_eq!(parsed.versions.len(), 2);
        assert_eq!(parsed.versions[0].id, "1.22");
    }

    #[test]
    fn missing_snapshot_pointer_does_not_invalidate_the_release_or_version_list() {
        let response = manifest_value(
            json!({ "release": "1.22" }),
            vec![
                version("1.22", "release", "2025-01-01T00:00:00Z"),
                version("26w01a", "snapshot", "2025-02-01T00:00:00Z"),
            ],
        );

        let parsed = parse_manifest(response.as_bytes()).unwrap();
        let release = select_latest_release(&parsed).unwrap();
        let (snapshot, used_fallback) = select_latest_snapshot(&parsed).unwrap();
        assert_eq!(release.id, "1.22");
        assert_eq!(snapshot.id, "26w01a");
        assert!(used_fallback);
    }

    #[test]
    fn invalid_latest_release_does_not_prevent_valid_snapshot_resolution() {
        let response = manifest_value(
            json!({ "release": "1.22-rc1", "snapshot": "26w01a" }),
            vec![
                version("1.22-rc1", "pre-release", "2025-01-01T00:00:00Z"),
                version("26w01a", "snapshot", "2025-02-01T00:00:00Z"),
            ],
        );

        let parsed = parse_manifest(response.as_bytes()).unwrap();
        assert!(select_latest_release(&parsed).is_err());
        assert_eq!(select_latest_snapshot(&parsed).unwrap().0.id, "26w01a");
        assert!(parsed.versions.iter().any(|entry| entry.id == "26w01a"));
    }

    #[test]
    fn malformed_pointer_values_do_not_reject_a_usable_version_list() {
        let response = manifest_value(
            json!({ "release": 42, "snapshot": null }),
            vec![
                version("1.22", "release", "2025-01-01T00:00:00Z"),
                version("26w01a", "snapshot", "2025-02-01T00:00:00Z"),
            ],
        );

        let parsed = parse_manifest(response.as_bytes()).unwrap();
        assert_eq!(parsed.versions.len(), 2);
    }

    #[test]
    fn unsupported_and_unsafe_records_are_skipped_individually() {
        let response = manifest_value(
            json!({ "release": "1.22", "snapshot": "26w01a" }),
            vec![
                version("1.22", "release", "2025-01-01T00:00:00Z"),
                version("26w01a", "snapshot", "2025-02-01T00:00:00Z"),
                version("1.22-rc1", "pre-release", "2025-03-01T00:00:00Z"),
                version("../unsafe", "release", "2025-04-01T00:00:00Z"),
            ],
        );

        let parsed = parse_manifest(response.as_bytes()).unwrap();
        assert_eq!(
            parsed
                .versions
                .iter()
                .map(|entry| entry.id.as_str())
                .collect::<Vec<_>>(),
            vec!["1.22", "26w01a"]
        );
    }

    #[test]
    fn invalid_snapshot_timestamp_is_not_eligible_for_fallback() {
        let response = manifest_value(
            json!({ "release": "1.22", "snapshot": "1.22" }),
            vec![
                version("1.22", "release", "2025-01-01T00:00:00Z"),
                version("26w02a", "snapshot", "not-a-timestamp"),
                version("26w01a", "snapshot", "2025-02-01T00:00:00Z"),
            ],
        );

        let parsed = parse_manifest(response.as_bytes()).unwrap();
        let (snapshot, used_fallback) = select_latest_snapshot(&parsed).unwrap();
        assert_eq!(snapshot.id, "26w01a");
        assert!(used_fallback);
    }

    #[test]
    fn rejects_missing_or_non_array_top_level_versions() {
        let missing = json!({ "latest": { "release": "1.22" } }).to_string();
        let non_array = json!({ "latest": {}, "versions": {} }).to_string();

        assert!(parse_manifest(missing.as_bytes()).is_err());
        assert!(parse_manifest(non_array.as_bytes()).is_err());
    }

    #[test]
    fn rejects_a_manifest_without_any_usable_supported_entries() {
        let response = manifest_value(
            json!({ "release": "1.22", "snapshot": "26w01a" }),
            vec![
                version("1.22-rc1", "pre-release", "2025-01-01T00:00:00Z"),
                version("../unsafe", "release", "2025-02-01T00:00:00Z"),
            ],
        );

        assert!(parse_manifest(response.as_bytes()).is_err());
    }

    #[test]
    fn version_listing_filters_by_requested_supported_types() {
        let response = manifest_value(
            json!({ "release": "1.22", "snapshot": "26w01a" }),
            vec![
                version("1.22", "release", "2025-01-01T00:00:00Z"),
                version("26w01a", "snapshot", "2025-02-01T00:00:00Z"),
                version("1.22-rc1", "pre-release", "2025-03-01T00:00:00Z"),
            ],
        );

        let parsed = parse_manifest(response.as_bytes()).unwrap();
        assert_eq!(
            select_versions(&parsed, false)
                .unwrap()
                .iter()
                .map(|entry| entry.id.as_str())
                .collect::<Vec<_>>(),
            vec!["1.22"]
        );
        assert_eq!(
            select_versions(&parsed, true)
                .unwrap()
                .iter()
                .map(|entry| entry.id.as_str())
                .collect::<Vec<_>>(),
            vec!["1.22", "26w01a"]
        );
    }

    #[test]
    fn release_timestamp_comparison_normalizes_offsets_and_fractional_seconds() {
        let utc = parse_release_timestamp("2025-02-01T01:00:00Z").unwrap();
        let offset = parse_release_timestamp("2025-02-01T02:00:00+01:00").unwrap();
        let later = parse_release_timestamp("2025-02-01T01:00:00.01Z").unwrap();

        assert_eq!(utc, offset);
        assert!(later > utc);
    }

    #[test]
    fn managed_release_resolution_succeeds_when_snapshot_resolution_fails() {
        let latest = ManagedMinecraftVersions {
            release: Ok(MinecraftVersion {
                id: "1.22".to_string(),
                version_type: "release".to_string(),
                url: "https://piston-meta.mojang.com/version.json".to_string(),
                time: "2025-01-01T00:00:00Z".to_string(),
                release_time: "2025-01-01T00:00:00Z".to_string(),
            }),
            snapshot: Err("No valid snapshot".to_string()),
            warning: None,
            snapshot_used_fallback: false,
            versions: Vec::new(),
        };

        assert_eq!(
            managed_version_for_policy(
                &latest,
                crate::instances::MinecraftVersionPolicy::LatestRelease
            )
            .unwrap()
            .id,
            "1.22"
        );
        assert!(managed_version_for_policy(
            &latest,
            crate::instances::MinecraftVersionPolicy::LatestSnapshot
        )
        .is_err());
    }

    #[test]
    fn managed_version_progression_uses_verified_release_timestamps() {
        let versions = vec![
            MinecraftVersion {
                id: "25w01a".to_string(),
                version_type: "snapshot".to_string(),
                url: "https://piston-meta.mojang.com/old.json".to_string(),
                time: "2025-01-01T00:00:00Z".to_string(),
                release_time: "2025-01-01T00:00:00Z".to_string(),
            },
            MinecraftVersion {
                id: "25w02a".to_string(),
                version_type: "snapshot".to_string(),
                url: "https://piston-meta.mojang.com/newer-id.json".to_string(),
                time: "2025-01-01T00:00:00Z".to_string(),
                release_time: "2024-12-31T00:00:00Z".to_string(),
            },
            MinecraftVersion {
                id: "24w99a".to_string(),
                version_type: "snapshot".to_string(),
                url: "https://piston-meta.mojang.com/newer-time.json".to_string(),
                time: "2025-01-02T00:00:00Z".to_string(),
                release_time: "2025-01-02T00:00:00Z".to_string(),
            },
        ];
        let latest = ManagedMinecraftVersions {
            release: Err("unused".to_string()),
            snapshot: Ok(versions[2].clone()),
            warning: None,
            snapshot_used_fallback: true,
            versions,
        };

        assert_eq!(
            latest.is_version_newer_than(latest.snapshot.as_ref().unwrap(), "25w01a"),
            Some(true)
        );
        assert_eq!(
            latest.is_version_newer_than(&latest.versions[1], "25w01a",),
            Some(false)
        );
        assert_eq!(
            latest.is_version_newer_than(latest.snapshot.as_ref().unwrap(), "unknown"),
            None
        );
    }

    #[tokio::test]
    async fn explicit_refresh_bypasses_fresh_cache_and_recent_failure_marker() {
        let directory = TestDirectory::new();
        let cache = directory.cache();
        fs::write(&cache, valid_manifest("1.22")).unwrap();
        write_manifest_check(&cache, &ManifestCheck::default()).unwrap();

        let updated = valid_manifest("1.23");
        let (url, requests, server) =
            serve_responses(vec![http_response("200 OK", &updated, "")], Duration::ZERO).await;
        let coordinator = ManifestRequestCoordinator::default();

        let (manifest, warning) =
            load_manifest_from(&cache, &url, RefreshPolicy::Force, &coordinator)
                .await
                .unwrap();
        let requests = requests.await.unwrap();
        server.await.unwrap();

        assert_eq!(manifest.versions[0].id, "1.23");
        assert!(warning.is_none());
        assert_eq!(requests.len(), 1);
        assert!(!requests[0].to_ascii_lowercase().contains("if-none-match"));
    }

    #[tokio::test]
    async fn conditional_not_modified_response_reuses_verified_cache() {
        let directory = TestDirectory::new();
        let cache = directory.cache();
        let cached = valid_manifest("1.22");
        fs::write(&cache, &cached).unwrap();
        write_manifest_check(
            &cache,
            &ManifestCheck {
                etag: Some("\"manifest-v1\"".to_string()),
                last_modified: Some("Wed, 01 Jan 2025 00:00:00 GMT".to_string()),
                retry_after_epoch: None,
            },
        )
        .unwrap();
        let (url, requests, server) = serve_responses(
            vec![http_response("304 Not Modified", "", "")],
            Duration::ZERO,
        )
        .await;
        let coordinator = ManifestRequestCoordinator::default();

        let (manifest, warning) =
            load_manifest_from(&cache, &url, RefreshPolicy::Startup, &coordinator)
                .await
                .unwrap();
        let requests = requests.await.unwrap();
        server.await.unwrap();

        assert_eq!(manifest.versions[0].id, "1.22");
        assert!(warning.is_none());
        let request = requests[0].to_ascii_lowercase();
        assert!(request.contains("if-none-match: \"manifest-v1\""));
        assert!(request.contains("if-modified-since: wed, 01 jan 2025 00:00:00 gmt"));
    }

    #[tokio::test]
    async fn not_modified_without_cache_retries_unconditionally() {
        let directory = TestDirectory::new();
        let cache = directory.cache();
        let updated = valid_manifest("1.23");
        let (url, requests, server) = serve_responses(
            vec![
                http_response("304 Not Modified", "", ""),
                http_response("200 OK", &updated, ""),
            ],
            Duration::ZERO,
        )
        .await;
        let coordinator = ManifestRequestCoordinator::default();

        let (manifest, _) = load_manifest_from(&cache, &url, RefreshPolicy::Force, &coordinator)
            .await
            .unwrap();
        let requests = requests.await.unwrap();
        server.await.unwrap();

        assert_eq!(manifest.versions[0].id, "1.23");
        assert_eq!(requests.len(), 2);
        assert!(!requests[0].to_ascii_lowercase().contains("if-none-match"));
        assert!(!requests[1].to_ascii_lowercase().contains("if-none-match"));
    }

    #[tokio::test]
    async fn invalid_refresh_preserves_the_last_verified_cache() {
        let directory = TestDirectory::new();
        let cache = directory.cache();
        let cached = valid_manifest("1.22");
        fs::write(&cache, &cached).unwrap();
        let (url, requests, server) =
            serve_responses(vec![http_response("200 OK", "{", "")], Duration::ZERO).await;
        let coordinator = ManifestRequestCoordinator::default();

        let (manifest, warning) =
            load_manifest_from(&cache, &url, RefreshPolicy::Force, &coordinator)
                .await
                .unwrap();
        requests.await.unwrap();
        server.await.unwrap();

        assert_eq!(manifest.versions[0].id, "1.22");
        assert!(warning.is_some());
        assert_eq!(fs::read(&cache).unwrap(), cached.as_bytes());
    }

    #[tokio::test]
    async fn startup_manifest_refresh_is_attempted_once_per_coordinator() {
        let directory = TestDirectory::new();
        let cache = directory.cache();
        let updated = valid_manifest("1.23");
        let (url, requests, server) =
            serve_responses(vec![http_response("200 OK", &updated, "")], Duration::ZERO).await;
        let coordinator = ManifestRequestCoordinator::default();

        let first = load_manifest_from(&cache, &url, RefreshPolicy::Startup, &coordinator)
            .await
            .unwrap();
        let second = load_manifest_from(&cache, &url, RefreshPolicy::Startup, &coordinator)
            .await
            .unwrap();
        let requests = requests.await.unwrap();
        server.await.unwrap();

        assert_eq!(first.0.versions[0].id, "1.23");
        assert_eq!(second.0.versions[0].id, "1.23");
        assert_eq!(requests.len(), 1);
    }

    #[tokio::test]
    async fn concurrent_manifest_refreshes_share_one_network_request() {
        let directory = TestDirectory::new();
        let cache = directory.cache();
        let updated = valid_manifest("1.23");
        let (url, requests, server) = serve_responses(
            vec![http_response("200 OK", &updated, "")],
            Duration::from_millis(100),
        )
        .await;
        let coordinator = Arc::new(ManifestRequestCoordinator::default());

        let first_cache = cache.clone();
        let first_url = url.clone();
        let first_coordinator = Arc::clone(&coordinator);
        let first = tokio::spawn(async move {
            load_manifest_from(
                &first_cache,
                &first_url,
                RefreshPolicy::Force,
                &first_coordinator,
            )
            .await
        });
        tokio::time::sleep(Duration::from_millis(20)).await;

        let second_cache = cache.clone();
        let second_coordinator = Arc::clone(&coordinator);
        let second = tokio::spawn(async move {
            load_manifest_from(
                &second_cache,
                &url,
                RefreshPolicy::Force,
                &second_coordinator,
            )
            .await
        });

        let first = first.await.unwrap().unwrap();
        let second = second.await.unwrap().unwrap();
        let requests = requests.await.unwrap();
        server.await.unwrap();

        assert_eq!(first.0.versions[0].id, "1.23");
        assert_eq!(second.0.versions[0].id, "1.23");
        assert_eq!(requests.len(), 1);
    }

    #[tokio::test]
    async fn cache_failure_cooldown_is_bypassed_but_retry_after_is_respected() {
        let directory = TestDirectory::new();
        let cache = directory.cache();
        fs::write(&cache, valid_manifest("1.22")).unwrap();
        let retry_after = unix_time_seconds().unwrap() + 120;
        write_manifest_check(
            &cache,
            &ManifestCheck {
                etag: None,
                last_modified: None,
                retry_after_epoch: Some(retry_after),
            },
        )
        .unwrap();
        let coordinator = ManifestRequestCoordinator::default();

        let (manifest, warning) = load_manifest_from(
            &cache,
            "http://127.0.0.1:1/manifest",
            RefreshPolicy::Force,
            &coordinator,
        )
        .await
        .unwrap();

        assert_eq!(manifest.versions[0].id, "1.22");
        assert!(warning.unwrap().contains("delayed"));
        assert!(fs::metadata(check_path(&cache)).unwrap().is_file());
    }

    #[tokio::test]
    async fn ordinary_request_respects_a_recent_failure_marker() {
        let directory = TestDirectory::new();
        let cache = directory.cache();
        write_manifest_check(&cache, &ManifestCheck::default()).unwrap();
        let coordinator = ManifestRequestCoordinator::default();

        assert!(load_manifest_from(
            &cache,
            "http://127.0.0.1:1/manifest",
            RefreshPolicy::Cached,
            &coordinator,
        )
        .await
        .is_err());
        let state = coordinator
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);

        assert_eq!(state.generation, 0);
    }
}
