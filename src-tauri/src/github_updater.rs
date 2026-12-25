// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use sysinfo::Disks;
use tauri::{Emitter, Manager};
use tokio::io::AsyncWriteExt;
use tokio::sync::watch;
use url::Url;

use crate::manual_installation::{
    is_manual_installation, process_creation_time, registered_manual_installation_directory,
    same_path, secure_windows_directory,
};

const MAX_RELEASE_METADATA_SIZE: usize = 2 * 1024 * 1024;
const MAX_CHECKSUM_SIZE: usize = 1024;
const MAX_INSTALLER_SIZE: u64 = 512 * 1024 * 1024;
const DISK_RESERVE_BYTES: u64 = 64 * 1024 * 1024;
const HELPER_AUTHENTICATION_TIMEOUT: Duration = Duration::from_secs(10);
const UPDATE_EVENT: &str = "inno-update-progress";
const API_BASE: &str = "https://api.github.com/repos/FableLauncher/Installer/releases/tags/";
const ALLOWED_REDIRECT_HOSTS: [&str; 3] = [
    "github.com",
    "release-assets.githubusercontent.com",
    "objects.githubusercontent.com",
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgress {
    pub operation_id: Option<String>,
    pub status: String,
    pub channel: String,
    pub installed_version: String,
    pub available_version: Option<String>,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub percentage: Option<u8>,
    pub bytes_per_second: Option<u64>,
    pub message: Option<String>,
    pub error_code: Option<String>,
}

impl UpdateProgress {
    fn initial() -> Self {
        Self {
            operation_id: None,
            status: "idle".to_string(),
            channel: update_channel().to_string(),
            installed_version: env!("CARGO_PKG_VERSION").to_string(),
            available_version: None,
            downloaded_bytes: 0,
            total_bytes: None,
            percentage: None,
            bytes_per_second: None,
            message: None,
            error_code: None,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
struct GitHubRelease {
    tag_name: String,
    name: String,
    draft: bool,
    prerelease: bool,
    assets: Vec<GitHubReleaseAsset>,
}

#[derive(Debug, Clone, Deserialize)]
struct GitHubReleaseAsset {
    name: String,
    browser_download_url: String,
    size: u64,
    #[serde(default)]
    content_type: String,
}

#[derive(Debug, Clone)]
struct ReleaseSelection {
    version: String,
    channel: String,
    installer: GitHubReleaseAsset,
    checksum: GitHubReleaseAsset,
}

#[derive(Default)]
struct Runtime {
    progress: Option<UpdateProgress>,
    release: Option<ReleaseSelection>,
    busy: bool,
    checking: bool,
}

struct UpdaterDiagnostics {
    path: PathBuf,
    operation_id: String,
}

impl UpdaterDiagnostics {
    fn create(app: &tauri::AppHandle, operation_id: &str) -> Result<Self, String> {
        let app_data = app
            .path()
            .app_data_dir()
            .map_err(|_| "Unable to locate launcher diagnostics storage.".to_string())?;
        let directory = app_data.join("inno-update").join("diagnostics");
        ensure_real_directory(&directory)
            .map_err(|_| "Unable to create protected updater diagnostics storage.".to_string())?;
        secure_windows_directory(&directory)?;
        let path = directory.join(format!("{operation_id}.jsonl"));
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(|error| {
                format!(
                    "Unable to create updater diagnostics (kind={:?}, windows_error={:?}).",
                    error.kind(),
                    error.raw_os_error()
                )
            })?;
        Ok(Self {
            path,
            operation_id: operation_id.to_string(),
        })
    }

    fn event(&self, event: &str, details: serde_json::Value) {
        let timestamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|value| value.as_millis())
            .unwrap_or_default();
        let record = serde_json::json!({
            "timestampUnixMilliseconds": timestamp,
            "component": "github_updater",
            "operationId": self.operation_id,
            "event": event,
            "details": details
        });
        let result = (|| -> std::io::Result<()> {
            let mut file = OpenOptions::new().append(true).open(&self.path)?;
            use std::io::Write;
            serde_json::to_writer(&mut file, &record).map_err(std::io::Error::other)?;
            file.write_all(b"\n")?;
            file.sync_data()
        })();
        if let Err(error) = result {
            eprintln!(
                "Inno updater diagnostic write failed: operation_id={} event={} kind={:?} windows_error={:?}",
                self.operation_id,
                event,
                error.kind(),
                error.raw_os_error()
            );
        }
    }
}

static RUNTIME: OnceLock<Mutex<Runtime>> = OnceLock::new();
static CHECK_FINISHED: OnceLock<watch::Sender<u64>> = OnceLock::new();

fn runtime() -> &'static Mutex<Runtime> {
    RUNTIME.get_or_init(|| Mutex::new(Runtime::default()))
}

fn check_finished_signal() -> &'static watch::Sender<u64> {
    CHECK_FINISHED.get_or_init(|| watch::channel(0).0)
}

async fn wait_for_check_completion<F>(mut finished: watch::Receiver<u64>, mut is_checking: F)
where
    F: FnMut() -> bool,
{
    while is_checking() {
        if finished.changed().await.is_err() {
            return;
        }
    }
}

async fn wait_for_existing_check() -> UpdateProgress {
    let finished = check_finished_signal().subscribe();
    wait_for_check_completion(finished, || {
        runtime()
            .lock()
            .map(|state| state.checking)
            .unwrap_or(false)
    })
    .await;
    progress_snapshot()
}

fn finish_check() {
    if let Ok(mut state) = runtime().lock() {
        state.busy = false;
        state.checking = false;
    }
    check_finished_signal().send_modify(|revision| *revision = revision.wrapping_add(1));
}

fn update_channel() -> &'static str {
    match env!("FABLE_UPDATE_CHANNEL") {
        "beta" => "beta",
        "stable" => "stable",
        _ => unreachable!("build.rs validates the update channel"),
    }
}

fn release_tag(channel: &str) -> Result<&'static str, String> {
    match channel {
        "beta" => Ok("Beta"),
        "stable" => Ok("Release"),
        _ => Err("The configured update channel is invalid.".to_string()),
    }
}

fn version_from_installer_filename(name: &str, channel: &str) -> Option<String> {
    let suffix = match channel {
        "beta" => "-Beta.exe",
        "stable" => ".exe",
        _ => return None,
    };
    let version = name.strip_prefix("FableLauncher-")?.strip_suffix(suffix)?;
    let parsed = semver::Version::parse(version).ok()?;
    if !parsed.build.is_empty() {
        return None;
    }
    match channel {
        "stable" if !parsed.pre.is_empty() => None,
        "beta"
            if !parsed.pre.is_empty()
                && !(parsed.pre.as_str() == "beta"
                    || parsed
                        .pre
                        .as_str()
                        .strip_prefix("beta.")
                        .is_some_and(|tail| {
                            tail.split('.').all(|part| {
                                !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit())
                            })
                        })) =>
        {
            None
        }
        _ => Some(parsed.to_string()),
    }
}

