// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

mod archive;
pub mod content;
pub mod import;
mod model;
mod storage;
pub mod worlds;

pub use model::{
    validate_settings, Instance, InstanceSettings, InstanceStatus, LoaderVersion,
    ManagedVersionWarning, MinecraftLoader, MinecraftVersionPolicy, ModpackInstallInfo,
};
use serde::Serialize;
use std::fs;
use std::io::{self, Write};
use std::path::{Component, Path, PathBuf};
use tauri::{AppHandle, Manager};
use uuid::Uuid;

pub use archive::ImportPreview;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageReport {
    pub volumes: Vec<StorageVolume>,
    pub instances: Vec<StorageInstance>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageVolume {
    pub id: String,
    pub mount_point: String,
    pub total_bytes: Option<u64>,
    pub used_bytes: Option<u64>,
    pub available_bytes: Option<u64>,
    pub error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageInstance {
    pub id: String,
    pub name: String,
    pub minecraft_version: String,
    pub loader: String,
    pub game_directory: String,
    pub icon: Option<String>,
    pub size_bytes: Option<u64>,
    pub size_error: Option<String>,
    pub volume_id: Option<String>,
}

pub fn ensure_default_instances(app: &AppHandle) -> Result<Vec<Instance>, String> {
    storage::ensure_default_instances(app)
}

pub(crate) fn validate_instance_exists(app: &AppHandle, id: &str) -> Result<(), String> {
    storage::get_instance(app, id).map(|_| ())
}

pub(crate) fn mark_instance_install_verified(
    app: &AppHandle,
    id: &str,
) -> Result<Instance, String> {
    storage::mark_instance_install_verified(app, id)
}

pub(crate) fn finish_managed_update(
    app: &AppHandle,
    id: &str,
    policy: MinecraftVersionPolicy,
    target_version: &str,
    result: Result<(), &str>,
) -> Result<Instance, String> {
    storage::finish_managed_update(app, id, policy, target_version, result)
}

pub(crate) fn mark_snapshot_worlds_backed_up(
    app: &AppHandle,
    id: &str,
    version: &str,
) -> Result<(), String> {
    storage::mark_snapshot_worlds_backed_up(app, id, version)
}

#[tauri::command]
pub async fn refresh_managed_minecraft_versions(app: AppHandle) -> Result<Vec<Instance>, String> {
    refresh_managed_versions_with_policy(app, false).await
}

pub(crate) async fn refresh_managed_minecraft_versions_at_startup(
    app: AppHandle,
) -> Result<Vec<Instance>, String> {
    refresh_managed_versions_with_policy(app, true).await
}

async fn refresh_managed_versions_with_policy(
    app: AppHandle,
    startup_refresh: bool,
) -> Result<Vec<Instance>, String> {
    let latest_result = if startup_refresh {
        crate::minecraft::get_latest_managed_versions_at_startup(&app).await
    } else {
        crate::minecraft::get_latest_managed_versions(&app).await
    };
    let latest = match latest_result {
        Ok(latest) => latest,
        Err(error) => {
            eprintln!("Unable to resolve managed Minecraft versions: {error}");
            let instances = storage::load_instances(&app)?;
            for instance in instances.iter().filter(|instance| {
                instance.managed_instance.map(|kind| kind.version_policy())
                    == Some(instance.version_policy)
                    && instance.version_policy != MinecraftVersionPolicy::Pinned
                    && instance.loader.is_vanilla()
            }) {
                storage::update_managed_version_state(
                    &app,
                    &instance.id,
                    instance.version_policy,
                    None,
                    None,
                    Some("Unable to check for Minecraft version updates. Keeping the current version.".to_string()),
                    Some(ManagedVersionWarning::CheckFailed),
                    None,
                )?;
            }
            return storage::load_instances(&app);
        }
    };
    let instances = storage::load_instances(&app)?;
    if latest.snapshot_used_fallback {
        let fallback_already_reported = latest.snapshot.as_ref().ok().is_some_and(|target| {
            instances.iter().any(|instance| {
                instance.managed_instance == Some(model::ManagedInstanceKind::LatestSnapshot)
                    && instance.version_policy == MinecraftVersionPolicy::LatestSnapshot
                    && instance.managed_target_version.as_deref() == Some(target.id.as_str())
                    && instance.managed_target_used_snapshot_fallback
            })
        });
        if !fallback_already_reported {
            if let Ok(target) = &latest.snapshot {
                eprintln!(
                    "Resolved managed snapshot target {} using the timestamp-ordered fallback.",
                    target.id
                );
            }
        }
    }
    let running: std::collections::HashSet<String> = crate::minecraft::get_running_instances()
        .into_iter()
        .map(|instance| instance.instance_id)
        .collect();
    for instance in instances.iter().filter(|instance| {
        instance.version_policy != MinecraftVersionPolicy::Pinned
            && instance.loader.is_vanilla()
            && instance.managed_instance.map(|kind| kind.version_policy())
                == Some(instance.version_policy)
    }) {
        let candidate = match crate::minecraft::managed_version_for_policy(
            &latest,
            instance.version_policy,
        ) {
            Ok(candidate) => candidate,
            Err(error) => {
                eprintln!(
                    "Unable to resolve {:?} Minecraft version for managed instance {}: {error}",
                    instance.version_policy, instance.id
                );
                let warning = match instance.version_policy {
                    MinecraftVersionPolicy::LatestRelease => {
                        "The latest stable Minecraft version is unavailable. Keeping the current version."
                    }
                    MinecraftVersionPolicy::LatestSnapshot => {
                        "The latest Minecraft snapshot is unavailable. Keeping the current version."
                    }
                    MinecraftVersionPolicy::Pinned => continue,
                };
                let warning_code = match instance.version_policy {
                    MinecraftVersionPolicy::LatestRelease => {
                        ManagedVersionWarning::LatestReleaseUnavailable
                    }
                    MinecraftVersionPolicy::LatestSnapshot => {
                        ManagedVersionWarning::LatestSnapshotUnavailable
                    }
                    MinecraftVersionPolicy::Pinned => continue,
                };
                storage::update_managed_version_state(
                    &app,
                    &instance.id,
                    instance.version_policy,
                    None,
                    None,
                    Some(warning.to_string()),
                    Some(warning_code),
                    None,
                )?;
                continue;
            }
        };
        let busy = running.contains(&instance.id)
            || instance.status == InstanceStatus::Installing
            || crate::downloads::is_install_active(&instance.id);
        let candidate_is_valid =
            if busy || (candidate.id == instance.minecraft_version && instance.version_resolved) {
                true
            } else {
                match crate::minecraft::get_version_details(&app, &candidate.id).await {
                    Ok(details)
                        if details.id == candidate.id
                            && details.version_type == candidate.version_type =>
                    {
                        true
                    }
                    Ok(_) => false,
                    Err(error) => {
                        eprintln!(
                            "Unable to validate managed Minecraft version {}: {error}",
                            candidate.id
                        );
                        false
                    }
                }
            };
        let mut selected_version = None;
        let mut resolved_state = None;
        let mut warning;
        let mut warning_code;
        let mut should_auto_install = false;
        if !candidate_is_valid {
            warning = Some(
                "The latest Minecraft version could not be verified. Keeping the current version."
                    .to_string(),
            );
            warning_code = Some(ManagedVersionWarning::CandidateUnverified);
        } else {
            resolved_state = Some(true);
            if busy {
                if !instance.minecraft_version.is_empty()
                    && candidate.id != instance.minecraft_version
                    && latest.is_version_newer_than(candidate, &instance.minecraft_version)
                        == Some(false)
                {
                    selected_version = Some(instance.minecraft_version.as_str());
                    warning = Some(
                        "The verified managed target is older than this installation. Keeping the current version."
                            .to_string(),
                    );
                    warning_code = Some(ManagedVersionWarning::TargetOlder);
                } else {
                    selected_version = Some(candidate.id.as_str());
                    warning = Some(
                        "A Minecraft update is waiting until this instance is idle.".to_string(),
                    );
                    warning_code = Some(ManagedVersionWarning::UpdateWaiting);
                }
            } else if instance.minecraft_version.is_empty()
                || instance.status == InstanceStatus::NotInstalled
                || candidate.id == instance.minecraft_version
            {
                selected_version = Some(candidate.id.as_str());
                warning = latest.warning.clone();
                warning_code = latest
                    .warning
                    .as_ref()
                    .map(|_| ManagedVersionWarning::CachedMetadataStale);
            } else {
                match latest.is_version_newer_than(candidate, &instance.minecraft_version) {
                    Some(false) => {
                        selected_version = Some(instance.minecraft_version.as_str());
                        warning = Some(match instance.version_policy {
                            MinecraftVersionPolicy::LatestSnapshot => {
                                "The verified snapshot target is older than this installation. Keeping the current version.".to_string()
                            }
                            _ => {
                                "The verified release target is older than this installation. Keeping the current version.".to_string()
                            }
                        });
                        warning_code = Some(ManagedVersionWarning::TargetOlder);
                    }
                    None => {
                        selected_version = Some(candidate.id.as_str());
                        warning = Some(
                            "Unable to compare Minecraft version timestamps safely. Keeping the current version."
                                .to_string(),
                        );
                        warning_code = Some(ManagedVersionWarning::ComparisonUnavailable);
                    }
                    Some(true) => {
                        selected_version = Some(candidate.id.as_str());
                        warning = latest.warning.clone();
                        warning_code = latest
                            .warning
                            .as_ref()
                            .map(|_| ManagedVersionWarning::CachedMetadataStale);
                        if instance.status == InstanceStatus::Ready {
                            match crate::minecraft::verify_managed_installation(&app, &instance)
                                .await
                            {
                                Ok(()) => {
                                    if instance.verified_minecraft_version.as_deref()
                                        != Some(instance.minecraft_version.as_str())
                                    {
                                        storage::mark_instance_install_verified(
                                            &app,
                                            &instance.id,
                                        )?;
                                    }
                                    should_auto_install = true;
                                }
                                Err(error) => {
                                    eprintln!(
                                        "Existing managed Minecraft installation {} could not be verified: {error}",
                                        instance.id
                                    );
                                    warning = Some(
                                        "The current Minecraft installation could not be verified. It was preserved without automatic updating."
                                            .to_string(),
                                    );
                                    warning_code =
                                        Some(ManagedVersionWarning::InstallationUnverified);
                                }
                            }
                        }
                    }
                }
            }
        }
        let resolved_instance = storage::update_managed_version_state(
            &app,
            &instance.id,
            instance.version_policy,
            selected_version,
            resolved_state,
            warning,
            warning_code,
            (instance.version_policy == MinecraftVersionPolicy::LatestSnapshot)
                .then_some(latest.snapshot_used_fallback),
        )?;
        if should_auto_install {
            if let Some(target_instance) = resolved_instance {
                match crate::minecraft::install_managed_version_update(
                    app.clone(),
                    target_instance.id.clone(),
                    candidate.id.clone(),
                )
                .await
                {
                    Ok(()) => {}
                    Err(error) => {
                        eprintln!(
                            "Automatic managed Minecraft update failed for {}: {error}",
                            target_instance.id
                        );
                        storage::update_managed_version_state(
                            &app,
                            &target_instance.id,
                            instance.version_policy,
                            None,
                            None,
                            Some(
                                "Automatic Minecraft update failed. The installed version was preserved."
                                    .to_string(),
                            ),
                            Some(ManagedVersionWarning::AutomaticUpdateFailed),
                            (instance.version_policy
                                == MinecraftVersionPolicy::LatestSnapshot)
                                .then_some(latest.snapshot_used_fallback),
                        )?;
                    }
                }
            }
        }
    }
    storage::load_instances(&app)
}

#[tauri::command]
pub async fn duplicate_instance(
    app: AppHandle,
    instance_id: String,
    name: String,
    icon: Option<String>,
    copy_content: bool,
    copy_worlds: bool,
) -> Result<Instance, String> {
    tauri::async_runtime::spawn_blocking(move || {
        archive::duplicate(
            &app,
            &instance_id,
            &name,
            icon.as_deref(),
            copy_content,
            copy_worlds,
        )
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn export_instance(
    app: AppHandle,
    instance_id: String,
    destination: String,
    pack_name: String,
    pack_version: String,
    selected_paths: Vec<String>,
    icon_path: Option<String>,
) -> Result<(), String> {
    let progress_app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        archive::export_instance(
            &app,
            &instance_id,
            Path::new(&destination),
            &progress_app,
            &pack_name,
            &pack_version,
            &selected_paths,
            icon_path.as_deref().map(Path::new),
        )
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn get_instance_export_entries(
    app: AppHandle,
    instance_id: String,
) -> Result<Vec<archive::ExportEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        archive::instance_export_entries(&app, &instance_id)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn inspect_instance_export_icon(
    path: String,
) -> Result<archive::ExportIconPreview, String> {
    tauri::async_runtime::spawn_blocking(move || archive::inspect_export_icon(Path::new(&path)))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn inspect_instance_archive(path: String) -> Result<ImportPreview, String> {
    tauri::async_runtime::spawn_blocking(move || archive::inspect_archive(Path::new(&path)))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn import_instance(
    app: AppHandle,
    path: String,
    name: String,
) -> Result<Instance, String> {
    tauri::async_runtime::spawn_blocking(move || {
        archive::import_archive(&app, Path::new(&path), &name)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstanceFileEntry {
    name: String,
    path: String,
    is_directory: bool,
    size: Option<u64>,
    modified_at: Option<u64>,
}

fn validate_relative_path(path: &str) -> Result<(), String> {
    let path = Path::new(path);
    if path.is_absolute()
        || path
            .components()
            .any(|component| !matches!(component, Component::Normal(_) | Component::CurDir))
    {
        return Err("The requested path is outside this instance.".to_string());
    }
    Ok(())
}

fn canonical_instance_root(app: &AppHandle, instance_id: &str) -> Result<PathBuf, String> {
    let instance = storage::get_instance(app, instance_id)?;
    let root = PathBuf::from(instance.game_directory)
        .canonicalize()
        .map_err(|_| "The instance directory is unavailable.".to_string())?;
    if !root.is_dir() {
        return Err("The instance directory is unavailable.".to_string());
    }
    Ok(root)
}

fn validate_mod_file_name(file_name: &str) -> Result<(), String> {
    let path = Path::new(file_name);
    if file_name.is_empty()
        || file_name.contains(['/', '\\', ':'])
        || file_name.chars().any(char::is_control)
        || path.components().count() != 1
        || !matches!(path.components().next(), Some(Component::Normal(_)))
        || !file_name.to_ascii_lowercase().ends_with(".jar")
    {
        return Err("Choose a valid mod file in this instance.".to_string());
    }
    Ok(())
}

#[tauri::command]
pub fn remove_instance_mod(
    app: AppHandle,
    instance_id: String,
    file_name: String,
) -> Result<Instance, String> {
    validate_mod_file_name(&file_name)?;
    let mut instance = storage::get_instance(&app, &instance_id)?;
    if instance.status == InstanceStatus::Installing
        || crate::downloads::is_install_active(&instance_id)
    {
        return Err(
            "Wait for downloads or installation to finish before removing a mod.".to_string(),
        );
    }
    let game_root = canonical_instance_root(&app, &instance_id)?;
    let mods_root = game_root.join("mods");
    let mods_metadata = mods_root
        .symlink_metadata()
        .map_err(|_| "This instance has no mods directory.".to_string())?;
    if mods_metadata.file_type().is_symlink() || !mods_metadata.is_dir() {
        return Err("The instance mods directory is not a safe directory.".to_string());
    }
    let mods_root = mods_root
        .canonicalize()
        .map_err(|_| "Unable to access the instance mods directory.".to_string())?;
    if !mods_root.starts_with(&game_root) {
        return Err("The instance mods directory is outside this instance.".to_string());
    }
    let target = mods_root.join(&file_name);
    let metadata = target
        .symlink_metadata()
        .map_err(|_| "The selected mod file no longer exists.".to_string())?;
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err("Only regular mod files can be removed.".to_string());
    }
    let canonical_target = target
        .canonicalize()
        .map_err(|_| "Unable to verify the selected mod file.".to_string())?;
    if !canonical_target.starts_with(&mods_root) {
        return Err("The selected mod file is outside this instance.".to_string());
    }
    let quarantine = mods_root.join(format!(".remove-{}.tmp", uuid::Uuid::new_v4()));
    fs::rename(&target, &quarantine)
        .map_err(|_| "Unable to safely remove the mod file.".to_string())?;
    instance
        .installed_content
        .retain(|content| content.file_name != file_name);
    let root = storage::instances_directory(&app)?;
    let directory = storage::instance_directory(&root, &instance_id)?;
    if let Err(error) = storage::save_instance(&directory, &instance) {
        let _ = fs::rename(&quarantine, &target);
        return Err(error);
    }
    fs::remove_file(quarantine).map_err(|_| {
        "The mod was removed from this instance, but a temporary cleanup file remains.".to_string()
    })?;
    Ok(instance)
}

#[tauri::command]
pub fn install_local_mods(
    app: AppHandle,
    instance_id: String,
    file_paths: Vec<String>,
) -> Result<Instance, String> {
    if file_paths.is_empty() || file_paths.len() > 20 {
        return Err("Choose between one and twenty JAR files to upload.".to_string());
    }
    let mut instance = storage::get_instance(&app, &instance_id)?;
    if instance.status == InstanceStatus::Installing
        || crate::downloads::is_install_active(&instance_id)
    {
        return Err(
            "Wait for downloads or installation to finish before uploading mods.".to_string(),
        );
    }
    if crate::minecraft::get_running_instances()
        .iter()
        .any(|running| running.instance_id == instance_id)
    {
        return Err("Stop Minecraft before uploading mods.".to_string());
    }

    let mut sources = Vec::with_capacity(file_paths.len());
    for file_path in file_paths {
        let selected_path = Path::new(&file_path);
        if !selected_path.is_absolute() {
            return Err("Choose an absolute path to a local JAR file.".to_string());
        }
        let metadata = fs::symlink_metadata(selected_path)
            .map_err(|_| "A selected mod file is unavailable.".to_string())?;
        if metadata.file_type().is_symlink() || !metadata.is_file() {
            return Err("Only regular JAR files can be uploaded.".to_string());
        }
        let source = selected_path
            .canonicalize()
            .map_err(|_| "Unable to verify a selected mod file.".to_string())?;
        let file_name = source
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or_else(|| "A selected mod file has an invalid filename.".to_string())?
            .to_string();
        validate_mod_file_name(&file_name)?;
        let archive = zip::ZipArchive::new(
            fs::File::open(&source)
                .map_err(|_| "Unable to read a selected mod file.".to_string())?,
        )
        .map_err(|_| format!("{file_name} is not a valid JAR archive."))?;
        drop(archive);
        sources.push((source, file_name));
    }

    let game_root = canonical_instance_root(&app, &instance_id)?;
    let mods_root = game_root.join("mods");
    match fs::symlink_metadata(&mods_root) {
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_dir() => {
            return Err("The instance mods directory is not a safe directory.".to_string());
        }
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            fs::create_dir(&mods_root)
                .map_err(|_| "Unable to create the instance mods directory.".to_string())?;
        }
        Err(_) => return Err("Unable to access the instance mods directory.".to_string()),
    }
    let mods_root = mods_root
        .canonicalize()
        .map_err(|_| "Unable to verify the instance mods directory.".to_string())?;
    if !mods_root.starts_with(&game_root) {
        return Err("The instance mods directory is outside this instance.".to_string());
    }

    let mut copied_paths = Vec::new();
    let mut records = Vec::new();
    for (source, original_name) in sources {
        let source_path = Path::new(&original_name);
        let stem = source_path
            .file_stem()
            .and_then(|value| value.to_str())
            .unwrap_or("mod");
        let mut file_name = original_name.clone();
        let mut destination = mods_root.join(&file_name);
        let mut suffix = 2;
        while destination.exists() {
            file_name = format!("{stem} ({suffix}).jar");
            destination = mods_root.join(&file_name);
            suffix += 1;
        }

        let temporary = mods_root.join(format!(".fable-upload-{}.tmp", Uuid::new_v4()));
        let copy_result = (|| -> Result<(), String> {
            let mut input =
                fs::File::open(&source).map_err(|_| format!("Unable to read {original_name}."))?;
            let mut output = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&temporary)
                .map_err(|_| "Unable to stage an uploaded mod safely.".to_string())?;
            io::copy(&mut input, &mut output)
                .map_err(|_| format!("Unable to copy {original_name} into this instance."))?;
            output
                .flush()
                .and_then(|()| output.sync_all())
                .map_err(|_| "Unable to finish writing the uploaded mod.".to_string())?;
            fs::rename(&temporary, &destination)
                .map_err(|_| "Unable to place the uploaded mod in this instance.".to_string())
        })();
        if let Err(error) = copy_result {
            let _ = fs::remove_file(&temporary);
            for path in &copied_paths {
                let _ = fs::remove_file(path);
            }
            return Err(error);
        }

        let relative_path = format!("mods/{file_name}");
        let record_id = Uuid::new_v4().to_string();
        records.push(model::InstalledContent {
            id: record_id.clone(),
            content_type: "mod".to_string(),
            provider: "local".to_string(),
            project_id: record_id,
            name: Path::new(&file_name)
                .file_stem()
                .and_then(|value| value.to_str())
                .unwrap_or(&file_name)
                .to_string(),
            version: String::new(),
            version_name: String::new(),
            version_id: String::new(),
            minecraft_version: instance.minecraft_version.clone(),
            loader: instance.loader.display_name().to_string(),
            author: None,
            icon_url: None,
            icon_data: None,
            file_name,
            installed_files: vec![relative_path],
            world_name: None,
            installed_at: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |time| time.as_secs()),
            enabled: Some(true),
            update_available: false,
        });
        copied_paths.push(destination);
    }

    instance.installed_content.extend(records);
    let metadata_root = storage::instances_directory(&app)?;
    let metadata_dir = storage::instance_directory(&metadata_root, &instance_id)?;
    if let Err(error) = storage::save_instance(&metadata_dir, &instance) {
        for path in &copied_paths {
            let _ = fs::remove_file(path);
        }
        return Err(error);
    }
    Ok(instance)
}

#[tauri::command]
pub fn list_instance_files(
    app: AppHandle,
    instance_id: String,
    relative_path: Option<String>,
) -> Result<Vec<InstanceFileEntry>, String> {
    let root = canonical_instance_root(&app, &instance_id)?;
    let relative_path = relative_path.unwrap_or_default();
    validate_relative_path(&relative_path)?;
    let requested = root.join(&relative_path);
    let directory = requested
        .canonicalize()
        .map_err(|_| "The requested instance folder does not exist.".to_string())?;
    if !directory.starts_with(&root) || !directory.is_dir() {
        return Err("The requested path is outside this instance.".to_string());
    }

    let mut entries = Vec::new();
    for result in
        fs::read_dir(&directory).map_err(|_| "Unable to read this instance folder.".to_string())?
    {
        let entry =
            result.map_err(|_| "Unable to read an entry in this instance folder.".to_string())?;
        let metadata = entry
            .path()
            .symlink_metadata()
            .map_err(|_| "Unable to inspect an entry in this instance folder.".to_string())?;
        if metadata.file_type().is_symlink() {
            continue;
        }
        let path = entry.path();
        let relative = path
            .strip_prefix(&root)
            .map_err(|_| "The requested path is outside this instance.".to_string())?
            .to_string_lossy()
            .replace('\\', "/");
        let modified_at = metadata
            .modified()
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|duration| duration.as_secs());
        entries.push(InstanceFileEntry {
            name: entry.file_name().to_string_lossy().into_owned(),
            path: relative,
            is_directory: metadata.is_dir(),
            size: if metadata.is_file() {
                Some(metadata.len())
            } else {
                None
            },
            modified_at,
        });
    }
    entries.sort_by(|left, right| {
        right
            .is_directory
            .cmp(&left.is_directory)
            .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase()))
    });
    Ok(entries)
}

#[tauri::command]
pub fn open_instance_folder(app: AppHandle, instance_id: String) -> Result<(), String> {
    let root = canonical_instance_root(&app, &instance_id)?;
    #[cfg(target_os = "windows")]
    let mut command = std::process::Command::new("explorer.exe");
    #[cfg(target_os = "macos")]
    let mut command = std::process::Command::new("open");
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut command = std::process::Command::new("xdg-open");
    command.arg(root);
    let executable = command.get_program().to_string_lossy().into_owned();
    let arguments = command
        .get_args()
        .map(|argument| format!("{:?}", argument.to_string_lossy()))
        .collect::<Vec<_>>()
        .join(" ");
    eprintln!(
        "Process start: operation=open-instance-folder executable={executable:?} arguments=[{arguments}] cwd=<inherited> source=instances::open_instance_folder timeout=not-applicable retry=0"
    );
    command.spawn().map(|child| {
        eprintln!(
            "Process final success: operation=open-instance-folder executable={executable:?} source=instances::open_instance_folder pid={} retry=0",
            child.id()
        );
    }).map_err(|error| {
        eprintln!(
            "Process final failure: operation=open-instance-folder executable={executable:?} source=instances::open_instance_folder retry=0 error={error}"
        );
        "Unable to open the instance folder.".to_string()
    })
}

#[tauri::command]
pub fn get_instances(app: AppHandle) -> Result<Vec<Instance>, String> {
    let instances = storage::load_instances(&app).map_err(|error| {
        eprintln!("Failed to load launcher instances: {error}");
        "Unable to load Minecraft instances.".to_string()
    })?;
    for instance in &instances {
        if instance.status == InstanceStatus::Installing
            && !crate::downloads::is_install_active(&instance.id)
        {
            let _ = storage::set_instance_status(&app, &instance.id, InstanceStatus::NotInstalled);
        }
    }
    storage::load_instances(&app).map_err(|_| "Unable to load Minecraft instances.".to_string())
}

#[tauri::command]
pub async fn get_storage_report(app: AppHandle) -> Result<StorageReport, String> {
    tauri::async_runtime::spawn_blocking(move || build_storage_report(&app))
        .await
        .map_err(|error| format!("Storage scan task failed: {error}"))?
}

fn build_storage_report(app: &AppHandle) -> Result<StorageReport, String> {
    let instances = storage::load_instances(app)?;
    let mut volumes = std::collections::BTreeMap::<String, StorageVolume>::new();
    let mut summaries = Vec::with_capacity(instances.len());

    for instance in instances {
        let path = PathBuf::from(&instance.game_directory);
        let (size_bytes, size_error) = match directory_size(&path) {
            Ok(size) => (Some(size), None),
            Err(error) => {
                eprintln!(
                    "Unable to calculate storage for instance {}: {error}",
                    instance.id
                );
                (None, Some(error.to_string()))
            }
        };
        let volume_id = match crate::system::disk_mount_point_for_path(&path) {
            Ok(mount_point) => {
                let id = mount_point.to_string_lossy().into_owned();
                volumes.entry(id.clone()).or_insert_with(
                    || match crate::system::disk_space_for_path(&mount_point) {
                        Ok(space) => StorageVolume {
                            id: id.clone(),
                            mount_point: id.clone(),
                            total_bytes: Some(space.total_bytes),
                            used_bytes: Some(space.used_bytes),
                            available_bytes: Some(space.available_bytes),
                            error: None,
                        },
                        Err(error) => StorageVolume {
                            id: id.clone(),
                            mount_point: id.clone(),
                            total_bytes: None,
                            used_bytes: None,
                            available_bytes: None,
                            error: Some(error),
                        },
                    },
                );
                Some(id)
            }
            Err(error) => {
                eprintln!(
                    "Unable to identify storage volume for {}: {error}",
                    path.display()
                );
                None
            }
        };
        summaries.push(StorageInstance {
            id: instance.id,
            name: instance.name,
            minecraft_version: instance.minecraft_version,
            loader: instance.loader.display_name().to_string(),
            game_directory: instance.game_directory,
            icon: instance.icon,
            size_bytes,
            size_error,
            volume_id,
        });
    }

    if summaries.is_empty() {
        let config = crate::settings::read_launcher_config(app)?;
        let path = config
            .preferences
            .default_minecraft_directory
            .map(PathBuf::from)
            .or_else(|| {
                app.path()
                    .app_local_data_dir()
                    .ok()
                    .map(|path| path.join("instances"))
            })
            .ok_or_else(|| "Unable to locate Minecraft instance storage.".to_string())?;
        if let Ok(mount_point) = crate::system::disk_mount_point_for_path(&path) {
            let id = mount_point.to_string_lossy().into_owned();
            let volume = match crate::system::disk_space_for_path(&mount_point) {
                Ok(space) => StorageVolume {
                    id: id.clone(),
                    mount_point: id.clone(),
                    total_bytes: Some(space.total_bytes),
                    used_bytes: Some(space.used_bytes),
                    available_bytes: Some(space.available_bytes),
                    error: None,
                },
                Err(error) => StorageVolume {
                    id: id.clone(),
                    mount_point: id.clone(),
                    total_bytes: None,
                    used_bytes: None,
                    available_bytes: None,
                    error: Some(error),
                },
            };
            volumes.insert(id, volume);
        }
    }

    summaries.sort_by(|left, right| {
        right
            .size_bytes
            .cmp(&left.size_bytes)
            .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase()))
    });
    Ok(StorageReport {
        volumes: volumes.into_values().collect(),
        instances: summaries,
    })
}

fn directory_size(root: &Path) -> io::Result<u64> {
    let root_metadata = fs::symlink_metadata(root)?;
    if root_metadata.file_type().is_symlink() || !root_metadata.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "instance directory is not a regular directory",
        ));
    }
    let mut total = 0u64;
    let mut pending = vec![root.to_path_buf()];
    while let Some(directory) = pending.pop() {
        for entry in fs::read_dir(directory)? {
            let entry = entry?;
            let file_type = entry.file_type()?;
            if file_type.is_symlink() {
                continue;
            }
            if file_type.is_dir() {
                pending.push(entry.path());
            } else if file_type.is_file() {
                total = total.saturating_add(entry.metadata()?.len());
            }
        }
    }
    Ok(total)
}

