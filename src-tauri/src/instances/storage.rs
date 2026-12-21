// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use super::model::{
    InstalledContent, Instance, InstanceSettings, InstanceStatus, ManagedInstanceKind,
    ManagedVersionWarning, MinecraftLoader, MinecraftVersionPolicy, ModpackInstallInfo,
};
use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};
use uuid::Uuid;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct InstanceMetadata<'a> {
    id: &'a str,
    name: &'a str,
    minecraft_version: &'a str,
    version_policy: &'a MinecraftVersionPolicy,
    managed_instance: Option<ManagedInstanceKind>,
    version_resolved: bool,
    version_update_error_code: &'a Option<ManagedVersionWarning>,
    managed_target_version: &'a Option<String>,
    managed_target_used_snapshot_fallback: bool,
    verified_minecraft_version: &'a Option<String>,
    snapshot_worlds_backed_up_for: &'a Option<String>,
    version_update_error: &'a Option<String>,
    loader: &'a MinecraftLoader,
    loader_version: &'a Option<String>,
    java_path: &'a Option<String>,
    java_version: &'a Option<u32>,
    memory_min: u32,
    memory_max: u32,
    game_directory: &'a str,
    created_at: u64,
    last_played: Option<u64>,
    icon: &'a Option<String>,
    status: &'a InstanceStatus,
    jvm_args: &'a [String],
    installed_content: &'a [InstalledContent],
    fabric_api_checked_at: Option<u64>,
    modpack_install: &'a Option<ModpackInstallInfo>,
    settings: &'a InstanceSettings,
}

pub fn ensure_default_instances(app: &AppHandle) -> Result<Vec<Instance>, String> {
    let root = instances_directory(app)?;
    fs::create_dir_all(&root).map_err(|error| error.to_string())?;
    let mut instances = load_instances(app)?;
    migrate_legacy_managed_instances(&root, &mut instances)?;
    for instance in &mut instances {
        if recover_interrupted_managed_update(instance) {
            let directory = instance_directory(&root, &instance.id)?;
            save_instance(&directory, instance)?;
        }
    }

    let mut config = crate::settings::read_launcher_config(app)?;
    let system_memory = crate::system::get_system_memory();
    let total_memory_mb = (system_memory.total_bytes / (1024 * 1024)) as u32;
    let (memory_min, memory_max) = crate::settings::resolve_memory_defaults(
        &config.preferences,
        total_memory_mb,
        system_memory.recommended_max_mb,
    );
    let missing_kinds = missing_managed_default_kinds(&instances);
    for kind in [
        ManagedInstanceKind::LatestRelease,
        ManagedInstanceKind::LatestSnapshot,
    ] {
        if !missing_kinds.contains(&kind) {
            let instance = instances
                .iter_mut()
                .find(|instance| instance.managed_instance == Some(kind))
                .ok_or_else(|| "Managed instance state changed during startup.".to_string())?;
            let changed = instance.version_policy != kind.version_policy()
                || !instance.loader.is_vanilla()
                || instance.loader_version.is_some();
            instance.version_policy = kind.version_policy();
            instance.loader = MinecraftLoader::Vanilla;
            instance.loader_version = None;
            if changed {
                instance.status = InstanceStatus::NotInstalled;
                instance.version_resolved = false;
                instance.version_update_error = None;
                instance.version_update_error_code = None;
                let directory = instance_directory(&root, &instance.id)?;
                save_instance(&directory, instance)?;
            }
            continue;
        }

        let preferred_id = kind.stable_id().to_string();
        let preferred_directory = instance_directory(&root, &preferred_id)?;
        let id = if preferred_directory.exists() {
            Uuid::new_v4().to_string()
        } else {
            preferred_id
        };
        let instance = create_instance_with_id(
            app,
            id,
            kind.default_name(),
            "",
            MinecraftLoader::Vanilla,
            None,
            None,
            None,
            memory_min,
            memory_max,
            None,
            Some(kind.default_icon().to_string()),
            Some(kind),
            kind.version_policy(),
            false,
            None,
        )?;
        instances.push(instance);
    }

    let mut config_changed = false;
    let default_group_id = if let Some(group) = config
        .library_groups
        .iter()
        .find(|group| group.name.eq_ignore_ascii_case("Default"))
    {
        group.id.clone()
    } else {
        let mut id = "fable-default-instances".to_string();
        if config.library_groups.iter().any(|group| group.id == id) {
            id = format!("fable-default-{}", Uuid::new_v4().simple());
        }
        config.library_groups.push(crate::settings::LibraryGroup {
            id: id.clone(),
            name: "Default".to_string(),
        });
        config_changed = true;
        id
    };
    for instance in instances
        .iter()
        .filter(|instance| instance.managed_instance.is_some())
    {
        let organization = config
            .instance_organization
            .entry(instance.id.clone())
            .or_default();
        if !organization.group_ids.contains(&default_group_id) {
            organization.group_ids.push(default_group_id.clone());
            organization.group_ids.sort();
            organization.group_ids.dedup();
            organization.group_id = organization.group_ids.first().cloned();
            config_changed = true;
        }
    }
    if config_changed {
        crate::settings::write_launcher_config(app, &config)?;
    }

    instances.sort_by(|left, right| right.created_at.cmp(&left.created_at));
    Ok(instances)
}

fn migrate_legacy_managed_instances(root: &Path, instances: &mut [Instance]) -> Result<(), String> {
    for instance in instances {
        if instance.managed_instance.is_some() || !instance.loader.is_vanilla() {
            continue;
        }
        let kind = match (
            instance.name.as_str(),
            instance.version_policy,
            instance.icon.as_deref(),
        ) {
            (
                "Latest Release",
                MinecraftVersionPolicy::LatestRelease,
                Some("builtin:01-grass-block.png"),
            ) => ManagedInstanceKind::LatestRelease,
            (
                "Latest Snapshot",
                MinecraftVersionPolicy::LatestSnapshot,
                Some("builtin:04-dirt.png"),
            ) => ManagedInstanceKind::LatestSnapshot,
            _ => continue,
        };
        instance.managed_instance = Some(kind);
        if !instance.version_resolved {
            if instance.minecraft_version.is_empty() {
                instance.status = InstanceStatus::NotInstalled;
            }
            instance.version_update_error = None;
            instance.version_update_error_code = None;
        }
        let directory = instance_directory(root, &instance.id)?;
        save_instance(&directory, instance)?;
    }
    Ok(())
}

fn missing_managed_default_kinds(instances: &[Instance]) -> Vec<ManagedInstanceKind> {
    [
        ManagedInstanceKind::LatestRelease,
        ManagedInstanceKind::LatestSnapshot,
    ]
    .into_iter()
    .filter(|kind| {
        !instances
            .iter()
            .any(|instance| instance.managed_instance == Some(*kind))
    })
    .collect()
}