fn compare_versions(installed: &str, available: &str) -> Result<Ordering, String> {
    let installed = semver::Version::parse(installed)
        .map_err(|_| "The installed launcher version is invalid.".to_string())?;
    let available = semver::Version::parse(available)
        .map_err(|_| "The release version is invalid.".to_string())?;
    Ok(available.cmp(&installed))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ReleaseVersionDecision {
    InstalledAhead,
    UpToDate,
    UpdateAvailable,
}

fn classify_release_versions(
    installed: &str,
    available: &str,
) -> Result<ReleaseVersionDecision, String> {
    match compare_versions(installed, available)? {
        Ordering::Less => Ok(ReleaseVersionDecision::InstalledAhead),
        Ordering::Equal => Ok(ReleaseVersionDecision::UpToDate),
        Ordering::Greater => Ok(ReleaseVersionDecision::UpdateAvailable),
    }
}

fn manifest_endpoint(channel: &str) -> Result<String, String> {
    let tag = release_tag(channel)?;
    Ok(format!("{API_BASE}{tag}"))
}

fn validate_asset_url(asset: &GitHubReleaseAsset, tag: &str) -> Result<Url, String> {
    let url = Url::parse(&asset.browser_download_url)
        .map_err(|_| "A GitHub release asset URL is malformed.".to_string())?;
    if url.scheme() != "https"
        || url.host_str() != Some("github.com")
        || url.port().is_some_and(|port| port != 443)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || !url.path().starts_with(&format!(
            "/FableLauncher/Installer/releases/download/{tag}/"
        ))
        || !url.path().ends_with(&format!("/{}", asset.name))
    {
        return Err("A GitHub release asset URL failed host or path validation.".to_string());
    }
    Ok(url)
}

fn validate_release(release: GitHubRelease, channel: &str) -> Result<ReleaseSelection, String> {
    let tag = release_tag(channel)?;
    let expected_prerelease = channel == "beta";
    if release.tag_name != tag || release.draft || release.prerelease != expected_prerelease {
        return Err("The GitHub release tag or channel metadata is unexpected.".to_string());
    }

    let candidates = release
        .assets
        .iter()
        .filter_map(|asset| {
            version_from_installer_filename(&asset.name, channel)
                .map(|version| (asset.clone(), version))
        })
        .collect::<Vec<_>>();
    let installer_like = release
        .assets
        .iter()
        .filter(|asset| asset.name.starts_with("FableLauncher-") && asset.name.ends_with(".exe"))
        .count();
    if installer_like != candidates.len() {
        return Err(
            "The release contains an installer asset for an unexpected channel or filename."
                .to_string(),
        );
    }
    if candidates.len() != 1 {
        return Err(
            "The channel release must contain exactly one correctly named installer.".to_string(),
        );
    }
    let (installer, version) = candidates
        .into_iter()
        .next()
        .expect("one candidate checked");
    if installer.size == 0 || installer.size > MAX_INSTALLER_SIZE {
        return Err("The installer asset size is outside the permitted range.".to_string());
    }
    if !matches!(
        installer.content_type.as_str(),
        "application/octet-stream"
            | "application/x-msdownload"
            | "application/vnd.microsoft.portable-executable"
    ) {
        return Err("The installer asset has an unexpected content type.".to_string());
    }
    validate_asset_url(&installer, tag)?;

    let checksum_name = format!("{}.sha256", installer.name);
    let checksums = release
        .assets
        .iter()
        .filter(|asset| asset.name == checksum_name)
        .cloned()
        .collect::<Vec<_>>();
    if checksums.len() != 1 {
        return Err("The channel release must contain exactly one installer checksum.".to_string());
    }
    let checksum = checksums.into_iter().next().expect("one checksum checked");
    if checksum.size == 0 || checksum.size > MAX_CHECKSUM_SIZE as u64 {
        return Err("The checksum asset size is outside the permitted range.".to_string());
    }
    if !matches!(
        checksum.content_type.as_str(),
        "text/plain" | "application/octet-stream"
    ) {
        return Err("The checksum asset has an unexpected content type.".to_string());
    }
    validate_asset_url(&checksum, tag)?;

    if release.name.trim().is_empty() || !release.name.contains(&version) {
        return Err(
            "The GitHub release name does not agree with its installer version.".to_string(),
        );
    }
    Ok(ReleaseSelection {
        version,
        channel: channel.to_string(),
        installer,
        checksum,
    })
}

fn safe_redirect(url: &Url, previous_count: usize) -> bool {
    previous_count < 5
        && url.scheme() == "https"
        && url.port().is_none_or(|port| port == 443)
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
        && url
            .host_str()
            .is_some_and(|host| ALLOWED_REDIRECT_HOSTS.contains(&host))
}

fn http_client(timeout: Duration) -> Result<reqwest::Client, String> {
    let redirect = reqwest::redirect::Policy::custom(|attempt| {
        if safe_redirect(attempt.url(), attempt.previous().len()) {
            attempt.follow()
        } else {
            attempt.stop()
        }
    });
    reqwest::Client::builder()
        .redirect(redirect)
        .connect_timeout(Duration::from_secs(12))
        .timeout(timeout)
        .user_agent(concat!("Fable Launcher/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|_| "Unable to initialize the update network client.".to_string())
}

fn rate_limit_message(response: &reqwest::Response) -> String {
    if let Some(reset) = response
        .headers()
        .get("x-ratelimit-reset")
        .and_then(|value| value.to_str().ok())
    {
        return format!(
            "GitHub's API rate limit was reached (reset timestamp {reset}). Retry later."
        );
    }
    "GitHub's API rate limit was reached. Retry later.".to_string()
}

async fn fetch_release(channel: &str) -> Result<ReleaseSelection, String> {
    let endpoint = manifest_endpoint(channel)?;
    let client = http_client(Duration::from_secs(30))?;
    let response = client
        .get(&endpoint)
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .send()
        .await
        .map_err(|_| "Unable to reach the configured GitHub release.".to_string())?;
    if response.status().as_u16() == 403 || response.status().as_u16() == 429 {
        return Err(rate_limit_message(&response));
    }
    if !response.status().is_success() {
        return Err(format!(
            "The GitHub release request returned HTTP {}.",
            response.status().as_u16()
        ));
    }
    let bytes = read_bounded_response(
        response,
        MAX_RELEASE_METADATA_SIZE,
        "GitHub release metadata",
    )
    .await?;
    let release = serde_json::from_slice::<GitHubRelease>(&bytes)
        .map_err(|_| "GitHub release metadata is malformed.".to_string())?;
    validate_release(release, channel)
}

async fn read_bounded_response(
    response: reqwest::Response,
    maximum: usize,
    label: &str,
) -> Result<Vec<u8>, String> {
    if response
        .content_length()
        .is_some_and(|size| size > maximum as u64)
    {
        return Err(format!("{label} exceeded its size limit."));
    }
    let mut stream = response.bytes_stream();
    let mut bytes = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| format!("Unable to read {label}."))?;
        if bytes.len().saturating_add(chunk.len()) > maximum {
            return Err(format!("{label} exceeded its size limit."));
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

fn parse_checksum(contents: &[u8], expected_filename: &str) -> Result<String, String> {
    if contents.is_empty() || contents.len() > MAX_CHECKSUM_SIZE {
        return Err("The SHA-256 checksum file is empty or too large.".to_string());
    }
    let text = std::str::from_utf8(contents)
        .map_err(|_| "The SHA-256 checksum file is not valid UTF-8.".to_string())?;
    let lines = text.lines().collect::<Vec<_>>();
    if lines.len() != 1 {
        return Err("The SHA-256 checksum file must contain exactly one entry.".to_string());
    }
    let fields = lines[0].split_whitespace().collect::<Vec<_>>();
    let digest = match fields.as_slice() {
        [digest] => *digest,
        [digest, filename] if filename.trim_start_matches('*') == expected_filename => *digest,
        _ => {
            return Err(
                "The SHA-256 checksum file has an unexpected format or filename.".to_string(),
            )
        }
    };
    if digest.len() != 64 || !digest.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(
            "The SHA-256 checksum must contain exactly 64 hexadecimal characters.".to_string(),
        );
    }
    Ok(digest.to_ascii_lowercase())
}

fn set_progress(app: &tauri::AppHandle, update: UpdateProgress) {
    let Ok(mut state) = runtime().lock() else {
        eprintln!("Inno updater progress state is unavailable.");
        return;
    };
    if let Some(previous) = state.progress.as_ref() {
        if !allowed_transition(&previous.status, &update.status) {
            eprintln!(
                "Inno updater rejected state transition: operation_id={:?} from={} to={}",
                update.operation_id, previous.status, update.status
            );
            return;
        }
    } else if update.status != "checking" {
        eprintln!("Inno updater rejected initial state: to={}", update.status);
        return;
    }
    state.progress = Some(update.clone());
    drop(state);
    let _ = app.emit(UPDATE_EVENT, update);
}

fn allowed_transition(from: &str, to: &str) -> bool {
    if from == to {
        return true;
    }
    match from {
        "idle" | "upToDate" | "failed" | "manualInstallationRequired" | "completed" => {
            to == "checking"
        }
        "checking" => matches!(
            to,
            "upToDate" | "updateAvailable" | "manualInstallationRequired" | "failed"
        ),
        "updateAvailable" => matches!(to, "downloading" | "failed"),
        "downloading" => matches!(to, "verifying" | "failed"),
        "verifying" => matches!(to, "preparingInstall" | "failed"),
        "preparingInstall" => matches!(to, "installing" | "failed"),
        "installing" => matches!(to, "restarting" | "failed"),
        "restarting" => matches!(to, "completed" | "failed"),
        _ => false,
    }
}

fn progress_snapshot() -> UpdateProgress {
    runtime()
        .lock()
        .ok()
        .and_then(|state| state.progress.clone())
        .unwrap_or_else(UpdateProgress::initial)
}

fn new_progress(operation_id: String, status: &str) -> UpdateProgress {
    let mut progress = UpdateProgress::initial();
    progress.operation_id = Some(operation_id);
    progress.status = status.to_string();
    progress
}

fn set_failed(
    app: &tauri::AppHandle,
    operation_id: &str,
    code: &str,
    message: String,
) -> UpdateProgress {
    let mut progress = new_progress(operation_id.to_string(), "failed");
    progress.error_code = Some(code.to_string());
    progress.message = Some(message);
    eprintln!("Inno updater failed: operation_id={operation_id} code={code}");
    set_progress(app, progress.clone());
    if let Ok(mut runtime) = runtime().lock() {
        runtime.busy = false;
        runtime.checking = false;
        runtime.release = None;
    }
    check_finished_signal().send_modify(|revision| *revision = revision.wrapping_add(1));
    progress
}

#[tauri::command]
pub fn get_inno_update_state() -> UpdateProgress {
    progress_snapshot()
}

#[tauri::command]
pub async fn check_for_inno_updates(app: tauri::AppHandle) -> UpdateProgress {
    let operation_id = {
        let mut state = match runtime().lock() {
            Ok(state) => state,
            Err(_) => {
                let mut failed = UpdateProgress::initial();
                failed.status = "failed".to_string();
                failed.error_code = Some("updaterStateUnavailable".to_string());
                failed.message = Some("The updater state is unavailable.".to_string());
                return failed;
            }
        };
        if state.checking {
            None
        } else if state.busy {
            return state
                .progress
                .clone()
                .unwrap_or_else(UpdateProgress::initial);
        } else if state
            .progress
            .as_ref()
            .is_some_and(|progress| progress.status == "updateAvailable")
        {
            return state.progress.clone().expect("available state checked");
        } else {
            let id = uuid::Uuid::new_v4().to_string();
            state.busy = true;
            state.checking = true;
            state.release = None;
            Some(id)
        }
    };
    let Some(operation_id) = operation_id else {
        return wait_for_existing_check().await;
    };
    let mut checking = new_progress(operation_id.clone(), "checking");
    set_progress(&app, checking.clone());

    let channel = update_channel();
    checking.channel = channel.to_string();
    checking.message = Some("Checking the configured GitHub release…".to_string());
    set_progress(&app, checking);

    let manual_installation = std::env::current_exe()
        .ok()
        .is_some_and(|executable| is_manual_installation(&executable));
    if !manual_installation {
        let mut disabled = new_progress(operation_id.clone(), "manualInstallationRequired");
        disabled.message = Some(
            "Automatic updates are available only for the registered manual installation."
                .to_string(),
        );
        set_progress(&app, disabled.clone());
        finish_check();
        return disabled;
    }

    let selection = match fetch_release(channel).await {
        Ok(selection) => selection,
        Err(error) => return set_failed(&app, &operation_id, "releaseCheckFailed", error),
    };
    let version_decision =
        match classify_release_versions(env!("CARGO_PKG_VERSION"), &selection.version) {
            Ok(decision) => decision,
            Err(message) => {
                return set_failed(&app, &operation_id, "releaseVersionInvalid", message)
            }
        };
    if version_decision == ReleaseVersionDecision::InstalledAhead {
        let mut current = new_progress(operation_id.clone(), "upToDate");
        current.message = Some(format!(
            "Installed version {} is newer than the configured {} release ({}). No downgrade will be attempted.",
            env!("CARGO_PKG_VERSION"), channel, selection.version
        ));
        set_progress(&app, current.clone());
        if let Ok(mut state) = runtime().lock() {
            state.release = None;
        }
        finish_check();
        return current;
    }
    if version_decision == ReleaseVersionDecision::UpToDate {
        let mut current = new_progress(operation_id, "upToDate");
        current.message = Some("You're using the latest version.".to_string());
        set_progress(&app, current.clone());
        if let Ok(mut state) = runtime().lock() {
            state.release = None;
        }
        finish_check();
        return current;
    }
    if let Ok(mut state) = runtime().lock() {
        state.release = Some(selection.clone());
    }
    let mut available_state = new_progress(operation_id, "updateAvailable");
    available_state.available_version = Some(selection.version.clone());
    available_state.message = Some(format!(
        "Fable Launcher {} is available.",
        selection.version
    ));
    set_progress(&app, available_state.clone());
    finish_check();
    available_state
}

#[tauri::command]
pub async fn start_inno_update(app: tauri::AppHandle) -> UpdateProgress {
    let (operation_id, selection) = {
        let mut state = match runtime().lock() {
            Ok(state) => state,
            Err(_) => return UpdateProgress::initial(),
        };
        if state.busy {
            return state
                .progress
                .clone()
                .unwrap_or_else(UpdateProgress::initial);
        }
        let Some(selection) = state.release.clone() else {
            return state
                .progress
                .clone()
                .unwrap_or_else(UpdateProgress::initial);
        };
        let operation_id = state
            .progress
            .as_ref()
            .and_then(|progress| progress.operation_id.clone())
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        state.busy = true;
        (operation_id, selection)
    };

    let result = download_verify_and_handoff(&app, &operation_id, &selection).await;
    match result {
        Ok(progress) => progress,
        Err((code, message)) => set_failed(&app, &operation_id, code, message),
    }
}

async fn download_verify_and_handoff(
    app: &tauri::AppHandle,
    operation_id: &str,
    release: &ReleaseSelection,
) -> Result<UpdateProgress, (&'static str, String)> {
    let diagnostics = UpdaterDiagnostics::create(app, operation_id)
        .map_err(|message| ("diagnosticsUnavailable", message))?;
    diagnostics.event(
        "update_handoff_pipeline_started",
        serde_json::json!({"version": release.version, "channel": release.channel}),
    );
    let result = download_verify_and_handoff_inner(app, operation_id, release, &diagnostics).await;
    if let Err((code, message)) = &result {
        diagnostics.event(
            "update_handoff_pipeline_failed",
            serde_json::json!({"error_code": code, "message": message}),
        );
    }
    result
}

async fn download_verify_and_handoff_inner(
    app: &tauri::AppHandle,
    operation_id: &str,
    release: &ReleaseSelection,
    diagnostics: &UpdaterDiagnostics,
) -> Result<UpdateProgress, (&'static str, String)> {
    let version_directory = updates_staging_directory(&release.version)
        .map_err(|message| ("stagingUnavailable", message))?;
    ensure_real_directory(&version_directory).map_err(|_| {
        (
            "unsafeStagingPath",
            "The update staging path could not be safely created.".to_string(),
        )
    })?;
    for directory in [
        version_directory
            .parent()
            .and_then(Path::parent)
            .unwrap_or(&version_directory),
        version_directory.parent().unwrap_or(&version_directory),
        version_directory.as_path(),
    ] {
        if !is_real_directory(directory) {
            return Err((
                "unsafeStagingPath",
                "The update staging path is not a regular directory.".to_string(),
            ));
        }
        let scope = directory
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("unknown");
        diagnostics.event(
            "staging_directory_acl_started",
            serde_json::json!({"scope": scope}),
        );
        secure_windows_directory(directory).map_err(|message| {
            diagnostics.event(
                "staging_directory_acl_failed",
                serde_json::json!({"scope": scope, "error": message}),
            );
            ("stagingAclFailed", message)
        })?;
        diagnostics.event(
            "staging_directory_acl_passed",
            serde_json::json!({"scope": scope}),
        );
    }

    let disk_required = release
        .installer
        .size
        .saturating_add(release.checksum.size)
        .saturating_add(DISK_RESERVE_BYTES);
    if available_space(&version_directory).is_none_or(|available| available < disk_required) {
        return Err((
            "insufficientDiskSpace",
            "There is not enough free disk space to download the update safely.".to_string(),
        ));
    }

    let client = http_client(Duration::from_secs(15 * 60))
        .map_err(|message| ("networkClientUnavailable", message))?;
    diagnostics.event(
        "checksum_download_started",
        serde_json::json!({"filename": release.checksum.name, "expected_size": release.checksum.size}),
    );
    let mut downloading = new_progress(operation_id.to_string(), "downloading");
    downloading.available_version = Some(release.version.clone());
    downloading.total_bytes = Some(release.installer.size);
    downloading.message = Some("Downloading checksum and installer…".to_string());
    set_progress(app, downloading);
    let checksum_bytes = fetch_small_asset(&client, &release.checksum)
        .await
        .map_err(|message| ("checksumDownloadFailed", message))?;
    diagnostics.event(
        "checksum_download_completed",
        serde_json::json!({"bytes": checksum_bytes.len()}),
    );
    let expected_hash = parse_checksum(&checksum_bytes, &release.installer.name)
        .map_err(|message| ("checksumInvalid", message))?;
    let checksum_path = version_directory.join(format!("{}.sha256", release.installer.name));
    write_sidecar_without_overwrite(&checksum_path, &checksum_bytes)
        .map_err(|message| ("checksumPersistFailed", message))?;

    let installer_path = version_directory.join(&release.installer.name);
    if installer_path.exists() {
        let metadata = fs::symlink_metadata(&installer_path).map_err(|_| {
            (
                "existingInstallerInvalid",
                "The staged installer could not be inspected.".to_string(),
            )
        })?;
        if metadata.file_type().is_symlink()
            || !metadata.is_file()
            || metadata.len() != release.installer.size
        {
            return Err((
                "existingInstallerInvalid",
                "The staged installer is not a regular file with the expected size.".to_string(),
            ));
        }
        diagnostics.event(
            "existing_installer_sha256_verification_started",
            serde_json::json!({"filename": release.installer.name, "size": metadata.len()}),
        );
        let existing_hash =
            hash_file(&installer_path).map_err(|message| ("existingInstallerInvalid", message))?;
        if existing_hash != expected_hash {
            diagnostics.event(
                "existing_installer_sha256_verification_failed",
                serde_json::json!({"filename": release.installer.name}),
            );
            return Err((
                "existingInstallerMismatch",
                "An existing installer at the update path has a different checksum.".to_string(),
            ));
        }
        diagnostics.event(
            "existing_installer_sha256_verification_passed",
            serde_json::json!({"filename": release.installer.name}),
        );
    } else {
        download_installer(
            app,
            operation_id,
            &client,
            &release.installer,
            &version_directory,
            &expected_hash,
            diagnostics,
        )
        .await
        .map_err(|message| ("installerDownloadFailed", message))?;
    }

    let mut verifying = new_progress(operation_id.to_string(), "verifying");
    verifying.available_version = Some(release.version.clone());
    verifying.total_bytes = Some(release.installer.size);
    verifying.downloaded_bytes = release.installer.size;
    verifying.percentage = Some(100);
    verifying.message = Some("Verifying installer SHA-256…".to_string());
    set_progress(app, verifying);
    diagnostics.event(
        "staged_installer_sha256_verification_started",
        serde_json::json!({"filename": release.installer.name, "expected_size": release.installer.size}),
    );
    let final_hash =
        hash_file(&installer_path).map_err(|message| ("installerReadFailed", message))?;
    if final_hash != expected_hash {
        diagnostics.event(
            "staged_installer_sha256_verification_failed",
            serde_json::json!({"filename": release.installer.name}),
        );
        let _ = std::fs::remove_file(&installer_path);
        return Err((
            "checksumMismatch",
            "The downloaded installer did not match its SHA-256 checksum.".to_string(),
        ));
    }
    diagnostics.event(
        "staged_installer_sha256_verification_passed",
        serde_json::json!({"filename": release.installer.name}),
    );
    diagnostics.event(
        "installer_path_validated",
        serde_json::json!({"filename": release.installer.name, "size": release.installer.size}),
    );

    let preparing = new_progress(operation_id.to_string(), "preparingInstall");
    set_progress(app, preparing);
    let helper_pid = launch_installer_helper(
        app,
        operation_id,
        release,
        &installer_path,
        &expected_hash,
        diagnostics,
    )
    .map_err(|message| ("helperStartFailed", message))?;

    let mut restarting = new_progress(operation_id.to_string(), "restarting");
    restarting.available_version = Some(release.version.clone());
    restarting.message = Some("Restarting to install the verified update…".to_string());
    set_progress(app, restarting.clone());
    diagnostics.event(
        "launcher_shutdown_initiated",
        serde_json::json!({"helper_pid": helper_pid, "version": release.version}),
    );
    app.exit(0);
    Ok(restarting)
}

async fn fetch_small_asset(
    client: &reqwest::Client,
    asset: &GitHubReleaseAsset,
) -> Result<Vec<u8>, String> {
    let response = client
        .get(&asset.browser_download_url)
        .send()
        .await
        .map_err(|_| "Unable to download the checksum file.".to_string())?;
    if !response.status().is_success() {
        return Err(format!(
            "The checksum request returned HTTP {}.",
            response.status().as_u16()
        ));
    }
    let bytes = read_bounded_response(response, MAX_CHECKSUM_SIZE, "checksum file").await?;
    if bytes.len() as u64 != asset.size {
        return Err("The checksum file size did not match GitHub release metadata.".to_string());
    }
    Ok(bytes)
}

async fn download_installer(
    app: &tauri::AppHandle,
    operation_id: &str,
    client: &reqwest::Client,
    asset: &GitHubReleaseAsset,
    destination_directory: &Path,
    expected_hash: &str,
    diagnostics: &UpdaterDiagnostics,
) -> Result<(), String> {
    let final_path = destination_directory.join(&asset.name);
    let temporary_path =
        destination_directory.join(format!(".{}.{}.part", asset.name, operation_id));
    diagnostics.event(
        "installer_download_started",
        serde_json::json!({"filename": asset.name, "expected_size": asset.size}),
    );
    let response = client
        .get(&asset.browser_download_url)
        .send()
        .await
        .map_err(|_| "Unable to download the installer.".to_string())?;
    if !response.status().is_success() {
        return Err(format!(
            "The installer download returned HTTP {}.",
            response.status().as_u16()
        ));
    }
    if response
        .content_length()
        .is_some_and(|length| length != asset.size || length > MAX_INSTALLER_SIZE)
    {
        return Err("The installer response size did not match its release metadata.".to_string());
    }
    let started = Instant::now();
    let verified_temporary = stream_verified_installer(
        response,
        &temporary_path,
        asset.size,
        expected_hash,
        Some(diagnostics),
        |transferred| {
            let mut progress = new_progress(operation_id.to_string(), "downloading");
            progress.available_version =
                version_from_installer_filename(&asset.name, update_channel());
            progress.downloaded_bytes = transferred;
            progress.total_bytes = Some(asset.size);
            progress.percentage =
                Some(((transferred.saturating_mul(100) / asset.size.max(1)).min(100)) as u8);
            progress.bytes_per_second =
                Some((transferred as f64 / started.elapsed().as_secs_f64().max(0.001)) as u64);
            progress.message = Some("Downloading update installer…".to_string());
            set_progress(app, progress);
        },
    )
    .await?;
    if final_path.exists() {
        return Err("The verified installer destination already exists.".to_string());
    }
    std::fs::rename(verified_temporary.path(), &final_path)
        .map_err(|_| "Unable to finalize the downloaded installer.".to_string())?;
    verified_temporary.disarm();
    diagnostics.event(
        "download_completed",
        serde_json::json!({"filename": asset.name, "size": asset.size, "temporary_file_promoted": true}),
    );
    Ok(())
}

async fn stream_verified_installer<F>(
    response: reqwest::Response,
    temporary_path: &Path,
    expected_size: u64,
    expected_hash: &str,
    diagnostics: Option<&UpdaterDiagnostics>,
    mut report_progress: F,
) -> Result<TemporaryDownload, String>
where
    F: FnMut(u64),
{
    let mut stream = response.bytes_stream();
    let mut file = tokio::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(temporary_path)
        .await
        .map_err(|_| "Unable to create the temporary installer file.".to_string())?;
    let temporary = TemporaryDownload::new(temporary_path.to_path_buf());
    let mut digest = Sha256::new();
    let mut transferred = 0u64;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| "The installer download was interrupted.".to_string())?;
        transferred = transferred.saturating_add(chunk.len() as u64);
        if transferred > expected_size || transferred > MAX_INSTALLER_SIZE {
            return Err("The installer download exceeded its declared size.".to_string());
        }
        digest.update(&chunk);
        file.write_all(&chunk)
            .await
            .map_err(|_| "Unable to write the temporary installer file.".to_string())?;
        report_progress(transferred);
    }
    if let Some(diagnostics) = diagnostics {
        diagnostics.event(
            "download_bytes_received",
            serde_json::json!({"bytes": transferred, "expected_size": expected_size}),
        );
    }
    if transferred != expected_size {
        if let Some(diagnostics) = diagnostics {
            diagnostics.event(
                "download_size_validation_failed",
                serde_json::json!({"bytes": transferred, "expected_size": expected_size}),
            );
        }
        return Err(
            "The downloaded installer size did not match the release metadata.".to_string(),
        );
    }
    if let Some(diagnostics) = diagnostics {
        diagnostics.event(
            "download_size_validated",
            serde_json::json!({"bytes": transferred}),
        );
    }
    file.sync_all()
        .await
        .map_err(|_| "Unable to flush the downloaded installer.".to_string())?;
    drop(file);
    if let Some(diagnostics) = diagnostics {
        diagnostics.event(
            "download_file_flushed_and_closed",
            serde_json::json!({"bytes": transferred}),
        );
        diagnostics.event(
            "streamed_sha256_verification_started",
            serde_json::json!({"bytes": transferred}),
        );
    }
    if hex::encode(digest.finalize()) != expected_hash {
        if let Some(diagnostics) = diagnostics {
            diagnostics.event(
                "streamed_sha256_verification_failed",
                serde_json::json!({"bytes": transferred}),
            );
        }
        return Err("The streamed installer did not match the SHA-256 checksum.".to_string());
    }
    if let Some(diagnostics) = diagnostics {
        diagnostics.event(
            "streamed_sha256_verification_passed",
            serde_json::json!({"bytes": transferred}),
        );
    }
    Ok(temporary)
}

struct TemporaryDownload {
    path: Option<PathBuf>,
    disarm_on_success: bool,
}

impl Drop for TemporaryDownload {
    fn drop(&mut self) {
        if self.disarm_on_success {
            if let Some(path) = self.path.as_ref() {
                let _ = fs::remove_file(path);
            }
        }
    }
}

impl TemporaryDownload {
    fn new(path: PathBuf) -> Self {
        Self {
            path: Some(path),
            disarm_on_success: true,
        }
    }

    fn path(&self) -> &Path {
        self.path
            .as_deref()
            .expect("temporary file path is present")
    }

    fn disarm(mut self) {
        self.disarm_on_success = false;
        self.path = None;
    }
}

fn write_sidecar_without_overwrite(path: &Path, contents: &[u8]) -> Result<(), String> {
    match OpenOptions::new().write(true).create_new(true).open(path) {
        Ok(mut file) => {
            if file
                .write_all(contents)
                .and_then(|()| file.sync_all())
                .is_err()
            {
                drop(file);
                let _ = fs::remove_file(path);
                return Err("Unable to persist the checksum sidecar.".to_string());
            }
            Ok(())
        }
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            let existing = fs::read(path)
                .map_err(|_| "Unable to read the existing checksum sidecar.".to_string())?;
            if existing == contents {
                Ok(())
            } else {
                Err("An existing checksum sidecar has different contents.".to_string())
            }
        }
        Err(_) => Err("Unable to create the checksum sidecar.".to_string()),
    }
}