#[tauri::command]
pub async fn create_instance(
    app: AppHandle,
    name: String,
    minecraft_version: String,
    loader: Option<MinecraftLoader>,
    loader_version: Option<String>,
    java_path: Option<String>,
    memory_min: Option<u32>,
    memory_max: Option<u32>,
    game_directory: Option<String>,
    icon: Option<String>,
) -> Result<Instance, String> {
    model::validate_name(&name)?;
    if minecraft_version.trim().is_empty() {
        return Err("Choose a Minecraft version.".to_string());
    }
    let loader = loader.unwrap_or_default();
    let loader_version = if loader.is_vanilla() {
        if loader_version.is_some() {
            return Err("Vanilla does not use a loader version.".to_string());
        }
        None
    } else {
        let version = loader_version
            .filter(|version| !version.trim().is_empty())
            .ok_or_else(|| "Choose a compatible loader version.".to_string())?;
        crate::loaders::LoaderService::validate_version(
            minecraft_version.trim(),
            loader.clone(),
            &version,
        )
        .await?;
        Some(version)
    };

    let launcher_config = crate::settings::read_launcher_config(&app)?;
    let system_memory = crate::system::get_system_memory();
    let total_memory_mb = (system_memory.total_bytes / (1024 * 1024)) as u32;
    let (default_memory_min, default_memory_max) = crate::settings::resolve_memory_defaults(
        &launcher_config.preferences,
        total_memory_mb,
        system_memory.recommended_max_mb,
    );
    let memory_max = memory_max.unwrap_or(default_memory_max);
    let memory_min = memory_min.unwrap_or(default_memory_min.min(memory_max));
    if memory_min < 512 || memory_max < memory_min || memory_max > total_memory_mb {
        return Err(format!("Memory must be between 512 MB and {total_memory_mb} MB, with maximum at least minimum."));
    }
    let required_java = crate::minecraft::get_version_details(&app, minecraft_version.trim())
        .await?
        .required_java_major;
    let explicit_java_path = java_path;
    let resolved_java_path = crate::settings::resolve_instance_java_path(
        explicit_java_path.clone(),
        launcher_config.preferred_java_path,
    );
    let candidate_java_path = explicit_java_path
        .as_deref()
        .or(resolved_java_path.as_deref())
        .map(PathBuf::from);
    let verified_runtime = if let Some(candidate_path) = candidate_java_path {
        let runtime = tauri::async_runtime::spawn_blocking(move || {
            crate::java::detection::inspect_java(&candidate_path)
        })
        .await
        .map_err(|error| format!("Java verification task failed: {error}"))?;
        if explicit_java_path.is_some() && runtime.is_none() {
            return Err("Select an available Java runtime.".to_string());
        }
        if let (Some(required), Some(runtime)) = (required_java, runtime.as_ref()) {
            if runtime.major_version != required && explicit_java_path.is_some() {
                return Err(format!(
                    "Java {required} is required for Minecraft {}.",
                    minecraft_version.trim()
                ));
            }
        }
        runtime.filter(|runtime| {
            required_java.is_none_or(|required| runtime.major_version == required)
        })
    } else {
        None
    };
    let java_path = verified_runtime
        .as_ref()
        .map(|runtime| runtime.path.clone());
    let java_version = verified_runtime.map(|runtime| runtime.major_version);

    storage::create_instance(
        &app,
        name.trim(),
        minecraft_version.trim(),
        loader,
        loader_version,
        java_path,
        java_version,
        memory_min,
        memory_max,
        game_directory,
        icon,
    )
    .map_err(|error| {
        eprintln!("Failed to create launcher instance: {error}");
        "Unable to create the Minecraft instance.".to_string()
    })
}

