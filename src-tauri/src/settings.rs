// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use tauri::Manager;

const DEFAULT_DOWNLOAD_CONCURRENCY: usize = 6;
const MAX_LIBRARY_GROUPS: usize = 100;
const MAX_LIBRARY_GROUP_NAME_LENGTH: usize = 40;
static LIBRARY_CONFIG_LOCK: Mutex<()> = Mutex::new(());
static SETTINGS_CONFIG_LOCK: Mutex<()> = Mutex::new(());

#[derive(Default)]
pub struct BetaWarningSession {
    dismissed_this_session: AtomicBool,
}

impl BetaWarningSession {
    pub(crate) fn should_show(&self, permanently_dismissed: bool) -> bool {
        !permanently_dismissed && !self.dismissed_this_session.load(Ordering::Relaxed)
    }

    fn dismiss_for_session(&self) {
        self.dismissed_this_session.store(true, Ordering::Relaxed);
    }
}

fn commit_permanent_beta_warning_dismissal(
    config: &mut LauncherConfig,
    session: &BetaWarningSession,
    persist: impl FnOnce(&LauncherConfig) -> Result<(), String>,
) -> Result<(), String> {
    if !config.beta_warning_permanently_dismissed {
        let mut updated_config = config.clone();
        updated_config.beta_warning_permanently_dismissed = true;
        persist(&updated_config)?;
        *config = updated_config;
    }
    session.dismiss_for_session();
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LibraryGroup {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct InstanceOrganization {
    pub group_ids: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_id: Option<String>,
    pub pinned: bool,
    pub favorite: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct LauncherPreferences {
    #[serde(
        default = "default_language_locale",
        deserialize_with = "deserialize_language_locale"
    )]
    pub language_locale: String,
    pub default_memory_min_mb: u32,
    pub default_memory_max_mb: u32,
    pub default_minecraft_directory: Option<String>,
    pub max_parallel_downloads: u32,
    pub toast_notifications_enabled: bool,
    pub show_success_notifications: bool,
    pub show_update_notifications: bool,
    pub show_download_notifications: bool,
    pub show_error_notifications: bool,
    pub reduced_motion: bool,
    pub minimize_to_tray_on_close: bool,
    #[serde(default = "default_true")]
    pub tray_hibernation_enabled: bool,
    pub minimize_to_tray_on_minecraft_launch: bool,
    pub restore_launcher_when_minecraft_closes: bool,
    #[serde(default, deserialize_with = "deserialize_bool_or_false")]
    pub automatically_open_instance_console: bool,
    pub discord_rich_presence_enabled: bool,
    pub automatic_updates_enabled: bool,
    pub automatic_update_checks_enabled: bool,
    pub analytics_enabled: bool,
    pub custom_accent_color: String,
    pub interface_scale_percent: u32,
    pub density_preset: String,
    pub library_card_size: String,
    pub show_tooltips: bool,
    pub animation_intensity: String,
    pub appearance_preset: String,
    pub high_contrast: bool,
    pub cape_preview_mode: String,
    pub cape_flying_preview: bool,
    pub cape_auto_rotate: bool,
    pub cape_rotation_speed_tenths: u32,
}

impl Default for LauncherPreferences {
    fn default() -> Self {
        Self {
            language_locale: default_language_locale(),
            default_memory_min_mb: 2048,
            default_memory_max_mb: 4096,
            default_minecraft_directory: None,
            max_parallel_downloads: DEFAULT_DOWNLOAD_CONCURRENCY as u32,
            toast_notifications_enabled: true,
            show_success_notifications: true,
            show_update_notifications: true,
            show_download_notifications: true,
            show_error_notifications: true,
            reduced_motion: false,
            minimize_to_tray_on_close: true,
            tray_hibernation_enabled: true,
            minimize_to_tray_on_minecraft_launch: true,
            restore_launcher_when_minecraft_closes: true,
            automatically_open_instance_console: false,
            discord_rich_presence_enabled: true,
            automatic_updates_enabled: true,
            automatic_update_checks_enabled: true,
            analytics_enabled: true,
            custom_accent_color: "#808080".to_string(),
            interface_scale_percent: 100,
            density_preset: "comfortable".to_string(),
            library_card_size: "small".to_string(),
            show_tooltips: true,
            animation_intensity: "full".to_string(),
            appearance_preset: "default".to_string(),
            high_contrast: false,
            cape_preview_mode: "cape".to_string(),
            cape_flying_preview: false,
            cape_auto_rotate: true,
            cape_rotation_speed_tenths: 5,
        }
    }
}

fn default_language_locale() -> String {
    "en".to_string()
}

fn default_true() -> bool {
    true
}

fn normalize_language_locale(locale: &mut String) {
    if !matches!(locale.as_str(), "en" | "es" | "de" | "ru" | "pt-BR") {
        *locale = default_language_locale();
    }
}

fn deserialize_language_locale<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = serde_json::Value::deserialize(deserializer)?;
    let locale = value.as_str().unwrap_or("en");
    let mut normalized = locale.to_string();
    normalize_language_locale(&mut normalized);
    Ok(normalized)
}

fn deserialize_bool_or_false<'de, D>(deserializer: D) -> Result<bool, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(serde_json::Value::deserialize(deserializer)?
        .as_bool()
        .unwrap_or(false))
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LauncherConfig {
    pub preferred_java_path: Option<String>,
    #[serde(default)]
    pub preferred_java_source: crate::java::JavaSource,
    pub preferred_minecraft_version: Option<String>,
    #[serde(default)]
    pub beta_warning_permanently_dismissed: bool,
    pub accounts: Vec<crate::auth::Account>,
    pub active_account_id: Option<String>,
    #[serde(
        default,
        rename = "offlineProfile",
        skip_serializing_if = "Option::is_none"
    )]
    legacy_offline_profile: Option<crate::offline::OfflineProfile>,
    #[serde(
        default,
        rename = "microsoftAccounts",
        skip_serializing_if = "Vec::is_empty"
    )]
    legacy_microsoft_accounts: Vec<crate::auth::MicrosoftAccountSummary>,
    pub notifications: Vec<crate::notifications::LauncherNotification>,
    pub notification_dedupe_keys: Vec<String>,
    pub preferences: LauncherPreferences,
    pub library_groups: Vec<LibraryGroup>,
    pub instance_organization: HashMap<String, InstanceOrganization>,
}

impl LauncherConfig {
    pub(crate) fn migrate_legacy_accounts(&mut self) -> bool {
        let mut migrated = false;
        if let Some(profile) = self.legacy_offline_profile.take() {
            let already_stored = self.accounts.iter().any(|account| {
                account.id() == profile.id
                    || account.offline_profile().is_some_and(|existing| {
                        existing.username.eq_ignore_ascii_case(&profile.username)
                    })
            });
            if !already_stored {
                self.accounts.insert(0, profile.into());
            }
            migrated = true;
        }
        for account in self.legacy_microsoft_accounts.drain(..) {
            if !self.accounts.iter().any(|saved| saved.id() == account.id) {
                self.accounts.push(account.into());
            }
            migrated = true;
        }
        migrated
    }
}

fn config_path(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let directory = app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?;
    fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
    Ok(directory.join("launcher.json"))
}

#[tauri::command]
pub fn get_launcher_config(app: tauri::AppHandle) -> Result<LauncherConfig, String> {
    read_launcher_config(&app)
}

#[tauri::command]
pub fn set_tray_hibernation_enabled(
    app: tauri::AppHandle,
    enabled: bool,
) -> Result<LauncherConfig, String> {
    let guard = SETTINGS_CONFIG_LOCK
        .lock()
        .map_err(|_| "Unable to update Tray Hibernation preference.".to_string())?;
    let previous_config = read_launcher_config(&app)?;
    let mut config = previous_config.clone();
    if config.preferences.tray_hibernation_enabled != enabled {
        config.preferences.tray_hibernation_enabled = enabled;
        write_launcher_config(&app, &config)?;
    }
    if let Err(error) = crate::tray::configure_from_app(&app, &config.preferences) {
        let rollback_error = write_launcher_config(&app, &previous_config).err();
        let restore_error =
            crate::tray::configure_from_app(&app, &previous_config.preferences).err();
        drop(guard);
        return Err(match (rollback_error, restore_error) {
            (None, None) => format!("Unable to apply Tray Hibernation preference: {error}"),
            (Some(rollback), None) => format!(
                "Unable to apply Tray Hibernation preference: {error}; unable to restore saved settings: {rollback}"
            ),
            (None, Some(restore)) => format!(
                "Unable to apply Tray Hibernation preference: {error}; unable to restore native lifecycle state: {restore}"
            ),
            (Some(rollback), Some(restore)) => format!(
                "Unable to apply Tray Hibernation preference: {error}; unable to restore saved settings: {rollback}; unable to restore native lifecycle state: {restore}"
            ),
        });
    }
    drop(guard);
    Ok(config)
}