fn hash_file(path: &Path) -> Result<String, String> {
    use std::io::Read;
    let mut file =
        fs::File::open(path).map_err(|_| "Unable to open the staged installer.".to_string())?;
    let mut digest = Sha256::new();
    let mut buffer = [0u8; 128 * 1024];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|_| "Unable to hash the staged installer.".to_string())?;
        if read == 0 {
            break;
        }
        digest.update(&buffer[..read]);
    }
    Ok(hex::encode(digest.finalize()))
}

fn available_space(path: &Path) -> Option<u64> {
    let disks = Disks::new_with_refreshed_list();
    disks
        .iter()
        .filter(|disk| path.starts_with(disk.mount_point()))
        .max_by_key(|disk| disk.mount_point().as_os_str().len())
        .map(|disk| disk.available_space())
}

fn updates_staging_directory(version: &str) -> Result<PathBuf, String> {
    let parsed = semver::Version::parse(version)
        .map_err(|_| "The update version is invalid.".to_string())?;
    if !parsed.build.is_empty() || version.contains('/') || version.contains('\\') {
        return Err("The update version cannot be used as a staging directory.".to_string());
    }
    let local_app_data = std::env::var_os("LOCALAPPDATA")
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "LOCALAPPDATA is unavailable.".to_string())?;
    Ok(PathBuf::from(local_app_data)
        .join("FableLauncher")
        .join("Updates")
        .join(version))
}