#[tauri::command]
pub fn rename_instance(app: AppHandle, id: String, name: String) -> Result<Instance, String> {
    model::validate_name(&name)?;
    storage::rename_instance(&app, &id, name.trim()).map_err(|error| {
        eprintln!("Failed to rename launcher instance: {error}");
        "Unable to rename the Minecraft instance.".to_string()
    })
}

#[tauri::command]
pub async fn delete_instance(app: AppHandle, id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        if crate::minecraft::get_running_instances()
            .iter()
            .any(|instance| instance.instance_id == id)
        {
            return Err("Stop Minecraft before deleting this instance.".to_string());
        }
        if storage::get_instance(&app, &id)?.status == InstanceStatus::Installing {
            return Err("Cancel the installation before deleting this instance.".to_string());
        }
        eprintln!("Deleting launcher instance {id}; filesystem removal will be attempted once.");
        storage::delete_instance(&app, &id).map_err(|error| {
            eprintln!("Failed to delete launcher instance {id}: {error}");
            "Unable to delete the Minecraft instance.".to_string()
        })?;
        if let Err(error) = crate::settings::remove_instance_organization(&app, &id) {
            eprintln!("Unable to clean up Library organization for {id}: {error}");
        }
        eprintln!("Instance deletion completed: {id}");
        Ok(())
    })
    .await
    .map_err(|error| format!("Instance deletion task failed: {error}"))?
}

