// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use crate::instances::{self, Instance};
use crate::settings::{
    self, InstanceOrganization, LauncherConfig, LauncherPreferences, LibraryGroup,
};
use serde::Serialize;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::{Emitter, Manager};

const STARTUP_PROGRESS_EVENT: &str = "startup-progress";
const ACCOUNT_CHECK_WARNING: &str =
    "Saved accounts couldn't be checked. You can still add an account or try again.";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartupProgress {
    attempt_id: String,
    stage: &'static str,
    progress: u8,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartupFailure {
    pub code: &'static str,
    pub message: &'static str,
    pub retryable: bool,
}

impl StartupFailure {
    fn application_directory() -> Self {
        Self {
            code: "applicationDirectoryUnavailable",
            message: "Fable Launcher could not access its required application data. Check folder permissions, then retry.",
            retryable: true,
        }
    }

    pub(crate) fn configuration_unreadable() -> Self {
        Self {
            code: "configurationUnreadable",
            message: "Launcher settings could not be read. The original settings were preserved. Check file permissions, then retry.",
            retryable: true,
        }
    }

    pub(crate) fn configuration_malformed() -> Self {
        Self {
            code: "configurationMalformed",
            message: "Launcher settings contain invalid data. The original file was preserved. Restore a valid settings file, then retry.",
            retryable: true,
        }
    }

    fn configuration_invalid() -> Self {
        Self {
            code: "configurationInvalid",
            message: "Launcher settings contain values this version cannot use. The original file was preserved. Correct or restore the settings file, then retry.",
            retryable: true,
        }
    }

    fn instance_metadata() -> Self {
        Self {
            code: "instanceMetadataUnavailable",
            message:
                "Minecraft instance data could not be loaded. Check folder permissions, then retry.",
            retryable: true,
        }
    }

    fn progress_unavailable() -> Self {
        Self {
            code: "startupProgressUnavailable",
            message: "Startup status could not be reported. Retry launching Fable Launcher.",
            retryable: true,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartupReport {
    preferences: LauncherPreferences,
    beta_warning_should_show: bool,
    library_groups: Vec<LibraryGroup>,
    instance_organization: std::collections::HashMap<String, InstanceOrganization>,
    instances: Vec<Instance>,
    account_state: crate::auth::AccountState,
    account_state_error: Option<String>,
}

fn emit_progress(
    app: &tauri::AppHandle,
    attempt_id: &str,
    stage: &'static str,
    progress: u8,
) -> Result<(), StartupFailure> {
    app.emit(
        STARTUP_PROGRESS_EVENT,
        StartupProgress {
            attempt_id: attempt_id.to_string(),
            stage,
            progress,
        },
    )
    .map_err(|error| {
        eprintln!("Unable to report startup progress: {error}");
        StartupFailure::progress_unavailable()
    })
}

fn ensure_startup_directory(path: &Path) -> Result<(), StartupFailure> {
    if let Err(error) = fs::create_dir_all(path) {
        eprintln!(
            "Unable to initialize an application directory ({}).",
            error.kind()
        );
        return Err(StartupFailure::application_directory());
    }

    let metadata = fs::metadata(path).map_err(|error| {
        eprintln!(
            "Unable to inspect an application directory ({}).",
            error.kind()
        );
        StartupFailure::application_directory()
    })?;
    if !metadata.is_dir() {
        return Err(StartupFailure::application_directory());
    }

    let mut entries = fs::read_dir(path).map_err(|error| {
        eprintln!(
            "Unable to access an application directory ({}).",
            error.kind()
        );
        StartupFailure::application_directory()
    })?;
    if let Some(Err(error)) = entries.next() {
        eprintln!(
            "Unable to inspect an application directory ({}).",
            error.kind()
        );
        return Err(StartupFailure::application_directory());
    }
    Ok(())
}

fn validate_config_preferences(config: &LauncherConfig) -> Result<(), StartupFailure> {
    let preferences = &config.preferences;
    if preferences.default_memory_min_mb < 512
        || preferences.default_memory_max_mb < preferences.default_memory_min_mb
        || !(1..=16).contains(&preferences.max_parallel_downloads)
    {
        return Err(StartupFailure::configuration_invalid());
    }
    Ok(())
}

fn prepare_startup_directories(data_directory: &Path) -> Result<PathBuf, StartupFailure> {
    ensure_startup_directory(data_directory)?;
    let instances_directory = data_directory.join("instances");
    ensure_startup_directory(&instances_directory)?;
    Ok(instances_directory)
}

#[tauri::command]
pub async fn validate_startup(
    app: tauri::AppHandle,
    attempt_id: String,
    legacy_beta_warning_dismissal: bool,
) -> Result<StartupReport, StartupFailure> {
    let updater_app = app.clone();
    let progress_attempt_id = attempt_id.clone();
    let mut report = tauri::async_runtime::spawn_blocking(move || {
        emit_progress(&app, &progress_attempt_id, "initializing", 0)?;

        let data_directory = app.path().app_local_data_dir().map_err(|error| {
            eprintln!("Unable to locate application data directory: {error}");
            StartupFailure::application_directory()
        })?;
        emit_progress(&app, &progress_attempt_id, "checkingDirectories", 10)?;
        prepare_startup_directories(&data_directory)?;

        emit_progress(&app, &progress_attempt_id, "loadingConfiguration", 30)?;
        let (mut config, account_data_invalid) =
            settings::read_launcher_config_at_for_startup(&data_directory.join("launcher.json"))?;
        validate_config_preferences(&config)?;
        let beta_warning_should_show = settings::resolve_beta_warning_visibility(
            &app,
            &mut config,
            legacy_beta_warning_dismissal,
        );
        crate::discord_presence::configure_from_app(
            &app,
            config.preferences.discord_rich_presence_enabled,
        );
        if let Err(error) = crate::tray::configure_from_app(&app, &config.preferences) {
            eprintln!("Unable to initialize Tray Hibernation preference: {error}");
        }

        emit_progress(&app, &progress_attempt_id, "loadingInstances", 55)?;
        instances::ensure_default_instances(&app).map_err(|error| {
            eprintln!("Unable to initialize default Minecraft instances: {error}");
            StartupFailure::instance_metadata()
        })?;
        let instances = instances::get_instances(app.clone()).map_err(|error| {
            eprintln!("Unable to load instance metadata during startup: {error}");
            StartupFailure::instance_metadata()
        })?;
        let account_state = if crate::isolated_test_mode() {
            crate::auth::read_account_state(&app).map_err(|error| {
                eprintln!("[v5-test] Unable to read persisted isolated account state: {error}");
                StartupFailure::configuration_unreadable()
            })?
        } else {
            crate::auth::AccountState::default()
        };

        let report = StartupReport {
            preferences: config.preferences,
            beta_warning_should_show,
            library_groups: config.library_groups,
            instance_organization: config.instance_organization,
            instances,
            account_state,
            account_state_error: account_data_invalid.then(|| ACCOUNT_CHECK_WARNING.to_string()),
        };
        Ok(report)
    })
    .await
    .map_err(|error| {
        eprintln!("Startup validation task failed: {error}");
        StartupFailure::instance_metadata()
    })??;
    if !crate::isolated_test_mode() {
        let minecraft_refresh_app = updater_app.clone();
        tauri::async_runtime::spawn(async move {
            match instances::refresh_managed_minecraft_versions_at_startup(
                minecraft_refresh_app.clone(),
            )
            .await
            {
                Ok(instances) => {
                    if let Err(error) =
                        minecraft_refresh_app.emit("managed-minecraft-versions-updated", instances)
                    {
                        eprintln!(
                            "Unable to publish refreshed managed Minecraft versions: {error}"
                        );
                    }
                }
                Err(error) => {
                    eprintln!("Background Minecraft version refresh failed: {error}");
                }
            }
        });
    }
    if report.account_state_error.is_none() && !crate::isolated_test_mode() {
        emit_progress(&updater_app, &attempt_id, "checkingAccounts", 94)?;
        match tokio::time::timeout(
            Duration::from_secs(30),
            crate::auth::get_account_state(updater_app.clone()),
        )
        .await
        {
            Ok(Ok(account_state)) => report.account_state = account_state,
            Ok(Err(_)) => {
                eprintln!("Saved account check failed during startup.");
                report.account_state_error = Some(ACCOUNT_CHECK_WARNING.to_string());
                emit_progress(&updater_app, &attempt_id, "accountCheckFailed", 94)?;
            }
            Err(_) => {
                eprintln!("Saved account check timed out during startup.");
                report.account_state_error = Some(ACCOUNT_CHECK_WARNING.to_string());
                emit_progress(&updater_app, &attempt_id, "accountCheckFailed", 94)?;
            }
        }
    } else {
        emit_progress(&updater_app, &attempt_id, "accountCheckFailed", 94)?;
    }
    Ok(report)
}

pub async fn restore_startup(
    app: tauri::AppHandle,
    legacy_beta_warning_dismissal: bool,
) -> Result<StartupReport, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut config = settings::read_launcher_config(&app)?;
        let beta_warning_should_show = settings::resolve_beta_warning_visibility(
            &app,
            &mut config,
            legacy_beta_warning_dismissal,
        );
        let instances = instances::get_instances(app.clone())?;
        crate::discord_presence::configure_from_app(
            &app,
            config.preferences.discord_rich_presence_enabled,
        );
        if let Err(error) = crate::tray::configure_from_app(&app, &config.preferences) {
            eprintln!("Unable to initialize Tray Hibernation preference: {error}");
        }
        let account_state = crate::auth::read_account_state(&app)?;
        Ok(StartupReport {
            preferences: config.preferences,
            beta_warning_should_show,
            library_groups: config.library_groups,
            instance_organization: config.instance_organization,
            instances,
            account_state,
            account_state_error: None,
        })
    })
    .await
    .map_err(|error| {
        eprintln!("Restoration startup task failed: {error}");
        "Unable to reload launcher state for restoration.".to_string()
    })?
}

pub(crate) fn classify_configuration_io_error(error: &io::Error) -> StartupFailure {
    if error.kind() == io::ErrorKind::NotFound {
        StartupFailure {
            code: "configurationMissing",
            message: "Launcher settings are not present yet. Default settings will be used.",
            retryable: true,
        }
    } else {
        StartupFailure::configuration_unreadable()
    }
}

#[cfg(test)]
mod tests {
    use super::{
        classify_configuration_io_error, ensure_startup_directory, prepare_startup_directories,
        validate_config_preferences, StartupFailure,
    };
    use crate::settings::LauncherConfig;
    use std::fs;
    use std::io;
    use std::path::{Path, PathBuf};

    struct TestDirectory(PathBuf);

    impl TestDirectory {
        fn new() -> Self {
            let path =
                std::env::temp_dir().join(format!("fable-startup-test-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn required_application_directories_are_created_and_usable() {
        let directory = TestDirectory::new();
        let data = directory.0.join("new-app-data");
        let instances = prepare_startup_directories(&data).unwrap();
        assert!(data.is_dir());
        assert!(instances.is_dir());
        ensure_startup_directory(&data).unwrap();
    }

    #[test]
    fn a_missing_launcher_configuration_uses_defaults_without_creating_a_file() {
        let directory = TestDirectory::new();
        let config_path = directory.0.join("launcher.json");
        let config = crate::settings::read_launcher_config_at(&config_path).unwrap();
        assert_eq!(
            classify_configuration_io_error(&io::Error::from(io::ErrorKind::NotFound)).code,
            "configurationMissing"
        );
        assert!(!config_path.exists());
        assert_eq!(config.preferences, LauncherConfig::default().preferences);
        validate_config_preferences(&config).unwrap();
    }

    #[test]
    fn malformed_settings_are_not_overwritten() {
        let directory = TestDirectory::new();
        let config_path = directory.0.join("launcher.json");
        let original = br#"{"preferences":{"defaultMemoryMinMb": invalid}}"#;
        fs::write(&config_path, original).unwrap();

        let result = crate::settings::read_launcher_config_at(&config_path);
        assert_eq!(result.unwrap_err().code, "configurationMalformed");
        assert_eq!(fs::read(config_path).unwrap(), original);
        assert_eq!(
            StartupFailure::configuration_malformed().code,
            "configurationMalformed"
        );
    }

    #[test]
    fn unexpected_configuration_io_errors_are_not_classified_as_missing() {
        let permission = io::Error::from(io::ErrorKind::PermissionDenied);
        let other = io::Error::from(io::ErrorKind::Other);
        assert_eq!(
            classify_configuration_io_error(&permission).code,
            "configurationUnreadable"
        );
        assert_eq!(
            classify_configuration_io_error(&other).code,
            "configurationUnreadable"
        );
        assert_ne!(
            classify_configuration_io_error(&permission).code,
            "configurationMissing"
        );
    }

    #[test]
    fn an_unreadable_configuration_path_is_not_treated_as_a_missing_file() {
        let directory = TestDirectory::new();
        let config_path = directory.0.join("launcher.json");
        fs::create_dir(&config_path).unwrap();
        let error = fs::read(&config_path).unwrap_err();
        assert_eq!(
            classify_configuration_io_error(&error).code,
            "configurationUnreadable"
        );
        assert_eq!(
            crate::settings::read_launcher_config_at(&config_path)
                .unwrap_err()
                .code,
            "configurationUnreadable"
        );
    }

    #[test]
    fn invalid_required_preferences_fail_without_modifying_user_settings() {
        let directory = TestDirectory::new();
        let path = directory.0.join("launcher.json");
        let original = br#"{"preferences":{"defaultMemoryMinMb":4096,"defaultMemoryMaxMb":2048}}"#;
        fs::write(&path, original).unwrap();
        let config: LauncherConfig = serde_json::from_slice(original).unwrap();

        assert_eq!(
            validate_config_preferences(&config).unwrap_err().code,
            "configurationInvalid"
        );
        assert_eq!(fs::read(path).unwrap(), original);
    }

    #[test]
    fn startup_directory_creation_does_not_touch_sibling_user_data() {
        let directory = TestDirectory::new();
        let personal = directory.0.join("worlds");
        fs::create_dir(&personal).unwrap();
        fs::write(personal.join("world.dat"), b"keep").unwrap();

        prepare_startup_directories(&directory.0.join("app-data")).unwrap();

        assert_eq!(fs::read(personal.join("world.dat")).unwrap(), b"keep");
    }

    #[test]
    fn stale_updater_records_do_not_block_startup_directory_preparation() {
        let directory = TestDirectory::new();
        let installation = directory.0.join("manual-install");
        let recovery = installation.join(".fable-inno-update");
        fs::create_dir_all(&recovery).unwrap();
        let journal = recovery.join("old-transaction.json");
        let interrupted = recovery.join("old-transaction.json.part");
        fs::write(&journal, b"obsolete journal").unwrap();
        fs::write(&interrupted, b"interrupted journal").unwrap();

        let app_data = directory.0.join("app-data");
        prepare_startup_directories(&app_data).unwrap();

        assert!(journal.exists());
        assert!(interrupted.exists());
        assert!(app_data.join("instances").is_dir());
    }

    #[test]
    fn optional_network_metadata_is_not_a_startup_dependency() {
        let directory = TestDirectory::new();
        ensure_startup_directory(Path::new(&directory.0)).unwrap();
        assert!(!directory.0.join("version-manifest.json").exists());
    }
}