fn launch_installer_helper(
    app: &tauri::AppHandle,
    operation_id: &str,
    release: &ReleaseSelection,
    installer_path: &Path,
    installer_hash: &str,
    diagnostics: &UpdaterDiagnostics,
) -> Result<u32, String> {
    let target = registered_manual_installation_directory().ok_or_else(|| {
        "The registered manual Fable Launcher installation was not found.".to_string()
    })?;
    let current_executable = std::env::current_exe()
        .map_err(|_| "Unable to locate the running launcher.".to_string())?;
    let current_directory = current_executable
        .parent()
        .ok_or_else(|| "The launcher installation path is invalid.".to_string())?;
    if !same_path(current_directory, &target) || !is_manual_installation(&current_executable) {
        return Err(
            "Automatic updates are restricted to the registered manual installation.".to_string(),
        );
    }
    let helper = target.join("fable-launcher-updater.exe");
    let helper_metadata = fs::symlink_metadata(&helper)
        .map_err(|_| "The installer coordination helper is unavailable.".to_string())?;
    if helper_metadata.file_type().is_symlink() || !helper_metadata.is_file() {
        return Err("The installer coordination helper is unavailable.".to_string());
    }
    let app_data = app
        .path()
        .app_data_dir()
        .map_err(|_| "Unable to locate launcher app data.".to_string())?;
    if !is_real_directory(&app_data) {
        return Err("The launcher app-data directory is not a regular directory.".to_string());
    }
    let updater_root = app_data.join("inno-update");
    let runner_root = updater_root.join("runners");
    let log_root = updater_root.join("logs");
    for path in [&updater_root, &runner_root, &log_root] {
        ensure_real_directory(path)
            .map_err(|_| "Updater storage contains an unsafe path component.".to_string())?;
        secure_windows_directory(path)?;
    }
    let helper_root = runner_root.join(format!("runner-{operation_id}"));
    fs::create_dir(&helper_root)
        .map_err(|_| "Unable to create the protected helper directory.".to_string())?;
    if !is_real_directory(&helper_root) {
        return Err("The installer helper directory is not a regular directory.".to_string());
    }
    secure_windows_directory(&helper_root)?;
    let helper_copy = helper_root.join("fable-launcher-updater.exe");
    let launcher_ready_path = helper_root.join("launcher-authenticated.status");
    let helper_bytes =
        fs::read(&helper).map_err(|_| "Unable to read the installer helper.".to_string())?;
    fs::write(&helper_copy, &helper_bytes)
        .map_err(|_| "Unable to stage the installer helper.".to_string())?;
    let staged_helper_bytes = fs::read(&helper_copy)
        .map_err(|_| "Unable to verify the staged installer helper.".to_string())?;
    if Sha256::digest(&helper_bytes) != Sha256::digest(&staged_helper_bytes) {
        return Err("The staged installer helper did not match its installed copy.".to_string());
    }
    let helper_log = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(log_root.join(format!("{operation_id}-helper.log")))
        .map_err(|_| "Unable to create installer helper diagnostics.".to_string())?;
    let helper_error = helper_log
        .try_clone()
        .map_err(|_| "Unable to prepare installer helper diagnostics.".to_string())?;
    let installer_log = log_root.join(format!("{operation_id}-installer.log"));
    let launcher_creation_time = process_creation_time(std::process::id())?;
    let mut command = std::process::Command::new(&helper_copy);
    command
        .arg("--installer")
        .arg(installer_path)
        .arg("--sha256")
        .arg(installer_hash)
        .arg("--size")
        .arg(release.installer.size.to_string())
        .arg("--version")
        .arg(&release.version)
        .arg("--channel")
        .arg(&release.channel)
        .arg("--target")
        .arg(&target)
        .arg("--launcher-pid")
        .arg(std::process::id().to_string())
        .arg("--launcher-created")
        .arg(launcher_creation_time.to_string())
        .arg("--launcher-ready")
        .arg(&launcher_ready_path)
        .arg("--installer-log")
        .arg(&installer_log)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::from(helper_log))
        .stderr(std::process::Stdio::from(helper_error));
    crate::system::configure_background_command(&mut command);
    let mut installing = new_progress(operation_id.to_string(), "installing");
    installing.available_version = Some(release.version.clone());
    installing.message = Some("Installing the verified update…".to_string());
    set_progress(app, installing);
    diagnostics.event(
        "installer_helper_start_attempted",
        serde_json::json!({"filename": "fable-launcher-updater.exe", "version": release.version}),
    );
    let mut helper_process = command.spawn().map_err(|error| {
        diagnostics.event(
            "installer_helper_start_failed",
            serde_json::json!({
                "error_kind": format!("{:?}", error.kind()),
                "windows_error": error.raw_os_error()
            }),
        );
        format!(
            "Unable to start the installer helper (Windows error {:?}). The launcher remains open.",
            error.raw_os_error()
        )
    })?;
    let helper_pid = helper_process.id();
    diagnostics.event(
        "installer_helper_started",
        serde_json::json!({"helper_pid": helper_pid, "installer": release.installer.name}),
    );
    if let Err(message) = wait_for_launcher_authentication(
        &mut helper_process,
        &launcher_ready_path,
        HELPER_AUTHENTICATION_TIMEOUT,
    ) {
        diagnostics.event(
            "installer_helper_authentication_failed",
            serde_json::json!({"helper_pid": helper_pid, "error": message}),
        );
        return Err(format!("{message} The launcher remains open."));
    }
    diagnostics.event(
        "installer_helper_authenticated_launcher",
        serde_json::json!({"helper_pid": helper_pid}),
    );
    Ok(helper_pid)
}