#[tauri::command]
pub async fn update_instance_settings(
    app: AppHandle,
    id: String,
    java_path: Option<String>,
    memory_min: u32,
    memory_max: u32,
    game_directory: String,
    jvm_args: Vec<String>,
    minecraft_version: Option<String>,
    loader: Option<MinecraftLoader>,
    loader_version: Option<String>,
    name: Option<String>,
    icon: Option<String>,
    settings: Option<InstanceSettings>,
    version_policy: Option<MinecraftVersionPolicy>,
) -> Result<Instance, String> {
    if let Some(name) = name.as_deref() {
        model::validate_name(name)?;
    }
    if icon.as_ref().is_some_and(|icon| icon.len() > 2048) {
        return Err("Instance icon value is too long.".to_string());
    }
    if let Some(settings) = settings.as_ref() {
        validate_settings(settings)?;
    }
    let total_memory_mb = (crate::system::get_system_memory().total_bytes / (1024 * 1024)) as u32;
    if memory_min < 512 || memory_max < memory_min || memory_max > total_memory_mb {
        return Err(format!("Memory must be between 512 MB and {total_memory_mb} MB, with maximum at least minimum."));
    }
    if game_directory.trim().is_empty() {
        return Err("Choose a valid game directory.".to_string());
    }
    let existing = storage::get_instance(&app, &id)?;
    let target_minecraft_version = minecraft_version
        .as_deref()
        .unwrap_or(&existing.minecraft_version);
    let target_loader = loader.clone().unwrap_or_else(|| existing.loader.clone());
    let target_loader_version = if target_loader.is_vanilla() {
        if loader_version.is_some() {
            return Err("Vanilla does not use a loader version.".to_string());
        }
        None
    } else {
        let version = loader_version
            .clone()
            .or_else(|| existing.loader_version.clone())
            .ok_or_else(|| "Choose a compatible loader version.".to_string())?;
        let compatible = crate::loaders::LoaderService::compatible_versions(
            target_minecraft_version,
            target_loader.clone(),
        )
        .await?;
        if !compatible
            .iter()
            .any(|candidate| candidate.version == version)
        {
            return Err(
                "The selected loader version is not compatible with this Minecraft version."
                    .to_string(),
            );
        }
        Some(version)
    };
    let java_version = match java_path.as_deref() {
        Some(path) => {
            let app = app.clone();
            let path = path.to_string();
            Some(
                tauri::async_runtime::spawn_blocking(move || {
                    crate::java::get_java_runtimes(&app)
                        .into_iter()
                        .find(|runtime| runtime.path == path)
                        .map(|runtime| runtime.major_version)
                })
                .await
                .map_err(|error| format!("Java discovery task failed: {error}"))?
                .ok_or_else(|| "Selected Java runtime is no longer available.".to_string())?,
            )
        }
        None => None,
    };
    if let (Some(java_version), Some(required_java)) = (
        java_version,
        crate::minecraft::get_version_details(&app, target_minecraft_version)
            .await?
            .required_java_major,
    ) {
        if java_version != required_java {
            return Err(format!(
                "Java {required_java} is required for Minecraft {}.",
                target_minecraft_version
            ));
        }
    }
    storage::update_instance_settings(
        &app,
        &id,
        java_path,
        java_version,
        memory_min,
        memory_max,
        game_directory.trim(),
        jvm_args,
        minecraft_version,
        Some(target_loader),
        target_loader_version,
        name.map(|name| name.trim().to_string()),
        icon,
        settings,
        version_policy,
    )
    .map_err(|error| {
        eprintln!("Failed to update instance settings: {error}");
        "Unable to save instance settings.".to_string()
    })
}

