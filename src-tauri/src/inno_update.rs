use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use serde_json_canonicalizer::to_vec as canonicalize_json;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime};
use tauri::{Emitter, Manager};
use tokio::io::AsyncWriteExt;
use tokio_util::sync::CancellationToken;
use url::Url;

use crate::inno_manifest::{ManifestError, TrustedKeySet};
use crate::inno_pipeline::{
    validate_inno_manifest_endpoint, validate_inno_package_url, RedirectPolicy,
    GITHUB_MANIFEST_HOSTS, GITHUB_PACKAGE_HOSTS,
};

pub use crate::inno_pipeline::{load_replay_state, ReplayState};

const PRODUCT_ID: &str = "com.fablelauncher.app";
const MAX_PACKAGE_SIZE: u64 = 512 * 1024 * 1024;
const PACKAGE_ENTRIES: [&str; 2] = ["fable-launcher.exe", "resources/icon.ico"];

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InnoUpdateManifest {
    pub schema_version: u32,
    pub product: String,
    pub channel: String,
    pub platform: String,
    pub architecture: String,
    pub version: String,
    pub issued_at: String,
    pub expires_at: String,
    pub release_sequence: u64,
    pub package: UpdatePackage,
    pub signature: UpdateSignature,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdatePackage {
    #[serde(default = "default_package_type")]
    pub package_type: String,
    pub filename: String,
    pub url: String,
    pub size: u64,
    pub sha256: String,
}

pub const LEGACY_ZIP_PACKAGE_TYPE: &str = "zip-archive";
pub const INNO_SETUP_PACKAGE_TYPE: &str = "inno-setup-exe";

fn default_package_type() -> String {
    LEGACY_ZIP_PACKAGE_TYPE.to_string()
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateSignature {
    pub algorithm: String,
    pub key_id: String,
    pub value: String,
}

#[derive(Debug, Clone, Copy)]
pub struct UpdateManifestPolicy<'a> {
    pub channel: &'a str,
    pub installed_version: &'a str,
    pub approved_hosts: &'a [&'a str],
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InnoTrustMode {
    Production,
    Test,
}

#[derive(Debug, Clone)]
pub struct ActiveInnoTrust {
    mode: InnoTrustMode,
    key_id: String,
    keys: TrustedKeySet,
}

pub fn active_inno_trust() -> Result<ActiveInnoTrust, String> {
    let mode = match option_env!("FABLE_INNO_TRUST_MODE").filter(|value| !value.trim().is_empty()) {
        Some("production") => InnoTrustMode::Production,
        Some("test") => InnoTrustMode::Test,
        Some(_) | None => return Err("Inno trust mode is missing or invalid.".to_string()),
    };
    let source = option_env!("FABLE_INNO_TRUST_SOURCE")
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| "Inno trust source is missing.".to_string())?;
    let expected_source = match mode {
        InnoTrustMode::Production => "production",
        InnoTrustMode::Test => "test",
    };
    if source != expected_source {
        return Err("Inno trust mode and trust source disagree.".to_string());
    }
    let encoded_key = option_env!("FABLE_INNO_TRUSTED_PUBLIC_KEY")
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| "Inno trusted public key is not configured.".to_string())?;
    let key_id = option_env!("FABLE_INNO_TRUSTED_KEY_ID")
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| "Inno trusted key ID is not configured.".to_string())?;
    let bytes: [u8; 32] = BASE64
        .decode(encoded_key.trim())
        .map_err(|_| "Configured Inno manifest public key is not valid Base64.".to_string())?
        .try_into()
        .map_err(|_| "Configured Inno manifest public key must contain 32 bytes.".to_string())?;
    let key = VerifyingKey::from_bytes(&bytes)
        .map_err(|_| "Configured Inno manifest public key is invalid.".to_string())?;
    let revoked = parse_key_ids(option_env!("FABLE_INNO_REVOKED_KEY_IDS").unwrap_or_default());
    let test_key_ids = parse_key_ids(option_env!("FABLE_INNO_TEST_KEY_IDS").unwrap_or_default());
    let production_key_ids =
        parse_key_ids(option_env!("FABLE_INNO_PRODUCTION_KEY_IDS").unwrap_or_default());
    let test_only = if mode == InnoTrustMode::Production {
        test_key_ids.clone()
    } else {
        BTreeSet::new()
    };
    if mode == InnoTrustMode::Production
        && !encoded_key.is_empty()
        && !production_key_ids.contains(key_id)
    {
        return Err(
            "The production Inno trust key ID is not in the production allowlist.".to_string(),
        );
    }
    if mode == InnoTrustMode::Test && !test_key_ids.contains(key_id) {
        return Err("The test Inno trust key ID is not in the test allowlist.".to_string());
    }
    if revoked.contains(key_id) || test_only.contains(key_id) {
        return Err("The configured active Inno trust key is revoked or test-only.".to_string());
    }
    Ok(ActiveInnoTrust {
        mode,
        key_id: key_id.to_string(),
        keys: TrustedKeySet::from_active(BTreeMap::from([(key_id.to_string(), key)]))
            .with_revoked(revoked)
            .with_test_only(test_only),
    })
}

fn parse_key_ids(value: &str) -> BTreeSet<String> {
    value
        .split(',')
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
        .collect()
}

impl ActiveInnoTrust {
    pub fn mode(&self) -> InnoTrustMode {
        self.mode
    }

    pub fn key_id(&self) -> &str {
        &self.key_id
    }

    pub fn accepts_public_key(&self, key: &VerifyingKey) -> bool {
        self.keys
            .get(&self.key_id)
            .is_ok_and(|trusted| trusted == key)
    }

    fn key(&self, key_id: &str) -> Result<&VerifyingKey, UpdateManifestError> {
        self.keys.get(key_id).map_err(|error| match error {
            ManifestError::RevokedKey(_) => UpdateManifestError::RevokedKey,
            ManifestError::TestOnlyKey(_) => UpdateManifestError::TestOnlyKey,
            ManifestError::UnknownKey(_) => UpdateManifestError::UnknownKey,
            _ => UpdateManifestError::UnknownKey,
        })
    }

    #[cfg(test)]
    fn from_material(
        mode: InnoTrustMode,
        key_id: &str,
        key: Option<VerifyingKey>,
        revoked: &[&str],
        test_only: &[&str],
    ) -> Result<Self, String> {
        if key_id.trim().is_empty() {
            return Err("trust key ID is missing".to_string());
        }
        let key = key.ok_or_else(|| "trust public key is missing".to_string())?;
        let keys = TrustedKeySet::from_active(BTreeMap::from([(key_id.to_string(), key)]))
            .with_revoked(revoked.iter().map(|value| (*value).to_string()))
            .with_test_only(test_only.iter().map(|value| (*value).to_string()));
        Ok(Self {
            mode,
            key_id: key_id.to_string(),
            keys,
        })
    }
}