pub(crate) fn resolve_beta_warning_visibility(
    app: &tauri::AppHandle,
    config: &mut LauncherConfig,
    legacy_permanent_dismissal: bool,
) -> bool {
    if migrate_legacy_beta_warning_dismissal(config, legacy_permanent_dismissal) {
        if let Err(error) = write_launcher_config(app, config) {
            eprintln!("Unable to migrate the saved beta warning dismissal: {error}");
        }
    }

    app.state::<BetaWarningSession>()
        .should_show(config.beta_warning_permanently_dismissed)
}

fn migrate_legacy_beta_warning_dismissal(
    config: &mut LauncherConfig,
    legacy_permanent_dismissal: bool,
) -> bool {
    if legacy_permanent_dismissal && !config.beta_warning_permanently_dismissed {
        config.beta_warning_permanently_dismissed = true;
        true
    } else {
        false
    }
}

#[tauri::command]
pub fn dismiss_beta_warning_for_session(
    window: tauri::WebviewWindow,
    session: tauri::State<'_, BetaWarningSession>,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Only the main Fable window may dismiss the beta warning.".to_string());
    }
    session.dismiss_for_session();
    Ok(())
}

#[tauri::command]
pub fn dismiss_beta_warning_permanently(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    session: tauri::State<'_, BetaWarningSession>,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Only the main Fable window may dismiss the beta warning.".to_string());
    }

    let mut config = read_launcher_config(&app).map_err(|error| {
        eprintln!("Unable to load launcher settings for beta warning dismissal: {error}");
        format!("Unable to load launcher settings: {error}")
    })?;
    commit_permanent_beta_warning_dismissal(&mut config, &session, |updated_config| {
        write_launcher_config(&app, updated_config)
    })
    .map_err(|error| {
        eprintln!("Unable to persist permanent beta warning dismissal: {error}");
        format!("Unable to save the permanent beta warning preference: {error}")
    })
}

fn normalize_library_groups(groups: Vec<LibraryGroup>) -> Result<Vec<LibraryGroup>, String> {
    if groups.len() > MAX_LIBRARY_GROUPS {
        return Err(format!("You can create up to {MAX_LIBRARY_GROUPS} groups."));
    }
    let mut ids = HashSet::new();
    let mut names = HashSet::new();
    groups
        .into_iter()
        .map(|mut group| {
            group.id = group.id.trim().to_string();
            group.name = group.name.trim().to_string();
            if group.id.is_empty() || group.id.len() > 64 || !ids.insert(group.id.clone()) {
                return Err("Library groups contain an invalid or duplicate identifier.".to_string());
            }
            if group.name.is_empty()
                || group.name.chars().count() > MAX_LIBRARY_GROUP_NAME_LENGTH
                || group.name.eq_ignore_ascii_case("ungrouped")
                || !names.insert(group.name.to_lowercase())
            {
                return Err(format!(
                    "Group names must be unique, non-empty, not reserved, and no longer than {MAX_LIBRARY_GROUP_NAME_LENGTH} characters."
                ));
            }
            Ok(group)
        })
        .collect()
}

fn apply_library_groups(
    config: &mut LauncherConfig,
    groups: Vec<LibraryGroup>,
) -> Result<(), String> {
    let groups = normalize_library_groups(groups)?;
    let valid_ids: HashSet<String> = groups.iter().map(|group| group.id.clone()).collect();
    for organization in config.instance_organization.values_mut() {
        organization
            .group_ids
            .retain(|group_id| valid_ids.contains(group_id));
        organization.group_ids.sort();
        organization.group_ids.dedup();
        organization.group_id = organization.group_ids.first().cloned();
    }
    config.library_groups = groups;
    Ok(())
}

fn normalize_instance_group_memberships(config: &mut LauncherConfig) {
    for organization in config.instance_organization.values_mut() {
        if organization.group_ids.is_empty() {
            if let Some(group_id) = organization.group_id.clone() {
                organization.group_ids.push(group_id);
            }
        }
        organization.group_ids.sort();
        organization.group_ids.dedup();
        organization.group_id = organization.group_ids.first().cloned();
    }
}

#[tauri::command]
pub fn save_library_groups(
    app: tauri::AppHandle,
    groups: Vec<LibraryGroup>,
) -> Result<LauncherConfig, String> {
    let _guard = LIBRARY_CONFIG_LOCK
        .lock()
        .map_err(|_| "Unable to update Library groups.".to_string())?;
    let mut config = read_launcher_config(&app)?;
    apply_library_groups(&mut config, groups)?;
    write_launcher_config(&app, &config)?;
    Ok(config)
}

#[tauri::command]
pub fn set_instance_organization(
    app: tauri::AppHandle,
    instance_id: String,
    group_ids: Vec<String>,
    pinned: bool,
    favorite: Option<bool>,
) -> Result<LauncherConfig, String> {
    let instance_id = instance_id.trim();
    if uuid::Uuid::parse_str(instance_id).is_err() {
        return Err("Choose a valid Minecraft instance.".to_string());
    }
    let path = config_path(&app)?;
    let _guard = LIBRARY_CONFIG_LOCK
        .lock()
        .map_err(|_| "Unable to update Library organization.".to_string())?;
    crate::instances::validate_instance_exists(&app, instance_id)?;
    set_instance_organization_unlocked(&path, instance_id, group_ids, pinned, favorite)
}

#[cfg(test)]
fn set_instance_organization_at(
    path: &Path,
    instance_id: &str,
    group_ids: Vec<String>,
    pinned: bool,
    favorite: Option<bool>,
) -> Result<LauncherConfig, String> {
    let _guard = LIBRARY_CONFIG_LOCK
        .lock()
        .map_err(|_| "Unable to update Library organization.".to_string())?;
    set_instance_organization_unlocked(path, instance_id, group_ids, pinned, favorite)
}

fn set_instance_organization_unlocked(
    path: &Path,
    instance_id: &str,
    group_ids: Vec<String>,
    pinned: bool,
    favorite: Option<bool>,
) -> Result<LauncherConfig, String> {
    let mut config =
        read_launcher_config_at(path).map_err(|failure| failure.message.to_string())?;
    let valid_group_ids: HashSet<&str> = config
        .library_groups
        .iter()
        .map(|group| group.id.as_str())
        .collect();
    if group_ids
        .iter()
        .any(|id| !valid_group_ids.contains(id.as_str()))
    {
        return Err("Choose a group that exists in the Library.".to_string());
    }
    let mut group_ids = group_ids;
    group_ids.sort();
    group_ids.dedup();
    let current = config
        .instance_organization
        .get(instance_id)
        .cloned()
        .unwrap_or_default();
    config.instance_organization.insert(
        instance_id.to_string(),
        InstanceOrganization {
            group_id: group_ids.first().cloned(),
            group_ids,
            pinned,
            favorite: favorite.unwrap_or(current.favorite),
        },
    );
    write_launcher_config_at(path, &config)?;
    Ok(config)
}

pub(crate) fn remove_instance_organization(
    app: &tauri::AppHandle,
    instance_id: &str,
) -> Result<(), String> {
    let path = config_path(app)?;
    remove_instance_organization_at(&path, instance_id)
}

fn remove_instance_organization_at(path: &Path, instance_id: &str) -> Result<(), String> {
    let _guard = LIBRARY_CONFIG_LOCK
        .lock()
        .map_err(|_| "Unable to update Library organization.".to_string())?;
    let mut config =
        read_launcher_config_at(path).map_err(|failure| failure.message.to_string())?;
    if config.instance_organization.remove(instance_id).is_some() {
        write_launcher_config_at(path, &config)?;
    }
    Ok(())
}

pub(crate) fn read_launcher_config(app: &tauri::AppHandle) -> Result<LauncherConfig, String> {
    let path = config_path(app)?;
    read_launcher_config_at(&path).map_err(|failure| failure.message.to_string())
}