pub fn update_managed_version_state(
    app: &AppHandle,
    id: &str,
    expected_policy: MinecraftVersionPolicy,
    minecraft_version: Option<&str>,
    version_resolved: Option<bool>,
    update_error: Option<String>,
    update_error_code: Option<ManagedVersionWarning>,
    snapshot_used_fallback: Option<bool>,
) -> Result<Option<Instance>, String> {
    let root = instances_directory(app)?;
    let directory = instance_directory(&root, id)?;
    let mut instance = read_instance(&directory)?;
    if instance.managed_instance.map(|kind| kind.version_policy()) != Some(expected_policy)
        || instance.version_policy != expected_policy
        || !instance.loader.is_vanilla()
    {
        return Ok(None);
    }
    let mut changed = apply_managed_version_state(
        &mut instance,
        expected_policy,
        minecraft_version,
        version_resolved,
        update_error,
        update_error_code,
    );
    if expected_policy == MinecraftVersionPolicy::LatestSnapshot {
        if let Some(snapshot_used_fallback) = snapshot_used_fallback {
            if instance.managed_target_used_snapshot_fallback != snapshot_used_fallback {
                instance.managed_target_used_snapshot_fallback = snapshot_used_fallback;
                changed = true;
            }
        }
    }
    if changed {
        save_instance(&directory, &instance)?;
    }
    Ok(Some(instance))
}

pub(super) fn finish_managed_update(
    app: &AppHandle,
    id: &str,
    expected_policy: MinecraftVersionPolicy,
    target_version: &str,
    result: Result<(), &str>,
) -> Result<Instance, String> {
    let root = instances_directory(app)?;
    let directory = instance_directory(&root, id)?;
    let mut instance = read_instance(&directory)?;
    if !apply_managed_update_completion(&mut instance, expected_policy, target_version, result) {
        return Err(
            "Managed Minecraft update state changed before it could be finalized.".to_string(),
        );
    }
    save_instance(&directory, &instance)?;
    Ok(instance)
}

fn apply_managed_update_completion(
    instance: &mut Instance,
    expected_policy: MinecraftVersionPolicy,
    target_version: &str,
    result: Result<(), &str>,
) -> bool {
    if instance.managed_instance.map(|kind| kind.version_policy()) != Some(expected_policy)
        || instance.version_policy != expected_policy
        || !instance.loader.is_vanilla()
        || instance.status != InstanceStatus::Installing
        || instance.managed_target_version.as_deref() != Some(target_version)
    {
        return false;
    }
    match result {
        Ok(()) => {
            instance.minecraft_version = target_version.to_string();
            instance.verified_minecraft_version = Some(target_version.to_string());
            instance.managed_target_version = None;
            instance.status = InstanceStatus::Ready;
            instance.version_resolved = true;
            instance.version_update_error = None;
            instance.version_update_error_code = None;
        }
        Err(error) => {
            instance.status = InstanceStatus::Ready;
            instance.version_update_error = Some(error.to_string());
            instance.version_update_error_code = Some(ManagedVersionWarning::AutomaticUpdateFailed);
        }
    }
    true
}

fn recover_interrupted_managed_update(instance: &mut Instance) -> bool {
    if instance.managed_instance.is_none()
        || instance
            .managed_instance
            .is_some_and(|kind| kind.version_policy() != instance.version_policy)
        || !instance.loader.is_vanilla()
        || instance.version_policy == MinecraftVersionPolicy::Pinned
        || instance.status != InstanceStatus::Installing
        || instance.managed_target_version.is_none()
    {
        return false;
    }
    if instance.verified_minecraft_version.as_deref() == Some(instance.minecraft_version.as_str())
        && !instance.minecraft_version.is_empty()
    {
        instance.status = InstanceStatus::Ready;
        instance.version_update_error =
            Some("The previous automatic Minecraft update was interrupted. The installed version was preserved.".to_string());
        instance.version_update_error_code = Some(ManagedVersionWarning::AutomaticUpdateFailed);
    } else {
        instance.status = InstanceStatus::Failed;
        instance.version_update_error = Some(
            "The interrupted Minecraft update has no verified previous installation.".to_string(),
        );
        instance.version_update_error_code = Some(ManagedVersionWarning::InstallationUnverified);
    }
    true
}

pub(super) fn mark_instance_install_verified(
    app: &AppHandle,
    id: &str,
) -> Result<Instance, String> {
    let root = instances_directory(app)?;
    let directory = instance_directory(&root, id)?;
    let mut instance = read_instance(&directory)?;
    if instance.managed_instance.map(|kind| kind.version_policy()) == Some(instance.version_policy)
        && instance.version_policy != MinecraftVersionPolicy::Pinned
        && instance.loader.is_vanilla()
    {
        instance.verified_minecraft_version = Some(instance.minecraft_version.clone());
        instance.version_resolved = true;
        instance.version_update_error = None;
        instance.version_update_error_code = None;
        if instance.managed_target_version.as_deref() == Some(instance.minecraft_version.as_str()) {
            instance.managed_target_version = None;
        }
    }
    instance.status = InstanceStatus::Ready;
    save_instance(&directory, &instance)?;
    Ok(instance)
}

pub(super) fn mark_snapshot_worlds_backed_up(
    app: &AppHandle,
    id: &str,
    version: &str,
) -> Result<(), String> {
    let root = instances_directory(app)?;
    let directory = instance_directory(&root, id)?;
    let mut instance = read_instance(&directory)?;
    if instance.managed_instance != Some(ManagedInstanceKind::LatestSnapshot)
        || instance.minecraft_version != version
        || instance.status != InstanceStatus::Ready
    {
        return Err("Snapshot instance changed while its worlds were being backed up.".to_string());
    }
    instance.snapshot_worlds_backed_up_for = Some(version.to_string());
    save_instance(&directory, &instance)
}