#[derive(Debug)]
pub enum UpdateManifestError {
    InvalidJson(String),
    InvalidField(&'static str),
    WrongValue(&'static str),
    InvalidVersion,
    VersionNotNewer,
    InvalidTimestamp(&'static str),
    InvalidFilename,
    InvalidUrl,
    UnapprovedHost,
    InvalidSize,
    InvalidDigest,
    InvalidPackageContents,
    UnsupportedAlgorithm,
    InvalidSignature,
    InvalidSignatureEncoding,
    UnknownKey,
    RevokedKey,
    TestOnlyKey,
    CanonicalizationFailed,
}

impl std::fmt::Display for UpdateManifestError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{self:?}")
    }
}

impl std::error::Error for UpdateManifestError {}

pub fn package_entries_are_replaceable(entries: &[String]) -> bool {
    let mut sorted = entries.to_vec();
    sorted.sort();
    sorted == PACKAGE_ENTRIES
}

pub fn package_sha256(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

pub fn package_metadata_matches(bytes: &[u8], package: &UpdatePackage) -> bool {
    package.size == bytes.len() as u64 && package.sha256 == package_sha256(bytes)
}

pub fn canonical_manifest_payload(
    manifest: &InnoUpdateManifest,
) -> Result<Vec<u8>, UpdateManifestError> {
    let mut value =
        serde_json::to_value(manifest).map_err(|_| UpdateManifestError::CanonicalizationFailed)?;
    let object = value
        .as_object_mut()
        .ok_or(UpdateManifestError::CanonicalizationFailed)?;
    object.remove("signature");
    canonicalize_json(&value).map_err(|_| UpdateManifestError::CanonicalizationFailed)
}

pub fn validate_update_manifest(
    manifest: &InnoUpdateManifest,
    policy: UpdateManifestPolicy<'_>,
) -> Result<(), UpdateManifestError> {
    let candidate = semver::Version::parse(&manifest.version)
        .map_err(|_| UpdateManifestError::InvalidVersion)?;
    let installed = semver::Version::parse(policy.installed_version)
        .map_err(|_| UpdateManifestError::InvalidVersion)?;
    if candidate <= installed {
        return Err(UpdateManifestError::VersionNotNewer);
    }
    validate_update_manifest_fields(manifest, policy)
}

fn validate_update_manifest_fields(
    manifest: &InnoUpdateManifest,
    policy: UpdateManifestPolicy<'_>,
) -> Result<(), UpdateManifestError> {
    if !matches!(manifest.schema_version, 1 | 2) {
        return Err(UpdateManifestError::WrongValue("schemaVersion"));
    }
    if manifest.product != PRODUCT_ID {
        return Err(UpdateManifestError::WrongValue("product"));
    }
    if manifest.channel != policy.channel {
        return Err(UpdateManifestError::WrongValue("channel"));
    }
    if manifest.platform != "windows" || manifest.architecture != "x86_64" {
        return Err(UpdateManifestError::WrongValue("target"));
    }
    semver::Version::parse(&manifest.version).map_err(|_| UpdateManifestError::InvalidVersion)?;
    if manifest.release_sequence == 0 {
        return Err(UpdateManifestError::InvalidField("releaseSequence"));
    }
    for (field, value) in [
        ("issuedAt", &manifest.issued_at),
        ("expiresAt", &manifest.expires_at),
    ] {
        time::OffsetDateTime::parse(value, &time::format_description::well_known::Rfc3339)
            .map_err(|_| UpdateManifestError::InvalidTimestamp(field))?;
    }
    let expected_filename = match manifest.package.package_type.as_str() {
        LEGACY_ZIP_PACKAGE_TYPE if manifest.schema_version == 1 => {
            format!("FableLauncher-{}-windows-x86_64.zip", manifest.version)
        }
        INNO_SETUP_PACKAGE_TYPE if manifest.schema_version == 2 => {
            format!(
                "FableLauncher-{}-windows-x86_64-inno-setup.exe",
                manifest.version
            )
        }
        _ => return Err(UpdateManifestError::WrongValue("packageType")),
    };
    if manifest.package.filename != expected_filename
        || manifest.package.filename.contains(['\\', '/', ':'])
    {
        return Err(UpdateManifestError::InvalidFilename);
    }
    if manifest.package.size == 0 || manifest.package.size > MAX_PACKAGE_SIZE {
        return Err(UpdateManifestError::InvalidSize);
    }
    if manifest.package.sha256.len() != 64
        || !manifest
            .package
            .sha256
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    {
        return Err(UpdateManifestError::InvalidDigest);
    }
    let url = Url::parse(&manifest.package.url).map_err(|_| UpdateManifestError::InvalidUrl)?;
    if url.scheme() != "https"
        || url.username() != ""
        || url.password().is_some()
        || url.path().ends_with('/')
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(UpdateManifestError::InvalidUrl);
    }
    if !policy
        .approved_hosts
        .iter()
        .any(|host| Some(*host) == url.host_str())
    {
        return Err(UpdateManifestError::UnapprovedHost);
    }
    validate_inno_package_url(
        &manifest.channel,
        &manifest.version,
        &manifest.package.filename,
        &manifest.package.url,
    )
    .map_err(|_| UpdateManifestError::InvalidUrl)?;
    if manifest.signature.algorithm != "ed25519"
        || manifest.signature.key_id.trim().is_empty()
        || manifest.signature.value.trim().is_empty()
    {
        return Err(UpdateManifestError::InvalidField("signature"));
    }
    Ok(())
}

pub fn verify_update_manifest(
    bytes: &[u8],
    policy: UpdateManifestPolicy<'_>,
    trusted_keys: &ActiveInnoTrust,
) -> Result<InnoUpdateManifest, UpdateManifestError> {
    verify_update_manifest_inner(bytes, policy, trusted_keys, true)
}

#[cfg(any(test, fable_inno_read_only_check))]
fn verify_update_manifest_without_version_check(
    bytes: &[u8],
    policy: UpdateManifestPolicy<'_>,
    trusted_keys: &ActiveInnoTrust,
) -> Result<InnoUpdateManifest, UpdateManifestError> {
    verify_update_manifest_inner(bytes, policy, trusted_keys, false)
}

fn verify_update_manifest_inner(
    bytes: &[u8],
    policy: UpdateManifestPolicy<'_>,
    trusted_keys: &ActiveInnoTrust,
    enforce_version: bool,
) -> Result<InnoUpdateManifest, UpdateManifestError> {
    let value: Value = serde_json::from_slice(bytes)
        .map_err(|error| UpdateManifestError::InvalidJson(error.to_string()))?;
    let object = value
        .as_object()
        .ok_or(UpdateManifestError::InvalidField("manifest"))?;
    let signature_value = object
        .get("signature")
        .and_then(Value::as_object)
        .ok_or(UpdateManifestError::InvalidField("signature"))?;
    let key_id = signature_value
        .get("keyId")
        .and_then(Value::as_str)
        .ok_or(UpdateManifestError::InvalidField("signature.keyId"))?;
    let signature_text = signature_value
        .get("value")
        .and_then(Value::as_str)
        .ok_or(UpdateManifestError::InvalidField("signature.value"))?;
    let key = trusted_keys.key(key_id)?;
    let signature_bytes = BASE64
        .decode(signature_text)
        .map_err(|_| UpdateManifestError::InvalidSignatureEncoding)?;
    let signature = Signature::from_slice(&signature_bytes)
        .map_err(|_| UpdateManifestError::InvalidSignatureEncoding)?;
    let mut signed_object = object.clone();
    signed_object.remove("signature");
    let signed_bytes = canonicalize_json(&Value::Object(signed_object))
        .map_err(|_| UpdateManifestError::CanonicalizationFailed)?;
    key.verify(&signed_bytes, &signature)
        .map_err(|_| UpdateManifestError::InvalidSignature)?;
    let manifest: InnoUpdateManifest = serde_json::from_value(value)
        .map_err(|error| UpdateManifestError::InvalidJson(error.to_string()))?;
    if enforce_version {
        validate_update_manifest(&manifest, policy)?;
    } else {
        validate_update_manifest_fields(&manifest, policy)?;
    }
    Ok(manifest)
}

pub fn validate_package_paths(paths: &[impl AsRef<Path>]) -> bool {
    let entries = paths
        .iter()
        .filter_map(|path| path.as_ref().to_str())
        .map(|path| path.replace('\\', "/"))
        .collect::<Vec<_>>();
    package_entries_are_replaceable(&entries)
}

pub fn validate_package_bytes(bytes: &[u8]) -> Result<(), UpdateManifestError> {
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes))
        .map_err(|_| UpdateManifestError::InvalidPackageContents)?;
    let mut entries = Vec::new();
    for index in 0..archive.len() {
        let entry = archive
            .by_index(index)
            .map_err(|_| UpdateManifestError::InvalidPackageContents)?;
        if entry.is_dir() {
            return Err(UpdateManifestError::InvalidPackageContents);
        }
        entries.push(entry.name().replace('\\', "/"));
    }
    if package_entries_are_replaceable(&entries) {
        Ok(())
    } else {
        Err(UpdateManifestError::InvalidPackageContents)
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InnoUpdateStatus {
    pub status: String,
    pub version: Option<String>,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub staged_path: Option<String>,
    pub message: Option<String>,
}

#[cfg(any(test, fable_inno_read_only_check))]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InnoReadOnlyManifestCheckResult {
    pub status: String,
    pub version: Option<String>,
    pub release_sequence: Option<u64>,
    pub key_id: Option<String>,
    pub package_url: Option<String>,
    pub package_size: Option<u64>,
    pub package_sha256: Option<String>,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InnoInstallationHandoff {
    pub accepted: bool,
    pub message: String,
}

impl Default for InnoUpdateStatus {
    fn default() -> Self {
        Self {
            status: "disabled".to_string(),
            version: None,
            downloaded_bytes: 0,
            total_bytes: None,
            staged_path: None,
            message: None,
        }
    }
}

struct InnoUpdateRuntime {
    status: InnoUpdateStatus,
    manifest: Option<InnoUpdateManifest>,
    cancellation: Option<CancellationToken>,
    checking: bool,
}

struct TemporaryPackage(PathBuf);

impl Drop for TemporaryPackage {
    fn drop(&mut self) {
        if !self.0.as_os_str().is_empty() {
            let _ = std::fs::remove_file(&self.0);
        }
    }
}

static RUNTIME: OnceLock<Mutex<InnoUpdateRuntime>> = OnceLock::new();

fn runtime() -> &'static Mutex<InnoUpdateRuntime> {
    RUNTIME.get_or_init(|| {
        Mutex::new(InnoUpdateRuntime {
            status: InnoUpdateStatus::default(),
            manifest: None,
            cancellation: None,
            checking: false,
        })
    })
}