pub(crate) fn read_launcher_config_at(
    path: &Path,
) -> Result<LauncherConfig, crate::startup::StartupFailure> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) => {
            let failure = crate::startup::classify_configuration_io_error(&error);
            if failure.code == "configurationMissing" {
                return Ok(LauncherConfig::default());
            }
            eprintln!("Unable to read launcher configuration ({}).", error.kind());
            return Err(failure);
        }
    };
    let config: LauncherConfig = serde_json::from_slice(&bytes).map_err(|error| {
        eprintln!(
            "Invalid launcher configuration at line {}, column {}.",
            error.line(),
            error.column()
        );
        crate::startup::StartupFailure::configuration_malformed()
    })?;
    if let Err(error) = migrate_language_preference_at(path, &bytes) {
        eprintln!("Unable to persist launcher language migration: {error}");
    }
    Ok(normalize_launcher_config(config))
}

fn migrate_language_preference_at(path: &Path, original: &[u8]) -> Result<(), String> {
    let mut document: serde_json::Value =
        serde_json::from_slice(original).map_err(|error| error.to_string())?;
    let Some(preferences) = document
        .get_mut("preferences")
        .and_then(serde_json::Value::as_object_mut)
    else {
        return Ok(());
    };
    let Some(saved_locale) = preferences.get("languageLocale") else {
        return Ok(());
    };
    if matches!(
        saved_locale.as_str(),
        Some("en" | "es" | "de" | "ru" | "pt-BR")
    ) {
        return Ok(());
    }

    preferences.insert(
        "languageLocale".to_string(),
        serde_json::Value::String("en".to_string()),
    );
    let temporary_path = path.with_file_name(format!("launcher-{}.tmp", uuid::Uuid::new_v4()));
    let bytes = serde_json::to_vec_pretty(&document).map_err(|error| error.to_string())?;
    fs::write(&temporary_path, bytes).map_err(|error| error.to_string())?;
    if let Err(error) = crate::system::atomic_replace(&temporary_path, path) {
        let _ = fs::remove_file(&temporary_path);
        return Err(error.to_string());
    }
    Ok(())
}

fn normalize_launcher_config(mut config: LauncherConfig) -> LauncherConfig {
    normalize_language_locale(&mut config.preferences.language_locale);
    config
        .library_groups
        .retain(|group| !group.name.trim().eq_ignore_ascii_case("ungrouped"));
    normalize_instance_group_memberships(&mut config);
    let valid_ids: HashSet<&str> = config
        .library_groups
        .iter()
        .map(|group| group.id.as_str())
        .collect();
    for organization in config.instance_organization.values_mut() {
        organization
            .group_ids
            .retain(|group_id| valid_ids.contains(group_id.as_str()));
        organization.group_id = organization.group_ids.first().cloned();
    }
    config
}

pub(crate) fn read_launcher_config_at_for_startup(
    path: &Path,
) -> Result<(LauncherConfig, bool), crate::startup::StartupFailure> {
    match read_launcher_config_at(path) {
        Ok(config) => Ok((config, false)),
        Err(failure) if failure.code == "configurationMalformed" => {
            let bytes = fs::read(path)
                .map_err(|error| crate::startup::classify_configuration_io_error(&error))?;
            let mut value: serde_json::Value = serde_json::from_slice(&bytes)
                .map_err(|_| crate::startup::StartupFailure::configuration_malformed())?;
            let Some(object) = value.as_object_mut() else {
                return Err(crate::startup::StartupFailure::configuration_malformed());
            };
            let account_fields = [
                "accounts",
                "activeAccountId",
                "offlineProfile",
                "microsoftAccounts",
            ];
            if !account_fields
                .iter()
                .any(|field| object.contains_key(*field))
            {
                return Err(failure);
            }
            for field in account_fields {
                object.remove(field);
            }
            let config: LauncherConfig = serde_json::from_value(value)
                .map_err(|_| crate::startup::StartupFailure::configuration_malformed())?;
            let config = normalize_launcher_config(config);
            eprintln!(
                "Account data could not be loaded during startup; the settings file was preserved."
            );
            Ok((config, true))
        }
        Err(failure) => Err(failure),
    }
}

fn validate_preferences_values(
    preferences: &LauncherPreferences,
    recommended_max_mb: u32,
) -> Result<(), String> {
    if preferences.default_memory_min_mb < 512
        || preferences.default_memory_max_mb < preferences.default_memory_min_mb
        || preferences.default_memory_max_mb > recommended_max_mb
    {
        return Err(format!(
            "Memory defaults must be at least 512 MB and no greater than the recommended system maximum of {recommended_max_mb} MB."
        ));
    }
    if !(1..=16).contains(&preferences.max_parallel_downloads) {
        return Err("Concurrent downloads must be between 1 and 16.".to_string());
    }
    if !matches!(
        preferences.language_locale.as_str(),
        "en" | "es" | "de" | "ru" | "pt-BR"
    ) {
        return Err("Choose a supported language preference.".to_string());
    }
    if let Some(path) = preferences.default_minecraft_directory.as_deref() {
        validate_directory_path(path)?;
    }
    if !matches!(
        preferences.density_preset.as_str(),
        "compact" | "comfortable" | "spacious"
    ) || !matches!(
        preferences.library_card_size.as_str(),
        "small" | "medium" | "large"
    ) || !matches!(
        preferences.animation_intensity.as_str(),
        "full" | "reduced" | "off"
    ) || !matches!(
        preferences.appearance_preset.as_str(),
        "default" | "compact" | "spacious" | "high_contrast"
    ) || !matches!(preferences.cape_preview_mode.as_str(), "cape" | "elytra")
    {
        return Err("Choose a supported appearance preference.".to_string());
    }
    if !(1..=15).contains(&preferences.cape_rotation_speed_tenths) {
        return Err("Cape preview rotation speed must be between 0.1 and 1.5.".to_string());
    }
    if preferences.custom_accent_color.len() != 7
        || !preferences.custom_accent_color.starts_with('#')
        || !preferences.custom_accent_color[1..]
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit())
    {
        return Err("Accent color must be a six-digit hexadecimal color.".to_string());
    }
    if !(80..=120).contains(&preferences.interface_scale_percent) {
        return Err("Interface scale must be between 80% and 120%.".to_string());
    }
    Ok(())
}

fn validate_preference_update(
    preferences: &LauncherPreferences,
    current: &LauncherPreferences,
    recommended_max_mb: u32,
) -> Result<(), String> {
    let memory_is_unchanged = preferences.default_memory_min_mb == current.default_memory_min_mb
        && preferences.default_memory_max_mb == current.default_memory_max_mb;
    validate_preferences_values(
        preferences,
        if memory_is_unchanged {
            preferences.default_memory_max_mb
        } else {
            recommended_max_mb
        },
    )
}

pub(crate) fn resolve_memory_defaults(
    preferences: &LauncherPreferences,
    total_memory_mb: u32,
    recommended_max_mb: u32,
) -> (u32, u32) {
    let maximum = preferences
        .default_memory_max_mb
        .min(recommended_max_mb)
        .min(total_memory_mb);
    let minimum = preferences.default_memory_min_mb.min(maximum);
    (minimum, maximum)
}

pub(crate) fn resolve_instance_java_path(
    instance_java_path: Option<String>,
    preferred_java_path: Option<String>,
) -> Option<String> {
    instance_java_path.or(preferred_java_path)
}

fn validate_directory_path(path: &str) -> Result<PathBuf, String> {
    let directory = Path::new(path);
    if !directory.is_absolute()
        || directory
            .components()
            .any(|component| matches!(component, Component::ParentDir))
    {
        return Err(
            "Choose an existing absolute Minecraft directory without parent traversal.".to_string(),
        );
    }
    if !directory.is_dir() {
        return Err("The selected Minecraft directory does not exist.".to_string());
    }
    directory
        .canonicalize()
        .map_err(|_| "Unable to validate the selected Minecraft directory.".to_string())
}

fn validate_writable_directory(path: &str) -> Result<String, String> {
    let directory = validate_directory_path(path)?;
    let probe = directory.join(format!(".fable-write-check-{}", uuid::Uuid::new_v4()));
    let file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)
        .map_err(|_| "Fable cannot write to the selected Minecraft directory.".to_string())?;
    drop(file);
    fs::remove_file(probe)
        .map_err(|_| "Unable to clean up the Minecraft directory validation file.".to_string())?;
    Ok(directory.to_string_lossy().into_owned())
}

