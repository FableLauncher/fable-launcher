// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Instance {
    pub id: String,
    pub name: String,
    pub minecraft_version: String,
    #[serde(default)]
    pub version_policy: MinecraftVersionPolicy,
    #[serde(default)]
    pub managed_instance: Option<ManagedInstanceKind>,
    #[serde(default)]
    pub version_resolved: bool,
    #[serde(default)]
    pub version_update_error_code: Option<ManagedVersionWarning>,
    #[serde(default)]
    pub managed_target_version: Option<String>,
    #[serde(default)]
    pub managed_target_used_snapshot_fallback: bool,
    #[serde(default)]
    pub verified_minecraft_version: Option<String>,
    #[serde(default)]
    pub snapshot_worlds_backed_up_for: Option<String>,
    #[serde(default)]
    pub version_update_error: Option<String>,
    #[serde(default)]
    pub loader: MinecraftLoader,
    #[serde(default)]
    pub loader_version: Option<String>,
    pub java_path: Option<String>,
    pub java_version: Option<u32>,
    pub memory_min: u32,
    pub memory_max: u32,
    pub game_directory: String,
    pub created_at: u64,
    pub last_played: Option<u64>,
    pub icon: Option<String>,
    pub status: InstanceStatus,
    pub jvm_args: Vec<String>,
    #[serde(default)]
    pub installed_content: Vec<InstalledContent>,
    #[serde(default)]
    pub fabric_api_checked_at: Option<u64>,
    #[serde(default)]
    pub modpack_install: Option<ModpackInstallInfo>,
    #[serde(default)]
    pub settings: InstanceSettings,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum MinecraftVersionPolicy {
    LatestRelease,
    LatestSnapshot,
    #[default]
    Pinned,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ManagedVersionWarning {
    CheckFailed,
    LatestReleaseUnavailable,
    LatestSnapshotUnavailable,
    CandidateUnverified,
    UpdateWaiting,
    TargetOlder,
    ComparisonUnavailable,
    InstallationUnverified,
    AutomaticUpdateFailed,
    CachedMetadataStale,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ManagedInstanceKind {
    LatestRelease,
    LatestSnapshot,
}

impl ManagedInstanceKind {
    pub fn version_policy(self) -> MinecraftVersionPolicy {
        match self {
            Self::LatestRelease => MinecraftVersionPolicy::LatestRelease,
            Self::LatestSnapshot => MinecraftVersionPolicy::LatestSnapshot,
        }
    }

    pub fn default_name(self) -> &'static str {
        match self {
            Self::LatestRelease => "Latest Release",
            Self::LatestSnapshot => "Latest Snapshot",
        }
    }

    pub fn default_icon(self) -> &'static str {
        match self {
            Self::LatestRelease => "builtin:01-grass-block.png",
            Self::LatestSnapshot => "builtin:04-dirt.png",
        }
    }

    pub fn stable_id(self) -> &'static str {
        match self {
            Self::LatestRelease => "00000000-0000-4000-8000-000000000001",
            Self::LatestSnapshot => "00000000-0000-4000-8000-000000000002",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModpackInstallInfo {
    pub project_id: String,
    pub version_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_title: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledContent {
    pub id: String,
    #[serde(default)]
    pub content_type: String,
    pub provider: String,
    pub project_id: String,
    pub name: String,
    pub version: String,
    #[serde(default)]
    pub version_name: String,
    #[serde(default)]
    pub version_id: String,
    pub minecraft_version: String,
    pub loader: String,
    pub author: Option<String>,
    pub icon_url: Option<String>,
    #[serde(default)]
    pub icon_data: Option<String>,
    pub file_name: String,
    #[serde(default)]
    pub installed_files: Vec<String>,
    #[serde(default)]
    pub world_name: Option<String>,
    pub installed_at: u64,
    pub enabled: Option<bool>,
    pub update_available: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct InstanceSettings {
    pub window: WindowSettings,
    pub launch_hooks: LaunchHooks,
    pub environment_variables: Vec<EnvironmentVariable>,
}

impl Default for InstanceSettings {
    fn default() -> Self {
        Self {
            window: WindowSettings::default(),
            launch_hooks: LaunchHooks::default(),
            environment_variables: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WindowSettings {
    pub fullscreen: bool,
    pub resolution: String,
    pub width: u32,
    pub height: u32,
    pub launcher_visibility: String,
    pub discord_rich_presence: bool,
}

impl Default for WindowSettings {
    fn default() -> Self {
        Self {
            fullscreen: false,
            resolution: "auto".to_string(),
            width: 1280,
            height: 720,
            launcher_visibility: "keep_open".to_string(),
            discord_rich_presence: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LaunchHooks {
    pub enabled: bool,
    pub pre_launch: String,
    pub wrapper: String,
    pub post_exit: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentVariable {
    pub key: String,
    pub value: String,
}

pub fn validate_settings(settings: &InstanceSettings) -> Result<(), String> {
    let window = &settings.window;
    if !matches!(
        window.resolution.as_str(),
        "auto" | "854x480" | "1280x720" | "1366x768" | "1920x1080" | "2560x1440" | "custom"
    ) || !(320..=7680).contains(&window.width)
        || !(240..=4320).contains(&window.height)
        || !matches!(
            window.launcher_visibility.as_str(),
            "keep_open" | "minimize" | "restore_after_exit"
        )
    {
        return Err("Choose valid instance window settings.".to_string());
    }
    for hook in [
        &settings.launch_hooks.pre_launch,
        &settings.launch_hooks.wrapper,
        &settings.launch_hooks.post_exit,
    ] {
        if hook.len() > 4096 || hook.contains('\0') {
            return Err(
                "Launch hook configuration is too long or contains invalid characters.".to_string(),
            );
        }
    }
    let mut environment_keys = HashSet::new();
    for variable in &settings.environment_variables {
        if variable.key.is_empty()
            || !variable.key.chars().enumerate().all(|(index, character)| {
                character == '_'
                    || character.is_ascii_alphabetic()
                    || (index > 0 && character.is_ascii_digit())
            })
            || variable.value.len() > 16_384
            || variable.value.contains('\0')
            || !environment_keys.insert(&variable.key)
        {
            return Err("Environment variables contain an invalid or duplicate entry.".to_string());
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum MinecraftLoader {
    Vanilla,
    Fabric,
    Forge,
    NeoForge,
    Quilt,
}

impl Default for MinecraftLoader {
    fn default() -> Self {
        Self::Vanilla
    }
}

impl MinecraftLoader {
    pub fn display_name(&self) -> &'static str {
        match self {
            Self::Vanilla => "Vanilla",
            Self::Fabric => "Fabric",
            Self::Forge => "Forge",
            Self::NeoForge => "NeoForge",
            Self::Quilt => "Quilt",
        }
    }

    pub fn is_vanilla(&self) -> bool {
        matches!(self, Self::Vanilla)
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoaderVersion {
    pub loader: MinecraftLoader,
    pub minecraft_version: String,
    pub version: String,
    pub stable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum InstanceStatus {
    NotInstalled,
    Ready,
    Installing,
    Failed,
}

pub fn sanitize_instance_name(proposed: &str) -> String {
    let mut name = String::new();
    let mut pending_space = false;
    for character in proposed.chars() {
        if matches!(character, '/' | '\\') {
            if pending_space && !name.is_empty() {
                name.push(' ');
            }
            name.push('-');
            pending_space = false;
        } else if character.is_whitespace()
            || character.is_control()
            || "<>:\"|?*".contains(character)
        {
            pending_space = true;
        } else {
            if pending_space && !name.is_empty() {
                name.push(' ');
            }
            name.push(character);
            pending_space = false;
        }
    }

    let mut name = name.trim().trim_end_matches('.').trim().to_string();
    truncate_name(&mut name, 64);
    if name.is_empty() {
        name.push_str("Modpack");
    }

    let stem = name.split('.').next().unwrap_or(&name).to_ascii_uppercase();
    if is_reserved_device_name(&stem) {
        name.insert(0, '_');
        truncate_name(&mut name, 64);
    }
    name
}

pub fn unique_instance_name(proposed: &str, existing_names: &[String]) -> Result<String, String> {
    let base = sanitize_instance_name(proposed);
    if !existing_names
        .iter()
        .any(|existing| existing.eq_ignore_ascii_case(&base))
    {
        return Ok(base);
    }

    for suffix_number in 2u32.. {
        let suffix = format!(" ({suffix_number})");
        let mut candidate_base = base.clone();
        truncate_name(&mut candidate_base, 64 - suffix.len());
        let candidate = format!("{candidate_base}{suffix}");
        if !existing_names
            .iter()
            .any(|existing| existing.eq_ignore_ascii_case(&candidate))
        {
            return Ok(candidate);
        }
    }

    Err("Unable to choose a unique instance name.".to_string())
}

fn truncate_name(name: &mut String, max_bytes: usize) {
    while name.len() > max_bytes {
        name.pop();
    }
    while name.ends_with(' ') || name.ends_with('.') {
        name.pop();
    }
}

fn is_reserved_device_name(stem: &str) -> bool {
    matches!(stem, "CON" | "PRN" | "AUX" | "NUL")
        || (stem.len() == 4
            && matches!(stem.as_bytes().get(..3), Some(b"COM") | Some(b"LPT"))
            && stem.as_bytes()[3].is_ascii_digit()
            && stem.as_bytes()[3] != b'0')
}

pub fn validate_name(name: &str) -> Result<(), String> {
    let name = name.trim();
    if name.is_empty()
        || name.len() > 64
        || name.ends_with('.')
        || name.ends_with(' ')
        || name
            .chars()
            .any(|character| character.is_control() || "<>:\"/\\|?*".contains(character))
    {
        return Err("Choose a valid instance name.".to_string());
    }

    let stem = name.split('.').next().unwrap_or(name).to_ascii_uppercase();
    if is_reserved_device_name(&stem) {
        return Err("Choose a valid instance name.".to_string());
    }

    Ok(())
}

#[cfg(test)]
mod instance_name_tests {
    use super::{sanitize_instance_name, unique_instance_name, validate_name};

    #[test]
    fn sanitizes_modrinth_path_separators_and_colons() {
        assert_eq!(
            sanitize_instance_name("OneClient (Modpack / Client) [ Optimized FPS / Vulkan ]"),
            "OneClient (Modpack - Client) [ Optimized FPS - Vulkan ]"
        );
        assert_eq!(sanitize_instance_name("Pack: Client"), "Pack Client");
    }

    #[test]
    fn sanitizes_all_windows_invalid_filename_characters() {
        assert_eq!(
            sanitize_instance_name("a\\b/c:d*e?f\"g<h>i|j"),
            "a-b-c d e f g h i j"
        );
    }

    #[test]
    fn trims_whitespace_and_trailing_periods() {
        assert_eq!(sanitize_instance_name("  Pack Name...  "), "Pack Name");
    }

    #[test]
    fn falls_back_when_sanitization_leaves_no_name() {
        assert_eq!(sanitize_instance_name("  ...  "), "Modpack");
        assert_eq!(sanitize_instance_name("*: ?\"<>|"), "Modpack");
    }

    #[test]
    fn prefixes_windows_reserved_device_names() {
        for name in ["CON", "PRN", "AUX", "NUL", "COM1", "COM9", "LPT1", "LPT9"] {
            let sanitized = sanitize_instance_name(name);
            assert_ne!(sanitized, name);
            assert!(validate_name(&sanitized).is_ok(), "invalid {sanitized:?}");
        }
        assert_eq!(sanitize_instance_name("nul.txt"), "_nul.txt");
    }

    #[test]
    fn limits_sanitized_names_to_the_existing_instance_name_limit() {
        let sanitized = sanitize_instance_name(&"Pack".repeat(100));
        assert!(sanitized.len() <= 64);
        assert!(validate_name(&sanitized).is_ok());
    }

    #[test]
    fn assigns_a_safe_suffix_when_sanitized_names_collide() {
        let first = sanitize_instance_name("A:B");
        let second = sanitize_instance_name("A?B");
        assert_eq!(first, second);
        assert_eq!(unique_instance_name("A?B", &[first]).unwrap(), "A B (2)");
    }

    #[test]
    fn preserves_compatible_existing_instance_names() {
        assert_eq!(sanitize_instance_name("Survival Plus"), "Survival Plus");
    }

    #[test]
    fn sanitizes_traversal_attempts_into_a_single_valid_name() {
        let sanitized = sanitize_instance_name("../../outside");
        assert!(!sanitized.contains('/') && !sanitized.contains('\\'));
        assert_ne!(sanitized, "..");
        assert!(validate_name(&sanitized).is_ok());
    }

    #[cfg(windows)]
    #[test]
    fn sanitized_modpack_name_is_accepted_by_the_windows_filesystem() {
        let root = std::env::temp_dir().join(format!("fable-name-{}", uuid::Uuid::new_v4()));
        let name =
            sanitize_instance_name("OneClient (Modpack / Client) [ Optimized FPS / Vulkan ]");
        let directory = root.join(name);
        std::fs::create_dir_all(&directory).unwrap();
        assert!(directory.is_dir());
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[cfg(test)]
mod settings_tests {
    use super::{validate_settings, EnvironmentVariable, InstanceSettings};

    #[test]
    fn default_instance_settings_are_valid() {
        let settings = InstanceSettings::default();
        assert!(validate_settings(&settings).is_ok());
        assert_eq!(settings.window.resolution, "auto");
    }

    #[test]
    fn rejects_invalid_environment_variable_names() {
        let mut settings = InstanceSettings::default();
        settings.environment_variables.push(EnvironmentVariable {
            key: "BAD=NAME".to_string(),
            value: "value".to_string(),
        });
        assert!(validate_settings(&settings).is_err());
    }

    #[test]
    fn rejects_unsupported_window_resolutions() {
        let mut settings = InstanceSettings::default();
        settings.window.resolution = "1x1".to_string();
        assert!(validate_settings(&settings).is_err());
    }
}