fn apply_managed_version_state(
    instance: &mut Instance,
    expected_policy: MinecraftVersionPolicy,
    minecraft_version: Option<&str>,
    version_resolved: Option<bool>,
    update_error: Option<String>,
    update_error_code: Option<ManagedVersionWarning>,
) -> bool {
    if instance.managed_instance.map(|kind| kind.version_policy()) != Some(expected_policy)
        || instance.version_policy != expected_policy
        || !instance.loader.is_vanilla()
    {
        return false;
    }
    let mut changed = false;
    if let Some(version) = minecraft_version {
        if instance.status == InstanceStatus::Installing {
            return false;
        }
        let target = Some(version.to_string());
        if instance.managed_target_version != target {
            instance.managed_target_version = target;
            changed = true;
        }
        if instance.minecraft_version.is_empty() || instance.status == InstanceStatus::NotInstalled
        {
            if instance.minecraft_version != version {
                instance.minecraft_version = version.to_string();
                if instance.status == InstanceStatus::Ready {
                    instance.status = InstanceStatus::NotInstalled;
                }
                changed = true;
            }
        }
        if instance.minecraft_version == version && instance.managed_target_version.is_some() {
            instance.managed_target_version = None;
            changed = true;
        }
    }
    if let Some(version_resolved) = version_resolved {
        if instance.version_resolved != version_resolved {
            instance.version_resolved = version_resolved;
            changed = true;
        }
    }
    if instance.version_update_error != update_error {
        instance.version_update_error = update_error;
        changed = true;
    }
    if instance.version_update_error_code != update_error_code {
        instance.version_update_error_code = update_error_code;
        changed = true;
    }
    changed
}

pub(super) fn instances_directory(app: &AppHandle) -> Result<PathBuf, String> {
    let app_data = app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?;
    Ok(app_data.join("instances"))
}

pub(super) fn instance_directory(root: &Path, id: &str) -> Result<PathBuf, String> {
    let parsed_id = Uuid::parse_str(id).map_err(|_| "Invalid instance identifier.".to_string())?;
    Ok(root.join(parsed_id.to_string()))
}

fn default_game_directory(
    configured_root: Option<&str>,
    instance_id: &str,
    fallback_instance_directory: &Path,
) -> PathBuf {
    configured_root
        .map(|root| PathBuf::from(root).join(instance_id).join(".minecraft"))
        .unwrap_or_else(|| fallback_instance_directory.join(".minecraft"))
}

pub(super) fn read_instance(directory: &Path) -> Result<Instance, String> {
    let json =
        fs::read_to_string(directory.join("instance.json")).map_err(|error| error.to_string())?;
    serde_json::from_str(&json).map_err(|error| error.to_string())
}

pub(super) fn save_instance(directory: &Path, instance: &Instance) -> Result<(), String> {
    let temporary_path = directory.join(format!("instance-{}.tmp", uuid::Uuid::new_v4()));
    let metadata = InstanceMetadata {
        id: &instance.id,
        name: &instance.name,
        minecraft_version: &instance.minecraft_version,
        version_policy: &instance.version_policy,
        managed_instance: instance.managed_instance,
        version_resolved: instance.version_resolved,
        version_update_error_code: &instance.version_update_error_code,
        managed_target_version: &instance.managed_target_version,
        managed_target_used_snapshot_fallback: instance.managed_target_used_snapshot_fallback,
        verified_minecraft_version: &instance.verified_minecraft_version,
        snapshot_worlds_backed_up_for: &instance.snapshot_worlds_backed_up_for,
        version_update_error: &instance.version_update_error,
        loader: &instance.loader,
        loader_version: &instance.loader_version,
        java_path: &instance.java_path,
        java_version: &instance.java_version,
        memory_min: instance.memory_min,
        memory_max: instance.memory_max,
        game_directory: &instance.game_directory,
        created_at: instance.created_at,
        last_played: instance.last_played,
        icon: &instance.icon,
        status: &instance.status,
        jvm_args: &instance.jvm_args,
        installed_content: &instance.installed_content,
        fabric_api_checked_at: instance.fabric_api_checked_at,
        modpack_install: &instance.modpack_install,
        settings: &instance.settings,
    };
    let json = serde_json::to_vec_pretty(&metadata).map_err(|error| error.to_string())?;
    fs::write(&temporary_path, json).map_err(|error| error.to_string())?;
    crate::system::atomic_replace(&temporary_path, &directory.join("instance.json"))
        .map_err(|error| error.to_string())
}

pub fn load_instances(app: &AppHandle) -> Result<Vec<Instance>, String> {
    let root = instances_directory(app)?;
    if !root.exists() {
        return Ok(Vec::new());
    }

    let mut instances = Vec::new();
    for entry in fs::read_dir(root).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        if entry
            .file_type()
            .map_err(|error| error.to_string())?
            .is_dir()
        {
            let directory = entry.path();
            if !is_instance_metadata_directory(&directory) {
                continue;
            }

            match read_instance(&directory) {
                Ok(instance) => instances.push(instance),
                Err(error) => eprintln!("Skipping invalid instance metadata: {error}"),
            }
        }
    }
    instances.sort_by(|left, right| right.created_at.cmp(&left.created_at));
    Ok(instances)
}

fn is_instance_metadata_directory(directory: &Path) -> bool {
    directory
        .file_name()
        .and_then(|name| name.to_str())
        .map(|name| Uuid::parse_str(name).is_ok())
        .unwrap_or(false)
}

pub fn get_instance(app: &AppHandle, id: &str) -> Result<Instance, String> {
    let root = instances_directory(app)?;
    let directory = instance_directory(&root, id)?;
    read_instance(&directory).map_err(|_| "Minecraft instance was not found.".to_string())
}

pub fn create_instance(
    app: &AppHandle,
    name: &str,
    minecraft_version: &str,
    loader: MinecraftLoader,
    loader_version: Option<String>,
    java_path: Option<String>,
    java_version: Option<u32>,
    memory_min: u32,
    memory_max: u32,
    game_directory: Option<String>,
    icon: Option<String>,
) -> Result<Instance, String> {
    create_instance_with_id(
        app,
        Uuid::new_v4().to_string(),
        name,
        minecraft_version,
        loader,
        loader_version,
        java_path,
        java_version,
        memory_min,
        memory_max,
        game_directory,
        icon,
        None,
        MinecraftVersionPolicy::Pinned,
        true,
        None,
    )
}

pub(super) fn unique_instance_name(app: &AppHandle, proposed: &str) -> Result<String, String> {
    let existing_names = load_instances(app)?
        .into_iter()
        .map(|instance| instance.name)
        .collect::<Vec<_>>();
    super::model::unique_instance_name(proposed, &existing_names)
}