#[tauri::command]
pub fn set_launcher_preferences(
    app: tauri::AppHandle,
    mut preferences: LauncherPreferences,
) -> Result<LauncherConfig, String> {
    let _guard = SETTINGS_CONFIG_LOCK
        .lock()
        .map_err(|_| "Unable to update launcher settings.".to_string())?;
    let mut config = read_launcher_config(&app)?;
    normalize_language_locale(&mut preferences.language_locale);
    let recommended_max_mb = crate::system::get_system_memory().recommended_max_mb;
    validate_preference_update(&preferences, &config.preferences, recommended_max_mb)?;
    if let Some(path) = preferences.default_minecraft_directory.as_deref() {
        preferences.default_minecraft_directory = Some(validate_writable_directory(path)?);
    }

    config.preferences = preferences;
    write_launcher_config(&app, &config)?;
    crate::discord_presence::configure_from_app(
        &app,
        config.preferences.discord_rich_presence_enabled,
    );
    if let Err(error) = crate::tray::configure_from_app(&app, &config.preferences) {
        eprintln!("Unable to apply tray settings: {error}");
    }
    if let Some(analytics) = app.try_state::<crate::analytics::AnalyticsService>() {
        analytics.set_consent(config.preferences.analytics_enabled);
    }
    if let Some(services) = app.try_state::<crate::background_services::BackgroundServices>() {
        services.set_automatic_update_checks_enabled(
            config.preferences.automatic_update_checks_enabled,
        );
    }
    Ok(config)
}

#[tauri::command]
pub async fn save_launcher_settings(
    app: tauri::AppHandle,
    mut preferences: LauncherPreferences,
    preferred_java_path: Option<String>,
    preferred_java_source: crate::java::JavaSource,
    preferred_minecraft_version: Option<String>,
) -> Result<LauncherConfig, String> {
    let mut config = read_launcher_config(&app)?;
    normalize_language_locale(&mut preferences.language_locale);
    let recommended_max_mb = crate::system::get_system_memory().recommended_max_mb;
    validate_preference_update(&preferences, &config.preferences, recommended_max_mb)?;
    if let Some(path) = preferences.default_minecraft_directory.as_deref() {
        preferences.default_minecraft_directory = Some(validate_writable_directory(path)?);
    }

    let java_changed = preferred_java_path != config.preferred_java_path;
    if java_changed {
        if let Some(path) = preferred_java_path.as_deref() {
            let app_for_discovery = app.clone();
            let runtimes = tauri::async_runtime::spawn_blocking(move || {
                crate::java::get_java_runtimes(&app_for_discovery)
            })
            .await
            .map_err(|error| format!("Java discovery task failed: {error}"))?;
            if !runtimes.iter().any(|runtime| runtime.path == path) {
                return Err("Select a detected Java runtime.".to_string());
            }
        }
    }

    if preferred_minecraft_version != config.preferred_minecraft_version {
        if let Some(version_id) = preferred_minecraft_version.as_deref() {
            let versions = crate::minecraft::get_versions(&app, false).await?;
            if !versions.iter().any(|version| version.id == version_id) {
                return Err("Choose an official Minecraft release.".to_string());
            }
        }
    }

    preferences.reduced_motion = preferences.animation_intensity != "full";
    let guard = SETTINGS_CONFIG_LOCK
        .lock()
        .map_err(|_| "Unable to update launcher settings.".to_string())?;
    config = read_launcher_config(&app)?;
    config.preferences = preferences;
    config.preferred_java_path = preferred_java_path;
    config.preferred_java_source = preferred_java_source;
    config.preferred_minecraft_version = preferred_minecraft_version;
    write_launcher_config(&app, &config)?;
    crate::discord_presence::configure_from_app(
        &app,
        config.preferences.discord_rich_presence_enabled,
    );
    if let Err(error) = crate::tray::configure_from_app(&app, &config.preferences) {
        eprintln!("Unable to apply tray settings: {error}");
    }
    drop(guard);
    if let Some(analytics) = app.try_state::<crate::analytics::AnalyticsService>() {
        analytics.set_consent(config.preferences.analytics_enabled);
    }
    if let Some(services) = app.try_state::<crate::background_services::BackgroundServices>() {
        services.set_automatic_update_checks_enabled(
            config.preferences.automatic_update_checks_enabled,
        );
    }
    Ok(config)
}

fn reset_launcher_preferences(config: &mut LauncherConfig) {
    config.preferred_java_path = None;
    config.preferred_minecraft_version = None;
    config.preferences = LauncherPreferences::default();
}

#[tauri::command]
pub fn reset_launcher_settings(app: tauri::AppHandle) -> Result<LauncherConfig, String> {
    let _guard = SETTINGS_CONFIG_LOCK
        .lock()
        .map_err(|_| "Unable to reset launcher settings.".to_string())?;
    let mut config = read_launcher_config(&app)?;
    reset_launcher_preferences(&mut config);
    write_launcher_config(&app, &config)?;
    crate::discord_presence::configure_from_app(
        &app,
        config.preferences.discord_rich_presence_enabled,
    );
    if let Err(error) = crate::tray::configure_from_app(&app, &config.preferences) {
        eprintln!("Unable to apply reset tray settings: {error}");
    }
    if let Some(analytics) = app.try_state::<crate::analytics::AnalyticsService>() {
        analytics.set_consent(config.preferences.analytics_enabled);
    }
    if let Some(services) = app.try_state::<crate::background_services::BackgroundServices>() {
        services.set_automatic_update_checks_enabled(
            config.preferences.automatic_update_checks_enabled,
        );
    }
    Ok(config)
}

pub(crate) fn download_concurrency(app: &tauri::AppHandle) -> usize {
    read_launcher_config(app)
        .map(|config| config.preferences.max_parallel_downloads as usize)
        .unwrap_or(DEFAULT_DOWNLOAD_CONCURRENCY)
        .clamp(1, 16)
}

#[tauri::command]
pub async fn set_preferred_java(
    app: tauri::AppHandle,
    java_path: Option<String>,
) -> Result<LauncherConfig, String> {
    if let Some(path) = java_path.as_ref() {
        let app_for_discovery = app.clone();
        let runtimes = tauri::async_runtime::spawn_blocking(move || {
            crate::java::get_java_runtimes(&app_for_discovery)
        })
        .await
        .map_err(|error| format!("Java discovery task failed: {error}"))?;
        if !runtimes.iter().any(|runtime| runtime.path == *path) {
            return Err("Select a detected Java runtime.".to_string());
        }
    }
    let mut config = read_launcher_config(&app)?;
    config.preferred_java_path = java_path;
    write_launcher_config(&app, &config)?;
    Ok(config)
}

#[tauri::command]
pub fn set_preferred_java_source(
    app: tauri::AppHandle,
    source: crate::java::JavaSource,
) -> Result<LauncherConfig, String> {
    let mut config = read_launcher_config(&app)?;
    config.preferred_java_source = source;
    write_launcher_config(&app, &config)?;
    Ok(config)
}

#[tauri::command]
pub async fn set_preferred_minecraft_version(
    app: tauri::AppHandle,
    version_id: String,
) -> Result<LauncherConfig, String> {
    let versions = crate::minecraft::get_versions(&app, false).await?;
    if !versions.iter().any(|version| version.id == version_id) {
        return Err("Choose an official Minecraft release.".to_string());
    }
    let mut config = read_launcher_config(&app)?;
    config.preferred_minecraft_version = Some(version_id);
    write_launcher_config(&app, &config)?;
    Ok(config)
}

pub(crate) fn write_launcher_config(
    app: &tauri::AppHandle,
    config: &LauncherConfig,
) -> Result<(), String> {
    let path = config_path(app)?;
    write_launcher_config_at(&path, config)
}