pub fn set_instance_status(
    app: &AppHandle,
    id: &str,
    status: model::InstanceStatus,
) -> Result<Instance, String> {
    storage::set_instance_status(app, id, status)
}

pub fn mark_instance_played(app: &AppHandle, id: &str) -> Result<(), String> {
    storage::mark_instance_played(app, id)
}

#[cfg(test)]
mod filesystem_tests {
    use super::{directory_size, validate_mod_file_name, validate_relative_path};
    use std::fs;

    #[test]
    fn measures_files_recursively_including_nested_content() {
        let root =
            std::env::temp_dir().join(format!("fable-instance-size-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("saves/world")).unwrap();
        fs::write(root.join("mods.jar"), [0; 7]).unwrap();
        fs::write(root.join("saves/world/level.dat"), [0; 13]).unwrap();

        assert_eq!(directory_size(&root).unwrap(), 20);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn reports_missing_instance_directories_instead_of_an_empty_size() {
        let missing = std::env::temp_dir().join(format!("fable-missing-{}", uuid::Uuid::new_v4()));
        assert!(directory_size(&missing).is_err());
    }

    #[test]
    fn rejects_paths_that_can_escape_the_instance() {
        for path in ["../outside", "mods/../../outside", "C:\\Windows"] {
            assert!(validate_relative_path(path).is_err(), "accepted {path:?}");
        }
    }

    #[test]
    fn accepts_paths_inside_the_instance() {
        assert!(validate_relative_path("").is_ok());
        assert!(validate_relative_path("mods/installed").is_ok());
    }

    #[test]
    fn accepts_only_single_jar_filenames_for_mod_removal() {
        assert!(validate_mod_file_name("example-mod.jar").is_ok());
        for name in [
            "../outside.jar",
            "folder/mod.jar",
            "C:\\outside.jar",
            "bad.txt",
        ] {
            assert!(validate_mod_file_name(name).is_err(), "accepted {name:?}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::model::validate_name;

    #[test]
    fn rejects_invalid_instance_names() {
        for name in ["", "  ", "../outside", "bad:name", "name.", "CON"] {
            assert!(validate_name(name).is_err(), "accepted {name:?}");
        }
    }

    #[test]
    fn accepts_regular_instance_names() {
        assert!(validate_name("Survival Plus").is_ok());
    }
}