fn wait_for_launcher_authentication(
    helper: &mut std::process::Child,
    status_path: &Path,
    timeout: Duration,
) -> Result<(), String> {
    let deadline = Instant::now() + timeout;
    loop {
        match fs::symlink_metadata(status_path) {
            Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_file() => {
                return Err("The helper authentication status is not a regular file.".to_string());
            }
            Ok(_) => match fs::read_to_string(status_path) {
                Ok(status) if status == "ready" => match helper.try_wait() {
                    Ok(None) => return Ok(()),
                    Ok(Some(exit)) => {
                        return Err(format!(
                            "The installer helper exited after authenticating the launcher (exit code {:?}).",
                            exit.code()
                        ));
                    }
                    Err(error) => return Err(format!(
                        "Unable to inspect the installer helper after authentication (Windows error {:?}).",
                        error.raw_os_error()
                    )),
                },
                Ok(status) if status.starts_with("error:") => {
                    let _ = helper.kill();
                    let _ = helper.wait();
                    return Err(status["error:".len()..].to_string());
                }
                Ok(_) => return Err("The installer helper published an invalid authentication status.".to_string()),
                Err(error) => return Err(format!(
                    "Unable to read the installer helper authentication status (Windows error {:?}).",
                    error.raw_os_error()
                )),
            },
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!(
                "Unable to inspect the installer helper authentication status (Windows error {:?}).",
                error.raw_os_error()
            )),
        }

        match helper.try_wait() {
            Ok(Some(exit)) => {
                return Err(format!(
                "The installer helper exited before authenticating the launcher (exit code {:?}).",
                exit.code()
            ))
            }
            Ok(None) => {}
            Err(error) => {
                return Err(format!(
                    "Unable to inspect the installer helper (Windows error {:?}).",
                    error.raw_os_error()
                ))
            }
        }
        if Instant::now() >= deadline {
            let _ = helper.kill();
            let _ = helper.wait();
            return Err(format!(
                "The helper did not authenticate the launcher within {} seconds.",
                timeout.as_secs()
            ));
        }
        std::thread::sleep(Duration::from_millis(25));
    }
}

