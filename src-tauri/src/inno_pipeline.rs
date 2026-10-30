use crate::inno_manifest::InnoManifest;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};
use url::Url;

const MAX_STAGED_ARTIFACT_SIZE: u64 = 512 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FreshnessPolicy {
    pub max_lifetime: Duration,
    pub permitted_clock_skew: Duration,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FreshnessError {
    MissingIssuedAt,
    MissingExpiresAt,
    InvalidIssuedAt,
    InvalidExpiresAt,
    Expired,
    NotYetValid,
    LifetimeExceeded,
    ClockBeforeEpoch,
}

pub fn validate_freshness(
    manifest: &InnoManifest,
    now: SystemTime,
    policy: FreshnessPolicy,
) -> Result<(), FreshnessError> {
    let issued_at = manifest
        .issued_at
        .as_deref()
        .ok_or(FreshnessError::MissingIssuedAt)
        .and_then(|value| parse_timestamp(value, FreshnessError::InvalidIssuedAt))?;
    let expires_at = manifest
        .expires_at
        .as_deref()
        .ok_or(FreshnessError::MissingExpiresAt)
        .and_then(|value| parse_timestamp(value, FreshnessError::InvalidExpiresAt))?;
    let now = OffsetDateTime::from_unix_timestamp(
        now.duration_since(UNIX_EPOCH)
            .map_err(|_| FreshnessError::ClockBeforeEpoch)?
            .as_secs() as i64,
    )
    .map_err(|_| FreshnessError::ClockBeforeEpoch)?;
    let skew = time::Duration::new(
        policy.permitted_clock_skew.as_secs() as i64,
        policy.permitted_clock_skew.subsec_nanos() as i32,
    );
    if issued_at > now + skew {
        return Err(FreshnessError::NotYetValid);
    }
    if expires_at <= now - skew {
        return Err(FreshnessError::Expired);
    }
    if expires_at <= issued_at {
        return Err(FreshnessError::InvalidExpiresAt);
    }
    let lifetime = expires_at - issued_at;
    if lifetime
        > time::Duration::new(
            policy.max_lifetime.as_secs() as i64,
            policy.max_lifetime.subsec_nanos() as i32,
        )
    {
        return Err(FreshnessError::LifetimeExceeded);
    }
    Ok(())
}

fn parse_timestamp(
    value: &str,
    invalid_error: FreshnessError,
) -> Result<OffsetDateTime, FreshnessError> {
    OffsetDateTime::parse(value, &Rfc3339).map_err(|_| invalid_error)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ReplayState {
    pub product: String,
    pub channel: String,
    pub highest_sequence: u64,
    pub highest_version: String,
    pub artifact_sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReplayError {
    MissingSequence,
    ProductMismatch,
    ChannelMismatch,
    SequenceRegression,
    VersionRegression,
    InvalidVersion,
    Persistence(String),
}

static TEMP_FILE_COUNTER: AtomicU64 = AtomicU64::new(0);

impl ReplayState {
    pub fn accept_candidate(
        &mut self,
        product: &str,
        channel: &str,
        sequence: u64,
        version: &str,
        artifact_sha256: &str,
        installed_version: &str,
    ) -> Result<(), ReplayError> {
        if product != self.product {
            return Err(ReplayError::ProductMismatch);
        }
        if channel != self.channel {
            return Err(ReplayError::ChannelMismatch);
        }
        if sequence == 0 {
            return Err(ReplayError::MissingSequence);
        }
        let candidate = semver::Version::parse(version).map_err(|_| ReplayError::InvalidVersion)?;
        let installed =
            semver::Version::parse(installed_version).map_err(|_| ReplayError::InvalidVersion)?;
        let highest = semver::Version::parse(&self.highest_version)
            .map_err(|_| ReplayError::InvalidVersion)?;
        if sequence <= self.highest_sequence {
            return Err(ReplayError::SequenceRegression);
        }
        if candidate <= installed || candidate <= highest {
            return Err(ReplayError::VersionRegression);
        }
        self.highest_sequence = sequence;
        self.highest_version = version.to_string();
        self.artifact_sha256 = artifact_sha256.to_string();
        Ok(())
    }

    pub fn accept(
        &mut self,
        manifest: &InnoManifest,
        installed_version: &str,
    ) -> Result<(), ReplayError> {
        self.accept_candidate(
            &manifest.product,
            &manifest.channel,
            manifest
                .release_sequence
                .ok_or(ReplayError::MissingSequence)?,
            &manifest.version,
            &manifest.installer.sha256,
            installed_version,
        )
    }
}

pub fn load_replay_state(path: &Path) -> Result<ReplayState, ReplayError> {
    with_replay_state_lock(path, || load_replay_state_unlocked(path))
}

fn load_replay_state_unlocked(path: &Path) -> Result<ReplayState, ReplayError> {
    let bytes = fs::read(path).map_err(|error| ReplayError::Persistence(error.to_string()))?;
    serde_json::from_slice(&bytes).map_err(|error| ReplayError::Persistence(error.to_string()))
}

pub fn save_replay_state(path: &Path, state: &ReplayState) -> Result<(), ReplayError> {
    let bytes =
        serde_json::to_vec(state).map_err(|error| ReplayError::Persistence(error.to_string()))?;
    with_replay_state_lock(path, || save_replay_state_unlocked(path, &bytes))
}

pub fn accept_and_save_replay_state(
    path: &Path,
    manifest: &InnoManifest,
    installed_version: &str,
) -> Result<ReplayState, ReplayError> {
    with_replay_state_lock(path, || {
        let mut state = load_replay_state_unlocked(path)?;
        state.accept(manifest, installed_version)?;
        let bytes = serde_json::to_vec(&state)
            .map_err(|error| ReplayError::Persistence(error.to_string()))?;
        save_replay_state_unlocked(path, &bytes)?;
        Ok(state)
    })
}

pub fn accept_and_save_replay_candidate(
    path: &Path,
    product: &str,
    channel: &str,
    sequence: u64,
    version: &str,
    artifact_sha256: &str,
    installed_version: &str,
) -> Result<ReplayState, ReplayError> {
    with_replay_state_lock(path, || {
        let mut state = load_replay_state_unlocked(path)?;
        state.accept_candidate(
            product,
            channel,
            sequence,
            version,
            artifact_sha256,
            installed_version,
        )?;
        let bytes = serde_json::to_vec(&state)
            .map_err(|error| ReplayError::Persistence(error.to_string()))?;
        save_replay_state_unlocked(path, &bytes)?;
        Ok(state)
    })
}

pub fn recover_replay_state(path: &Path) -> Result<ReplayState, ReplayError> {
    with_replay_state_lock(path, || {
        let state = load_replay_state_unlocked(path)?;
        remove_orphaned_temp_files(path)?;
        Ok(state)
    })
}

fn replay_lock_path(path: &Path) -> Result<PathBuf, ReplayError> {
    let parent = path
        .parent()
        .ok_or_else(|| ReplayError::Persistence("state path has no parent".to_string()))?;
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| ReplayError::Persistence("state path has no file name".to_string()))?;
    Ok(parent.join(format!(".{file_name}.lock")))
}

fn with_replay_state_lock<T>(
    path: &Path,
    operation: impl FnOnce() -> Result<T, ReplayError>,
) -> Result<T, ReplayError> {
    let lock_path = replay_lock_path(path)?;
    if let Some(parent) = lock_path.parent() {
        fs::create_dir_all(parent).map_err(|error| ReplayError::Persistence(error.to_string()))?;
    }
    let lock_file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(lock_path)
        .map_err(|error| ReplayError::Persistence(error.to_string()))?;
    lock_file
        .lock()
        .map_err(|error| ReplayError::Persistence(error.to_string()))?;
    let result = operation();
    let unlock_result = lock_file
        .unlock()
        .map_err(|error| ReplayError::Persistence(error.to_string()));
    match (result, unlock_result) {
        (Err(error), _) => Err(error),
        (Ok(_), Err(error)) => Err(error),
        (Ok(value), Ok(())) => Ok(value),
    }
}

fn save_replay_state_unlocked(path: &Path, bytes: &[u8]) -> Result<(), ReplayError> {
    let parent = path
        .parent()
        .ok_or_else(|| ReplayError::Persistence("state path has no parent".to_string()))?;
    fs::create_dir_all(parent).map_err(|error| ReplayError::Persistence(error.to_string()))?;
    let temporary_path = parent.join(format!(
        ".{}.{}.{}.tmp",
        path.file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("state"),
        std::process::id(),
        TEMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    let mut file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&temporary_path)
        .map_err(|error| ReplayError::Persistence(error.to_string()))?;
    file.write_all(bytes)
        .and_then(|_| file.sync_all())
        .map_err(|error| ReplayError::Persistence(error.to_string()))?;
    drop(file);
    replace_state_file(&temporary_path, path).map_err(|error| {
        let _ = fs::remove_file(&temporary_path);
        ReplayError::Persistence(error.to_string())
    })
}

fn remove_orphaned_temp_files(path: &Path) -> Result<(), ReplayError> {
    let parent = path
        .parent()
        .ok_or_else(|| ReplayError::Persistence("state path has no parent".to_string()))?;
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| ReplayError::Persistence("state path has no file name".to_string()))?;
    let prefix = format!(".{file_name}.");
    let entries =
        fs::read_dir(parent).map_err(|error| ReplayError::Persistence(error.to_string()))?;
    for entry in entries {
        let entry = entry.map_err(|error| ReplayError::Persistence(error.to_string()))?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with(&prefix) && name.ends_with(".tmp") {
            fs::remove_file(entry.path())
                .map_err(|error| ReplayError::Persistence(error.to_string()))?;
        }
    }
    Ok(())
}

#[cfg(not(windows))]
fn replace_state_file(temporary_path: &Path, path: &Path) -> std::io::Result<()> {
    fs::rename(temporary_path, path)
}

#[cfg(windows)]
fn replace_state_file(temporary_path: &Path, path: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::null;
    use windows_sys::Win32::Storage::FileSystem::ReplaceFileW;

    if !path.exists() {
        return fs::rename(temporary_path, path);
    }
    let destination: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    let replacement: Vec<u16> = temporary_path
        .as_os_str()
        .encode_wide()
        .chain([0])
        .collect();
    let result = unsafe {
        ReplaceFileW(
            destination.as_ptr(),
            replacement.as_ptr(),
            null(),
            0,
            null(),
            null(),
        )
    };
    if result == 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RedirectError {
    InvalidUrl,
    UnsupportedScheme,
    CredentialsForbidden,
    UnexpectedPort,
    UnapprovedHost,
    IpLiteralForbidden,
    RedirectLimitExceeded,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RedirectPolicy {
    pub approved_hosts: BTreeSet<String>,
    pub max_redirects: usize,
    pub allow_query: bool,
}

impl RedirectPolicy {
    pub fn validate_initial(&self, url: &Url) -> Result<(), RedirectError> {
        self.validate_url(url)
    }

    pub fn validate_redirect(&self, url: &Url, redirect_count: usize) -> Result<(), RedirectError> {
        if redirect_count >= self.max_redirects {
            return Err(RedirectError::RedirectLimitExceeded);
        }
        self.validate_url(url)
    }

    fn validate_url(&self, url: &Url) -> Result<(), RedirectError> {
        if url.scheme() != "https" {
            return Err(RedirectError::UnsupportedScheme);
        }
        if !url.username().is_empty() || url.password().is_some() {
            return Err(RedirectError::CredentialsForbidden);
        }
        if url.port().is_some_and(|port| port != 443) {
            return Err(RedirectError::UnexpectedPort);
        }
        let host = url
            .host_str()
            .ok_or(RedirectError::InvalidUrl)?
            .to_ascii_lowercase();
        if url
            .host()
            .is_some_and(|host| matches!(host, url::Host::Ipv4(_) | url::Host::Ipv6(_)))
        {
            return Err(RedirectError::IpLiteralForbidden);
        }
        if !self.approved_hosts.contains(&host) {
            return Err(RedirectError::UnapprovedHost);
        }
        if url.path() == "/"
            || (!self.allow_query && url.query().is_some())
            || url.fragment().is_some()
        {
            return Err(RedirectError::InvalidUrl);
        }
        Ok(())
    }
}

pub const BETA_INNO_MANIFEST_ENDPOINT: &str =
    "https://github.com/FableLauncher/Installer/releases/download/Beta/FableLauncher-Inno-update.json";
pub const STABLE_INNO_MANIFEST_ENDPOINT: &str =
    "https://github.com/FableLauncher/Installer/releases/download/Release/FableLauncher-Inno-update.json";
pub const GITHUB_MANIFEST_HOSTS: [&str; 1] = ["github.com"];
pub const GITHUB_PACKAGE_HOSTS: [&str; 3] = [
    "github.com",
    "release-assets.githubusercontent.com",
    "objects.githubusercontent.com",
];

pub fn expected_inno_manifest_endpoint(channel: &str) -> Option<&'static str> {
    match channel {
        "beta" => Some(BETA_INNO_MANIFEST_ENDPOINT),
        "stable" => Some(STABLE_INNO_MANIFEST_ENDPOINT),
        _ => None,
    }
}

pub fn validate_inno_manifest_endpoint(channel: &str, endpoint: &str) -> Result<(), RedirectError> {
    let expected = expected_inno_manifest_endpoint(channel).ok_or(RedirectError::UnapprovedHost)?;
    if endpoint != expected {
        return Err(RedirectError::UnapprovedHost);
    }
    let url = Url::parse(endpoint).map_err(|_| RedirectError::InvalidUrl)?;
    let policy = RedirectPolicy {
        approved_hosts: GITHUB_MANIFEST_HOSTS
            .iter()
            .map(|host| (*host).to_string())
            .collect(),
        max_redirects: 5,
        allow_query: false,
    };
    policy.validate_initial(&url)
}

pub fn validate_inno_package_url(
    channel: &str,
    version: &str,
    filename: &str,
    package_url: &str,
) -> Result<(), RedirectError> {
    let tag = match channel {
        "beta" => "Beta",
        "stable" => "Release",
        _ => return Err(RedirectError::UnapprovedHost),
    };
    let expected_filename = if filename.ends_with("-inno-setup.exe") {
        format!("FableLauncher-{version}-windows-x86_64-inno-setup.exe")
    } else {
        format!("FableLauncher-{version}-windows-x86_64.zip")
    };
    if filename != expected_filename {
        return Err(RedirectError::InvalidUrl);
    }
    let expected_path = format!("/FableLauncher/Installer/releases/download/{tag}/{filename}");
    let url = Url::parse(package_url).map_err(|_| RedirectError::InvalidUrl)?;
    let policy = RedirectPolicy {
        approved_hosts: GITHUB_PACKAGE_HOSTS
            .iter()
            .map(|host| (*host).to_string())
            .collect(),
        max_redirects: 5,
        allow_query: false,
    };
    policy.validate_initial(&url)?;
    if url.host_str() != Some("github.com") || url.path() != expected_path {
        return Err(RedirectError::UnapprovedHost);
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct VerifiedArtifactRecord {
    pub product: String,
    pub version: String,
    pub sha256: String,
    pub size: u64,
    pub staged_path: PathBuf,
    pub policy_version: String,
    pub verified_at_unix_seconds: u64,
    pub publisher_policy_id: String,
    pub handoff_eligible: bool,
}

pub fn verify_staged_artifact(
    manifest: &InnoManifest,
    staged_path: &Path,
    policy_version: &str,
    publisher_policy_id: &str,
) -> Result<VerifiedArtifactRecord, String> {
    if !staged_path.is_file()
        || fs::symlink_metadata(staged_path)
            .map(|metadata| metadata.file_type().is_symlink())
            .unwrap_or(true)
    {
        return Err("staged artifact is unavailable".to_string());
    }
    if publisher_policy_id.is_empty() || policy_version.is_empty() {
        return Err("artifact verification policy is not configured".to_string());
    }
    let bytes = fs::read(staged_path).map_err(|error| error.to_string())?;
    let size = bytes.len() as u64;
    if size != manifest.installer.size || size > MAX_STAGED_ARTIFACT_SIZE {
        return Err("staged artifact size does not match authenticated metadata".to_string());
    }
    let digest = hex::encode(Sha256::digest(&bytes));
    if digest != manifest.installer.sha256 {
        return Err("staged artifact digest does not match authenticated metadata".to_string());
    }
    let verified_at_unix_seconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| error.to_string())?
        .as_secs();
    Ok(VerifiedArtifactRecord {
        product: manifest.product.clone(),
        version: manifest.version.clone(),
        sha256: digest,
        size,
        staged_path: staged_path.to_path_buf(),
        policy_version: policy_version.to_string(),
        verified_at_unix_seconds,
        publisher_policy_id: publisher_policy_id.to_string(),
        handoff_eligible: false,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum PipelineState {
    Idle,
    ManifestAuthenticated,
    ReleaseAccepted,
    Downloading,
    ArtifactStaged,
    ArtifactIntegrityVerified,
    AuthenticodeVerified,
    ReadyForHandoff,
    HandoffNotActivated,
    RestartRecoveryRequired,
    Reconciling,
    Completed,
    Failed,
    RecoveryAvailable,
    RecoveryCompleted,
    ManualInterventionRequired,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PipelineError {
    InvalidTransition {
        from: PipelineState,
        to: PipelineState,
    },
    HandoffDisabled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PipelineStateMachine {
    pub state: PipelineState,
}

impl PipelineStateMachine {
    pub fn transition(&mut self, next: PipelineState) -> Result<(), PipelineError> {
        let allowed = matches!(
            (self.state, next),
            (PipelineState::Idle, PipelineState::ManifestAuthenticated)
                | (
                    PipelineState::ManifestAuthenticated,
                    PipelineState::ReleaseAccepted
                )
                | (PipelineState::ReleaseAccepted, PipelineState::Downloading)
                | (PipelineState::Downloading, PipelineState::ArtifactStaged)
                | (
                    PipelineState::ArtifactStaged,
                    PipelineState::ArtifactIntegrityVerified
                )
                | (
                    PipelineState::ArtifactIntegrityVerified,
                    PipelineState::AuthenticodeVerified
                )
                | (
                    PipelineState::AuthenticodeVerified,
                    PipelineState::ReadyForHandoff
                )
                | (
                    PipelineState::ReadyForHandoff,
                    PipelineState::HandoffNotActivated
                )
                | (
                    PipelineState::HandoffNotActivated,
                    PipelineState::RestartRecoveryRequired
                )
                | (
                    PipelineState::RestartRecoveryRequired,
                    PipelineState::Reconciling
                )
                | (PipelineState::Reconciling, PipelineState::Completed)
                | (_, PipelineState::Failed)
                | (PipelineState::Failed, PipelineState::RecoveryAvailable)
                | (
                    PipelineState::RecoveryAvailable,
                    PipelineState::RecoveryCompleted
                )
                | (_, PipelineState::ManualInterventionRequired)
        );
        if !allowed {
            return Err(PipelineError::InvalidTransition {
                from: self.state,
                to: next,
            });
        }
        self.state = next;
        Ok(())
    }

    pub fn prepare_handoff(&self, _artifact: &VerifiedArtifactRecord) -> Result<(), PipelineError> {
        Err(PipelineError::HandoffDisabled)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::inno_manifest::{InstallerMetadata, ManifestSignature};
    use std::collections::BTreeSet;

    fn manifest() -> InnoManifest {
        InnoManifest {
            schema_version: 2,
            product: "com.fablelauncher.app".to_string(),
            channel: "beta".to_string(),
            version: "0.1.11".to_string(),
            issued_at: Some("2026-10-29T10:00:00Z".to_string()),
            expires_at: Some("2026-10-29T12:00:00Z".to_string()),
            release_sequence: Some(2),
            platform: "windows".to_string(),
            architecture: "x86_64".to_string(),
            installer: InstallerMetadata {
                url: "https://updates.example.test/FableLauncher-Setup.exe".to_string(),
                size: 7,
                sha256: hex::encode(Sha256::digest(b"fixture")),
            },
            signature: ManifestSignature {
                algorithm: "ed25519".to_string(),
                key_id: "test".to_string(),
                value: "test".to_string(),
            },
        }
    }

    #[test]
    fn freshness_accepts_current_manifest_and_rejects_expiry_boundary() {
        let policy = FreshnessPolicy {
            max_lifetime: Duration::from_secs(3 * 60 * 60),
            permitted_clock_skew: Duration::from_secs(60),
        };
        let now = time::macros::datetime!(2026-10-29 11:00 UTC).unix_timestamp() as u64;
        assert!(
            validate_freshness(&manifest(), UNIX_EPOCH + Duration::from_secs(now), policy).is_ok()
        );
        let expiry = time::macros::datetime!(2026-10-29 12:00 UTC).unix_timestamp() as u64;
        assert_eq!(
            validate_freshness(
                &manifest(),
                UNIX_EPOCH + Duration::from_secs(expiry + 61),
                policy
            ),
            Err(FreshnessError::Expired)
        );
    }

    #[test]
    fn freshness_rejects_missing_future_and_overlong_metadata() {
        let mut missing = manifest();
        missing.issued_at = None;
        assert_eq!(
            validate_freshness(
                &missing,
                SystemTime::now(),
                FreshnessPolicy {
                    max_lifetime: Duration::from_secs(3600),
                    permitted_clock_skew: Duration::from_secs(60),
                }
            ),
            Err(FreshnessError::MissingIssuedAt)
        );
        let mut future = manifest();
        future.issued_at = Some("2099-01-01T00:00:00Z".to_string());
        assert_eq!(
            validate_freshness(
                &future,
                SystemTime::now(),
                FreshnessPolicy {
                    max_lifetime: Duration::from_secs(3600),
                    permitted_clock_skew: Duration::from_secs(60),
                }
            ),
            Err(FreshnessError::NotYetValid)
        );
        let mut overlong = manifest();
        overlong.expires_at = Some("2026-10-30T12:00:00Z".to_string());
        assert_eq!(
            validate_freshness(
                &overlong,
                UNIX_EPOCH + Duration::from_secs(1793271600),
                FreshnessPolicy {
                    max_lifetime: Duration::from_secs(3 * 60 * 60),
                    permitted_clock_skew: Duration::from_secs(60),
                }
            ),
            Err(FreshnessError::LifetimeExceeded)
        );
    }

    #[test]
    fn replay_state_requires_increasing_sequence_and_version() {
        let mut state = ReplayState {
            product: "com.fablelauncher.app".to_string(),
            channel: "beta".to_string(),
            highest_sequence: 1,
            highest_version: "0.1.10".to_string(),
            artifact_sha256: "old".to_string(),
        };
        assert!(state.accept(&manifest(), "0.1.10").is_ok());
        assert_eq!(
            state.accept(&manifest(), "0.1.10"),
            Err(ReplayError::SequenceRegression)
        );
        let mut lower = manifest();
        lower.release_sequence = Some(3);
        lower.version = "0.1.9".to_string();
        assert_eq!(
            state.accept(&lower, "0.1.10"),
            Err(ReplayError::VersionRegression)
        );
    }

    #[test]
    fn replay_state_round_trips_and_corrupt_state_fails() {
        let directory =
            std::env::temp_dir().join(format!("fable-pipeline-state-{}", std::process::id()));
        let path = directory.join("state.json");
        let state = ReplayState {
            product: "com.fablelauncher.app".to_string(),
            channel: "beta".to_string(),
            highest_sequence: 3,
            highest_version: "0.1.12".to_string(),
            artifact_sha256: "abc".to_string(),
        };
        let _ = fs::remove_dir_all(&directory);
        save_replay_state(&path, &state).unwrap();
        assert_eq!(load_replay_state(&path).unwrap(), state);
        let updated = ReplayState {
            highest_sequence: 4,
            highest_version: "0.1.13".to_string(),
            ..state.clone()
        };
        save_replay_state(&path, &updated).unwrap();
        assert_eq!(load_replay_state(&path).unwrap(), updated);
        fs::write(&path, b"{").unwrap();
        assert!(matches!(
            load_replay_state(&path),
            Err(ReplayError::Persistence(_))
        ));
        let _ = fs::remove_dir_all(directory);
    }

    #[test]
    fn replay_state_restart_preserves_the_highest_accepted_sequence() {
        let directory =
            std::env::temp_dir().join(format!("fable-pipeline-restart-{}", uuid::Uuid::new_v4()));
        let path = directory.join("state.json");
        let state = ReplayState {
            product: "com.fablelauncher.app".to_string(),
            channel: "beta".to_string(),
            highest_sequence: 4,
            highest_version: "0.1.13".to_string(),
            artifact_sha256: "new".to_string(),
        };
        save_replay_state(&path, &state).unwrap();

        let restarted_state = load_replay_state(&path).unwrap();
        assert_eq!(restarted_state, state);
        assert_eq!(restarted_state.highest_sequence, state.highest_sequence);
        let _ = fs::remove_dir_all(directory);
    }

    #[test]
    fn restoring_an_older_valid_state_can_bypass_local_sequence_protection() {
        let directory =
            std::env::temp_dir().join(format!("fable-pipeline-rollback-{}", uuid::Uuid::new_v4()));
        let path = directory.join("state.json");
        let accepted_state = ReplayState {
            product: "com.fablelauncher.app".to_string(),
            channel: "beta".to_string(),
            highest_sequence: 4,
            highest_version: "0.1.13".to_string(),
            artifact_sha256: "new".to_string(),
        };
        let older_state = ReplayState {
            highest_sequence: 1,
            highest_version: "0.1.10".to_string(),
            artifact_sha256: "old".to_string(),
            ..accepted_state.clone()
        };
        save_replay_state(&path, &accepted_state).unwrap();
        save_replay_state(&path, &older_state).unwrap();

        let replayed_manifest = manifest();
        assert_eq!(
            replayed_manifest.release_sequence,
            Some(2),
            "fixture must be older than the accepted state but newer than the restored copy"
        );
        assert_eq!(
            accept_and_save_replay_state(&path, &replayed_manifest, "0.1.10")
                .unwrap()
                .highest_sequence,
            2
        );
        let _ = fs::remove_dir_all(directory);
    }

    #[test]
    fn missing_replay_state_fails_closed() {
        let directory =
            std::env::temp_dir().join(format!("fable-pipeline-missing-{}", uuid::Uuid::new_v4()));
        let path = directory.join("state.json");
        fs::create_dir_all(&directory).unwrap();

        assert!(matches!(
            load_replay_state(&path),
            Err(ReplayError::Persistence(_))
        ));
        let _ = fs::remove_dir_all(directory);
    }

    #[test]
    fn replay_state_acceptance_serializes_concurrent_read_modify_write() {
        let directory = std::env::temp_dir().join(format!(
            "fable-pipeline-concurrency-{}",
            uuid::Uuid::new_v4()
        ));
        let path = directory.join("state.json");
        let state = ReplayState {
            product: "com.fablelauncher.app".to_string(),
            channel: "beta".to_string(),
            highest_sequence: 1,
            highest_version: "0.1.10".to_string(),
            artifact_sha256: "old".to_string(),
        };
        save_replay_state(&path, &state).unwrap();

        let barrier = std::sync::Arc::new(std::sync::Barrier::new(9));
        let mut workers = Vec::new();
        for sequence in 2..=9 {
            let barrier = std::sync::Arc::clone(&barrier);
            let path = path.clone();
            workers.push(std::thread::spawn(move || {
                let mut candidate = manifest();
                candidate.release_sequence = Some(sequence);
                candidate.version = format!("0.1.1{sequence}");
                barrier.wait();
                accept_and_save_replay_state(&path, &candidate, "0.1.10")
            }));
        }
        barrier.wait();

        let results: Vec<_> = workers
            .into_iter()
            .map(|worker| worker.join().unwrap())
            .collect();
        assert!(results.iter().any(Result::is_ok));
        assert_eq!(load_replay_state(&path).unwrap().highest_sequence, 9);
        assert_eq!(load_replay_state(&path).unwrap().highest_version, "0.1.19");
        let _ = fs::remove_dir_all(directory);
    }

    #[test]
    fn replay_state_recovery_removes_orphaned_temp_after_interrupted_write() {
        let directory =
            std::env::temp_dir().join(format!("fable-pipeline-recovery-{}", uuid::Uuid::new_v4()));
        let path = directory.join("state.json");
        let state = ReplayState {
            product: "com.fablelauncher.app".to_string(),
            channel: "beta".to_string(),
            highest_sequence: 3,
            highest_version: "0.1.12".to_string(),
            artifact_sha256: "abc".to_string(),
        };
        save_replay_state(&path, &state).unwrap();
        let orphan = directory.join(".state.json.crashed-write.tmp");
        fs::write(&orphan, b"{").unwrap();

        assert_eq!(recover_replay_state(&path).unwrap(), state);
        assert!(!orphan.exists());
        assert_eq!(load_replay_state(&path).unwrap(), state);
        let _ = fs::remove_dir_all(directory);
    }

    #[test]
    fn replay_state_recovery_fails_closed_on_corrupt_primary_state() {
        let directory =
            std::env::temp_dir().join(format!("fable-pipeline-corrupt-{}", uuid::Uuid::new_v4()));
        let path = directory.join("state.json");
        fs::create_dir_all(&directory).unwrap();
        let orphan = directory.join(".state.json.crashed-write.tmp");
        fs::write(&path, b"{").unwrap();
        fs::write(&orphan, b"{\"highest_sequence\":99}").unwrap();

        assert!(matches!(
            recover_replay_state(&path),
            Err(ReplayError::Persistence(_))
        ));
        assert!(orphan.exists());
        let _ = fs::remove_dir_all(directory);
    }

    #[test]
    fn redirect_policy_validates_origins_and_limits() {
        let policy = RedirectPolicy {
            approved_hosts: BTreeSet::from(["updates.example.test".to_string()]),
            max_redirects: 2,
            allow_query: false,
        };
        assert!(policy
            .validate_initial(&Url::parse("https://updates.example.test/a.exe").unwrap())
            .is_ok());
        assert_eq!(
            policy.validate_redirect(&Url::parse("http://updates.example.test/a.exe").unwrap(), 0),
            Err(RedirectError::UnsupportedScheme)
        );
        assert_eq!(
            policy.validate_redirect(&Url::parse("https://evil.example.test/a.exe").unwrap(), 0),
            Err(RedirectError::UnapprovedHost)
        );
        assert_eq!(
            policy.validate_redirect(
                &Url::parse("https://updates.example.test/a.exe").unwrap(),
                2
            ),
            Err(RedirectError::RedirectLimitExceeded)
        );
    }

    #[test]
    fn inno_channel_endpoints_are_exactly_pinned() {
        assert_eq!(
            expected_inno_manifest_endpoint("beta"),
            Some(BETA_INNO_MANIFEST_ENDPOINT)
        );
        assert_eq!(
            expected_inno_manifest_endpoint("stable"),
            Some(STABLE_INNO_MANIFEST_ENDPOINT)
        );
        assert!(expected_inno_manifest_endpoint("preview").is_none());
        assert!(validate_inno_manifest_endpoint("beta", BETA_INNO_MANIFEST_ENDPOINT).is_ok());
        assert!(validate_inno_manifest_endpoint("stable", STABLE_INNO_MANIFEST_ENDPOINT).is_ok());
        assert!(validate_inno_manifest_endpoint("beta", STABLE_INNO_MANIFEST_ENDPOINT).is_err());
        assert!(validate_inno_manifest_endpoint("stable", BETA_INNO_MANIFEST_ENDPOINT).is_err());
        assert!(validate_inno_manifest_endpoint("beta", "").is_err());
    }

    #[test]
    fn inno_package_urls_are_channel_and_filename_pinned() {
        let valid = "https://github.com/FableLauncher/Installer/releases/download/Beta/FableLauncher-0.1.11-windows-x86_64.zip";
        assert!(validate_inno_package_url(
            "beta",
            "0.1.11",
            "FableLauncher-0.1.11-windows-x86_64.zip",
            valid
        )
        .is_ok());
        assert!(validate_inno_package_url(
            "stable",
            "0.1.11",
            "FableLauncher-0.1.11-windows-x86_64.zip",
            valid
        )
        .is_err());
        assert!(validate_inno_package_url(
            "beta",
            "0.1.11",
            "FableLauncher-0.1.11-windows-x86_64.zip",
            "https://github.com.attacker.example/FableLauncher/Installer/releases/download/Beta/FableLauncher-0.1.11-windows-x86_64.zip"
        )
        .is_err());
        assert!(validate_inno_package_url(
            "beta",
            "0.1.11",
            "FableLauncher-0.1.11-windows-x86_64.zip",
            "https://github.com@attacker.example/FableLauncher/Installer/releases/download/Beta/FableLauncher-0.1.11-windows-x86_64.zip"
        )
        .is_err());
        let installer = "https://github.com/FableLauncher/Installer/releases/download/Beta/FableLauncher-0.1.11-windows-x86_64-inno-setup.exe";
        assert!(validate_inno_package_url(
            "beta",
            "0.1.11",
            "FableLauncher-0.1.11-windows-x86_64-inno-setup.exe",
            installer,
        )
        .is_ok());
    }

    #[test]
    fn approved_github_asset_redirects_allow_signed_queries_only_on_asset_hosts() {
        let policy = RedirectPolicy {
            approved_hosts: GITHUB_PACKAGE_HOSTS
                .iter()
                .map(|host| (*host).to_string())
                .collect(),
            max_redirects: 5,
            allow_query: true,
        };
        assert!(policy
            .validate_redirect(
                &Url::parse(
                    "https://release-assets.githubusercontent.com/release.zip?token=redacted"
                )
                .unwrap(),
                1
            )
            .is_ok());
        assert!(policy
            .validate_redirect(
                &Url::parse("https://github.com.attacker.example/release.zip?token=redacted")
                    .unwrap(),
                1
            )
            .is_err());
        assert!(policy
            .validate_redirect(
                &Url::parse("http://release-assets.githubusercontent.com/release.zip").unwrap(),
                1
            )
            .is_err());
        assert!(policy
            .validate_redirect(
                &Url::parse("https://release-assets.githubusercontent.com/release.zip").unwrap(),
                5
            )
            .is_err());
    }

    #[test]
    fn artifact_record_and_handoff_remain_non_executing() {
        let directory =
            std::env::temp_dir().join(format!("fable-pipeline-artifact-{}", std::process::id()));
        let _ = fs::remove_dir_all(&directory);
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("artifact.bin");
        fs::write(&path, b"fixture").unwrap();
        let record =
            verify_staged_artifact(&manifest(), &path, "test-policy", "test-publisher").unwrap();
        assert!(!record.handoff_eligible);
        let state = PipelineStateMachine {
            state: PipelineState::ReadyForHandoff,
        };
        assert_eq!(
            state.prepare_handoff(&record),
            Err(PipelineError::HandoffDisabled)
        );
        let _ = fs::remove_dir_all(directory);
    }

    #[test]
    fn artifact_integrity_rejects_missing_wrong_size_and_wrong_digest() {
        let directory =
            std::env::temp_dir().join(format!("fable-pipeline-integrity-{}", std::process::id()));
        let _ = fs::remove_dir_all(&directory);
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("artifact.bin");
        fs::write(&path, b"fixture").unwrap();

        let mut wrong_size = manifest();
        wrong_size.installer.size = 999;
        assert!(verify_staged_artifact(&wrong_size, &path, "policy", "publisher").is_err());

        let mut wrong_digest = manifest();
        wrong_digest.installer.sha256 = "b".repeat(64);
        assert!(verify_staged_artifact(&wrong_digest, &path, "policy", "publisher").is_err());

        assert!(verify_staged_artifact(
            &manifest(),
            &directory.join("missing.bin"),
            "policy",
            "publisher"
        )
        .is_err());
        let _ = fs::remove_dir_all(directory);
    }

    #[test]
    fn state_machine_requires_all_verification_stages_before_recovery() {
        let mut state = PipelineStateMachine {
            state: PipelineState::Idle,
        };
        for next in [
            PipelineState::ManifestAuthenticated,
            PipelineState::ReleaseAccepted,
            PipelineState::Downloading,
            PipelineState::ArtifactStaged,
            PipelineState::ArtifactIntegrityVerified,
            PipelineState::AuthenticodeVerified,
            PipelineState::ReadyForHandoff,
            PipelineState::HandoffNotActivated,
            PipelineState::RestartRecoveryRequired,
            PipelineState::Reconciling,
            PipelineState::Completed,
        ] {
            state.transition(next).unwrap();
        }
        assert_eq!(state.state, PipelineState::Completed);
    }

    #[test]
    fn state_machine_rejects_skipping_integrity() {
        let mut state = PipelineStateMachine {
            state: PipelineState::Idle,
        };
        assert_eq!(
            state.transition(PipelineState::ReadyForHandoff),
            Err(PipelineError::InvalidTransition {
                from: PipelineState::Idle,
                to: PipelineState::ReadyForHandoff
            })
        );
        assert!(state
            .transition(PipelineState::ManifestAuthenticated)
            .is_ok());
    }
}
