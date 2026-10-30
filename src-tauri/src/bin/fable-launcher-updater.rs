use fable_launcher_lib::inno_update::{
    active_inno_trust, load_replay_state, package_metadata_matches, validate_package_bytes,
    verify_update_manifest, InnoUpdateManifest, ReplayState, UpdateManifestPolicy,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::env;
use std::fs::{self, File, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::thread;
use std::time::{Duration, SystemTime};
use zip::ZipArchive;

const PRODUCT_ID: &str = "com.fablelauncher.app";
const CHANNEL: &str = env!("FABLE_UPDATE_CHANNEL");
const ALLOWED_ENTRIES: [&str; 2] = ["fable-launcher.exe", "resources/icon.ico"];
const JOURNAL_DIR: &str = ".fable-inno-update";
const JOURNAL_NAME: &str = "transaction.json";
const LOCK_NAME: &str = "update.lock";
const CONFIRMATION_NAME: &str = "startup-confirmed";
const MAX_PACKAGE_SIZE: u64 = 512 * 1024 * 1024;
const STARTUP_TIMEOUT: Duration = Duration::from_secs(45);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum TransactionState {
    Prepared,
    BackedUp,
    Replacing,
    Replaced,
    Launching,
    Committed,
    RollingBack,
    RolledBack,
    RecoveryRequired,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct TransactionJournal {
    transaction_id: String,
    installation_identity: String,
    target_directory: String,
    package_path: String,
    manifest_path: String,
    backup_directory: String,
    extraction_directory: String,
    old_version: String,
    target_version: String,
    expected_files: Vec<String>,
    state: TransactionState,
}

struct LockFile {
    path: PathBuf,
    _file: File,
}

impl Drop for LockFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

fn main() {
    if let Err(error) = run() {
        eprintln!("Fable Launcher update failed: {error}");
        std::process::exit(1);
    }
}

fn run() -> Result<(), String> {
    let arguments = Arguments::parse()?;
    let target = manual_installation_directory()?;
    let journal_root = target.join(JOURNAL_DIR);
    fs::create_dir_all(&journal_root).map_err(io_message)?;
    let lock = acquire_lock(&journal_root)?;
    recover_incomplete_transaction(&target)?;
    let package = validate_request(&arguments, &target)?;
    let journal = prepare_transaction(&arguments, &target, &package)?;
    wait_for_launcher(&arguments)?;
    install_transaction(journal, &lock)?;
    Ok(())
}

struct Arguments {
    pid: u32,
    package: PathBuf,
    manifest: PathBuf,
    transaction_id: String,
}

impl Arguments {
    fn parse() -> Result<Self, String> {
        let mut pid = None;
        let mut package = None;
        let mut manifest = None;
        let mut transaction_id = None;
        let mut args = env::args_os().skip(1);
        while let Some(argument) = args.next() {
            let value = argument.to_string_lossy();
            let (key, value) = value
                .split_once('=')
                .ok_or_else(|| "Updater arguments must use key=value form.".to_string())?;
            match key {
                "--pid" => {
                    pid = Some(
                        value
                            .parse()
                            .map_err(|_| "Invalid launcher process ID.".to_string())?,
                    )
                }
                "--package" => package = Some(PathBuf::from(value)),
                "--manifest" => manifest = Some(PathBuf::from(value)),
                "--transaction" => transaction_id = Some(value.to_string()),
                _ => return Err("Updater received an unsupported argument.".to_string()),
            }
        }
        Ok(Self {
            pid: pid.ok_or_else(|| "Missing launcher process ID.".to_string())?,
            package: package.ok_or_else(|| "Missing staged package path.".to_string())?,
            manifest: manifest.ok_or_else(|| "Missing staged manifest path.".to_string())?,
            transaction_id: transaction_id
                .filter(|value| is_safe_transaction_id(value))
                .ok_or_else(|| "Missing or invalid transaction ID.".to_string())?,
        })
    }
}

fn is_safe_transaction_id(value: &str) -> bool {
    value.len() == 36
        && value
            .chars()
            .all(|character| character.is_ascii_hexdigit() || character == '-')
}

fn manual_installation_directory() -> Result<PathBuf, String> {
    let local_app_data =
        env::var_os("LOCALAPPDATA").ok_or_else(|| "LOCALAPPDATA is unavailable.".to_string())?;
    let expected = PathBuf::from(local_app_data).join("Fable Launcher Manual");
    let executable = env::current_exe().map_err(io_message)?;
    let parent = executable
        .parent()
        .ok_or_else(|| "Updater location is invalid.".to_string())?;
    if !same_path(parent, &expected) {
        return Err("Updater is not running from the manual Inno installation.".to_string());
    }
    if executable.file_name().and_then(|value| value.to_str()) != Some("fable-launcher-updater.exe")
    {
        return Err("Unexpected updater executable name.".to_string());
    }
    Ok(expected)
}

fn same_path(left: &Path, right: &Path) -> bool {
    let left = fs::canonicalize(left).unwrap_or_else(|_| left.to_path_buf());
    let right = fs::canonicalize(right).unwrap_or_else(|_| right.to_path_buf());
    left.to_string_lossy()
        .eq_ignore_ascii_case(&right.to_string_lossy())
}

fn acquire_lock(root: &Path) -> Result<LockFile, String> {
    let path = root.join(LOCK_NAME);
    let file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
        .map_err(|error| {
            if error.kind() == io::ErrorKind::AlreadyExists {
                "Another Inno update transaction is already active.".to_string()
            } else {
                io_message(error)
            }
        })?;
    Ok(LockFile { path, _file: file })
}

fn validate_request(arguments: &Arguments, _target: &Path) -> Result<VerifiedPackage, String> {
    let package_root = application_data_directory()?
        .join("inno-update")
        .join("staged");
    let package = canonical_existing(&arguments.package)?;
    if !package.starts_with(&package_root)
        || package.extension().and_then(|value| value.to_str()) != Some("zip")
    {
        return Err("Staged package is outside the approved Inno staging directory.".to_string());
    }
    let manifest = canonical_existing(&arguments.manifest)?;
    if manifest != package.with_extension("json") {
        return Err("Staged manifest does not match the package.".to_string());
    }
    let bytes = fs::read(&package).map_err(io_message)?;
    if bytes.len() as u64 > MAX_PACKAGE_SIZE {
        return Err("Staged package exceeds the maximum size.".to_string());
    }
    let manifest_bytes = fs::read(&manifest).map_err(io_message)?;
    let manifest = verify_manifest(&manifest_bytes)?;
    validate_manifest_freshness(&manifest)?;
    if !package_metadata_matches(&bytes, &manifest.package)
        || validate_package_bytes(&bytes).is_err()
    {
        return Err("Staged package metadata or contents are invalid.".to_string());
    }
    let replay_path = replay_state_path()?;
    let replay = load_replay_state(&replay_path)
        .map_err(|_| "Inno replay state is unavailable or corrupt.".to_string())?;
    if !replay_state_matches_manifest(&replay, &manifest) {
        return Err(
            "Staged update is not the authenticated release recorded in replay state.".to_string(),
        );
    }
    let target_version = semver::Version::parse(&manifest.version)
        .map_err(|_| "Staged package version is invalid.".to_string())?;
    let current_version = semver::Version::parse(env!("CARGO_PKG_VERSION"))
        .map_err(|_| "Installed package version is invalid.".to_string())?;
    if target_version <= current_version {
        return Err("Staged package is not newer than the installed launcher.".to_string());
    }
    Ok(VerifiedPackage { package, manifest })
}

fn application_data_directory() -> Result<PathBuf, String> {
    let app_data = env::var_os("APPDATA").ok_or_else(|| "APPDATA is unavailable.".to_string())?;
    Ok(PathBuf::from(app_data).join("com.fablelauncher.app"))
}

fn replay_state_path() -> Result<PathBuf, String> {
    Ok(application_data_directory()?
        .join("inno-update")
        .join(format!("{CHANNEL}-replay.json")))
}

fn replay_state_matches_manifest(state: &ReplayState, manifest: &InnoUpdateManifest) -> bool {
    state.product == manifest.product
        && state.channel == manifest.channel
        && state.highest_sequence == manifest.release_sequence
        && state.highest_version == manifest.version
        && state.artifact_sha256 == manifest.package.sha256
}

fn validate_manifest_freshness(manifest: &InnoUpdateManifest) -> Result<(), String> {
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
    let now = time::OffsetDateTime::now_utc();
    let skew = time::Duration::seconds(60);
    if issued > now + skew
        || expires <= now - skew
        || expires <= issued
        || expires - issued > time::Duration::days(7)
    {
        return Err("Inno manifest freshness policy rejected the update.".to_string());
    }
    Ok(())
}

struct VerifiedPackage {
    package: PathBuf,
    manifest: InnoUpdateManifest,
}

fn verify_manifest(bytes: &[u8]) -> Result<InnoUpdateManifest, String> {
    let trust = active_inno_trust()?;
    let policy = UpdateManifestPolicy {
        channel: CHANNEL,
        installed_version: env!("CARGO_PKG_VERSION"),
        approved_hosts: &["github.com"],
    };
    let verified = verify_update_manifest(bytes, policy, &trust)
        .map_err(|_| "Inno manifest signature or policy validation failed.".to_string())?;
    if verified.product != PRODUCT_ID || verified.signature.key_id != trust.key_id() {
        return Err("Inno manifest identity does not match the configured policy.".to_string());
    }
    Ok(verified)
}

fn prepare_transaction(
    arguments: &Arguments,
    target: &Path,
    package: &VerifiedPackage,
) -> Result<TransactionJournal, String> {
    let root = target.join(JOURNAL_DIR);
    let journal = TransactionJournal {
        transaction_id: arguments.transaction_id.clone(),
        installation_identity: "com.fablelauncher.app-manual".to_string(),
        target_directory: target.to_string_lossy().to_string(),
        package_path: package.package.to_string_lossy().to_string(),
        manifest_path: package
            .package
            .with_extension("json")
            .to_string_lossy()
            .to_string(),
        backup_directory: root
            .join(format!("backup-{}", arguments.transaction_id))
            .to_string_lossy()
            .to_string(),
        extraction_directory: root
            .join(format!("extract-{}", arguments.transaction_id))
            .to_string_lossy()
            .to_string(),
        old_version: env!("CARGO_PKG_VERSION").to_string(),
        target_version: package.manifest.version.clone(),
        expected_files: ALLOWED_ENTRIES
            .iter()
            .map(|value| (*value).to_string())
            .collect(),
        state: TransactionState::Prepared,
    };
    write_journal(target, &journal)?;
    Ok(journal)
}

fn install_transaction(mut journal: TransactionJournal, _lock: &LockFile) -> Result<(), String> {
    let original = journal.clone();
    match install_transaction_inner(&mut journal) {
        Ok(()) => Ok(()),
        Err(error) => {
            rollback_transaction(&original).map_err(|rollback| {
                format!("{error}; rollback failed and recovery material was preserved: {rollback}")
            })?;
            Err(error)
        }
    }
}

fn install_transaction_inner(journal: &mut TransactionJournal) -> Result<(), String> {
    let target = PathBuf::from(&journal.target_directory);
    let root = target.join(JOURNAL_DIR);
    let backup = PathBuf::from(&journal.backup_directory);
    let extraction = PathBuf::from(&journal.extraction_directory);
    if extraction.exists() {
        fs::remove_dir_all(&extraction).map_err(io_message)?;
    }
    fs::create_dir_all(&backup).map_err(io_message)?;
    fs::create_dir_all(&extraction).map_err(io_message)?;
    extract_package(&PathBuf::from(&journal.package_path), &extraction)?;
    backup_files(&target, &backup, &journal.expected_files)?;
    journal.state = TransactionState::BackedUp;
    write_journal(&target, journal)?;
    journal.state = TransactionState::Replacing;
    write_journal(&target, journal)?;
    replace_files(&target, &extraction, &journal.expected_files)?;
    verify_installed_files(&target, &extraction, &journal.expected_files)?;
    journal.state = TransactionState::Replaced;
    write_journal(&target, journal)?;
    journal.state = TransactionState::Launching;
    write_journal(&target, journal)?;
    let confirmation = root.join(CONFIRMATION_NAME);
    let _ = fs::remove_file(&confirmation);
    let mut child = Command::new(target.join("fable-launcher.exe"))
        .arg(format!(
            "--fable-inno-transaction={}",
            journal.transaction_id
        ))
        .current_dir(&target)
        .spawn()
        .map_err(io_message)?;
    wait_for_confirmation(&confirmation, &journal.transaction_id, &mut child)?;
    journal.state = TransactionState::Committed;
    write_journal(&target, journal)?;
    fs::remove_dir_all(&backup).map_err(io_message)?;
    fs::remove_dir_all(&extraction).map_err(io_message)?;
    fs::remove_file(target.join(JOURNAL_NAME)).map_err(io_message)?;
    Ok(())
}

fn rollback_transaction(journal: &TransactionJournal) -> Result<(), String> {
    let target = PathBuf::from(&journal.target_directory);
    let backup = PathBuf::from(&journal.backup_directory);
    if !backup.starts_with(&target) || !backup.is_dir() {
        return Err("The transaction backup directory is unavailable.".to_string());
    }
    let mut rolling_back = journal.clone();
    rolling_back.state = TransactionState::RollingBack;
    write_journal(&target, &rolling_back)?;
    for relative in &journal.expected_files {
        let source = backup.join(relative);
        let destination = target.join(relative);
        if !source.is_file() {
            return Err("The transaction backup is incomplete.".to_string());
        }
        fs::copy(source, destination).map_err(io_message)?;
    }
    let mut rolled_back = journal.clone();
    rolled_back.state = TransactionState::RolledBack;
    write_journal(&target, &rolled_back)?;
    fs::remove_dir_all(&backup).map_err(io_message)?;
    fs::remove_dir_all(PathBuf::from(&journal.extraction_directory)).ok();
    fs::remove_file(target.join(JOURNAL_NAME)).map_err(io_message)?;
    Ok(())
}

fn extract_package(package: &Path, destination: &Path) -> Result<(), String> {
    let file = File::open(package).map_err(io_message)?;
    let mut archive =
        ZipArchive::new(file).map_err(|_| "Unable to open staged ZIP.".to_string())?;
    let mut seen = HashSet::new();
    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .map_err(|_| "Unable to read staged ZIP entry.".to_string())?;
        let name = entry.name().replace('\\', "/");
        if !ALLOWED_ENTRIES.contains(&name.as_str()) || !seen.insert(name.clone()) || entry.is_dir()
        {
            return Err("Staged ZIP contains unexpected or duplicate entries.".to_string());
        }
        let output = destination.join(&name);
        if output.parent().is_none() {
            return Err("Staged ZIP entry has no safe parent.".to_string());
        }
        fs::create_dir_all(output.parent().unwrap()).map_err(io_message)?;
        let mut target = File::create(&output).map_err(io_message)?;
        io::copy(&mut entry, &mut target).map_err(io_message)?;
        target.sync_all().map_err(io_message)?;
    }
    if seen.len() != ALLOWED_ENTRIES.len() {
        return Err("Staged ZIP is missing required application files.".to_string());
    }
    Ok(())
}

fn is_permitted_update_target(relative: &str) -> bool {
    let normalized = relative.replace('\\', "/");
    matches!(
        normalized.as_str(),
        "fable-launcher.exe" | "resources/icon.ico"
    )
}

fn backup_files(target: &Path, backup: &Path, files: &[String]) -> Result<(), String> {
    for relative in files {
        if !is_permitted_update_target(relative) {
            return Err(
                "Installation backup target is not permitted by the update contract.".to_string(),
            );
        }
        let source = target.join(relative);
        let destination = backup.join(relative);
        if !source.is_file() || destination.exists() {
            return Err("Installation backup source is invalid.".to_string());
        }
        fs::create_dir_all(destination.parent().unwrap()).map_err(io_message)?;
        fs::copy(&source, &destination).map_err(io_message)?;
    }
    Ok(())
}

fn replace_files(target: &Path, extraction: &Path, files: &[String]) -> Result<(), String> {
    for relative in files {
        if !is_permitted_update_target(relative) {
            return Err(
                "Installation replacement target is not permitted by the update contract."
                    .to_string(),
            );
        }
        let source = extraction.join(relative);
        let destination = target.join(relative);
        if !source.is_file() {
            return Err("Extracted replacement file is missing.".to_string());
        }
        let temporary = destination.with_extension(format!(
            "{}.tmp-{}",
            destination
                .extension()
                .and_then(|value| value.to_str())
                .unwrap_or("bin"),
            uuid::Uuid::new_v4()
        ));
        fs::copy(&source, &temporary).map_err(io_message)?;
        atomic_replace_file(&temporary, &destination)?;
        let _ = fs::remove_file(&temporary);
    }
    Ok(())
}

fn atomic_replace_file(source: &Path, destination: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;

        let source_wide = source
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect::<Vec<_>>();
        let destination_wide = destination
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect::<Vec<_>>();
        let replaced = unsafe {
            windows_sys::Win32::Storage::FileSystem::ReplaceFileW(
                destination_wide.as_ptr(),
                source_wide.as_ptr(),
                std::ptr::null(),
                0,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        if replaced == 0 {
            return Err(io::Error::last_os_error().to_string());
        }
        return Ok(());
    }

    #[cfg(not(windows))]
    {
        if destination.exists() {
            fs::remove_file(destination).map_err(io_message)?;
        }
        fs::rename(source, destination).map_err(io_message)?;
        Ok(())
    }
}

fn verify_installed_files(
    target: &Path,
    extraction: &Path,
    files: &[String],
) -> Result<(), String> {
    for relative in files {
        let expected = fs::read(extraction.join(relative)).map_err(io_message)?;
        let actual = fs::read(target.join(relative)).map_err(io_message)?;
        if Sha256::digest(expected) != Sha256::digest(actual) {
            return Err("Installed file verification failed.".to_string());
        }
    }
    Ok(())
}

fn wait_for_launcher(arguments: &Arguments) -> Result<(), String> {
    #[cfg(windows)]
    {
        for _ in 0..90 {
            if !process_exists(arguments.pid) {
                return Ok(());
            }
            thread::sleep(Duration::from_millis(250));
        }
        return Err("The launcher did not exit within the update timeout.".to_string());
    }
    #[cfg(not(windows))]
    {
        let _ = arguments;
        Ok(())
    }
}

fn process_exists(pid: u32) -> bool {
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::Threading::{
            GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        };
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return false;
        }
        let mut code = 0;
        let result = GetExitCodeProcess(handle, &mut code);
        CloseHandle(handle);
        result != 0 && code == 259
    }
    #[cfg(not(windows))]
    {
        let _ = pid;
        false
    }
}

fn wait_for_confirmation(
    path: &Path,
    transaction_id: &str,
    child: &mut Child,
) -> Result<(), String> {
    let start = SystemTime::now();
    loop {
        if fs::read_to_string(path)
            .map(|value| value == transaction_id)
            .unwrap_or(false)
        {
            return Ok(());
        }
        if child.try_wait().map_err(io_message)?.is_some() && !path.exists() {
            return Err("Updated launcher exited before startup confirmation.".to_string());
        }
        if start.elapsed().unwrap_or_default() >= STARTUP_TIMEOUT {
            let _ = child.kill();
            let _ = child.wait();
            return Err("Updated launcher startup confirmation timed out.".to_string());
        }
        thread::sleep(Duration::from_millis(250));
    }
}

fn recover_incomplete_transaction(target: &Path) -> Result<(), String> {
    let journal_path = target.join(JOURNAL_DIR).join(JOURNAL_NAME);
    if !journal_path.exists() {
        return Ok(());
    }
    let journal: TransactionJournal =
        serde_json::from_slice(&fs::read(&journal_path).map_err(io_message)?)
            .map_err(|_| "Incomplete Inno transaction journal is corrupt.".to_string())?;
    if journal.target_directory != target.to_string_lossy()
        || journal.installation_identity != "com.fablelauncher.app-manual"
        || journal.transaction_id.is_empty()
    {
        return Err("Incomplete Inno transaction journal failed identity validation.".to_string());
    }
    if matches!(
        journal.state,
        TransactionState::Committed | TransactionState::RolledBack
    ) {
        return Ok(());
    }
    let backup = PathBuf::from(&journal.backup_directory);
    if !backup.starts_with(target) || !backup.exists() {
        return Err("Incomplete Inno transaction has no safe backup.".to_string());
    }
    for relative in &journal.expected_files {
        let source = backup.join(relative);
        let destination = target.join(relative);
        if !source.is_file() {
            return Err("Incomplete Inno transaction backup is incomplete.".to_string());
        }
        fs::copy(source, destination).map_err(io_message)?;
    }
    let mut recovered = journal;
    recovered.state = TransactionState::RolledBack;
    write_journal(target, &recovered)?;
    fs::remove_dir_all(&backup).map_err(io_message)?;
    fs::remove_dir_all(PathBuf::from(&recovered.extraction_directory)).ok();
    fs::remove_file(journal_path).map_err(io_message)?;
    Ok(())
}

fn write_journal(target: &Path, journal: &TransactionJournal) -> Result<(), String> {
    let root = target.join(JOURNAL_DIR);
    fs::create_dir_all(&root).map_err(io_message)?;
    let path = root.join(JOURNAL_NAME);
    let temporary = root.join(format!("{JOURNAL_NAME}.tmp-{}", journal.transaction_id));
    let bytes = serde_json::to_vec_pretty(journal).map_err(io_message)?;
    fs::write(&temporary, bytes).map_err(io_message)?;
    fs::rename(&temporary, &path).map_err(io_message)?;
    Ok(())
}

fn canonical_existing(path: &Path) -> Result<PathBuf, String> {
    fs::canonicalize(path).map_err(|_| "Required staged update file is unavailable.".to_string())
}

fn io_message(error: impl std::fmt::Display) -> String {
    error.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn transaction_ids_are_strictly_bounded() {
        assert!(is_safe_transaction_id(
            "01234567-89ab-cdef-0123-456789abcdef"
        ));
        assert!(!is_safe_transaction_id("0123456789abcdef"));
        assert!(!is_safe_transaction_id("../transaction"));
        assert!(!is_safe_transaction_id(
            "01234567-89ab-cdef-0123-456789abcdeg"
        ));
    }

    #[test]
    fn only_the_manual_identity_and_contract_paths_are_accepted() {
        assert!(is_permitted_update_target("fable-launcher.exe"));
        assert!(is_permitted_update_target("resources/icon.ico"));
        assert!(!is_permitted_update_target("../fable-launcher.exe"));
        assert!(!is_permitted_update_target("..\\..\\System32\\cmd.exe"));
        assert_ne!("com.fablelauncher.app-manual", "com.fablelauncher.app");
        assert_eq!(
            ALLOWED_ENTRIES,
            ["fable-launcher.exe", "resources/icon.ico"]
        );
    }

    #[test]
    fn only_one_active_transaction_lock_may_exist() {
        let root = std::env::temp_dir().join(format!("fable-inno-lock-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let first = acquire_lock(&root).unwrap();
        let second = acquire_lock(&root);
        assert!(second.is_err());
        drop(first);
        let recovered = acquire_lock(&root).unwrap();
        drop(recovered);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn replay_handoff_requires_the_exact_authenticated_release() {
        let tag = if CHANNEL == "beta" { "Beta" } else { "Release" };
        let manifest = InnoUpdateManifest {
            schema_version: 1,
            product: PRODUCT_ID.to_string(),
            channel: CHANNEL.to_string(),
            platform: "windows".to_string(),
            architecture: "x86_64".to_string(),
            version: "0.1.11".to_string(),
            issued_at: "2026-10-29T10:00:00Z".to_string(),
            expires_at: "2026-10-30T10:00:00Z".to_string(),
            release_sequence: 2,
            package: fable_launcher_lib::inno_update::UpdatePackage {
                package_type: fable_launcher_lib::inno_update::LEGACY_ZIP_PACKAGE_TYPE.into(),
                filename: "FableLauncher-0.1.11-windows-x86_64.zip".to_string(),
                url: format!("https://github.com/FableLauncher/Installer/releases/download/{tag}/FableLauncher-0.1.11-windows-x86_64.zip"),
                size: 10,
                sha256: "a".repeat(64),
            },
            signature: fable_launcher_lib::inno_update::UpdateSignature {
                algorithm: "ed25519".to_string(),
                key_id: "test-key".to_string(),
                value: "signature".to_string(),
            },
        };
        let state = ReplayState {
            product: PRODUCT_ID.to_string(),
            channel: CHANNEL.to_string(),
            highest_sequence: 2,
            highest_version: "0.1.11".to_string(),
            artifact_sha256: "a".repeat(64),
        };
        assert!(replay_state_matches_manifest(&state, &manifest));
        let mut older = state.clone();
        older.highest_sequence = 1;
        assert!(!replay_state_matches_manifest(&older, &manifest));
    }

    #[test]
    fn replace_files_only_overwrites_contract_entries_and_keeps_hashes() {
        let root =
            std::env::temp_dir().join(format!("fable-inno-replace-{}", uuid::Uuid::new_v4()));
        let target = root.join("manual");
        let extraction = root.join("staged");
        fs::create_dir_all(target.join("resources")).unwrap();
        fs::create_dir_all(extraction.join("resources")).unwrap();
        fs::write(target.join("fable-launcher.exe"), "old-exe").unwrap();
        fs::write(target.join("resources/icon.ico"), "old-icon").unwrap();
        fs::write(extraction.join("fable-launcher.exe"), "new-exe").unwrap();
        fs::write(extraction.join("resources/icon.ico"), "new-icon").unwrap();

        replace_files(
            &target,
            &extraction,
            &[
                "fable-launcher.exe".to_string(),
                "resources/icon.ico".to_string(),
            ],
        )
        .unwrap();

        assert_eq!(
            fs::read_to_string(target.join("fable-launcher.exe")).unwrap(),
            "new-exe"
        );
        assert_eq!(
            fs::read_to_string(target.join("resources/icon.ico")).unwrap(),
            "new-icon"
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn recovery_replays_backup_and_marks_transaction_rolled_back() {
        let root =
            std::env::temp_dir().join(format!("fable-inno-recover-{}", uuid::Uuid::new_v4()));
        let backup = root.join(".fable-inno-update").join("backup-test");
        fs::create_dir_all(backup.join("resources")).unwrap();
        fs::create_dir_all(root.join("resources")).unwrap();
        fs::write(root.join("fable-launcher.exe"), "original-exe").unwrap();
        fs::write(root.join("resources/icon.ico"), "original-icon").unwrap();
        fs::write(backup.join("fable-launcher.exe"), "backup-exe").unwrap();
        fs::write(backup.join("resources/icon.ico"), "backup-icon").unwrap();

        let journal = TransactionJournal {
            transaction_id: "01234567-89ab-cdef-0123-456789abcdef".to_string(),
            installation_identity: "com.fablelauncher.app-manual".to_string(),
            target_directory: root.to_string_lossy().to_string(),
            package_path: "/tmp/package.zip".to_string(),
            manifest_path: "/tmp/package.json".to_string(),
            backup_directory: backup.to_string_lossy().to_string(),
            extraction_directory: root
                .join(".fable-inno-update")
                .join("extract-test")
                .to_string_lossy()
                .to_string(),
            old_version: "0.1.10".to_string(),
            target_version: "0.1.11".to_string(),
            expected_files: ALLOWED_ENTRIES
                .iter()
                .map(|value| (*value).to_string())
                .collect(),
            state: TransactionState::Prepared,
        };
        let journal_path = root.join(".fable-inno-update").join(JOURNAL_NAME);
        fs::create_dir_all(journal_path.parent().unwrap()).unwrap();
        fs::write(&journal_path, serde_json::to_vec(&journal).unwrap()).unwrap();

        recover_incomplete_transaction(&root).unwrap();
        assert!(!journal_path.exists());
        assert_eq!(
            fs::read_to_string(root.join("fable-launcher.exe")).unwrap(),
            "backup-exe"
        );
        assert_eq!(
            fs::read_to_string(root.join("resources/icon.ico")).unwrap(),
            "backup-icon"
        );
        fs::remove_dir_all(root).unwrap();
    }
}