fn write_launcher_config_at(path: &Path, config: &LauncherConfig) -> Result<(), String> {
    let temporary_path = path.with_file_name(format!("launcher-{}.tmp", uuid::Uuid::new_v4()));
    let bytes = serde_json::to_vec_pretty(&config).map_err(|error| error.to_string())?;
    fs::write(&temporary_path, bytes).map_err(|error| error.to_string())?;
    crate::system::atomic_replace(&temporary_path, &path).map_err(|error| error.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        apply_library_groups, commit_permanent_beta_warning_dismissal,
        migrate_legacy_beta_warning_dismissal, normalize_instance_group_memberships,
        normalize_launcher_config, normalize_library_groups, read_launcher_config_at,
        read_launcher_config_at_for_startup, remove_instance_organization_at,
        reset_launcher_preferences, resolve_instance_java_path, resolve_memory_defaults,
        set_instance_organization_at, validate_directory_path, validate_preference_update,
        validate_preferences_values, write_launcher_config_at, BetaWarningSession,
        InstanceOrganization, LauncherConfig, LauncherPreferences, LibraryGroup,
    };
    use crate::notifications::{LauncherNotification, NotificationDestination};
    use std::fs;
    use std::path::Path;
    use std::process::Command;

    #[test]
    fn older_launcher_settings_load_without_an_offline_profile() {
        let config: LauncherConfig = serde_json::from_str(
            r#"{"preferredJavaPath":null,"preferredMinecraftVersion":"1.21.8"}"#,
        )
        .unwrap();
        assert!(config.accounts.is_empty());
        assert!(config.notifications.is_empty());
        assert!(config.notification_dedupe_keys.is_empty());
        assert_eq!(config.preferences, LauncherPreferences::default());
        assert!(config.library_groups.is_empty());
        assert!(config.instance_organization.is_empty());
    }

    #[test]
    fn startup_recovers_from_invalid_account_fields_without_changing_the_settings_file() {
        let directory =
            std::env::temp_dir().join(format!("fable-account-recovery-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("launcher.json");
        let original = br#"{"preferences":{"discordRichPresenceEnabled":false},"accounts":"invalid","activeAccountId":12}"#;
        fs::write(&path, original).unwrap();

        assert!(read_launcher_config_at(&path).is_err());
        let (config, account_data_invalid) = read_launcher_config_at_for_startup(&path).unwrap();

        assert!(account_data_invalid);
        assert!(config.accounts.is_empty());
        assert!(!config.preferences.discord_rich_presence_enabled);
        assert_eq!(fs::read(&path).unwrap(), original);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn startup_does_not_recover_a_malformed_settings_document() {
        let directory =
            std::env::temp_dir().join(format!("fable-settings-recovery-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("launcher.json");
        let original = br#"{"preferences":{},"accounts":["truncated"]"#;
        fs::write(&path, original).unwrap();

        assert!(read_launcher_config_at_for_startup(&path).is_err());
        assert_eq!(fs::read(&path).unwrap(), original);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn new_behavior_discord_and_analytics_preferences_default_on() {
        let defaults = LauncherPreferences::default();
        assert!(defaults.minimize_to_tray_on_close);
        assert!(defaults.minimize_to_tray_on_minecraft_launch);
        assert!(defaults.restore_launcher_when_minecraft_closes);
        assert!(!defaults.automatically_open_instance_console);
        assert!(defaults.discord_rich_presence_enabled);
        assert!(defaults.automatic_updates_enabled);
        assert!(defaults.automatic_update_checks_enabled);
        assert!(defaults.analytics_enabled);

        let config = LauncherConfig::default();
        let serialized = serde_json::to_value(&config).unwrap();
        assert_eq!(
            serialized["preferences"]["discordRichPresenceEnabled"],
            serde_json::Value::Bool(true)
        );
        let restored: LauncherConfig = serde_json::from_value(serialized).unwrap();
        assert!(restored.preferences.discord_rich_presence_enabled);
        assert!(restored.preferences.analytics_enabled);
    }

    #[test]
    fn missing_behavior_preferences_use_defaults_and_explicit_discord_opt_out_is_preserved() {
        let legacy: LauncherConfig =
            serde_json::from_str(r#"{"preferences":{"discordRichPresenceEnabled":false}}"#)
                .unwrap();
        assert!(legacy.preferences.minimize_to_tray_on_close);
        assert!(legacy.preferences.minimize_to_tray_on_minecraft_launch);
        assert!(legacy.preferences.restore_launcher_when_minecraft_closes);
        assert!(!legacy.preferences.discord_rich_presence_enabled);
        assert!(legacy.preferences.analytics_enabled);
    }

    #[test]
    fn tray_hibernation_defaults_on_and_preserves_explicit_values() {
        let missing: LauncherPreferences =
            serde_json::from_str(r#"{"languageLocale":"en"}"#).unwrap();
        let disabled: LauncherPreferences =
            serde_json::from_str(r#"{"trayHibernationEnabled":false}"#).unwrap();
        let enabled: LauncherPreferences =
            serde_json::from_str(r#"{"trayHibernationEnabled":true}"#).unwrap();

        assert!(LauncherPreferences::default().tray_hibernation_enabled);
        assert!(missing.tray_hibernation_enabled);
        assert!(!disabled.tray_hibernation_enabled);
        assert!(enabled.tray_hibernation_enabled);

        let serialized = serde_json::to_value(disabled).unwrap();
        let restored: LauncherPreferences = serde_json::from_value(serialized).unwrap();
        assert!(!restored.tray_hibernation_enabled);
    }

    #[test]
    fn explicit_analytics_opt_out_is_preserved_when_loading_preferences() {
        let config: LauncherConfig =
            serde_json::from_str(r#"{"preferences":{"analyticsEnabled":false}}"#).unwrap();

        assert!(!config.preferences.analytics_enabled);
    }

    #[test]
    fn analytics_preference_is_persisted_through_launcher_config_roundtrip() {
        let directory = std::env::temp_dir().join(format!(
            "fable-analytics-preference-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("launcher.json");
        let mut config = LauncherConfig::default();
        config.preferences.analytics_enabled = false;

        write_launcher_config_at(&path, &config).unwrap();
        let restored = read_launcher_config_at(&path).unwrap();

        assert!(!restored.preferences.analytics_enabled);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn beta_warning_continue_survives_webview_recreation_but_resets_for_a_new_process() {
        let session = BetaWarningSession::default();
        assert!(session.should_show(false));

        session.dismiss_for_session();
        for _ in 0..20 {
            assert!(!session.should_show(false));
        }

        assert!(BetaWarningSession::default().should_show(false));
    }

    #[test]
    fn permanent_beta_warning_dismissal_survives_settings_reload_and_new_process() {
        let legacy: LauncherConfig = serde_json::from_str(r#"{"preferences":{}}"#).unwrap();
        assert!(!legacy.beta_warning_permanently_dismissed);

        let directory = std::env::temp_dir().join(format!(
            "fable-beta-warning-preference-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("launcher.json");
        let mut config = LauncherConfig::default();
        assert!(migrate_legacy_beta_warning_dismissal(&mut config, true));
        reset_launcher_preferences(&mut config);
        assert!(config.beta_warning_permanently_dismissed);

        write_launcher_config_at(&path, &config).unwrap();
        let restored = read_launcher_config_at(&path).unwrap();

        assert!(restored.beta_warning_permanently_dismissed);
        assert!(
            !BetaWarningSession::default().should_show(restored.beta_warning_permanently_dismissed)
        );
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn failed_permanent_beta_warning_write_does_not_acknowledge_dismissal() {
        let session = BetaWarningSession::default();
        let mut config = LauncherConfig::default();
        let result = commit_permanent_beta_warning_dismissal(&mut config, &session, |_| {
            Err("disk full".to_string())
        });

        assert_eq!(result, Err("disk full".to_string()));
        assert!(!config.beta_warning_permanently_dismissed);
        assert!(session.should_show(false));
    }

    #[test]
    fn beta_warning_session_and_permanent_preference_survive_real_process_boundaries() {
        let directory = std::env::temp_dir().join(format!(
            "fable-beta-warning-process-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("launcher.json");
        let mut config = LauncherConfig::default();
        let session = BetaWarningSession::default();
        session.dismiss_for_session();
        assert!(!session.should_show(false));

        write_launcher_config_at(&path, &config).unwrap();
        run_beta_warning_persistence_child(&path, true);

        config.beta_warning_permanently_dismissed = true;
        write_launcher_config_at(&path, &config).unwrap();
        run_beta_warning_persistence_child(&path, false);

        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn beta_warning_persistence_child() {
        let Some(path) = std::env::var_os("FABLE_BETA_WARNING_TEST_CONFIG") else {
            return;
        };
        let expected_show = std::env::var("FABLE_BETA_WARNING_EXPECTED_SHOW")
            .expect("child beta warning test requires its expected visibility")
            == "true";
        let config = read_launcher_config_at(Path::new(&path)).unwrap();

        assert_eq!(
            BetaWarningSession::default().should_show(config.beta_warning_permanently_dismissed),
            expected_show
        );
    }

    fn run_beta_warning_persistence_child(path: &Path, expected_show: bool) {
        let output = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "settings::tests::beta_warning_persistence_child",
                "--nocapture",
            ])
            .env("FABLE_BETA_WARNING_TEST_CONFIG", path)
            .env(
                "FABLE_BETA_WARNING_EXPECTED_SHOW",
                expected_show.to_string(),
            )
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "beta warning child process failed: {}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[test]
    fn console_auto_open_defaults_off_for_missing_or_invalid_saved_values() {
        for serialized in [
            r#"{"preferences":{}}"#,
            r#"{"preferences":{"automaticallyOpenInstanceConsole":null}}"#,
            r#"{"preferences":{"automaticallyOpenInstanceConsole":"true"}}"#,
            r#"{"preferences":{"automaticallyOpenInstanceConsole":1}}"#,
        ] {
            let config: LauncherConfig = serde_json::from_str(serialized).unwrap();
            assert!(!config.preferences.automatically_open_instance_console);
        }

        let enabled: LauncherConfig = serde_json::from_str(
            r#"{"preferences":{"automaticallyOpenInstanceConsole":true,"discordRichPresenceEnabled":false}}"#,
        )
        .unwrap();
        assert!(enabled.preferences.automatically_open_instance_console);
        assert!(!enabled.preferences.discord_rich_presence_enabled);

        let reloaded: LauncherConfig =
            serde_json::from_str(&serde_json::to_string(&enabled).unwrap()).unwrap();
        assert!(reloaded.preferences.automatically_open_instance_console);
        assert!(!reloaded.preferences.discord_rich_presence_enabled);
    }

    #[test]
    fn library_groups_trim_names_reject_duplicates_and_persist_organization() {
        let groups = normalize_library_groups(vec![LibraryGroup {
            id: "group-1".to_string(),
            name: "  Modded  ".to_string(),
        }])
        .unwrap();
        assert_eq!(groups[0].name, "Modded");
        assert!(normalize_library_groups(vec![
            LibraryGroup {
                id: "one".to_string(),
                name: "PvP".to_string(),
            },
            LibraryGroup {
                id: "two".to_string(),
                name: " pvp ".to_string(),
            },
        ])
        .is_err());
        assert!(normalize_library_groups(vec![LibraryGroup {
            id: "system-name".to_string(),
            name: "Ungrouped".to_string(),
        }])
        .is_err());

        let mut config = LauncherConfig::default();
        apply_library_groups(&mut config, groups).unwrap();
        config.instance_organization.insert(
            "instance-1".to_string(),
            InstanceOrganization {
                group_ids: vec!["group-1".to_string()],
                group_id: Some("group-1".to_string()),
                pinned: true,
                favorite: true,
            },
        );
        let decoded: LauncherConfig =
            serde_json::from_str(&serde_json::to_string(&config).unwrap()).unwrap();
        assert_eq!(decoded.library_groups[0].name, "Modded");
        assert_eq!(
            decoded.instance_organization["instance-1"]
                .group_id
                .as_deref(),
            Some("group-1")
        );
        assert_eq!(
            decoded.instance_organization["instance-1"].group_ids,
            ["group-1"]
        );
        assert!(decoded.instance_organization["instance-1"].pinned);
        assert!(decoded.instance_organization["instance-1"].favorite);
    }

    #[test]
    fn deleting_a_library_group_ungroups_instances_without_removing_them() {
        let mut config = LauncherConfig::default();
        config.library_groups = vec![
            LibraryGroup {
                id: "keep".to_string(),
                name: "Keep".to_string(),
            },
            LibraryGroup {
                id: "delete".to_string(),
                name: "Delete".to_string(),
            },
        ];
        config.instance_organization.insert(
            "instance-1".to_string(),
            InstanceOrganization {
                group_ids: vec!["keep".to_string(), "delete".to_string()],
                group_id: Some("delete".to_string()),
                pinned: true,
                favorite: true,
            },
        );
        apply_library_groups(
            &mut config,
            vec![LibraryGroup {
                id: "keep".to_string(),
                name: "Keep".to_string(),
            }],
        )
        .unwrap();
        assert_eq!(config.library_groups.len(), 1);
        assert_eq!(config.instance_organization.len(), 1);
        assert_eq!(
            config.instance_organization["instance-1"].group_ids,
            ["keep"]
        );
        assert_eq!(
            config.instance_organization["instance-1"]
                .group_id
                .as_deref(),
            Some("keep")
        );
        assert!(config.instance_organization["instance-1"].pinned);
        assert!(config.instance_organization["instance-1"].favorite);
    }

    #[test]
    fn deleting_instance_organization_persists_only_the_selected_id_removal() {
        let directory =
            std::env::temp_dir().join(format!("fable-library-delete-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("launcher.json");
        let mut config = LauncherConfig::default();
        config.library_groups = vec![
            LibraryGroup {
                id: "release".to_string(),
                name: "Latest Release".to_string(),
            },
            LibraryGroup {
                id: "snapshot".to_string(),
                name: "Latest Snapshot".to_string(),
            },
            LibraryGroup {
                id: "custom".to_string(),
                name: "Custom".to_string(),
            },
        ];
        config
            .instance_organization
            .insert("deleted".to_string(), InstanceOrganization::default());
        config.instance_organization.insert(
            "release-instance".to_string(),
            InstanceOrganization {
                group_ids: vec!["release".to_string()],
                group_id: Some("release".to_string()),
                pinned: true,
                favorite: false,
            },
        );
        config.instance_organization.insert(
            "snapshot-instance".to_string(),
            InstanceOrganization {
                group_ids: vec!["snapshot".to_string()],
                group_id: Some("snapshot".to_string()),
                pinned: false,
                favorite: true,
            },
        );
        config.instance_organization.insert(
            "custom-instance".to_string(),
            InstanceOrganization {
                group_ids: vec!["custom".to_string()],
                group_id: Some("custom".to_string()),
                pinned: false,
                favorite: false,
            },
        );
        write_launcher_config_at(&path, &config).unwrap();

        remove_instance_organization_at(&path, "deleted").unwrap();

        let reloaded = read_launcher_config_at(&path).unwrap();
        assert_eq!(reloaded.library_groups, config.library_groups);
        assert!(!reloaded.instance_organization.contains_key("deleted"));
        assert_eq!(
            reloaded.instance_organization["release-instance"].group_ids,
            ["release"]
        );
        assert_eq!(
            reloaded.instance_organization["snapshot-instance"].group_ids,
            ["snapshot"]
        );
        assert_eq!(
            reloaded.instance_organization["custom-instance"].group_ids,
            ["custom"]
        );
        assert!(reloaded.instance_organization["release-instance"].pinned);
        assert!(reloaded.instance_organization["snapshot-instance"].favorite);

        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn concurrent_group_save_and_deletion_preserve_surviving_group_assignments() {
        let directory =
            std::env::temp_dir().join(format!("fable-library-race-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("launcher.json");
        let mut config = LauncherConfig::default();
        config.library_groups = vec![
            LibraryGroup {
                id: "release".to_string(),
                name: "Latest Release".to_string(),
            },
            LibraryGroup {
                id: "snapshot".to_string(),
                name: "Latest Snapshot".to_string(),
            },
        ];
        config.instance_organization.insert(
            "00000000-0000-4000-8000-000000000001".to_string(),
            InstanceOrganization::default(),
        );
        write_launcher_config_at(&path, &config).unwrap();

        let barrier = std::sync::Arc::new(std::sync::Barrier::new(3));
        let save_path = path.clone();
        let save_barrier = barrier.clone();
        let save = std::thread::spawn(move || {
            save_barrier.wait();
            set_instance_organization_at(
                &save_path,
                "00000000-0000-4000-8000-000000000002",
                vec!["snapshot".to_string()],
                false,
                Some(true),
            )
            .unwrap();
        });
        let delete_path = path.clone();
        let delete_barrier = barrier.clone();
        let delete = std::thread::spawn(move || {
            delete_barrier.wait();
            remove_instance_organization_at(&delete_path, "00000000-0000-4000-8000-000000000001")
                .unwrap();
        });
        barrier.wait();
        save.join().unwrap();
        delete.join().unwrap();

        let reloaded = read_launcher_config_at(&path).unwrap();
        assert!(!reloaded
            .instance_organization
            .contains_key("00000000-0000-4000-8000-000000000001"));
        assert_eq!(
            reloaded.instance_organization["00000000-0000-4000-8000-000000000002"].group_ids,
            ["snapshot"]
        );
        assert!(reloaded.instance_organization["00000000-0000-4000-8000-000000000002"].favorite);

        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn older_instance_organization_defaults_favorite_to_false() {
        let organization: InstanceOrganization =
            serde_json::from_str(r#"{"groupId":null,"pinned":true}"#).unwrap();
        assert!(organization.pinned);
        assert!(!organization.favorite);
    }

    #[test]
    fn legacy_single_group_membership_migrates_without_losing_memberships() {
        let mut config = LauncherConfig::default();
        config.instance_organization.insert(
            "instance-1".to_string(),
            serde_json::from_str(r#"{"groupId":"legacy","pinned":false}"#).unwrap(),
        );
        normalize_instance_group_memberships(&mut config);
        assert_eq!(
            config.instance_organization["instance-1"].group_ids,
            ["legacy"]
        );
        assert_eq!(
            config.instance_organization["instance-1"]
                .group_id
                .as_deref(),
            Some("legacy")
        );
    }

    #[test]
    fn multiple_accounts_round_trip_in_launcher_settings() {
        let mut config = LauncherConfig::default();
        let first = crate::offline::create_profile("Rehan").unwrap();
        let second = crate::offline::create_profile("PlayerTwo").unwrap();
        config.accounts.push(first.clone().into());
        config.accounts.push(second.clone().into());
        config.active_account_id = Some(second.id.clone());
        let encoded = serde_json::to_string(&config).unwrap();
        let decoded: LauncherConfig = serde_json::from_str(&encoded).unwrap();
        assert_eq!(decoded.accounts, config.accounts);
        assert_eq!(decoded.active_account_id, config.active_account_id);
    }

    #[test]
    fn legacy_single_offline_and_microsoft_fields_migrate_without_loss() {
        let profile = crate::offline::create_profile("LegacyPlayer").unwrap();
        let mut config: LauncherConfig = serde_json::from_value(serde_json::json!({
            "offlineProfile": profile,
            "microsoftAccounts": [{
                "id": "microsoft-id",
                "accountType": "microsoft",
                "displayName": "Microsoft Player",
                "minecraftProfile": null,
                "requiresReauthentication": true,
                "microsoftExpiresAt": 0,
                "minecraftExpiresAt": 0
            }],
            "activeAccountId": "microsoft-id"
        }))
        .unwrap();
        assert!(config.migrate_legacy_accounts());
        assert_eq!(config.accounts.len(), 2);
        assert_eq!(
            config.accounts[0].offline_profile().unwrap().username,
            "LegacyPlayer"
        );
        assert_eq!(config.active_account_id.as_deref(), Some("microsoft-id"));
        assert!(!config.migrate_legacy_accounts());
    }

    #[test]
    fn launcher_preferences_have_safe_global_defaults() {
        let preferences = LauncherPreferences::default();
        assert_eq!(preferences.default_memory_min_mb, 2048);
        assert_eq!(preferences.default_memory_max_mb, 4096);
        assert_eq!(preferences.max_parallel_downloads, 6);
        assert!(preferences.toast_notifications_enabled);
        assert!(!preferences.reduced_motion);
        assert_eq!(preferences.language_locale, "en");
    }

    #[test]
    fn legacy_hardware_acceleration_setting_is_dropped_on_save_without_resetting_other_preferences()
    {
        let directory = std::env::temp_dir().join(format!(
            "fable-settings-legacy-acceleration-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("launcher.json");
        let original = serde_json::json!({
            "preferences": {
                "hardwareAccelerationMode": "disabled",
                "defaultMemoryMinMb": 3072,
                "minimizeToTrayOnClose": false
            }
        });
        fs::write(&path, serde_json::to_vec_pretty(&original).unwrap()).unwrap();

        let config = read_launcher_config_at(&path).unwrap();
        assert_eq!(config.preferences.default_memory_min_mb, 3072);
        assert!(!config.preferences.minimize_to_tray_on_close);
        write_launcher_config_at(&path, &config).unwrap();

        let saved: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        let preference_removed = saved["preferences"]
            .get("hardwareAccelerationMode")
            .is_none();
        let other_preferences_preserved = saved["preferences"]["defaultMemoryMinMb"] == 3072
            && saved["preferences"]["minimizeToTrayOnClose"] == false;

        fs::remove_dir_all(&directory).unwrap();
        assert!(preference_removed);
        assert!(other_preferences_preserved);
    }

    #[test]
    fn missing_language_locale_defaults_to_english() {
        let config: LauncherConfig = serde_json::from_str(r#"{"preferences":{}}"#).unwrap();
        assert_eq!(config.preferences.language_locale, "en");
        let serialized = serde_json::to_value(config).unwrap();
        assert_eq!(serialized["preferences"]["languageLocale"], "en");
    }

    #[test]
    fn wrong_type_language_locale_defaults_to_english() {
        for language_locale in [
            serde_json::Value::Null,
            serde_json::json!(42),
            serde_json::json!(true),
            serde_json::json!([]),
            serde_json::json!({}),
        ] {
            let config: LauncherConfig = serde_json::from_value(serde_json::json!({
                "preferences": { "languageLocale": language_locale }
            }))
            .unwrap();
            assert_eq!(config.preferences.language_locale, "en");
        }
    }

    #[test]
    fn unsupported_saved_language_locale_normalizes_to_english() {
        for locale in ["fr-FR", "EN", ""] {
            let config: LauncherConfig = serde_json::from_value(serde_json::json!({
                "preferences": { "languageLocale": locale }
            }))
            .unwrap();
            let config = normalize_launcher_config(config);
            assert_eq!(config.preferences.language_locale, "en");
        }
    }

    #[test]
    fn language_locale_validation_accepts_only_supported_preferences() {
        for locale in ["en", "es", "de", "ru", "pt-BR"] {
            let mut preferences = LauncherPreferences::default();
            preferences.language_locale = locale.to_string();
            assert!(validate_preferences_values(&preferences, 8192).is_ok());
        }

        let mut preferences = LauncherPreferences::default();
        preferences.language_locale = "fr-FR".to_string();
        assert!(validate_preferences_values(&preferences, 8192).is_err());
    }

    #[test]
    fn legacy_system_locale_migrates_on_disk_without_changing_other_preferences() {
        let directory =
            std::env::temp_dir().join(format!("fable-language-migration-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("launcher.json");
        fs::write(
            &path,
            br##"{"preferences":{"languageLocale":"system","reducedMotion":true,"customAccentColor":"#abcdef"},"preferredMinecraftVersion":"1.20.1"}"##,
        )
        .unwrap();

        let config = read_launcher_config_at(&path).unwrap();
        assert_eq!(config.preferences.language_locale, "en");
        assert!(config.preferences.reduced_motion);
        assert_eq!(config.preferences.custom_accent_color, "#abcdef");
        assert_eq!(
            config.preferred_minecraft_version.as_deref(),
            Some("1.20.1")
        );

        let saved: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved["preferences"]["languageLocale"], "en");
        assert_eq!(saved["preferences"]["reducedMotion"], true);
        assert_eq!(saved["preferences"]["customAccentColor"], "#abcdef");
        assert_eq!(saved["preferredMinecraftVersion"], "1.20.1");

        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn saving_language_locale_preserves_unrelated_launcher_fields() {
        let mut config = LauncherConfig::default();
        config.preferred_java_path = Some("C:\\Java\\bin\\javaw.exe".to_string());
        config.preferred_minecraft_version = Some("1.21.8".to_string());
        config.preferences.language_locale = "pt-BR".to_string();

        let encoded = serde_json::to_string(&config).unwrap();
        let restored: LauncherConfig = serde_json::from_str(&encoded).unwrap();

        assert_eq!(restored.preferences.language_locale, "pt-BR");
        assert_eq!(restored.preferred_java_path, config.preferred_java_path);
        assert_eq!(
            restored.preferred_minecraft_version,
            config.preferred_minecraft_version
        );
    }

    #[test]
    fn appearance_preferences_reject_invalid_accent_colors() {
        let mut preferences = LauncherPreferences::default();
        preferences.custom_accent_color = "#12G45Z".to_string();
        assert!(validate_preferences_values(&preferences, 8192).is_err());

        preferences.custom_accent_color = "#12a45f".to_string();
        assert!(validate_preferences_values(&preferences, 8192).is_ok());
    }

    #[test]
    fn appearance_preferences_reject_out_of_range_interface_scales() {
        let mut preferences = LauncherPreferences::default();
        preferences.interface_scale_percent = 79;
        assert!(validate_preferences_values(&preferences, 8192).is_err());

        preferences.interface_scale_percent = 121;
        assert!(validate_preferences_values(&preferences, 8192).is_err());
    }

    #[test]
    fn launcher_preferences_round_trip_in_the_existing_config() {
        let mut config = LauncherConfig::default();
        config.preferences.max_parallel_downloads = 8;
        config.preferences.reduced_motion = true;
        let decoded: LauncherConfig =
            serde_json::from_str(&serde_json::to_string(&config).unwrap()).unwrap();
        assert_eq!(decoded.preferences, config.preferences);
    }

    #[test]
    fn partially_missing_preference_fields_receive_defaults() {
        let config: LauncherConfig =
            serde_json::from_str(r#"{"preferences":{"reducedMotion":true}}"#).unwrap();
        assert!(config.preferences.reduced_motion);
        assert!(config.preferences.automatic_updates_enabled);
        assert!(config.preferences.automatic_update_checks_enabled);
        assert_eq!(config.preferences.default_memory_min_mb, 2048);
        assert_eq!(config.preferences.max_parallel_downloads, 6);
        assert_eq!(config.preferences.custom_accent_color, "#808080");
        assert_eq!(config.preferences.library_card_size, "small");
    }

    #[test]
    fn cape_preview_preferences_have_safe_defaults_and_validate_speed() {
        let config: LauncherConfig =
            serde_json::from_str(r#"{"preferences":{"reducedMotion":true}}"#).unwrap();
        assert_eq!(config.preferences.cape_preview_mode, "cape");
        assert!(!config.preferences.cape_flying_preview);
        assert!(config.preferences.cape_auto_rotate);
        assert_eq!(config.preferences.cape_rotation_speed_tenths, 5);

        let mut preferences = LauncherPreferences::default();
        preferences.cape_rotation_speed_tenths = 0;
        assert!(validate_preferences_values(&preferences, 8192).is_err());
    }

    #[test]
    fn saved_appearance_preferences_survive_config_loading() {
        let config: LauncherConfig = serde_json::from_str(
            r##"{"preferences":{"customAccentColor":"#ed3b72","libraryCardSize":"large"}}"##,
        )
        .unwrap();
        assert_eq!(config.preferences.custom_accent_color, "#ed3b72");
        assert_eq!(config.preferences.library_card_size, "large");
    }

    #[test]
    fn memory_minimum_below_safe_floor_is_rejected() {
        let mut preferences = LauncherPreferences::default();
        preferences.default_memory_min_mb = 511;
        assert!(validate_preferences_values(&preferences, 8192).is_err());
    }

    #[test]
    fn memory_maximum_below_minimum_is_rejected() {
        let mut preferences = LauncherPreferences::default();
        preferences.default_memory_min_mb = 4096;
        preferences.default_memory_max_mb = 2048;
        assert!(validate_preferences_values(&preferences, 8192).is_err());
    }

    #[test]
    fn memory_maximum_above_recommended_system_limit_is_rejected() {
        let mut preferences = LauncherPreferences::default();
        preferences.default_memory_max_mb = 8193;
        assert!(validate_preferences_values(&preferences, 8192).is_err());
    }

    #[test]
    fn valid_ram_defaults_are_accepted_at_recommended_limit() {
        let mut preferences = LauncherPreferences::default();
        preferences.default_memory_min_mb = 1024;
        preferences.default_memory_max_mb = 6144;
        assert!(validate_preferences_values(&preferences, 6144).is_ok());
    }

    #[test]
    fn memory_defaults_are_clamped_to_available_and_recommended_memory_for_new_instances() {
        let preferences = LauncherPreferences::default();
        assert_eq!(
            resolve_memory_defaults(&preferences, 3072, 2048),
            (2048, 2048)
        );
        assert_eq!(
            resolve_memory_defaults(&preferences, 16384, 8192),
            (2048, 4096)
        );
    }

    #[test]
    fn default_appearance_uses_neutral_gray_and_small_library_cards() {
        let preferences = LauncherPreferences::default();
        assert_eq!(preferences.custom_accent_color, "#808080");
        assert_eq!(preferences.library_card_size, "small");
    }

    #[test]
    fn explicit_instance_java_overrides_launcher_default() {
        assert_eq!(
            resolve_instance_java_path(
                Some("instance-java.exe".into()),
                Some("launcher-java.exe".into())
            ),
            Some("instance-java.exe".into())
        );
    }

    #[test]
    fn launcher_java_default_is_used_when_instance_has_no_override() {
        assert_eq!(
            resolve_instance_java_path(None, Some("launcher-java.exe".into())),
            Some("launcher-java.exe".into())
        );
    }

    #[test]
    fn automatic_java_selection_remains_available_without_a_preference() {
        assert_eq!(resolve_instance_java_path(None, None), None);
    }

    #[test]
    fn download_concurrency_rejects_values_outside_supported_bounds() {
        let mut preferences = LauncherPreferences::default();
        preferences.max_parallel_downloads = 0;
        assert!(validate_preferences_values(&preferences, 8192).is_err());
        preferences.max_parallel_downloads = 17;
        assert!(validate_preferences_values(&preferences, 8192).is_err());
    }

    #[test]
    fn download_concurrency_accepts_supported_values() {
        let mut preferences = LauncherPreferences::default();
        preferences.max_parallel_downloads = 12;
        assert!(validate_preferences_values(&preferences, 8192).is_ok());
    }

    #[test]
    fn directory_validation_rejects_relative_and_parent_traversal_paths() {
        assert!(validate_directory_path("relative\\minecraft").is_err());
        assert!(validate_directory_path("C:\\Games\\..\\Other").is_err());
    }

    #[test]
    fn directory_validation_requires_an_existing_directory() {
        let missing = std::env::temp_dir().join(format!("fable-missing-{}", uuid::Uuid::new_v4()));
        assert!(validate_directory_path(&missing.to_string_lossy()).is_err());
    }

    #[test]
    fn existing_directory_is_accepted_as_a_future_instance_root() {
        let directory =
            std::env::temp_dir().join(format!("fable-default-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        let validated = validate_directory_path(&directory.to_string_lossy()).unwrap();
        assert!(validated.is_absolute());
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn reset_restores_preferences_without_removing_profiles_notifications_or_accounts() {
        let mut config = LauncherConfig::default();
        config.preferred_java_path = Some("java.exe".into());
        config.preferred_minecraft_version = Some("1.21.8".into());
        config
            .accounts
            .push(crate::offline::create_profile("Rehan").unwrap().into());
        config.preferences.reduced_motion = true;
        config.preferences.language_locale = "de".to_string();
        config.accounts.push(
            crate::auth::MicrosoftAccountSummary {
                id: "account-1".into(),
                account_type: "microsoft".into(),
                display_name: "Player".into(),
                minecraft_profile: None,
                requires_reauthentication: true,
                microsoft_expires_at: 0,
                minecraft_expires_at: 0,
            }
            .into(),
        );
        config.notifications.push(LauncherNotification {
            id: "notice-1".into(),
            notification_type: "launcher_notice".into(),
            title: "Notice".into(),
            message: "Kept".into(),
            timestamp: 1,
            read: true,
            severity: "info".into(),
            instance_id: None,
            instance_name: None,
            content_id: None,
            action: Some(crate::notifications::NotificationAction {
                label: "Downloads".into(),
                destination: NotificationDestination::Downloads,
                instance_id: None,
            }),
            dedupe_key: None,
            persistent: true,
            title_translation: None,
            message_translation: None,
        });
        reset_launcher_preferences(&mut config);
        assert_eq!(config.preferences, LauncherPreferences::default());
        assert!(config.preferred_java_path.is_none());
        assert!(config.preferred_minecraft_version.is_none());
        assert_eq!(config.accounts.len(), 2);
        assert_eq!(config.notifications.len(), 1);
    }

    #[test]
    fn unrelated_preferences_can_save_when_legacy_ram_exceeds_new_recommendation() {
        let current = LauncherPreferences::default();
        let mut next = current.clone();
        next.reduced_motion = true;
        assert!(validate_preference_update(&next, &current, 1024).is_ok());
    }

    #[test]
    fn changed_ram_defaults_must_fit_the_current_recommendation() {
        let current = LauncherPreferences::default();
        let mut next = current.clone();
        next.default_memory_max_mb = 3072;
        assert!(validate_preference_update(&next, &current, 2048).is_err());
    }
}