struct CheckGuard {
    completed: bool,
}

impl Drop for CheckGuard {
    fn drop(&mut self) {
        if let Ok(mut state) = runtime().lock() {
            state.checking = false;
            if !self.completed {
                state.status = InnoUpdateStatus {
                    status: "error".to_string(),
                    message: Some("Unable to check for Inno updates.".to_string()),
                    ..InnoUpdateStatus::default()
                };
            }
        }
    }
}

fn configuration() -> Result<(&'static str, ActiveInnoTrust, &'static str), String> {
    let endpoint = option_env!("FABLE_INNO_MANIFEST_URL")
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| {
            "Inno updater is disabled: no trusted manifest endpoint is configured.".to_string()
        })?;
    let channel = option_env!("FABLE_INNO_CHANNEL")
        .filter(|value| !value.trim().is_empty())
        .unwrap_or(env!("FABLE_UPDATE_CHANNEL"));
    let trust =
        active_inno_trust().map_err(|error| format!("Inno updater is disabled: {error}"))?;
    Ok((endpoint, trust, channel))
}

fn replay_state_path(app: &tauri::AppHandle, channel: &str) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?
        .join("inno-update")
        .join(format!("{channel}-replay.json")))
}

fn staged_manifest_path(package_path: &Path) -> PathBuf {
    package_path.with_extension("json")
}

fn runtime_status() -> InnoUpdateStatus {
    runtime()
        .lock()
        .map(|state| state.status.clone())
        .unwrap_or_else(|_| InnoUpdateStatus {
            status: "error".to_string(),
            message: Some("Inno updater state is unavailable.".to_string()),
            ..InnoUpdateStatus::default()
        })
}

async fn restore_staged_update(app: &tauri::AppHandle) -> Option<InnoUpdateStatus> {
    let root = app
        .path()
        .app_data_dir()
        .ok()?
        .join("inno-update")
        .join("staged");
    let mut entries = tokio::fs::read_dir(&root).await.ok()?;
    while let Ok(Some(entry)) = entries.next_entry().await {
        let package_path = entry.path();
        if package_path.extension().and_then(|value| value.to_str()) != Some("zip") {
            continue;
        }
        let manifest_path = staged_manifest_path(&package_path);
        let Some(manifest_bytes) = tokio::fs::read(&manifest_path).await.ok() else {
            continue;
        };
        let Ok((endpoint, trust, channel)) = configuration() else {
            continue;
        };
        let Ok(policy) = manifest_policy(endpoint, channel) else {
            continue;
        };
        let Ok(manifest) = verify_update_manifest(&manifest_bytes, policy, &trust) else {
            continue;
        };
        if validate_update_manifest_freshness(&manifest).is_err() {
            continue;
        }
        if manifest.signature.key_id != trust.key_id() {
            continue;
        }
        let Some(package_bytes) = tokio::fs::read(&package_path).await.ok() else {
            continue;
        };
        if !package_metadata_matches(&package_bytes, &manifest.package)
            || validate_package_bytes(&package_bytes).is_err()
        {
            continue;
        }
        let Ok(replay_path) = replay_state_path(app, &manifest.channel) else {
            continue;
        };
        let Ok(replay) = crate::inno_pipeline::load_replay_state(&replay_path) else {
            continue;
        };
        let mut candidate = replay.clone();
        if candidate
            .accept_candidate(
                &manifest.product,
                &manifest.channel,
                manifest.release_sequence,
                &manifest.version,
                &manifest.package.sha256,
                env!("CARGO_PKG_VERSION"),
            )
            .is_err()
        {
            continue;
        }
        let status = InnoUpdateStatus {
            status: "staged".to_string(),
            version: Some(manifest.version.clone()),
            downloaded_bytes: manifest.package.size,
            total_bytes: Some(manifest.package.size),
            staged_path: Some(package_path.to_string_lossy().to_string()),
            message: None,
        };
        if let Ok(mut state) = runtime().lock() {
            state.manifest = Some(manifest);
            state.status = status.clone();
        }
        return Some(status);
    }
    None
}