#[allow(clippy::too_many_arguments)]
fn create_instance_with_id(
    app: &AppHandle,
    id: String,
    name: &str,
    minecraft_version: &str,
    loader: MinecraftLoader,
    loader_version: Option<String>,
    java_path: Option<String>,
    java_version: Option<u32>,
    memory_min: u32,
    memory_max: u32,
    game_directory: Option<String>,
    icon: Option<String>,
    managed_instance: Option<ManagedInstanceKind>,
    version_policy: MinecraftVersionPolicy,
    version_resolved: bool,
    version_update_error: Option<String>,
) -> Result<Instance, String> {
    let root = instances_directory(app)?;
    fs::create_dir_all(&root).map_err(|error| error.to_string())?;
    let directory = instance_directory(&root, &id)?;
    if directory.exists() {
        return Err("The managed instance storage directory already exists.".to_string());
    }
    let game_directory = match game_directory.filter(|path| !path.trim().is_empty()) {
        Some(path) => {
            let path = PathBuf::from(path);
            if !path.is_absolute() {
                return Err("Game directory must be an absolute path.".to_string());
            }
            path
        }
        None => {
            let configured_root = crate::settings::read_launcher_config(app)?
                .preferences
                .default_minecraft_directory;
            default_game_directory(configured_root.as_deref(), &id, &directory)
        }
    };
    let existing = load_instances(app)?;
    if existing.iter().any(|instance| {
        PathBuf::from(&instance.game_directory)
            .canonicalize()
            .unwrap_or_else(|_| PathBuf::from(&instance.game_directory))
            == game_directory
                .canonicalize()
                .unwrap_or_else(|_| game_directory.clone())
    }) {
        return Err("Each instance must use its own game directory.".to_string());
    }
    fs::create_dir_all(&game_directory).map_err(|error| error.to_string())?;
    fs::create_dir_all(&directory).map_err(|error| error.to_string())?;

    let instance = Instance {
        id,
        name: name.to_string(),
        minecraft_version: minecraft_version.to_string(),
        version_policy,
        managed_instance,
        version_resolved,
        version_update_error_code: None,
        managed_target_version: None,
        managed_target_used_snapshot_fallback: false,
        verified_minecraft_version: None,
        snapshot_worlds_backed_up_for: None,
        version_update_error,
        loader,
        loader_version,
        java_path,
        java_version,
        memory_min,
        memory_max,
        game_directory: game_directory.to_string_lossy().into_owned(),
        created_at: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|error| error.to_string())?
            .as_secs(),
        last_played: None,
        icon,
        status: InstanceStatus::NotInstalled,
        jvm_args: Vec::new(),
        installed_content: Vec::new(),
        fabric_api_checked_at: None,
        modpack_install: None,
        settings: InstanceSettings::default(),
    };

    if let Err(error) = save_instance(&directory, &instance) {
        let _ = fs::remove_dir_all(&directory);
        let _ = fs::remove_dir(&instance.game_directory);
        return Err(error);
    }
    eprintln!(
        "Created Minecraft instance {} ({})",
        instance.name, instance.id
    );
    Ok(instance)
}

pub fn rename_instance(app: &AppHandle, id: &str, name: &str) -> Result<Instance, String> {
    let root = instances_directory(app)?;
    let directory = instance_directory(&root, id)?;
    let mut instance = read_instance(&directory)?;
    instance.name = name.to_string();
    save_instance(&directory, &instance)?;
    Ok(instance)
}

pub fn delete_instance(app: &AppHandle, id: &str) -> Result<(), String> {
    let root = instances_directory(app)?;
    let directory = instance_directory(&root, id)?;
    let metadata = fs::symlink_metadata(&directory).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            "Instance not found.".to_string()
        } else {
            error.to_string()
        }
    })?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err("The instance metadata path is not a safe directory.".to_string());
    }
    let instance = read_instance(&directory)?;
    if instance.id != id {
        return Err("Instance metadata does not match the selected instance.".to_string());
    }
    let instances = load_instances(app)?;
    let game_directory = PathBuf::from(&instance.game_directory);
    let other_game_directories = instances
        .iter()
        .filter(|other| other.id != id)
        .map(|other| PathBuf::from(&other.game_directory))
        .collect::<Vec<_>>();
    let other_instance_directories = instances
        .iter()
        .filter(|other| other.id != id)
        .filter_map(|other| instance_directory(&root, &other.id).ok())
        .collect::<Vec<_>>();
    let game_directory = validate_game_directory_for_deletion(
        &game_directory,
        &root,
        &other_game_directories,
        &other_instance_directories,
        app.path().app_data_dir().ok().as_deref(),
        std::env::current_exe()
            .ok()
            .as_deref()
            .and_then(Path::parent),
    )?;
    if let Some(game_directory) = game_directory {
        fs::remove_dir_all(game_directory)
            .map_err(|error| format!("Unable to delete the instance game directory: {error}"))?;
    }
    if !directory.exists() {
        return Err("Instance not found.".to_string());
    }
    fs::remove_dir_all(directory).map_err(|error| error.to_string())
}

fn validate_game_directory_for_deletion(
    game_directory: &Path,
    managed_root: &Path,
    other_game_directories: &[PathBuf],
    other_instance_directories: &[PathBuf],
    app_data_dir: Option<&Path>,
    install_dir: Option<&Path>,
) -> Result<Option<PathBuf>, String> {
    if !game_directory.is_absolute() || game_directory.file_name().is_none() {
        return Err("The instance game directory is not a safe absolute path.".to_string());
    }
    let path_metadata = match fs::symlink_metadata(game_directory) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(format!(
                "Unable to inspect the instance game directory: {error}"
            ))
        }
    };
    if path_metadata.file_type().is_symlink() || !path_metadata.is_dir() {
        return Err("The instance game directory is not a regular directory.".to_string());
    }
    let target = game_directory
        .canonicalize()
        .map_err(|error| format!("Unable to validate the instance game directory: {error}"))?;
    if target.parent().is_none_or(|parent| parent == target) {
        return Err("Refusing to delete a filesystem root.".to_string());
    }

    let mut protected_paths = Vec::new();
    if let Some(home) = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")) {
        protected_paths.push(PathBuf::from(home));
    }
    if let Some(app_data_dir) = app_data_dir {
        protected_paths.push(app_data_dir.to_path_buf());
        protected_paths.push(app_data_dir.join("runtime"));
        protected_paths.push(app_data_dir.join("cosmetics"));
        protected_paths.push(app_data_dir.join("accounts"));
    }
    protected_paths.extend(install_dir.map(Path::to_path_buf));
    for protected in protected_paths {
        let protected = protected.canonicalize().unwrap_or(protected);
        if target == protected || protected.starts_with(&target) {
            return Err("Refusing to delete a protected launcher or user directory.".to_string());
        }
    }

    let managed_root = managed_root
        .canonicalize()
        .unwrap_or_else(|_| managed_root.to_path_buf());
    for other_path in other_game_directories {
        let other_path = other_path.to_path_buf();
        let other_path = other_path.canonicalize().unwrap_or(other_path);
        if target == other_path
            || target.starts_with(&other_path)
            || other_path.starts_with(&target)
        {
            return Err("The game directory overlaps another managed instance.".to_string());
        }
    }
    for other_path in other_instance_directories {
        let other_path = other_path
            .canonicalize()
            .unwrap_or_else(|_| other_path.to_path_buf());
        if target == other_path
            || target.starts_with(&other_path)
            || other_path.starts_with(&target)
        {
            return Err("The game directory overlaps another instance's managed data.".to_string());
        }
    }
    if target == managed_root || managed_root.starts_with(&target) {
        return Err("Refusing to delete the managed instance registry.".to_string());
    }

    Ok(Some(target))
}