fn is_real_directory(path: &Path) -> bool {
    let Ok(metadata) = fs::symlink_metadata(path) else {
        return false;
    };
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return false;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        return metadata.file_attributes() & 0x400 == 0;
    }
    #[cfg(not(windows))]
    {
        true
    }
}

fn ensure_real_directory(path: &Path) -> std::io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(_) => {
            if is_real_directory(path) {
                Ok(())
            } else {
                Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "directory path contains a symlink or reparse point",
                ))
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let parent = path.parent().ok_or_else(|| {
                std::io::Error::new(std::io::ErrorKind::InvalidInput, "directory has no parent")
            })?;
            if parent != path {
                ensure_real_directory(parent)?;
            }
            match fs::create_dir(path) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(error),
            }
            if is_real_directory(path) {
                Ok(())
            } else {
                Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "created directory is not a regular directory",
                ))
            }
        }
        Err(error) => Err(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{atomic::AtomicBool, Arc};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn a_manual_check_waits_for_the_shared_background_check_result() {
        let checking = Arc::new(AtomicBool::new(true));
        let (finished, receiver) = tokio::sync::watch::channel(0);
        let waiter_checking = Arc::clone(&checking);
        let waiter = tokio::spawn(wait_for_check_completion(receiver, move || {
            waiter_checking.load(std::sync::atomic::Ordering::SeqCst)
        }));

        tokio::task::yield_now().await;
        checking.store(false, std::sync::atomic::Ordering::SeqCst);
        finished.send_replace(1);

        tokio::time::timeout(Duration::from_millis(100), waiter)
            .await
            .expect("the manual check should join the active background check")
            .expect("the waiting check should not panic");
    }

    fn asset(name: &str, size: u64, url: &str) -> GitHubReleaseAsset {
        let content_type = if name.ends_with(".sha256") {
            "text/plain"
        } else {
            "application/octet-stream"
        };
        GitHubReleaseAsset {
            name: name.into(),
            size,
            browser_download_url: url.into(),
            content_type: content_type.into(),
        }
    }

    #[test]
    fn launcher_authentication_status_test_child() {
        let Some(path) = std::env::var_os("FABLE_AUTH_STATUS_TEST_PATH") else {
            return;
        };
        if let Ok(status) = std::env::var("FABLE_AUTH_STATUS_TEST_VALUE") {
            std::fs::write(path, status).unwrap();
        }
        std::thread::sleep(Duration::from_secs(30));
    }

    fn spawn_authentication_status_child(
        directory: &Path,
        status: Option<&str>,
    ) -> (PathBuf, std::process::Child) {
        let status_path = directory.join("launcher-authenticated.status");
        let mut command = std::process::Command::new(std::env::current_exe().unwrap());
        command
            .args([
                "--exact",
                "github_updater::tests::launcher_authentication_status_test_child",
                "--nocapture",
            ])
            .env("FABLE_AUTH_STATUS_TEST_PATH", &status_path)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        if let Some(status) = status {
            command.env("FABLE_AUTH_STATUS_TEST_VALUE", status);
        }
        (status_path, command.spawn().unwrap())
    }

    #[test]
    fn coordinator_waits_until_helper_authenticates_launcher() {
        let directory =
            std::env::temp_dir().join(format!("fable-auth-status-ready-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&directory).unwrap();
        let (status_path, mut helper) =
            spawn_authentication_status_child(&directory, Some("ready"));
        assert!(wait_for_launcher_authentication(
            &mut helper,
            &status_path,
            Duration::from_secs(2)
        )
        .is_ok());
        helper.kill().unwrap();
        let _ = helper.wait();
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn coordinator_keeps_launcher_open_when_helper_authentication_fails() {
        let directory =
            std::env::temp_dir().join(format!("fable-auth-status-error-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&directory).unwrap();
        let (status_path, mut helper) =
            spawn_authentication_status_child(&directory, Some("error:wrong process image"));
        let error =
            wait_for_launcher_authentication(&mut helper, &status_path, Duration::from_secs(2))
                .unwrap_err();
        assert_eq!(error, "wrong process image");
        let _ = helper.wait();
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn coordinator_times_out_when_helper_never_authenticates_launcher() {
        let directory = std::env::temp_dir().join(format!(
            "fable-auth-status-timeout-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&directory).unwrap();
        let (status_path, mut helper) = spawn_authentication_status_child(&directory, None);
        let error =
            wait_for_launcher_authentication(&mut helper, &status_path, Duration::from_millis(100))
                .unwrap_err();
        assert!(error.contains("did not authenticate"));
        assert!(helper.try_wait().unwrap().is_some());
        std::fs::remove_dir_all(directory).unwrap();
    }

    async fn serve_http_body(
        body: Vec<u8>,
        declared_length: Option<usize>,
    ) -> (Url, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = [0u8; 1024];
            let _ = stream.read(&mut request).await.unwrap();
            let content_length = declared_length
                .map(|length| format!("Content-Length: {length}\r\n"))
                .unwrap_or_default();
            let headers = format!("HTTP/1.1 200 OK\r\n{content_length}Connection: close\r\n\r\n");
            stream.write_all(headers.as_bytes()).await.unwrap();
            stream.write_all(&body).await.unwrap();
            stream.shutdown().await.unwrap();
        });
        (
            Url::parse(&format!("http://{address}/installer")).unwrap(),
            server,
        )
    }

    fn beta_release() -> GitHubRelease {
        GitHubRelease {
            tag_name: "Beta".into(),
            name: "Fable Launcher 0.2.4 Beta".into(),
            draft: false,
            prerelease: true,
            assets: vec![
                asset(
                    "FableLauncher-0.2.4-Beta.exe",
                    2_000_000,
                    "https://github.com/FableLauncher/Installer/releases/download/Beta/FableLauncher-0.2.4-Beta.exe",
                ),
                asset(
                    "FableLauncher-0.2.4-Beta.exe.sha256",
                    68,
                    "https://github.com/FableLauncher/Installer/releases/download/Beta/FableLauncher-0.2.4-Beta.exe.sha256",
                ),
            ],
        }
    }

    #[test]
    fn channel_asset_names_are_strict_and_isolated() {
        assert_eq!(
            version_from_installer_filename("FableLauncher-0.2.4-Beta.exe", "beta").as_deref(),
            Some("0.2.4")
        );
        assert_eq!(
            version_from_installer_filename("FableLauncher-0.2.4.exe", "stable").as_deref(),
            Some("0.2.4")
        );
        assert_eq!(
            version_from_installer_filename("FableLauncher-0.2.4.exe", "beta"),
            None
        );
        assert_eq!(
            version_from_installer_filename("FableLauncher-0.2.4-Beta.exe", "stable"),
            None
        );
        assert_eq!(
            version_from_installer_filename("FableLauncher-0.2.4-rc.1-Beta.exe", "beta"),
            None
        );
        assert_eq!(
            version_from_installer_filename("FableLauncher-0.2.4-beta.1-Beta.exe", "beta")
                .as_deref(),
            Some("0.2.4-beta.1")
        );
    }

    #[test]
    fn semantic_version_ordering_handles_patch_major_equal_downgrade_and_invalid_values() {
        assert_eq!(
            compare_versions("0.2.4", "0.2.5").unwrap(),
            Ordering::Greater
        );
        assert_eq!(
            compare_versions("0.2.3", "0.2.4").unwrap(),
            Ordering::Greater
        );
        assert_eq!(
            compare_versions("0.2.3", "0.3.0").unwrap(),
            Ordering::Greater
        );
        assert_eq!(
            compare_versions("0.2.3", "1.0.0").unwrap(),
            Ordering::Greater
        );
        assert_eq!(compare_versions("0.2.3", "0.2.3").unwrap(), Ordering::Equal);
        assert_eq!(compare_versions("0.2.4", "0.2.3").unwrap(), Ordering::Less);
        assert!(compare_versions("0.2.x", "0.2.4").is_err());
        assert!(compare_versions("0.2.3", "0.2.4-preview").is_ok());
    }

    #[test]
    fn stale_feed_never_schedules_a_downgrade() {
        assert_eq!(
            classify_release_versions("0.3.3", "0.3.1").unwrap(),
            ReleaseVersionDecision::InstalledAhead
        );
        assert_eq!(
            classify_release_versions("0.3.3", "0.3.3").unwrap(),
            ReleaseVersionDecision::UpToDate
        );
        assert_eq!(
            classify_release_versions("0.3.1", "0.3.3").unwrap(),
            ReleaseVersionDecision::UpdateAvailable
        );
        assert_eq!(
            classify_release_versions("0.3.3-beta.1", "0.3.3").unwrap(),
            ReleaseVersionDecision::UpdateAvailable
        );
        assert!(classify_release_versions("0.3.3", "invalid").is_err());
    }

    #[test]
    fn existing_beta_release_targets_the_exact_025_asset() {
        assert_eq!(
            manifest_endpoint("beta").unwrap(),
            "https://api.github.com/repos/FableLauncher/Installer/releases/tags/Beta"
        );
        assert_eq!(
            version_from_installer_filename("FableLauncher-0.2.5-Beta.exe", "beta").as_deref(),
            Some("0.2.5")
        );
        assert_eq!(
            compare_versions("0.2.4", "0.2.5").unwrap(),
            Ordering::Greater
        );
    }

    #[test]
    fn checksum_parser_requires_one_valid_entry_and_expected_name() {
        let name = "FableLauncher-0.2.4-Beta.exe";
        assert_eq!(
            parse_checksum(format!("{}  {name}\n", "a".repeat(64)).as_bytes(), name).unwrap(),
            "a".repeat(64)
        );
        assert!(
            parse_checksum(format!("{}  other.exe\n", "a".repeat(64)).as_bytes(), name).is_err()
        );
        assert!(parse_checksum(
            format!("{}\n{}\n", "a".repeat(64), "b".repeat(64)).as_bytes(),
            name
        )
        .is_err());
        assert!(parse_checksum(b"malformed", name).is_err());
    }

    #[test]
    fn release_validation_rejects_wrong_channel_and_ambiguous_assets() {
        let release = beta_release();
        let installer = release.assets[0].clone();
        assert!(validate_release(release.clone(), "beta").is_ok());
        let mut duplicate = release.clone();
        duplicate.assets.push(installer);
        assert!(validate_release(duplicate, "beta").is_err());
        assert!(validate_release(release, "stable").is_err());
    }

    #[test]
    fn release_validation_rejects_missing_assets_draft_and_wrong_tag() {
        let mut missing_installer = beta_release();
        missing_installer.assets.remove(0);
        assert!(validate_release(missing_installer, "beta").is_err());

        let mut missing_checksum = beta_release();
        missing_checksum.assets.pop();
        assert!(validate_release(missing_checksum, "beta").is_err());

        let mut draft = beta_release();
        draft.draft = true;
        assert!(validate_release(draft, "beta").is_err());

        let mut wrong_tag = beta_release();
        wrong_tag.tag_name = "Release".into();
        assert!(validate_release(wrong_tag, "beta").is_err());

        let mut wrong_prerelease = beta_release();
        wrong_prerelease.prerelease = false;
        assert!(validate_release(wrong_prerelease, "beta").is_err());
    }

    #[test]
    fn release_validation_rejects_wrong_asset_type_and_unsafe_urls() {
        let mut wrong_type = beta_release();
        wrong_type.assets[0].content_type = "text/plain".into();
        assert!(validate_release(wrong_type, "beta").is_err());

        let mut wrong_checksum_type = beta_release();
        wrong_checksum_type.assets[1].content_type = "application/pdf".into();
        assert!(validate_release(wrong_checksum_type, "beta").is_err());

        let mut http_asset = beta_release();
        http_asset.assets[0].browser_download_url =
            "http://github.com/FableLauncher/Installer/releases/download/Beta/FableLauncher-0.2.4-Beta.exe".into();
        assert!(validate_release(http_asset, "beta").is_err());

        let mut wrong_path = beta_release();
        wrong_path.assets[0].browser_download_url =
            "https://github.com/elsewhere/FableLauncher-0.2.4-Beta.exe".into();
        assert!(validate_release(wrong_path, "beta").is_err());
    }

    #[test]
    fn stable_release_uses_unsuffixed_installer_name() {
        let release = GitHubRelease {
            tag_name: "Release".into(),
            name: "Fable Launcher 0.2.4".into(),
            draft: false,
            prerelease: false,
            assets: vec![
                asset(
                    "FableLauncher-0.2.4.exe",
                    2_000_000,
                    "https://github.com/FableLauncher/Installer/releases/download/Release/FableLauncher-0.2.4.exe",
                ),
                asset(
                    "FableLauncher-0.2.4.exe.sha256",
                    68,
                    "https://github.com/FableLauncher/Installer/releases/download/Release/FableLauncher-0.2.4.exe.sha256",
                ),
            ],
        };
        let selection = validate_release(release, "stable").unwrap();
        assert_eq!(selection.version, "0.2.4");
        assert_eq!(selection.installer.name, "FableLauncher-0.2.4.exe");
    }

    #[test]
    fn redirect_policy_allows_only_https_github_asset_hosts() {
        for allowed in [
            "https://github.com/release/file.exe",
            "https://release-assets.githubusercontent.com/file?token=redacted",
            "https://objects.githubusercontent.com/file?token=redacted",
        ] {
            assert!(safe_redirect(&Url::parse(allowed).unwrap(), 1));
        }
        for rejected in [
            "http://github.com/file.exe",
            "https://evil.example/file.exe",
            "https://github.com:444/file.exe",
        ] {
            assert!(!safe_redirect(&Url::parse(rejected).unwrap(), 1));
        }
        assert!(!safe_redirect(
            &Url::parse("https://github.com/file.exe").unwrap(),
            5
        ));
    }

    #[test]
    fn localappdata_staging_path_is_versioned_and_rejects_path_traversal() {
        let path = updates_staging_directory("0.2.4").unwrap();
        assert_eq!(
            path.file_name().and_then(|value| value.to_str()),
            Some("0.2.4")
        );
        assert!(path.to_string_lossy().contains("FableLauncher"));
        assert!(updates_staging_directory("../outside").is_err());
        assert!(updates_staging_directory("0.2.4\\outside").is_err());
    }

    #[test]
    fn updater_state_machine_rejects_skipped_or_backward_transitions() {
        assert!(allowed_transition("idle", "checking"));
        assert!(allowed_transition("checking", "updateAvailable"));
        assert!(allowed_transition("updateAvailable", "downloading"));
        assert!(allowed_transition("downloading", "verifying"));
        assert!(allowed_transition("verifying", "preparingInstall"));
        assert!(allowed_transition("preparingInstall", "installing"));
        assert!(allowed_transition("installing", "restarting"));
        assert!(!allowed_transition("checking", "installing"));
        assert!(!allowed_transition("verifying", "downloading"));
        assert!(!allowed_transition("restarting", "updateAvailable"));
        assert!(allowed_transition("failed", "checking"));
    }

    #[tokio::test]
    async fn streaming_installer_works_without_content_length_and_reports_actual_bytes() {
        let body = b"verified installer bytes".to_vec();
        let digest = hex::encode(Sha256::digest(&body));
        let (url, server) = serve_http_body(body.clone(), None).await;
        let response = reqwest::Client::new().get(url).send().await.unwrap();
        assert_eq!(response.content_length(), None);
        let directory =
            std::env::temp_dir().join(format!("fable-updater-stream-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        let path = directory.join("installer.exe.part");
        let mut last_progress = 0;
        let verified =
            stream_verified_installer(response, &path, body.len() as u64, &digest, None, |bytes| {
                last_progress = bytes
            })
            .await
            .unwrap();
        server.await.unwrap();
        assert_eq!(last_progress, body.len() as u64);
        assert_eq!(std::fs::read(&path).unwrap(), body);
        verified.disarm();
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[tokio::test]
    async fn streaming_installer_rejects_checksum_mismatch_and_removes_partial() {
        let body = b"untrusted installer bytes".to_vec();
        let (url, server) = serve_http_body(body.clone(), Some(body.len())).await;
        let response = reqwest::Client::new().get(url).send().await.unwrap();
        let directory =
            std::env::temp_dir().join(format!("fable-updater-hash-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        let path = directory.join("installer.exe.part");
        let result = stream_verified_installer(
            response,
            &path,
            body.len() as u64,
            &"0".repeat(64),
            None,
            |_| {},
        )
        .await;
        server.await.unwrap();
        assert!(result.is_err());
        assert!(!path.exists());
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[tokio::test]
    async fn streaming_installer_rejects_interrupted_body_and_removes_partial() {
        let body = b"short installer".to_vec();
        let (url, server) = serve_http_body(body.clone(), Some(body.len() + 8)).await;
        let response = reqwest::Client::new().get(url).send().await.unwrap();
        let directory =
            std::env::temp_dir().join(format!("fable-updater-partial-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        let path = directory.join("installer.exe.part");
        let result = stream_verified_installer(
            response,
            &path,
            (body.len() + 8) as u64,
            &"a".repeat(64),
            None,
            |_| {},
        )
        .await;
        server.await.unwrap();
        assert!(result.is_err());
        assert!(!path.exists());
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[tokio::test]
    async fn bounded_metadata_reader_rejects_oversized_body_without_content_length() {
        let (url, server) = serve_http_body(vec![b'x'; 32], None).await;
        let response = reqwest::Client::new().get(url).send().await.unwrap();
        assert!(read_bounded_response(response, 16, "test metadata")
            .await
            .is_err());
        server.await.unwrap();
    }
}