fn update_status(app: &tauri::AppHandle, status: InnoUpdateStatus) {
    if let Ok(mut state) = runtime().lock() {
        state.status = status.clone();
    }
    let _ = app.emit("inno-update-status", status);
}

fn manifest_policy<'a>(
    manifest_endpoint: &'a str,
    channel: &'a str,
) -> Result<UpdateManifestPolicy<'a>, String> {
    validate_inno_manifest_endpoint(channel, manifest_endpoint).map_err(|_| {
        "Configured Inno manifest endpoint is not the exact channel endpoint.".to_string()
    })?;
    Ok(UpdateManifestPolicy {
        channel,
        installed_version: env!("CARGO_PKG_VERSION"),
        approved_hosts: &GITHUB_MANIFEST_HOSTS,
    })
}

fn restricted_client(timeout: Duration, policy: RedirectPolicy) -> Result<reqwest::Client, String> {
    let redirect = reqwest::redirect::Policy::custom(move |attempt| {
        let redirect_count = attempt.previous().len();
        match policy.validate_redirect(attempt.url(), redirect_count) {
            Ok(()) => attempt.follow(),
            Err(_) => attempt.stop(),
        }
    });
    reqwest::Client::builder()
        .redirect(redirect)
        .connect_timeout(Duration::from_secs(15))
        .timeout(timeout)
        .user_agent(concat!("Fable Launcher/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|error| error.to_string())
}

async fn fetch_manifest_bytes(endpoint: &str) -> Result<Vec<u8>, String> {
    let endpoint_url =
        Url::parse(endpoint).map_err(|_| "Invalid manifest endpoint.".to_string())?;
    manifest_redirect_policy()
        .validate_initial(&endpoint_url)
        .map_err(|_| "The manifest endpoint failed URL policy validation.".to_string())?;
    let response = restricted_client(Duration::from_secs(30), manifest_redirect_policy())?
        .get(endpoint)
        .send()
        .await
        .map_err(|_| "Unable to retrieve the Inno update manifest.".to_string())?
        .error_for_status()
        .map_err(|_| "The Inno update manifest request failed.".to_string())?;
    if response
        .content_length()
        .is_some_and(|size| size > 1024 * 1024)
    {
        return Err("The Inno update manifest is too large.".to_string());
    }
    response
        .bytes()
        .await
        .map(|bytes| bytes.to_vec())
        .map_err(|_| "Unable to read the Inno update manifest.".to_string())
}

fn manifest_redirect_policy() -> RedirectPolicy {
    RedirectPolicy {
        approved_hosts: GITHUB_PACKAGE_HOSTS
            .iter()
            .map(|host| (*host).to_string())
            .collect(),
        max_redirects: 5,
        allow_query: true,
    }
}

fn package_redirect_policy() -> RedirectPolicy {
    RedirectPolicy {
        approved_hosts: GITHUB_PACKAGE_HOSTS
            .iter()
            .map(|host| (*host).to_string())
            .collect(),
        max_redirects: 5,
        allow_query: true,
    }
}

pub fn validate_update_manifest_freshness(manifest: &InnoUpdateManifest) -> Result<(), String> {
    let issued = time::OffsetDateTime::parse(
        &manifest.issued_at,
        &time::format_description::well_known::Rfc3339,
    )
    .map_err(|_| "Inno manifest issuedAt is invalid.".to_string())?;
    let expires = time::OffsetDateTime::parse(
        &manifest.expires_at,
        &time::format_description::well_known::Rfc3339,
    )
    .map_err(|_| "Inno manifest expiresAt is invalid.".to_string())?;
    let now = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map_err(|_| "System clock is before Unix epoch.".to_string())?;
    let now = time::OffsetDateTime::from_unix_timestamp(now.as_secs() as i64)
        .map_err(|_| "System clock is invalid.".to_string())?;
    let skew = time::Duration::seconds(60);
    if issued > now + skew {
        return Err("Inno manifest is not valid yet.".to_string());
    }
    if expires <= now - skew {
        return Err("Inno manifest has expired.".to_string());
    }
    if expires <= issued || expires - issued > time::Duration::days(7) {
        return Err("Inno manifest validity window is invalid.".to_string());
    }
    Ok(())
}

#[tauri::command]
pub async fn get_inno_update_status(app: tauri::AppHandle) -> InnoUpdateStatus {
    if let Some(status) = restore_staged_update(&app).await {
        return status;
    }
    runtime_status()
}

#[tauri::command]
pub async fn check_inno_update(app: tauri::AppHandle) -> Result<InnoUpdateStatus, String> {
    let mut _check_guard = {
        let mut state = runtime()
            .lock()
            .map_err(|_| "Inno updater state is unavailable.".to_string())?;
        if state.checking {
            return Err("An Inno update check is already running.".to_string());
        }
        state.checking = true;
        state.status = InnoUpdateStatus {
            status: "checking".to_string(),
            message: Some("Checking for Inno updates...".to_string()),
            ..InnoUpdateStatus::default()
        };
        CheckGuard { completed: false }
    };
    let (endpoint, trust, channel) = configuration()?;
    let policy = manifest_policy(endpoint, channel)?;
    let bytes = fetch_manifest_bytes(endpoint).await?;
    let manifest = match verify_update_manifest(&bytes, policy, &trust) {
        Ok(manifest) => manifest,
        Err(UpdateManifestError::VersionNotNewer) => {
            let status = InnoUpdateStatus {
                status: "current".to_string(),
                message: Some("Fable Launcher is up to date.".to_string()),
                ..InnoUpdateStatus::default()
            };
            if let Ok(mut state) = runtime().lock() {
                state.manifest = None;
                state.status = status.clone();
            }
            _check_guard.completed = true;
            return Ok(status);
        }
        Err(error) => return Err(format!("Inno manifest rejected: {error}")),
    };
    validate_update_manifest_freshness(&manifest)?;
    if manifest.signature.key_id != trust.key_id() {
        return Err(
            "The Inno manifest key ID does not match the configured trust key.".to_string(),
        );
    }
    let replay_path = replay_state_path(&app, channel)?;
    let state = crate::inno_pipeline::load_replay_state(&replay_path).map_err(|_| {
        "Inno replay state is unavailable; update checking is disabled.".to_string()
    })?;
    let mut candidate = state.clone();
    candidate
        .accept_candidate(
            &manifest.product,
            &manifest.channel,
            manifest.release_sequence,
            &manifest.version,
            &manifest.package.sha256,
            env!("CARGO_PKG_VERSION"),
        )
        .map_err(|error| format!("Inno replay protection rejected the update: {error:?}"))?;
    let status = InnoUpdateStatus {
        status: "available".to_string(),
        version: Some(manifest.version.clone()),
        downloaded_bytes: 0,
        total_bytes: Some(manifest.package.size),
        staged_path: None,
        message: None,
    };
    if let Ok(mut state) = runtime().lock() {
        state.manifest = Some(manifest);
        state.status = status.clone();
    }
    _check_guard.completed = true;
    Ok(status)
}

#[cfg(any(test, fable_inno_read_only_check))]
fn read_only_result(
    status: &str,
    manifest: Option<&InnoUpdateManifest>,
    message: Option<String>,
) -> InnoReadOnlyManifestCheckResult {
    InnoReadOnlyManifestCheckResult {
        status: status.to_string(),
        version: manifest.map(|value| value.version.clone()),
        release_sequence: manifest.map(|value| value.release_sequence),
        key_id: manifest.map(|value| value.signature.key_id.clone()),
        package_url: manifest.map(|value| value.package.url.clone()),
        package_size: manifest.map(|value| value.package.size),
        package_sha256: manifest.map(|value| value.package.sha256.clone()),
        message,
    }
}

#[cfg(any(test, fable_inno_read_only_check))]
fn read_only_manifest_error_status(error: &UpdateManifestError) -> &'static str {
    match error {
        UpdateManifestError::UnknownKey
        | UpdateManifestError::RevokedKey
        | UpdateManifestError::TestOnlyKey => "untrusted_key",
        _ => "invalid_manifest",
    }
}

#[cfg(any(test, fable_inno_read_only_check))]
fn read_only_network_error(message: String) -> InnoReadOnlyManifestCheckResult {
    read_only_result("network_error", None, Some(message))
}

#[cfg(any(test, fable_inno_read_only_check))]
fn evaluate_read_only_manifest(
    bytes: &[u8],
    policy: UpdateManifestPolicy<'_>,
    trust: &ActiveInnoTrust,
) -> InnoReadOnlyManifestCheckResult {
    let manifest = match verify_update_manifest_without_version_check(bytes, policy, trust) {
        Ok(manifest) => manifest,
        Err(error) => {
            return read_only_result(
                read_only_manifest_error_status(&error),
                None,
                Some(error.to_string()),
            )
        }
    };
    if let Err(error) = validate_update_manifest_freshness(&manifest) {
        let status = if error.contains("expired") {
            "expired"
        } else {
            "invalid_manifest"
        };
        return read_only_result(status, Some(&manifest), Some(error));
    }
    let installed = match semver::Version::parse(policy.installed_version) {
        Ok(version) => version,
        Err(_) => {
            return read_only_result(
                "configuration_error",
                Some(&manifest),
                Some("Installed launcher version is invalid.".to_string()),
            )
        }
    };
    let candidate = match semver::Version::parse(&manifest.version) {
        Ok(version) => version,
        Err(_) => {
            return read_only_result(
                "invalid_manifest",
                Some(&manifest),
                Some("Manifest version is invalid.".to_string()),
            )
        }
    };
    if candidate <= installed {
        read_only_result(
            "current",
            Some(&manifest),
            Some("Fable Launcher is up to date.".to_string()),
        )
    } else {
        read_only_result("available", Some(&manifest), None)
    }
}

#[cfg(any(test, fable_inno_read_only_check))]
fn evaluate_read_only_fetch_result(
    fetched: Result<Vec<u8>, String>,
    policy: UpdateManifestPolicy<'_>,
    trust: &ActiveInnoTrust,
) -> InnoReadOnlyManifestCheckResult {
    match fetched {
        Ok(bytes) => evaluate_read_only_manifest(&bytes, policy, trust),
        Err(error) => read_only_network_error(error),
    }
}

#[cfg(fable_inno_read_only_check)]
#[tauri::command]
pub async fn check_inno_manifest_read_only() -> InnoReadOnlyManifestCheckResult {
    let (endpoint, trust, channel) = match configuration() {
        Ok(configuration) => configuration,
        Err(error) => return read_only_result("configuration_error", None, Some(error)),
    };
    let policy = match manifest_policy(endpoint, channel) {
        Ok(policy) => policy,
        Err(error) => return read_only_result("configuration_error", None, Some(error)),
    };
    evaluate_read_only_fetch_result(fetch_manifest_bytes(endpoint).await, policy, &trust)
}

#[tauri::command]
pub async fn download_inno_update(app: tauri::AppHandle) -> Result<InnoUpdateStatus, String> {
    let (manifest, token) = {
        let mut state = runtime()
            .lock()
            .map_err(|_| "Inno updater state is unavailable.".to_string())?;
        if state.cancellation.is_some() {
            return Err("An Inno update download is already running.".to_string());
        }
        let manifest = state
            .manifest
            .clone()
            .ok_or_else(|| "Check for an Inno update before downloading.".to_string())?;
        let token = CancellationToken::new();
        state.cancellation = Some(token.clone());
        (manifest, token)
    };
    let result = download_inno_package(&app, &manifest, token.clone()).await;
    if let Ok(mut state) = runtime().lock() {
        state.cancellation = None;
    }
    result
}

async fn download_inno_package(
    app: &tauri::AppHandle,
    manifest: &InnoUpdateManifest,
    cancellation: CancellationToken,
) -> Result<InnoUpdateStatus, String> {
    let root = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?
        .join("inno-update")
        .join("staged");
    tokio::fs::create_dir_all(&root)
        .await
        .map_err(|_| "Unable to create the Inno staging directory.".to_string())?;
    let target = root.join(&manifest.package.filename);
    let temporary = target.with_extension(format!("{}.part", uuid::Uuid::new_v4()));
    let mut temporary_guard = TemporaryPackage(temporary.clone());
    validate_inno_package_url(
        &manifest.channel,
        &manifest.version,
        &manifest.package.filename,
        &manifest.package.url,
    )
    .map_err(|_| "The Inno package URL failed channel or URL policy validation.".to_string())?;
    let package_url = Url::parse(&manifest.package.url)
        .map_err(|_| "The Inno package URL is invalid.".to_string())?;
    package_redirect_policy()
        .validate_initial(&package_url)
        .map_err(|_| "The Inno package URL failed redirect policy validation.".to_string())?;
    let client = restricted_client(Duration::from_secs(120), package_redirect_policy())?;
    let response = client
        .get(&manifest.package.url)
        .send()
        .await
        .map_err(|_| "Unable to download the Inno update package.".to_string())?
        .error_for_status()
        .map_err(|_| "The Inno update package request failed.".to_string())?;
    if response
        .content_length()
        .is_some_and(|size| size > MAX_PACKAGE_SIZE)
    {
        return Err("The Inno update package is too large.".to_string());
    }
    let mut stream = response.bytes_stream();
    let mut file = tokio::fs::File::create(&temporary)
        .await
        .map_err(|_| "Unable to create the temporary Inno update file.".to_string())?;
    let mut bytes = Vec::new();
    while let Some(chunk) = tokio::select! {
        _ = cancellation.cancelled() => None,
        next = stream.next() => next,
    } {
        let chunk = chunk.map_err(|_| "Unable to read the Inno update package.".to_string())?;
        if bytes.len() as u64 + chunk.len() as u64 > manifest.package.size
            || bytes.len() as u64 + chunk.len() as u64 > MAX_PACKAGE_SIZE
        {
            return Err(
                "The downloaded Inno update package exceeds its declared size.".to_string(),
            );
        }
        file.write_all(&chunk)
            .await
            .map_err(|_| "Unable to write the staged Inno update package.".to_string())?;
        bytes.extend_from_slice(&chunk);
        update_status(
            app,
            InnoUpdateStatus {
                status: "downloading".to_string(),
                version: Some(manifest.version.clone()),
                downloaded_bytes: bytes.len() as u64,
                total_bytes: Some(manifest.package.size),
                staged_path: None,
                message: None,
            },
        );
    }
    if cancellation.is_cancelled() {
        return Err("Inno update download cancelled.".to_string());
    }
    file.sync_all()
        .await
        .map_err(|_| "Unable to flush the staged Inno update package.".to_string())?;
    if !package_metadata_matches(&bytes, &manifest.package) {
        return Err("The downloaded Inno update failed size or SHA-256 verification.".to_string());
    }
    validate_package_bytes(&bytes)
        .map_err(|_| "The downloaded Inno update contains unsafe package contents.".to_string())?;
    crate::system::atomic_replace(&temporary, &target)
        .map_err(|_| "Unable to promote the verified Inno update package.".to_string())?;
    temporary_guard.0 = PathBuf::new();
    tokio::fs::write(
        staged_manifest_path(&target),
        serde_json::to_vec(manifest)
            .map_err(|_| "Unable to persist the verified Inno update manifest.".to_string())?,
    )
    .await
    .map_err(|_| {
        let _ = std::fs::remove_file(&target);
        "Unable to persist the verified Inno update manifest.".to_string()
    })?;
    let replay_path = replay_state_path(app, &manifest.channel)?;
    if crate::inno_pipeline::accept_and_save_replay_candidate(
        &replay_path,
        &manifest.product,
        &manifest.channel,
        manifest.release_sequence,
        &manifest.version,
        &manifest.package.sha256,
        env!("CARGO_PKG_VERSION"),
    )
    .is_err()
    {
        let _ = tokio::fs::remove_file(&target).await;
        let _ = tokio::fs::remove_file(staged_manifest_path(&target)).await;
        return Err("Unable to persist Inno replay state.".to_string());
    }
    update_status(
        app,
        InnoUpdateStatus {
            status: "staged".to_string(),
            version: Some(manifest.version.clone()),
            downloaded_bytes: bytes.len() as u64,
            total_bytes: Some(manifest.package.size),
            staged_path: Some(target.to_string_lossy().to_string()),
            message: None,
        },
    );
    Ok(runtime_status())
}

#[tauri::command]
pub fn cancel_inno_update() -> bool {
    runtime()
        .lock()
        .ok()
        .and_then(|state| state.cancellation.clone())
        .map(|token| {
            token.cancel();
            true
        })
        .unwrap_or(false)
}

#[tauri::command]
pub async fn request_inno_update_installation(
    app: tauri::AppHandle,
) -> Result<InnoInstallationHandoff, String> {
    let status = get_inno_update_status(app.clone()).await;
    if status.status != "staged" || status.staged_path.is_none() {
        return Err("No verified staged Inno update is available.".to_string());
    }
    let executable = std::env::current_exe()
        .map_err(|_| "Unable to locate the running launcher.".to_string())?;
    let local_app_data = std::env::var_os("LOCALAPPDATA")
        .ok_or_else(|| "LOCALAPPDATA is unavailable.".to_string())?;
    let manual_root = std::path::PathBuf::from(local_app_data).join("Fable Launcher Manual");
    let executable_directory = executable
        .parent()
        .ok_or_else(|| "Launcher installation path is invalid.".to_string())?;
    if std::fs::canonicalize(executable_directory).unwrap_or_default()
        != std::fs::canonicalize(&manual_root).unwrap_or_default()
    {
        return Err("Inno updates are restricted to the manual installation.".to_string());
    }
    let helper = executable
        .parent()
        .ok_or_else(|| "Launcher installation path is invalid.".to_string())?
        .join("fable-launcher-updater.exe");
    if !helper.is_file() {
        return Err("The Inno updater helper is not installed.".to_string());
    }
    let package = std::path::PathBuf::from(status.staged_path.unwrap());
    let manifest = package.with_extension("json");
    let transaction_id = uuid::Uuid::new_v4().to_string();
    std::process::Command::new(helper)
        .arg(format!("--pid={}", std::process::id()))
        .arg(format!("--package={}", package.display()))
        .arg(format!("--manifest={}", manifest.display()))
        .arg(format!("--transaction={transaction_id}"))
        .spawn()
        .map_err(|_| "Unable to start the Inno updater helper.".to_string())?;
    app.exit(0);
    Ok(InnoInstallationHandoff {
        accepted: true,
        message: "The Inno updater helper accepted the installation request.".to_string(),
    })
}

pub fn confirm_startup_transaction() {
    let Some(argument) = std::env::args().find_map(|value| {
        value
            .strip_prefix("--fable-inno-transaction=")
            .map(str::to_owned)
    }) else {
        return;
    };
    if argument.len() != 36
        || !argument
            .chars()
            .all(|character| character.is_ascii_hexdigit() || character == '-')
    {
        return;
    }
    let Ok(executable) = std::env::current_exe() else {
        return;
    };
    let Some(target) = executable.parent() else {
        return;
    };
    let journal = target.join(".fable-inno-update").join("transaction.json");
    let Ok(bytes) = std::fs::read(&journal) else {
        return;
    };
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
        return;
    };
    if value
        .get("transaction_id")
        .and_then(serde_json::Value::as_str)
        != Some(&argument)
        || value.get("state").and_then(serde_json::Value::as_str) != Some("launching")
        || value
            .get("target_directory")
            .and_then(serde_json::Value::as_str)
            != target.to_str()
    {
        return;
    }
    let marker = journal
        .parent()
        .expect("journal has a parent")
        .join("startup-confirmed");
    let temporary = marker.with_extension(format!("tmp-{argument}"));
    if std::fs::write(&temporary, argument.as_bytes()).is_ok() {
        let _ = std::fs::rename(temporary, marker);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};
    use serde_json::json;

    fn manifest() -> InnoUpdateManifest {
        serde_json::from_value(json!({
            "schemaVersion": 1,
            "product": PRODUCT_ID,
            "channel": "beta",
            "platform": "windows",
            "architecture": "x86_64",
            "version": "0.1.11",
            "issuedAt": "2026-10-29T10:00:00Z",
            "expiresAt": "2026-10-30T10:00:00Z",
            "releaseSequence": 2,
            "package": {
                "filename": "FableLauncher-0.1.11-windows-x86_64.zip",
                "url": "https://github.com/FableLauncher/Installer/releases/download/Beta/FableLauncher-0.1.11-windows-x86_64.zip",
                "size": 1234,
                "sha256": "a".repeat(64)
            },
            "signature": {
                "algorithm": "ed25519",
                "keyId": "test-key",
                "value": "placeholder"
            }
        }))
        .unwrap()
    }

    fn policy() -> UpdateManifestPolicy<'static> {
        UpdateManifestPolicy {
            channel: "beta",
            installed_version: "0.1.10",
            approved_hosts: &["github.com"],
        }
    }

    #[test]
    fn package_contents_exclude_installer_updater_and_user_data() {
        assert!(package_entries_are_replaceable(&[
            "resources/icon.ico".into(),
            "fable-launcher.exe".into(),
        ]));
        assert!(!package_entries_are_replaceable(&[
            "fable-launcher.exe".into(),
            "fable-launcher-updater.exe".into(),
        ]));
        assert!(!package_entries_are_replaceable(&[
            "fable-launcher.exe".into(),
            "accounts.json".into(),
        ]));
        assert!(!package_entries_are_replaceable(&[
            "fable-launcher.exe".into(),
            "fable-launcher.exe".into(),
            "resources/icon.ico".into(),
        ]));
    }

    #[test]
    fn package_validation_rejects_duplicate_and_unexpected_zip_entries() {
        let mut archive = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        let options = zip::write::SimpleFileOptions::default();
        archive.start_file("fable-launcher.exe", options).unwrap();
        std::io::Write::write_all(&mut archive, b"one").unwrap();
        assert!(archive.start_file("fable-launcher.exe", options).is_err());
        drop(archive);

        let mut archive = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        archive.start_file("unexpected.txt", options).unwrap();
        std::io::Write::write_all(&mut archive, b"unexpected").unwrap();
        let unexpected = archive.finish().unwrap().into_inner();
        assert!(validate_package_bytes(&unexpected).is_err());
    }

    #[test]
    fn freshness_validation_rejects_expired_and_invalid_timestamps() {
        let mut value = manifest();
        value.issued_at = "1970-01-01T00:00:00Z".into();
        value.expires_at = "1970-01-02T00:00:00Z".into();
        assert!(validate_update_manifest_freshness(&value).is_err());
        value.issued_at = "not-a-timestamp".into();
        assert!(validate_update_manifest_freshness(&value).is_err());
    }

    #[test]
    fn manifest_requires_consistent_artifact_metadata() {
        let value = manifest();
        validate_update_manifest(&value, policy()).unwrap();
        let package = UpdatePackage {
            package_type: LEGACY_ZIP_PACKAGE_TYPE.into(),
            filename: value.package.filename.clone(),
            url: value.package.url.clone(),
            size: 7,
            sha256: package_sha256(b"fixture"),
        };
        assert!(package_metadata_matches(b"fixture", &package));
        assert!(!package_metadata_matches(b"tampered", &package));
    }

    #[test]
    fn manifest_rejects_missing_or_invalid_fields() {
        let mut value = manifest();
        value.package.filename = "installer.exe".into();
        assert!(matches!(
            validate_update_manifest(&value, policy()),
            Err(UpdateManifestError::InvalidFilename)
        ));
        let mut value = manifest();
        value.package.sha256 = "A".repeat(64);
        assert!(matches!(
            validate_update_manifest(&value, policy()),
            Err(UpdateManifestError::InvalidDigest)
        ));
        let mut value = manifest();
        value.package.url = "http://github.com/FableLauncher/Installer/releases/download/Beta/FableLauncher-0.1.11-windows-x86_64.zip".into();
        assert!(matches!(
            validate_update_manifest(&value, policy()),
            Err(UpdateManifestError::InvalidUrl)
        ));
    }

    #[test]
    fn schema_two_accepts_only_the_explicit_inno_installer_package() {
        let mut value = manifest();
        value.schema_version = 2;
        value.package.package_type = INNO_SETUP_PACKAGE_TYPE.into();
        value.package.filename = "FableLauncher-0.1.11-windows-x86_64-inno-setup.exe".into();
        value.package.url = "https://github.com/FableLauncher/Installer/releases/download/Beta/FableLauncher-0.1.11-windows-x86_64-inno-setup.exe".into();
        validate_update_manifest(&value, policy()).unwrap();

        value.package.package_type = LEGACY_ZIP_PACKAGE_TYPE.into();
        assert!(matches!(
            validate_update_manifest(&value, policy()),
            Err(UpdateManifestError::WrongValue("packageType"))
        ));
    }

    #[test]
    fn manifest_requires_a_newer_supported_release() {
        let mut value = manifest();
        value.version = "0.1.10".into();
        value.package.filename = "FableLauncher-0.1.10-windows-x86_64.zip".into();
        assert!(matches!(
            validate_update_manifest(&value, policy()),
            Err(UpdateManifestError::VersionNotNewer)
        ));

        let mut value = manifest();
        value.platform = "linux".into();
        assert!(matches!(
            validate_update_manifest(&value, policy()),
            Err(UpdateManifestError::WrongValue("target"))
        ));
    }

    fn read_only_policy(installed_version: &'static str) -> UpdateManifestPolicy<'static> {
        UpdateManifestPolicy {
            channel: "beta",
            installed_version,
            approved_hosts: &["github.com"],
        }
    }

    fn read_only_manifest() -> InnoUpdateManifest {
        let mut value = manifest();
        value.issued_at = "2026-10-30T00:00:00Z".into();
        value.expires_at = "2026-11-05T00:00:00Z".into();
        value
    }

    fn read_only_trust(
        key: &SigningKey,
        mode: InnoTrustMode,
        test_only: &[&str],
    ) -> ActiveInnoTrust {
        ActiveInnoTrust::from_material(mode, "test-key", Some(key.verifying_key()), &[], test_only)
            .unwrap()
    }

    #[test]
    fn read_only_check_reports_available_without_staging() {
        let key = SigningKey::from_bytes(&[7u8; 32]);
        let result = evaluate_read_only_manifest(
            &signed_manifest_value(&read_only_manifest(), "test-key", &key),
            read_only_policy("0.1.10"),
            &read_only_trust(&key, InnoTrustMode::Test, &[]),
        );
        assert_eq!(result.status, "available");
        assert_eq!(result.version.as_deref(), Some("0.1.11"));
        assert!(result.package_url.is_some());
        assert!(result.message.is_none());
    }

    #[test]
    fn read_only_check_reports_current_for_same_version() {
        let key = SigningKey::from_bytes(&[7u8; 32]);
        let mut value = read_only_manifest();
        value.version = "0.1.10".into();
        value.package.filename = "FableLauncher-0.1.10-windows-x86_64.zip".into();
        value.package.url = "https://github.com/FableLauncher/Installer/releases/download/Beta/FableLauncher-0.1.10-windows-x86_64.zip".into();
        let result = evaluate_read_only_manifest(
            &signed_manifest_value(&value, "test-key", &key),
            read_only_policy("0.1.10"),
            &read_only_trust(&key, InnoTrustMode::Test, &[]),
        );
        assert_eq!(result.status, "current");
        assert_eq!(
            result.message.as_deref(),
            Some("Fable Launcher is up to date.")
        );
    }

    #[test]
    fn read_only_check_rejects_signature_channel_url_and_metadata_errors() {
        let key = SigningKey::from_bytes(&[7u8; 32]);
        let trust = read_only_trust(&key, InnoTrustMode::Test, &[]);
        let policy = read_only_policy("0.1.10");

        let mut tampered: Value = serde_json::from_slice(&signed_manifest_value(
            &read_only_manifest(),
            "test-key",
            &key,
        ))
        .unwrap();
        tampered["package"]["size"] = json!(999);
        let result =
            evaluate_read_only_manifest(&serde_json::to_vec(&tampered).unwrap(), policy, &trust);
        assert_eq!(result.status, "invalid_manifest");

        let mut wrong_channel = read_only_manifest();
        wrong_channel.channel = "stable".into();
        wrong_channel.package.url = wrong_channel.package.url.replace("/Beta/", "/Release/");
        let result = evaluate_read_only_manifest(
            &signed_manifest_value(&wrong_channel, "test-key", &key),
            policy,
            &trust,
        );
        assert_eq!(result.status, "invalid_manifest");

        let mut wrong_url = read_only_manifest();
        wrong_url.package.url = "https://updates.example.test/update.zip".into();
        let result = evaluate_read_only_manifest(
            &signed_manifest_value(&wrong_url, "test-key", &key),
            policy,
            &trust,
        );
        assert_eq!(result.status, "invalid_manifest");

        let mut invalid_metadata = read_only_manifest();
        invalid_metadata.package.sha256 = "A".repeat(64);
        let result = evaluate_read_only_manifest(
            &signed_manifest_value(&invalid_metadata, "test-key", &key),
            policy,
            &trust,
        );
        assert_eq!(result.status, "invalid_manifest");
    }

    #[test]
    fn read_only_check_rejects_expired_and_untrusted_manifests() {
        let key = SigningKey::from_bytes(&[7u8; 32]);
        let policy = read_only_policy("0.1.10");
        let mut expired = read_only_manifest();
        expired.issued_at = "2020-01-01T00:00:00Z".into();
        expired.expires_at = "2020-01-02T00:00:00Z".into();
        let result = evaluate_read_only_manifest(
            &signed_manifest_value(&expired, "test-key", &key),
            policy,
            &read_only_trust(&key, InnoTrustMode::Test, &[]),
        );
        assert_eq!(result.status, "expired");

        let result = evaluate_read_only_manifest(
            &signed_manifest_value(&read_only_manifest(), "test-key", &key),
            policy,
            &read_only_trust(&key, InnoTrustMode::Production, &["test-key"]),
        );
        assert_eq!(result.status, "untrusted_key");
    }

    #[test]
    fn read_only_check_reports_network_errors_without_side_effects() {
        let key = SigningKey::from_bytes(&[7u8; 32]);
        let trust = read_only_trust(&key, InnoTrustMode::Test, &[]);
        let policy = read_only_policy("0.1.10");
        let mock_response = signed_manifest_value(&read_only_manifest(), "test-key", &key);
        let available = evaluate_read_only_fetch_result(Ok(mock_response), policy, &trust);
        assert_eq!(available.status, "available");

        let result =
            evaluate_read_only_fetch_result(Err("mock connection refused".into()), policy, &trust);
        assert_eq!(result.status, "network_error");
        assert!(result.version.is_none());
        assert!(result.release_sequence.is_none());
        assert!(result.package_url.is_none());
    }

    #[test]
    fn signature_tampering_is_rejected() {
        let key = SigningKey::from_bytes(&[9u8; 32]);
        let mut value = serde_json::to_value(manifest()).unwrap();
        value["signature"]["keyId"] = json!("test-key");
        let mut signed = value.as_object().unwrap().clone();
        signed.remove("signature");
        let signature = key.sign(&canonicalize_json(&Value::Object(signed)).unwrap());
        value["signature"]["value"] = json!(BASE64.encode(signature.to_bytes()));
        let bytes = serde_json::to_vec(&value).unwrap();
        let trusted = ActiveInnoTrust::from_material(
            InnoTrustMode::Test,
            "test-key",
            Some(key.verifying_key()),
            &[],
            &[],
        )
        .unwrap();
        assert!(verify_update_manifest(&bytes, policy(), &trusted).is_ok());
        value["package"]["size"] = json!(1235);
        let tampered = serde_json::to_vec(&value).unwrap();
        assert!(matches!(
            verify_update_manifest(&tampered, policy(), &trusted),
            Err(UpdateManifestError::InvalidSignature)
        ));
    }

    fn signed_manifest(key_id: &str, key: &SigningKey) -> Vec<u8> {
        signed_manifest_value(&manifest(), key_id, key)
    }

    fn signed_manifest_value(
        manifest: &InnoUpdateManifest,
        key_id: &str,
        key: &SigningKey,
    ) -> Vec<u8> {
        let mut value = serde_json::to_value(manifest).unwrap();
        value["signature"]["keyId"] = json!(key_id);
        let mut signed = value.as_object().unwrap().clone();
        signed.remove("signature");
        let signature = key.sign(&canonicalize_json(&Value::Object(signed)).unwrap());
        value["signature"]["value"] = json!(BASE64.encode(signature.to_bytes()));
        serde_json::to_vec(&value).unwrap()
    }

    #[test]
    fn test_build_accepts_only_its_explicit_test_key() {
        let test_key = SigningKey::from_bytes(&[7u8; 32]);
        let trust = ActiveInnoTrust::from_material(
            InnoTrustMode::Test,
            "test-key",
            Some(test_key.verifying_key()),
            &[],
            &[],
        )
        .unwrap();
        assert!(
            verify_update_manifest(&signed_manifest("test-key", &test_key), policy(), &trust)
                .is_ok()
        );
    }

    #[test]
    fn production_build_rejects_test_only_key() {
        let test_key = SigningKey::from_bytes(&[7u8; 32]);
        let production_key = SigningKey::from_bytes(&[8u8; 32]);
        let trust = ActiveInnoTrust::from_material(
            InnoTrustMode::Production,
            "production-key",
            Some(production_key.verifying_key()),
            &[],
            &["test-key"],
        )
        .unwrap();
        assert!(matches!(
            verify_update_manifest(&signed_manifest("test-key", &test_key), policy(), &trust),
            Err(UpdateManifestError::TestOnlyKey)
        ));
    }

    #[test]
    fn production_key_remains_accepted_and_unknown_keys_are_rejected() {
        let production_key = SigningKey::from_bytes(&[8u8; 32]);
        let trust = ActiveInnoTrust::from_material(
            InnoTrustMode::Production,
            "production-key",
            Some(production_key.verifying_key()),
            &[],
            &["test-key"],
        )
        .unwrap();
        assert!(verify_update_manifest(
            &signed_manifest("production-key", &production_key),
            policy(),
            &trust
        )
        .is_ok());
        let unknown_key = SigningKey::from_bytes(&[9u8; 32]);
        assert!(matches!(
            verify_update_manifest(
                &signed_manifest("unknown-key", &unknown_key),
                policy(),
                &trust
            ),
            Err(UpdateManifestError::UnknownKey)
        ));
    }

    #[test]
    fn revoked_keys_and_missing_configuration_fail_closed() {
        let production_key = SigningKey::from_bytes(&[8u8; 32]);
        let trust = ActiveInnoTrust::from_material(
            InnoTrustMode::Production,
            "production-key",
            Some(production_key.verifying_key()),
            &["production-key"],
            &[],
        );
        assert!(trust.is_ok());
        let trust = trust.unwrap();
        assert!(matches!(
            verify_update_manifest(
                &signed_manifest("production-key", &production_key),
                policy(),
                &trust
            ),
            Err(UpdateManifestError::RevokedKey)
        ));
        assert!(ActiveInnoTrust::from_material(
            InnoTrustMode::Production,
            "production-key",
            None,
            &[],
            &[],
        )
        .is_err());
    }
}