pub fn update_instance_settings(
    app: &AppHandle,
    id: &str,
    java_path: Option<String>,
    java_version: Option<u32>,
    memory_min: u32,
    memory_max: u32,
    game_directory: &str,
    jvm_args: Vec<String>,
    minecraft_version: Option<String>,
    loader: Option<MinecraftLoader>,
    loader_version: Option<String>,
    name: Option<String>,
    icon: Option<String>,
    settings: Option<InstanceSettings>,
    version_policy: Option<MinecraftVersionPolicy>,
) -> Result<Instance, String> {
    let root = instances_directory(app)?;
    let directory = instance_directory(&root, id)?;
    let target_game_directory = PathBuf::from(game_directory);
    if !target_game_directory.is_absolute() || target_game_directory.file_name().is_none() {
        return Err("Game directory must be a valid absolute path.".to_string());
    }
    let normalized_target = target_game_directory
        .canonicalize()
        .unwrap_or_else(|_| target_game_directory.clone());
    if load_instances(app)?.iter().any(|other| {
        other.id != id
            && PathBuf::from(&other.game_directory)
                .canonicalize()
                .unwrap_or_else(|_| PathBuf::from(&other.game_directory))
                == normalized_target
    }) {
        return Err("Each instance must use its own game directory.".to_string());
    }
    let mut instance = read_instance(&directory)?;
    let original_minecraft_version = instance.minecraft_version.clone();
    let original_version_policy = instance.version_policy;
    let original_loader = instance.loader.clone();
    let original_loader_version = instance.loader_version.clone();
    if let Some(kind) = instance.managed_instance {
        if minecraft_version
            .as_deref()
            .is_some_and(|version| version != instance.minecraft_version)
            || loader
                .as_ref()
                .is_some_and(|requested_loader| !requested_loader.is_vanilla())
            || version_policy.is_some_and(|policy| policy != kind.version_policy())
        {
            return Err(
                "Managed default instances must keep their automatically tracked Vanilla version."
                    .to_string(),
            );
        }
    }
    let minecraft_version_was_requested = minecraft_version.is_some();
    instance.java_path = java_path;
    instance.java_version = java_version;
    instance.memory_min = memory_min;
    instance.memory_max = memory_max;
    instance.game_directory = target_game_directory.to_string_lossy().into_owned();
    instance.jvm_args = jvm_args;
    if let Some(minecraft_version) = minecraft_version {
        instance.minecraft_version = minecraft_version;
    }
    if let Some(loader) = loader {
        instance.loader = loader;
        instance.loader_version = if matches!(instance.loader, MinecraftLoader::Vanilla) {
            None
        } else {
            loader_version
        };
    }
    if let Some(name) = name {
        instance.name = name;
    }
    if let Some(icon) = icon {
        instance.icon = (!icon.trim().is_empty()).then_some(icon);
    }
    if let Some(settings) = settings {
        instance.settings = settings;
    }
    if let Some(version_policy) = version_policy {
        instance.version_policy = version_policy;
    } else if minecraft_version_was_requested
        && instance.minecraft_version != original_minecraft_version
    {
        instance.version_policy = MinecraftVersionPolicy::Pinned;
    }
    if !instance.loader.is_vanilla() && instance.version_policy != MinecraftVersionPolicy::Pinned {
        instance.version_policy = MinecraftVersionPolicy::Pinned;
    }
    if instance.version_policy == MinecraftVersionPolicy::Pinned {
        instance.version_update_error = None;
        instance.version_resolved = true;
    } else if instance.version_policy != original_version_policy {
        instance.version_resolved = false;
        instance.version_update_error =
            Some("Waiting for official Minecraft version verification.".to_string());
    }
    if instance.minecraft_version != original_minecraft_version
        || instance.loader != original_loader
        || instance.loader_version != original_loader_version
    {
        instance.status = InstanceStatus::NotInstalled;
    }
    save_instance(&directory, &instance)?;
    Ok(instance)
}

pub fn set_instance_status(
    app: &AppHandle,
    id: &str,
    status: InstanceStatus,
) -> Result<Instance, String> {
    let root = instances_directory(app)?;
    let directory = instance_directory(&root, id)?;
    let mut instance = read_instance(&directory)?;
    instance.status = status;
    save_instance(&directory, &instance)?;
    Ok(instance)
}

pub fn mark_instance_played(app: &AppHandle, id: &str) -> Result<(), String> {
    let root = instances_directory(app)?;
    let directory = instance_directory(&root, id)?;
    let mut instance = read_instance(&directory)?;
    instance.last_played = Some(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|error| error.to_string())?
            .as_secs(),
    );
    save_instance(&directory, &instance)
}

#[cfg(test)]
mod deletion_safety_tests {
    use super::validate_game_directory_for_deletion;
    use std::fs;
    use std::path::PathBuf;

    #[test]
    fn permits_an_isolated_custom_instance_directory() {
        let root =
            std::env::temp_dir().join(format!("fable-storage-delete-{}", uuid::Uuid::new_v4()));
        let managed_root = root.join("managed");
        let game_directory = root.join("custom-instance").join(".minecraft");
        fs::create_dir_all(&game_directory).unwrap();

        let validated = validate_game_directory_for_deletion(
            &game_directory,
            &managed_root,
            &[],
            &[],
            None,
            None,
        )
        .unwrap();

        assert_eq!(validated, Some(game_directory.canonicalize().unwrap()));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn rejects_a_game_directory_that_contains_the_managed_registry() {
        let root =
            std::env::temp_dir().join(format!("fable-storage-root-{}", uuid::Uuid::new_v4()));
        let managed_root = root.join("registry");
        let game_directory = root.clone();
        fs::create_dir_all(&managed_root).unwrap();

        assert!(validate_game_directory_for_deletion(
            &game_directory,
            &managed_root,
            &[],
            &[],
            None,
            None,
        )
        .is_err());

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn rejects_launcher_shared_data_directories() {
        let root =
            std::env::temp_dir().join(format!("fable-storage-shared-{}", uuid::Uuid::new_v4()));
        let game_directory = root.join("cosmetics");
        let managed_root = root.join("instances");
        fs::create_dir_all(&game_directory).unwrap();
        fs::create_dir_all(&managed_root).unwrap();

        assert!(validate_game_directory_for_deletion(
            &game_directory,
            &managed_root,
            &[],
            &[],
            Some(&root),
            None,
        )
        .is_err());

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn rejects_game_directories_overlapping_other_instances() {
        let root =
            std::env::temp_dir().join(format!("fable-storage-overlap-{}", uuid::Uuid::new_v4()));
        let managed_root = root.join("managed");
        let game_directory = root.join("shared");
        let nested_instance = game_directory.join("nested");
        fs::create_dir_all(&nested_instance).unwrap();
        fs::create_dir_all(&managed_root).unwrap();

        assert!(validate_game_directory_for_deletion(
            &game_directory,
            &managed_root,
            &[PathBuf::from(&nested_instance)],
            &[],
            None,
            None,
        )
        .is_err());

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn rejects_game_directories_that_alias_other_instance_metadata() {
        let root =
            std::env::temp_dir().join(format!("fable-storage-metadata-{}", uuid::Uuid::new_v4()));
        let managed_root = root.join("instances");
        let game_directory = managed_root.join("other-instance");
        fs::create_dir_all(&game_directory).unwrap();

        assert!(validate_game_directory_for_deletion(
            &game_directory,
            &managed_root,
            &[],
            &[game_directory.clone()],
            None,
            None,
        )
        .is_err());

        fs::remove_dir_all(root).unwrap();
    }
}

#[cfg(test)]
mod tests {
    const PROFILE_ICON: &str = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf5sAAAAASUVORK5CYII=";

    use super::super::model::{
        EnvironmentVariable, ManagedInstanceKind, MinecraftLoader, MinecraftVersionPolicy,
    };
    use super::{
        apply_managed_update_completion, apply_managed_version_state, default_game_directory,
        is_instance_metadata_directory, migrate_legacy_managed_instances,
        missing_managed_default_kinds, read_instance, recover_interrupted_managed_update,
        save_instance,
    };
    use crate::instances::{
        Instance, InstanceSettings, InstanceStatus, ManagedVersionWarning, ModpackInstallInfo,
    };
    use std::fs;
    use std::path::Path;

    #[test]
    fn imported_game_directories_are_not_instance_metadata_directories() {
        let instance_directory = Path::new("instances/09c8cf01-37b3-4c1a-85e7-a61ce98d46ed");
        let imported_game_directory =
            Path::new("instances/Imported-90a3c225-1b25-4824-a3c1-971f4c5d67ca");

        assert!(is_instance_metadata_directory(instance_directory));
        assert!(!is_instance_metadata_directory(imported_game_directory));
    }

    #[test]
    fn instance_metadata_round_trips_and_can_be_updated() {
        let directory =
            std::env::temp_dir().join(format!("fable-instance-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        let instance = Instance {
            id: uuid::Uuid::new_v4().to_string(),
            name: "New Instance".to_string(),
            minecraft_version: "1.21.8".to_string(),
            version_policy: MinecraftVersionPolicy::Pinned,
            managed_instance: None,
            version_resolved: true,
            version_update_error_code: None,
            managed_target_version: None,
            managed_target_used_snapshot_fallback: false,
            verified_minecraft_version: None,
            snapshot_worlds_backed_up_for: None,
            version_update_error: None,
            loader: MinecraftLoader::Vanilla,
            loader_version: None,
            java_path: None,
            java_version: None,
            memory_min: 1024,
            memory_max: 4096,
            game_directory: directory.join(".minecraft").to_string_lossy().into_owned(),
            created_at: 1,
            last_played: None,
            icon: Some(PROFILE_ICON.to_string()),
            status: InstanceStatus::NotInstalled,
            jvm_args: Vec::new(),
            installed_content: Vec::new(),
            fabric_api_checked_at: Some(100),
            modpack_install: None,
            settings: InstanceSettings::default(),
        };

        save_instance(&directory, &instance).unwrap();
        let loaded = read_instance(&directory).unwrap();
        assert_eq!(loaded.name, "New Instance");
        assert_eq!(loaded.minecraft_version, "1.21.8");
        assert_eq!(loaded.version_policy, MinecraftVersionPolicy::Pinned);
        assert_eq!(loaded.version_update_error, None);
        assert_eq!(loaded.version_update_error_code, None);
        assert_eq!(loaded.managed_target_version, None);
        assert_eq!(loaded.verified_minecraft_version, None);
        assert_eq!(loaded.fabric_api_checked_at, Some(100));
        assert_eq!(loaded.loader_version, None);
        assert_eq!(loaded.icon.as_deref(), Some(PROFILE_ICON));
        assert_eq!(loaded.settings.window.resolution, "auto");
        assert!(matches!(loaded.loader, MinecraftLoader::Vanilla));

        let mut renamed = loaded;
        renamed.name = "Updated Name".to_string();
        renamed.loader = MinecraftLoader::Fabric;
        renamed.loader_version = Some("0.16.14".to_string());
        renamed.modpack_install = Some(ModpackInstallInfo {
            project_id: "modpack-project".to_string(),
            version_id: "modpack-version".to_string(),
            project_title: Some("Original Modpack Title".to_string()),
        });
        renamed.settings.window.fullscreen = true;
        renamed
            .settings
            .environment_variables
            .push(EnvironmentVariable {
                key: "FABLE_TEST".to_string(),
                value: "stored".to_string(),
            });
        save_instance(&directory, &renamed).unwrap();
        let updated = read_instance(&directory).unwrap();
        assert_eq!(updated.name, "Updated Name");
        assert!(matches!(updated.loader, MinecraftLoader::Fabric));
        assert_eq!(updated.loader_version.as_deref(), Some("0.16.14"));
        assert_eq!(
            updated
                .modpack_install
                .as_ref()
                .map(|install| install.version_id.as_str()),
            Some("modpack-version")
        );
        assert_eq!(
            updated
                .modpack_install
                .as_ref()
                .and_then(|install| install.project_title.as_deref()),
            Some("Original Modpack Title")
        );
        assert!(updated.settings.window.fullscreen);
        assert_eq!(updated.settings.environment_variables[0].value, "stored");
        assert_eq!(updated.icon.as_deref(), Some(PROFILE_ICON));
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn old_instance_metadata_receives_default_settings() {
        let metadata = serde_json::json!({
            "id": uuid::Uuid::new_v4().to_string(),
            "name": "Legacy Instance",
            "minecraftVersion": "1.20.1",
            "loader": "vanilla",
            "managedInstance": null,
            "javaPath": null,
            "javaVersion": null,
            "memoryMin": 2048,
            "memoryMax": 4096,
            "gameDirectory": "C:/Instances/Legacy/.minecraft",
            "createdAt": 1,
            "lastPlayed": null,
            "icon": null,
            "status": "ready",
            "jvmArgs": []
        });
        let loaded: Instance = serde_json::from_value(metadata).unwrap();
        assert_eq!(loaded.settings.window.resolution, "auto");
        assert_eq!(loaded.version_policy, MinecraftVersionPolicy::Pinned);
    }

    #[test]
    fn configured_minecraft_root_is_scoped_to_each_new_instance_id() {
        let root = std::env::temp_dir().join("fable-future-instances");
        let first = default_game_directory(
            Some(&root.to_string_lossy()),
            "instance-one",
            Path::new("fallback-one"),
        );
        let second = default_game_directory(
            Some(&root.to_string_lossy()),
            "instance-two",
            Path::new("fallback-two"),
        );
        assert_eq!(first, root.join("instance-one").join(".minecraft"));
        assert_eq!(second, root.join("instance-two").join(".minecraft"));
        assert_ne!(first, second);
    }

    #[test]
    fn absent_minecraft_root_keeps_the_existing_instance_directory_fallback() {
        let fallback = Path::new("app-data/instances/instance-one");
        assert_eq!(
            default_game_directory(None, "instance-one", fallback),
            fallback.join(".minecraft")
        );
    }

    #[test]
    fn missing_managed_defaults_are_planned_independently_and_idempotently() {
        let user_instance = managed_instance(MinecraftVersionPolicy::Pinned);
        assert_eq!(
            missing_managed_default_kinds(&[user_instance.clone()]),
            vec![
                ManagedInstanceKind::LatestRelease,
                ManagedInstanceKind::LatestSnapshot
            ]
        );

        let release = managed_instance(MinecraftVersionPolicy::LatestRelease);
        assert_eq!(
            missing_managed_default_kinds(&[user_instance, release.clone()]),
            vec![ManagedInstanceKind::LatestSnapshot]
        );
        let snapshot = managed_instance(MinecraftVersionPolicy::LatestSnapshot);
        assert!(missing_managed_default_kinds(&[release, snapshot]).is_empty());
    }

    #[test]
    fn legacy_default_migration_preserves_existing_version_and_pinned_users() {
        let root = std::env::temp_dir().join(format!("fable-legacy-{}", uuid::Uuid::new_v4()));
        let mut legacy = managed_instance(MinecraftVersionPolicy::LatestRelease);
        legacy.managed_instance = None;
        legacy.version_resolved = false;
        legacy.name = "Latest Release".to_string();
        legacy.icon = Some("builtin:01-grass-block.png".to_string());
        legacy.id = uuid::Uuid::new_v4().to_string();
        let directory = root.join(&legacy.id);
        fs::create_dir_all(&directory).unwrap();
        save_instance(&directory, &legacy).unwrap();

        let mut pinned = managed_instance(MinecraftVersionPolicy::Pinned);
        pinned.name = "User's Release".to_string();
        pinned.id = uuid::Uuid::new_v4().to_string();
        let pinned_directory = root.join(&pinned.id);
        fs::create_dir_all(&pinned_directory).unwrap();
        save_instance(&pinned_directory, &pinned).unwrap();

        let mut instances = vec![legacy, pinned];
        migrate_legacy_managed_instances(&root, &mut instances).unwrap();
        assert_eq!(
            instances[0].managed_instance,
            Some(ManagedInstanceKind::LatestRelease)
        );
        assert_eq!(
            instances[0].version_policy,
            MinecraftVersionPolicy::LatestRelease
        );
        assert_eq!(instances[0].minecraft_version, "1.21.4");
        assert_eq!(instances[0].status, InstanceStatus::Ready);
        assert_eq!(instances[1].managed_instance, None);
        assert_eq!(instances[1].minecraft_version, "1.21.4");

        let persisted = read_instance(&directory).unwrap();
        assert_eq!(
            persisted.managed_instance,
            Some(ManagedInstanceKind::LatestRelease)
        );
        fs::remove_dir_all(root).unwrap();
    }

    fn managed_instance(policy: MinecraftVersionPolicy) -> Instance {
        Instance {
            id: uuid::Uuid::new_v4().to_string(),
            name: "Managed".to_string(),
            minecraft_version: "1.21.4".to_string(),
            version_policy: policy,
            managed_instance: match policy {
                MinecraftVersionPolicy::LatestRelease => Some(ManagedInstanceKind::LatestRelease),
                MinecraftVersionPolicy::LatestSnapshot => Some(ManagedInstanceKind::LatestSnapshot),
                MinecraftVersionPolicy::Pinned => None,
            },
            version_resolved: true,
            version_update_error_code: None,
            managed_target_version: None,
            managed_target_used_snapshot_fallback: false,
            verified_minecraft_version: (policy != MinecraftVersionPolicy::Pinned)
                .then(|| "1.21.4".to_string()),
            snapshot_worlds_backed_up_for: None,
            version_update_error: None,
            loader: MinecraftLoader::Vanilla,
            loader_version: None,
            java_path: None,
            java_version: None,
            memory_min: 1024,
            memory_max: 4096,
            game_directory: "unused".to_string(),
            created_at: 1,
            last_played: None,
            icon: None,
            status: InstanceStatus::Ready,
            jvm_args: Vec::new(),
            installed_content: Vec::new(),
            fabric_api_checked_at: None,
            modpack_install: None,
            settings: InstanceSettings::default(),
        }
    }

    #[test]
    fn failed_managed_version_check_preserves_the_last_configured_version() {
        let mut instance = managed_instance(MinecraftVersionPolicy::LatestRelease);
        instance.version_resolved = false;
        assert!(apply_managed_version_state(
            &mut instance,
            MinecraftVersionPolicy::LatestRelease,
            None,
            None,
            Some("Unable to check for updates.".to_string()),
            Some(ManagedVersionWarning::CheckFailed),
        ));
        assert_eq!(instance.minecraft_version, "1.21.4");
        assert_eq!(
            instance.version_update_error.as_deref(),
            Some("Unable to check for updates.")
        );
        assert!(!instance.version_resolved);
        assert_eq!(instance.status, InstanceStatus::Ready);
    }

    #[test]
    fn validated_managed_version_update_records_target_without_replacing_installation() {
        let mut instance = managed_instance(MinecraftVersionPolicy::LatestSnapshot);
        instance.version_resolved = false;
        instance.version_update_error = Some("Waiting for check.".to_string());
        assert!(apply_managed_version_state(
            &mut instance,
            MinecraftVersionPolicy::LatestSnapshot,
            Some("26w01a"),
            Some(true),
            None,
            None,
        ));
        assert_eq!(instance.minecraft_version, "1.21.4");
        assert_eq!(instance.managed_target_version.as_deref(), Some("26w01a"));
        assert_eq!(instance.status, InstanceStatus::Ready);
        assert_eq!(instance.version_update_error, None);
    }

    #[test]
    fn new_managed_target_does_not_replace_a_ready_instance_version() {
        let mut instance = managed_instance(MinecraftVersionPolicy::LatestRelease);
        assert!(apply_managed_version_state(
            &mut instance,
            MinecraftVersionPolicy::LatestRelease,
            Some("1.22"),
            Some(true),
            None,
            None,
        ));

        assert_eq!(instance.minecraft_version, "1.21.4");
        assert_eq!(instance.status, InstanceStatus::Ready);
        assert_eq!(instance.managed_target_version.as_deref(), Some("1.22"));
    }

    #[test]
    fn failed_managed_update_keeps_the_verified_version_and_pending_target() {
        let mut instance = managed_instance(MinecraftVersionPolicy::LatestSnapshot);
        instance.managed_target_version = Some("26w02a".to_string());
        instance.status = InstanceStatus::Installing;

        assert!(apply_managed_update_completion(
            &mut instance,
            MinecraftVersionPolicy::LatestSnapshot,
            "26w02a",
            Err("The snapshot installation failed."),
        ));

        assert_eq!(instance.minecraft_version, "1.21.4");
        assert_eq!(instance.status, InstanceStatus::Ready);
        assert_eq!(instance.managed_target_version.as_deref(), Some("26w02a"));
        assert_eq!(
            instance.version_update_error.as_deref(),
            Some("The snapshot installation failed.")
        );
        assert_eq!(
            instance.version_update_error_code,
            Some(ManagedVersionWarning::AutomaticUpdateFailed)
        );
    }

    #[test]
    fn successful_managed_update_commits_only_the_installed_target() {
        let mut instance = managed_instance(MinecraftVersionPolicy::LatestRelease);
        instance.managed_target_version = Some("1.22".to_string());
        instance.status = InstanceStatus::Installing;

        assert!(apply_managed_update_completion(
            &mut instance,
            MinecraftVersionPolicy::LatestRelease,
            "1.22",
            Ok(()),
        ));

        assert_eq!(instance.minecraft_version, "1.22");
        assert_eq!(instance.verified_minecraft_version.as_deref(), Some("1.22"));
        assert_eq!(instance.managed_target_version, None);
        assert_eq!(instance.status, InstanceStatus::Ready);
        assert_eq!(instance.version_update_error_code, None);
    }

    #[test]
    fn interrupted_managed_update_restores_the_verified_active_installation() {
        let mut instance = managed_instance(MinecraftVersionPolicy::LatestRelease);
        instance.managed_target_version = Some("1.22".to_string());
        instance.status = InstanceStatus::Installing;

        assert!(recover_interrupted_managed_update(&mut instance));

        assert_eq!(instance.minecraft_version, "1.21.4");
        assert_eq!(instance.status, InstanceStatus::Ready);
        assert_eq!(instance.managed_target_version.as_deref(), Some("1.22"));
        assert_eq!(
            instance.version_update_error_code,
            Some(ManagedVersionWarning::AutomaticUpdateFailed)
        );
    }

    #[test]
    fn interrupted_update_without_a_verified_previous_installation_fails_closed() {
        let mut instance = managed_instance(MinecraftVersionPolicy::LatestSnapshot);
        instance.verified_minecraft_version = None;
        instance.managed_target_version = Some("26w02a".to_string());
        instance.status = InstanceStatus::Installing;

        assert!(recover_interrupted_managed_update(&mut instance));

        assert_eq!(instance.minecraft_version, "1.21.4");
        assert_eq!(instance.status, InstanceStatus::Failed);
        assert_eq!(
            instance.version_update_error_code,
            Some(ManagedVersionWarning::InstallationUnverified)
        );
    }

    #[test]
    fn added_managed_metadata_fields_default_when_loading_legacy_instance() {
        let mut value =
            serde_json::to_value(managed_instance(MinecraftVersionPolicy::LatestRelease)).unwrap();
        let metadata = value.as_object_mut().unwrap();
        metadata.remove("managedTargetVersion");
        metadata.remove("versionUpdateErrorCode");
        metadata.remove("managedTargetUsedSnapshotFallback");
        metadata.remove("verifiedMinecraftVersion");
        metadata.remove("snapshotWorldsBackedUpFor");

        let loaded: Instance = serde_json::from_value(value).unwrap();
        assert_eq!(loaded.managed_target_version, None);
        assert_eq!(loaded.version_update_error_code, None);
        assert!(!loaded.managed_target_used_snapshot_fallback);
        assert_eq!(loaded.verified_minecraft_version, None);
        assert_eq!(loaded.snapshot_worlds_backed_up_for, None);
    }

    #[test]
    fn pinned_instances_ignore_automatic_version_changes() {
        let mut instance = managed_instance(MinecraftVersionPolicy::Pinned);
        assert!(!apply_managed_version_state(
            &mut instance,
            MinecraftVersionPolicy::LatestRelease,
            Some("1.22"),
            Some(true),
            None,
            None,
        ));
        assert_eq!(instance.minecraft_version, "1.21.4");
    }

    #[test]
    fn custom_instances_ignore_managed_version_resolution() {
        let mut instance = managed_instance(MinecraftVersionPolicy::LatestRelease);
        instance.managed_instance = None;

        assert!(!apply_managed_version_state(
            &mut instance,
            MinecraftVersionPolicy::LatestRelease,
            Some("1.22"),
            Some(true),
            None,
            None,
        ));

        assert_eq!(instance.minecraft_version, "1.21.4");
        assert_eq!(instance.managed_target_version, None);
    }

    #[test]
    fn managed_identity_must_match_policy_for_resolution_and_update_commit() {
        let mut instance = managed_instance(MinecraftVersionPolicy::LatestRelease);
        instance.managed_instance = Some(ManagedInstanceKind::LatestSnapshot);

        assert!(!apply_managed_version_state(
            &mut instance,
            MinecraftVersionPolicy::LatestRelease,
            Some("1.22"),
            Some(true),
            None,
            None,
        ));

        instance.managed_target_version = Some("1.22".to_string());
        instance.status = InstanceStatus::Installing;
        assert!(!apply_managed_update_completion(
            &mut instance,
            MinecraftVersionPolicy::LatestRelease,
            "1.22",
            Ok(()),
        ));
        assert_eq!(instance.minecraft_version, "1.21.4");
    }
}
