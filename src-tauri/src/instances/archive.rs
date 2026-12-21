// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use super::model::{validate_name, Instance, InstanceStatus};
use super::storage;
use base64::Engine;
use serde::Serialize;
use std::collections::HashSet;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};
use uuid::Uuid;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

const ARCHIVE_PREFIX: &str = "fable-instance/";
const MAX_ARCHIVE_BYTES: u64 = 20 * 1024 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES: usize = 100_000;
const MAX_METADATA_BYTES: u64 = 2 * 1024 * 1024;
const OMIT_GAME_DIRS: &[&str] = &[
    "assets",
    "libraries",
    "versions",
    "natives",
    "logs",
    "crash-reports",
];
const OMIT_CONTENT_DIRS: &[&str] = &[
    "mods",
    "config",
    "defaultconfigs",
    "resourcepacks",
    "shaderpacks",
    "datapacks",
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportPreview {
    pub name: String,
    pub pack_version: Option<String>,
    pub minecraft_version: String,
    pub loader: String,
    pub files: usize,
    pub total_bytes: u64,
    pub source_bytes: u64,
    pub icon: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ArchiveProgress {
    instance_id: String,
    operation: String,
    completed: u64,
    total: u64,
    current_file: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportEntry {
    pub name: String,
    pub path: String,
    pub is_directory: bool,
    pub size_bytes: u64,
    pub file_count: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportIconPreview {
    pub data_url: String,
    pub size_bytes: u64,
}

struct SelectedExportFiles {
    files: Vec<(PathBuf, u64)>,
    empty_directories: Vec<PathBuf>,
}

fn now_epoch() -> Result<u64, String> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .map_err(|error| error.to_string())
}

fn canonical_game_root(instance: &Instance) -> Result<PathBuf, String> {
    let path = PathBuf::from(&instance.game_directory)
        .canonicalize()
        .map_err(|_| "The instance game directory is unavailable.".to_string())?;
    if !path.is_dir() {
        return Err("The instance game directory is unavailable.".to_string());
    }
    Ok(path)
}

fn archive_files(
    root: &Path,
    copy_content: bool,
    copy_worlds: bool,
) -> Result<Vec<(PathBuf, u64)>, String> {
    let mut files = Vec::new();
    let mut pending = vec![root.to_path_buf()];
    while let Some(directory) = pending.pop() {
        for entry in
            fs::read_dir(&directory).map_err(|_| "Unable to read instance files.".to_string())?
        {
            let entry = entry.map_err(|_| "Unable to read an instance file entry.".to_string())?;
            let path = entry.path();
            let metadata = path
                .symlink_metadata()
                .map_err(|_| "Unable to inspect an instance file entry.".to_string())?;
            if metadata.file_type().is_symlink() {
                continue;
            }
            let relative = path
                .strip_prefix(root)
                .map_err(|_| "Instance file is outside its game directory.".to_string())?;
            let first = relative
                .components()
                .next()
                .and_then(|part| part.as_os_str().to_str())
                .unwrap_or("");
            if OMIT_GAME_DIRS.contains(&first)
                || (!copy_content && OMIT_CONTENT_DIRS.contains(&first))
                || (!copy_worlds && first == "saves")
            {
                continue;
            }
            if metadata.is_dir() {
                pending.push(path);
            } else if metadata.is_file() {
                files.push((relative.to_path_buf(), metadata.len()));
                if files.len() > MAX_ARCHIVE_ENTRIES {
                    return Err("Instance contains too many files to archive.".to_string());
                }
            }
        }
    }
    files.sort_by(|left, right| left.0.cmp(&right.0));
    let total = files.iter().map(|(_, size)| *size).sum::<u64>();
    if total > MAX_ARCHIVE_BYTES {
        return Err("Instance data exceeds the 20 GB archive limit.".to_string());
    }
    Ok(files)
}

fn zip_relative_path(path: &Path) -> Result<String, String> {
    let mut parts = Vec::new();
    for component in path.components() {
        let Component::Normal(part) = component else {
            return Err("Instance contains an unsafe relative file path.".to_string());
        };
        let part = part.to_str().ok_or_else(|| {
            "Instance contains a non-Unicode path that cannot be exported.".to_string()
        })?;
        if part.is_empty() || part.contains(['/', '\\', ':']) {
            return Err("Instance contains an unsafe relative file path.".to_string());
        }
        parts.push(part);
    }
    Ok(parts.join("/"))
}

fn is_sensitive_export_file(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower == ".env"
        || lower.starts_with(".env.")
        || matches!(
            lower.as_str(),
            "accounts.json"
                | "auth.json"
                | "authentication.json"
                | "credentials.json"
                | "launcher_accounts.json"
                | "tokens.json"
                | "client_token.txt"
        )
}

fn validate_pack_version(version: &str) -> Result<(), String> {
    semver::Version::parse(version)
        .map(|_| ())
        .map_err(|_| "Enter a valid version number such as 1.0.0.".to_string())
}

fn image_mime_type(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

fn export_icon_data(path: &Path) -> Result<String, String> {
    let metadata =
        fs::symlink_metadata(path).map_err(|_| "The selected icon is unavailable.".to_string())?;
    if metadata.file_type().is_symlink() || !metadata.is_file() || metadata.len() > 1024 * 1024 {
        return Err("Choose an image file smaller than 1 MB.".to_string());
    }
    let bytes = fs::read(path).map_err(|_| "Unable to read the selected icon.".to_string())?;
    if bytes.len() > 1024 * 1024 {
        return Err("Choose an image file smaller than 1 MB.".to_string());
    }
    let mime = image_mime_type(&bytes)
        .ok_or_else(|| "Choose a valid PNG, JPEG, GIF, or WebP image.".to_string())?;
    Ok(format!(
        "data:{mime};base64,{}",
        base64::engine::general_purpose::STANDARD.encode(bytes)
    ))
}

pub fn inspect_export_icon(path: &Path) -> Result<ExportIconPreview, String> {
    let metadata =
        fs::metadata(path).map_err(|_| "The selected icon is unavailable.".to_string())?;
    Ok(ExportIconPreview {
        data_url: export_icon_data(path)?,
        size_bytes: metadata.len(),
    })
}

fn collect_export_entries(
    root: &Path,
    relative: &Path,
    count: &mut usize,
) -> Result<Vec<ExportEntry>, String> {
    let directory = if relative.as_os_str().is_empty() {
        root.to_path_buf()
    } else {
        root.join(relative)
    };
    let mut entries = Vec::new();
    for item in fs::read_dir(&directory)
        .map_err(|_| "Unable to inspect instance files for export.".to_string())?
    {
        let item =
            item.map_err(|_| "Unable to inspect an instance file for export.".to_string())?;
        let path = item.path();
        let metadata = fs::symlink_metadata(&path)
            .map_err(|_| "Unable to inspect an instance file for export.".to_string())?;
        if metadata.file_type().is_symlink() {
            continue;
        }
        let child_relative = if relative.as_os_str().is_empty() {
            PathBuf::from(item.file_name())
        } else {
            relative.join(item.file_name())
        };
        let name = item.file_name().to_string_lossy().into_owned();
        if is_sensitive_export_file(&name) {
            continue;
        }
        if metadata.is_dir() {
            if OMIT_GAME_DIRS
                .iter()
                .any(|excluded| name.eq_ignore_ascii_case(excluded))
            {
                continue;
            }
            let children = collect_export_entries(root, &child_relative, count)?;
            let size_bytes = children.iter().map(|entry| entry.size_bytes).sum();
            let file_count = children.iter().map(|entry| entry.file_count).sum();
            entries.push(ExportEntry {
                name,
                path: child_relative.to_string_lossy().replace('\\', "/"),
                is_directory: true,
                size_bytes,
                file_count,
            });
            entries.extend(children);
        } else if metadata.is_file() && !is_sensitive_export_file(&name) {
            *count += 1;
            if *count > MAX_ARCHIVE_ENTRIES {
                return Err("Instance contains too many files to export.".to_string());
            }
            entries.push(ExportEntry {
                name,
                path: child_relative.to_string_lossy().replace('\\', "/"),
                is_directory: false,
                size_bytes: metadata.len(),
                file_count: 1,
            });
        }
    }
    entries.sort_by(|left, right| left.path.to_lowercase().cmp(&right.path.to_lowercase()));
    Ok(entries)
}

pub fn instance_export_entries(
    app: &AppHandle,
    instance_id: &str,
) -> Result<Vec<ExportEntry>, String> {
    let instance = storage::get_instance(app, instance_id)?;
    let root = canonical_game_root(&instance)?;
    let mut count = 0;
    collect_export_entries(&root, Path::new(""), &mut count)
}

fn selected_export_files(
    root: &Path,
    selected_paths: &[String],
) -> Result<SelectedExportFiles, String> {
    if selected_paths.is_empty() {
        return Err("Select at least one file or folder to export.".to_string());
    }
    if selected_paths.len() > MAX_ARCHIVE_ENTRIES {
        return Err("The export selection contains too many files.".to_string());
    }
    let mut unique_files = HashSet::new();
    let mut unique_directories = HashSet::new();
    let mut files = Vec::new();
    let mut empty_directories = Vec::new();
    let mut total = 0u64;
    fn collect(
        root: &Path,
        relative: &Path,
        files: &mut Vec<(PathBuf, u64)>,
        empty_directories: &mut Vec<PathBuf>,
        unique_files: &mut HashSet<PathBuf>,
        unique_directories: &mut HashSet<PathBuf>,
        total: &mut u64,
    ) -> Result<(), String> {
        if relative.is_absolute()
            || relative
                .components()
                .any(|component| !matches!(component, Component::Normal(_)))
        {
            return Err("The export selection contains an unsafe path.".to_string());
        }
        if relative.components().any(|component| {
            component.as_os_str().to_str().is_some_and(|part| {
                OMIT_GAME_DIRS
                    .iter()
                    .any(|excluded| part.eq_ignore_ascii_case(excluded))
                    || is_sensitive_export_file(part)
            })
        }) {
            return Err("The export selection includes a protected runtime path.".to_string());
        }
        let source = root.join(relative);
        let metadata = fs::symlink_metadata(&source)
            .map_err(|_| "A selected instance file is no longer available.".to_string())?;
        if metadata.file_type().is_symlink() {
            return Err("Symbolic links cannot be included in an instance export.".to_string());
        }
        let canonical = source
            .canonicalize()
            .map_err(|_| "Unable to verify a selected instance file.".to_string())?;
        if !canonical.starts_with(root) {
            return Err("A selected file is outside this instance.".to_string());
        }
        if metadata.is_file() {
            if !unique_files.insert(relative.to_path_buf()) {
                return Err("The export selection contains duplicate files.".to_string());
            }
            *total = total.saturating_add(metadata.len());
            if *total > MAX_ARCHIVE_BYTES || files.len() >= MAX_ARCHIVE_ENTRIES {
                return Err("Selected instance data exceeds the export limits.".to_string());
            }
            files.push((relative.to_path_buf(), metadata.len()));
            return Ok(());
        }
        if !metadata.is_dir() {
            return Err("Only regular files and folders can be exported.".to_string());
        }
        if unique_directories.contains(relative) {
            return Ok(());
        }
        unique_directories.insert(relative.to_path_buf());
        let initial_file_count = files.len();
        let initial_directory_count = empty_directories.len();
        for entry in
            fs::read_dir(&source).map_err(|_| "Unable to read a selected folder.".to_string())?
        {
            let entry = entry.map_err(|_| "Unable to inspect a selected folder.".to_string())?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if is_sensitive_export_file(&name)
                || OMIT_GAME_DIRS
                    .iter()
                    .any(|excluded| name.eq_ignore_ascii_case(excluded))
            {
                continue;
            }
            collect(
                root,
                &relative.join(entry.file_name()),
                files,
                empty_directories,
                unique_files,
                unique_directories,
                total,
            )?;
        }
        if files.len() == initial_file_count && empty_directories.len() == initial_directory_count {
            empty_directories.push(relative.to_path_buf());
        }
        Ok(())
    }

    for selected in selected_paths {
        collect(
            root,
            Path::new(selected),
            &mut files,
            &mut empty_directories,
            &mut unique_files,
            &mut unique_directories,
            &mut total,
        )?;
    }
    files.sort_by(|left, right| left.0.cmp(&right.0));
    empty_directories.sort();
    Ok(SelectedExportFiles {
        files,
        empty_directories,
    })
}

pub fn duplicate(
    app: &AppHandle,
    instance_id: &str,
    name: &str,
    icon: Option<&str>,
    copy_content: bool,
    copy_worlds: bool,
) -> Result<Instance, String> {
    validate_name(name)?;
    if icon.is_some_and(|icon| icon.len() > 2048) {
        return Err("Instance icon value is too long.".to_string());
    }
    let source = storage::get_instance(app, instance_id)?;
    if source.status == InstanceStatus::Installing {
        return Err(
            "Wait for the installation to finish before duplicating this instance.".to_string(),
        );
    }
    let source_game = canonical_game_root(&source)?;
    let files = archive_files(&source_game, copy_content, copy_worlds)?;
    let instances_root = storage::instances_directory(app)?;
    fs::create_dir_all(&instances_root).map_err(|error| error.to_string())?;
    let id = Uuid::new_v4().to_string();
    let destination = storage::instance_directory(&instances_root, &id)?;
    let destination_game = destination.join(".minecraft");
    fs::create_dir(&destination)
        .map_err(|_| "Unable to reserve a new instance directory.".to_string())?;
    if let Err(error) = fs::create_dir(&destination_game) {
        let _ = fs::remove_dir(&destination);
        return Err(error.to_string());
    }
    let result = (|| {
        for (relative, _) in files {
            let source_path = source_game.join(&relative);
            let output_path = destination_game.join(&relative);
            if !output_path.starts_with(&destination_game) {
                return Err("Instance file path is outside the duplicate directory.".to_string());
            }
            if let Some(parent) = output_path.parent() {
                fs::create_dir_all(parent).map_err(|error| error.to_string())?;
            }
            fs::copy(source_path, output_path).map_err(|error| error.to_string())?;
        }
        let mut duplicate = source.clone();
        duplicate.id = id;
        duplicate.name = name.trim().to_string();
        duplicate.managed_instance = None;
        duplicate.version_policy = crate::instances::MinecraftVersionPolicy::Pinned;
        duplicate.version_resolved = true;
        duplicate.version_update_error = None;
        if let Some(icon) = icon.filter(|icon| !icon.trim().is_empty()) {
            duplicate.icon = Some(icon.to_string());
        }
        duplicate.game_directory = destination_game.to_string_lossy().into_owned();
        duplicate.created_at = now_epoch()?;
        duplicate.last_played = None;
        duplicate.status = InstanceStatus::NotInstalled;
        storage::save_instance(&destination, &duplicate)?;
        Ok(duplicate)
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(&destination);
    }
    result
}

pub fn export_instance(
    app: &AppHandle,
    instance_id: &str,
    destination: &Path,
    app_handle: &AppHandle,
    pack_name: &str,
    pack_version: &str,
    selected_paths: &[String],
    icon_path: Option<&Path>,
) -> Result<(), String> {
    validate_name(pack_name)?;
    validate_pack_version(pack_version)?;
    let source_instance = storage::get_instance(app, instance_id)?;
    let game_root = canonical_game_root(&source_instance)?;
    let mut instance = source_instance;
    instance.name = pack_name.trim().to_string();
    instance.game_directory.clear();
    instance.java_path = None;
    instance.settings.environment_variables.clear();
    if let Some(path) = icon_path {
        instance.icon = Some(export_icon_data(path)?);
    }
    let selection = selected_export_files(&game_root, selected_paths)?;
    let files = selection.files;
    let total = files.iter().map(|(_, size)| *size).sum::<u64>();
    if destination.exists() {
        return Err("Export file already exists; choose a new file name.".to_string());
    }
    if let Some(parent) = destination.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(destination)
        .map_err(|error| error.to_string())?;
    let result = write_archive(
        file,
        &instance,
        &game_root,
        &files,
        &selection.empty_directories,
        Some(app_handle),
        total,
        Some(pack_version),
    );
    if result.is_err() {
        let _ = fs::remove_file(destination);
    }
    result
}

fn write_archive(
    file: File,
    instance: &Instance,
    game_root: &Path,
    files: &[(PathBuf, u64)],
    empty_directories: &[PathBuf],
    app_handle: Option<&AppHandle>,
    total: u64,
    pack_version: Option<&str>,
) -> Result<(), String> {
    let mut writer = ZipWriter::new(file);
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    writer
        .start_file(format!("{ARCHIVE_PREFIX}format.json"), options)
        .map_err(|error| error.to_string())?;
    writer
        .write_all(br#"{"format":"fable-instance","version":1}"#)
        .map_err(|error| error.to_string())?;
    writer
        .start_file(format!("{ARCHIVE_PREFIX}metadata.json"), options)
        .map_err(|error| error.to_string())?;
    let mut metadata = serde_json::to_value(instance).map_err(|error| error.to_string())?;
    if let Some(object) = metadata.as_object_mut() {
        for field in [
            "versionUpdateErrorCode",
            "managedTargetVersion",
            "managedTargetUsedSnapshotFallback",
            "verifiedMinecraftVersion",
            "snapshotWorldsBackedUpFor",
        ] {
            object.remove(field);
        }
    }
    if let (Some(version), Some(object)) = (pack_version, metadata.as_object_mut()) {
        object.insert(
            "packVersion".to_string(),
            serde_json::Value::String(version.to_string()),
        );
    }
    let metadata_bytes = serde_json::to_vec_pretty(&metadata).map_err(|error| error.to_string())?;
    if metadata_bytes.len() as u64 > MAX_METADATA_BYTES {
        return Err(
            "Export metadata exceeds the pack size limit. Choose a smaller icon.".to_string(),
        );
    }
    writer
        .write_all(&metadata_bytes)
        .map_err(|error| error.to_string())?;
    for directory in empty_directories {
        writer
            .add_directory(
                format!("{ARCHIVE_PREFIX}game/{}/", zip_relative_path(directory)?),
                options,
            )
            .map_err(|error| error.to_string())?;
    }
    let mut completed = 0u64;
    let mut buffer = vec![0u8; 128 * 1024];
    for (relative, expected_size) in files {
        let relative = zip_relative_path(relative)?;
        let archive_name = format!("{ARCHIVE_PREFIX}game/{relative}");
        writer
            .start_file(&archive_name, options)
            .map_err(|error| error.to_string())?;
        let mut source =
            File::open(game_root.join(&relative)).map_err(|error| error.to_string())?;
        let mut copied = 0u64;
        loop {
            let count = source
                .read(&mut buffer)
                .map_err(|error| error.to_string())?;
            if count == 0 {
                break;
            }
            writer
                .write_all(&buffer[..count])
                .map_err(|error| error.to_string())?;
            copied += count as u64;
        }
        if copied != *expected_size {
            return Err(
                "An instance file changed while the archive was being created.".to_string(),
            );
        }
        completed += copied;
        if let Some(app_handle) = app_handle {
            let _ = app_handle.emit(
                "instance-archive-progress",
                ArchiveProgress {
                    instance_id: instance.id.clone(),
                    operation: "export".to_string(),
                    completed,
                    total,
                    current_file: relative,
                },
            );
        }
    }
    writer.finish().map_err(|error| error.to_string())?;
    Ok(())
}

fn read_archive_metadata(
    archive: &mut ZipArchive<File>,
) -> Result<(Instance, Vec<ValidatedEntry>, Option<String>), String> {
    if archive.len() > MAX_ARCHIVE_ENTRIES {
        return Err("Archive contains too many entries.".to_string());
    }
    let mut names = HashSet::new();
    let mut metadata_index = None;
    let mut format_index = None;
    let mut entries = Vec::new();
    let mut total = 0u64;
    for index in 0..archive.len() {
        let entry = archive
            .by_index(index)
            .map_err(|_| "Invalid instance archive.".to_string())?;
        let raw_name = entry.name();
        let is_dir = entry.is_dir();
        let clean_name = raw_name.strip_suffix('/').unwrap_or(raw_name);
        validate_archive_name(clean_name)?;
        let normalized = clean_name.to_ascii_lowercase();
        if !names.insert(normalized) {
            return Err("Archive contains duplicate file paths.".to_string());
        }
        if entry
            .unix_mode()
            .is_some_and(|mode| mode & 0o170000 == 0o120000)
        {
            return Err("Archive contains a symbolic link.".to_string());
        }
        if clean_name == format!("{ARCHIVE_PREFIX}format.json") && !is_dir {
            format_index = Some(index);
        } else if clean_name == format!("{ARCHIVE_PREFIX}metadata.json") && !is_dir {
            if entry.size() > MAX_METADATA_BYTES {
                return Err("Instance metadata is too large.".to_string());
            }
            metadata_index = Some(index);
        } else if let Some(relative) = clean_name.strip_prefix(&format!("{ARCHIVE_PREFIX}game/")) {
            let size = entry.size();
            if !is_dir {
                total = total.saturating_add(size);
            }
            if total > MAX_ARCHIVE_BYTES {
                return Err("Archive expands beyond the 20 GB limit.".to_string());
            }
            entries.push(ValidatedEntry {
                index,
                relative: relative.to_string(),
                size: if is_dir { 0 } else { size },
                is_directory: is_dir,
            });
        } else if !is_dir || !matches!(clean_name, "fable-instance" | "fable-instance/game") {
            return Err("Archive contains unsupported files or features.".to_string());
        }
    }
    let format_index =
        format_index.ok_or_else(|| "Unsupported Fable instance archive format.".to_string())?;
    let format_entry = archive
        .by_index(format_index)
        .map_err(|_| "Invalid instance archive.".to_string())?;
    let mut format_bytes = Vec::new();
    format_entry
        .take(4096)
        .read_to_end(&mut format_bytes)
        .map_err(|_| "Invalid archive format metadata.".to_string())?;
    let format: serde_json::Value = serde_json::from_slice(&format_bytes)
        .map_err(|_| "Invalid archive format metadata.".to_string())?;
    if format.get("format").and_then(serde_json::Value::as_str) != Some("fable-instance")
        || format.get("version").and_then(serde_json::Value::as_u64) != Some(1)
    {
        return Err("Unsupported Fable instance archive version.".to_string());
    }
    let metadata_index =
        metadata_index.ok_or_else(|| "Archive is missing instance metadata.".to_string())?;
    let metadata_entry = archive
        .by_index(metadata_index)
        .map_err(|_| "Invalid instance metadata.".to_string())?;
    let mut metadata_bytes = Vec::new();
    metadata_entry
        .take(MAX_METADATA_BYTES + 1)
        .read_to_end(&mut metadata_bytes)
        .map_err(|_| "Unable to read instance metadata.".to_string())?;
    if metadata_bytes.len() as u64 > MAX_METADATA_BYTES {
        return Err("Instance metadata is too large.".to_string());
    }
    let metadata_value: serde_json::Value = serde_json::from_slice(&metadata_bytes)
        .map_err(|_| "Instance metadata is invalid or unsupported.".to_string())?;
    reject_unsupported_metadata(&metadata_value)?;
    let pack_version = metadata_value
        .get("packVersion")
        .and_then(serde_json::Value::as_str)
        .map(ToOwned::to_owned);
    let mut instance_metadata = metadata_value;
    if let Some(object) = instance_metadata.as_object_mut() {
        object.remove("packVersion");
    }
    let instance: Instance = serde_json::from_value(instance_metadata)
        .map_err(|_| "Instance metadata is invalid or unsupported.".to_string())?;
    validate_import_metadata(&instance)?;
    Ok((instance, entries, pack_version))
}

fn reject_unknown_object_fields(
    value: &serde_json::Value,
    allowed: &[&str],
    section: &str,
) -> Result<(), String> {
    let Some(object) = value.as_object() else {
        return Err(format!("Archive {section} metadata is invalid."));
    };
    if let Some(field) = object
        .keys()
        .find(|field| !allowed.contains(&field.as_str()))
    {
        return Err(format!(
            "Archive contains unsupported {section} metadata: {field}."
        ));
    }
    Ok(())
}

fn reject_unsupported_metadata(value: &serde_json::Value) -> Result<(), String> {
    reject_unknown_object_fields(
        value,
        &[
            "id",
            "name",
            "minecraftVersion",
            "versionPolicy",
            "managedInstance",
            "versionResolved",
            "versionUpdateError",
            "loader",
            "loaderVersion",
            "javaPath",
            "javaVersion",
            "memoryMin",
            "memoryMax",
            "gameDirectory",
            "createdAt",
            "lastPlayed",
            "icon",
            "packVersion",
            "status",
            "jvmArgs",
            "installedContent",
            "fabricApiCheckedAt",
            "modpackInstall",
            "settings",
        ],
        "instance",
    )?;
    if let Some(version) = value.get("packVersion") {
        let version = version
            .as_str()
            .ok_or_else(|| "Archive pack version metadata is invalid.".to_string())?;
        validate_pack_version(version)
            .map_err(|_| "Archive pack version metadata is invalid.".to_string())?;
    }
    if let Some(modpack_install) = value.get("modpackInstall").filter(|value| !value.is_null()) {
        reject_unknown_object_fields(
            modpack_install,
            &["projectId", "versionId"],
            "modpack installation",
        )?;
        for field in ["projectId", "versionId"] {
            let identifier = modpack_install
                .get(field)
                .and_then(serde_json::Value::as_str)
                .ok_or_else(|| "Archive modpack installation metadata is invalid.".to_string())?;
            if identifier.is_empty()
                || identifier.len() > 128
                || !identifier
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
            {
                return Err("Archive modpack installation metadata is invalid.".to_string());
            }
        }
    }
    if let Some(settings) = value.get("settings") {
        reject_unknown_object_fields(
            settings,
            &["window", "launchHooks", "environmentVariables"],
            "settings",
        )?;
        if let Some(window) = settings.get("window") {
            reject_unknown_object_fields(
                window,
                &[
                    "fullscreen",
                    "resolution",
                    "width",
                    "height",
                    "launcherVisibility",
                    "discordRichPresence",
                ],
                "window settings",
            )?;
        }
        if let Some(hooks) = settings.get("launchHooks") {
            reject_unknown_object_fields(
                hooks,
                &["enabled", "preLaunch", "wrapper", "postExit"],
                "launch hooks",
            )?;
        }
        if let Some(variables) = settings.get("environmentVariables") {
            let variables = variables
                .as_array()
                .ok_or_else(|| "Archive environment variables are invalid.".to_string())?;
            for variable in variables {
                reject_unknown_object_fields(variable, &["key", "value"], "environment variable")?;
            }
        }
    }
    if let Some(content) = value.get("installedContent") {
        let content = content
            .as_array()
            .ok_or_else(|| "Archive installed content metadata is invalid.".to_string())?;
        for item in content {
            reject_unknown_object_fields(
                item,
                &[
                    "id",
                    "contentType",
                    "provider",
                    "projectId",
                    "name",
                    "version",
                    "versionName",
                    "versionId",
                    "minecraftVersion",
                    "loader",
                    "author",
                    "iconUrl",
                    "iconData",
                    "fileName",
                    "installedFiles",
                    "worldName",
                    "installedAt",
                    "enabled",
                    "updateAvailable",
                ],
                "installed content",
            )?;
        }
    }
    Ok(())
}

#[derive(Debug)]
struct ValidatedEntry {
    index: usize,
    relative: String,
    size: u64,
    is_directory: bool,
}

fn validate_archive_name(name: &str) -> Result<(), String> {
    if name.is_empty() || name.contains('\\') || name.contains(':') || name.starts_with('/') {
        return Err("Archive contains an unsafe file path.".to_string());
    }
    let mut components = name.split('/');
    if components.next() != Some("fable-instance") {
        return Err("Archive contains an unsupported root path.".to_string());
    }
    for component in components {
        if component.is_empty() || component == "." || component == ".." {
            return Err("Archive contains an unsafe file path.".to_string());
        }
    }
    Ok(())
}

fn validate_import_metadata(instance: &Instance) -> Result<(), String> {
    validate_name(&instance.name)?;
    if instance.minecraft_version.is_empty()
        || instance.minecraft_version.len() > 64
        || instance
            .icon
            .as_ref()
            .is_some_and(|icon| icon.len() > 2 * 1024 * 1024)
        || instance.memory_min < 512
        || instance.memory_max < instance.memory_min
        || instance.jvm_args.len() > 256
        || instance
            .jvm_args
            .iter()
            .any(|argument| argument.len() > 8192 || argument.contains(['\0', '\n', '\r']))
    {
        return Err("Instance metadata contains invalid settings.".to_string());
    }
    super::model::validate_settings(&instance.settings)?;
    Ok(())
}

pub fn inspect_archive(path: &Path) -> Result<ImportPreview, String> {
    let file = File::open(path).map_err(|_| "Unable to open the selected archive.".to_string())?;
    let source_bytes = file
        .metadata()
        .map_err(|_| "Unable to inspect the selected archive.".to_string())?
        .len();
    let mut archive = ZipArchive::new(file)
        .map_err(|_| "The selected file is not a valid Fable instance archive.".to_string())?;
    let (instance, entries, pack_version) = read_archive_metadata(&mut archive)?;
    Ok(ImportPreview {
        name: instance.name,
        pack_version,
        minecraft_version: instance.minecraft_version,
        loader: instance.loader.display_name().to_string(),
        files: entries.iter().filter(|entry| !entry.is_directory).count(),
        total_bytes: entries.iter().map(|entry| entry.size).sum(),
        source_bytes,
        icon: instance.icon,
    })
}

pub fn import_archive(app: &AppHandle, path: &Path, name: &str) -> Result<Instance, String> {
    validate_name(name)?;
    let file = File::open(path).map_err(|_| "Unable to open the selected archive.".to_string())?;
    let mut archive = ZipArchive::new(file)
        .map_err(|_| "The selected file is not a valid Fable instance archive.".to_string())?;
    let (mut instance, entries, _) = read_archive_metadata(&mut archive)?;
    let root = storage::instances_directory(app)?;
    fs::create_dir_all(&root).map_err(|error| error.to_string())?;
    let id = Uuid::new_v4().to_string();
    let staging = root.join(format!(".{id}.importing"));
    let destination = storage::instance_directory(&root, &id)?;
    let staging_game = staging.join(".minecraft");
    let destination_game = destination.join(".minecraft");
    fs::create_dir(&staging).map_err(|error| error.to_string())?;
    fs::create_dir(&staging_game).map_err(|error| error.to_string())?;
    let total = entries.iter().map(|entry| entry.size).sum::<u64>();
    let result = (|| {
        let mut completed = 0u64;
        for item in entries {
            let relative_path = Path::new(&item.relative);
            if relative_path.is_absolute()
                || relative_path
                    .components()
                    .any(|part| !matches!(part, Component::Normal(_)))
            {
                return Err("Archive contains an unsafe game file path.".to_string());
            }
            let target = staging_game.join(relative_path);
            if !target.starts_with(&staging_game) {
                return Err("Archive path escapes the import directory.".to_string());
            }
            if item.is_directory {
                fs::create_dir_all(&target).map_err(|error| error.to_string())?;
                continue;
            }
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).map_err(|error| error.to_string())?;
            }
            let source = archive
                .by_index(item.index)
                .map_err(|_| "Archive entry is invalid.".to_string())?;
            let mut output = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&target)
                .map_err(|_| "Archive contains conflicting file paths.".to_string())?;
            let copied = std::io::copy(&mut source.take(item.size.saturating_add(1)), &mut output)
                .map_err(|error| error.to_string())?;
            if copied != item.size {
                return Err("Archive file size does not match its directory metadata.".to_string());
            }
            completed += copied;
            let _ = app.emit(
                "instance-archive-progress",
                ArchiveProgress {
                    instance_id: id.clone(),
                    operation: "import".to_string(),
                    completed,
                    total,
                    current_file: item.relative,
                },
            );
        }
        instance.id = id.clone();
        instance.name = name.trim().to_string();
        instance.managed_instance = None;
        instance.version_policy = crate::instances::MinecraftVersionPolicy::Pinned;
        instance.version_resolved = true;
        instance.version_update_error = None;
        instance.java_path = None;
        instance.java_version = None;
        instance.game_directory = destination_game.to_string_lossy().into_owned();
        instance.created_at = now_epoch()?;
        instance.last_played = None;
        instance.status = InstanceStatus::NotInstalled;
        storage::save_instance(&staging, &instance)?;
        fs::rename(&staging, &destination).map_err(|error| error.to_string())?;
        Ok(instance)
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(&staging);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::{
        collect_export_entries, export_icon_data, inspect_archive, reject_unsupported_metadata,
        selected_export_files, validate_archive_name, validate_pack_version, write_archive,
    };
    use crate::instances::{Instance, InstanceSettings, InstanceStatus};
    use std::fs::{self, File};
    use std::io::{Read, Write};
    use std::path::{Path, PathBuf};
    use zip::write::SimpleFileOptions;
    use zip::{CompressionMethod, ZipArchive, ZipWriter};

    fn sample_instance() -> Instance {
        Instance {
            id: uuid::Uuid::new_v4().to_string(),
            name: "Archive Test".to_string(),
            minecraft_version: "1.21.8".to_string(),
            version_policy: crate::instances::MinecraftVersionPolicy::Pinned,
            managed_instance: None,
            version_resolved: true,
            version_update_error_code: None,
            managed_target_version: None,
            managed_target_used_snapshot_fallback: false,
            verified_minecraft_version: None,
            snapshot_worlds_backed_up_for: None,
            version_update_error: None,
            loader: super::super::model::MinecraftLoader::Fabric,
            loader_version: Some("0.16.14".to_string()),
            java_path: None,
            java_version: None,
            memory_min: 2048,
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
    fn rejects_traversal_and_nonstandard_archive_paths() {
        for path in [
            "fable-instance/game/../outside",
            "fable-instance/game/C:/outside",
            "fable-instance\\game\\file",
            "/fable-instance/game/file",
        ] {
            assert!(validate_archive_name(path).is_err(), "accepted {path:?}");
        }
    }

    #[test]
    fn builds_export_entries_and_only_includes_selected_files() {
        let root = std::env::temp_dir().join(format!("fable-export-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("config/nested")).unwrap();
        fs::write(root.join("config/nested/options.json"), b"selected").unwrap();
        fs::write(root.join("accounts.json"), b"private").unwrap();
        fs::create_dir_all(root.join("logs")).unwrap();
        fs::write(root.join("logs/latest.log"), b"private log").unwrap();
        fs::create_dir(root.join("empty-folder")).unwrap();
        let canonical_root = fs::canonicalize(&root).unwrap();
        let mut count = 0;
        let entries = collect_export_entries(&canonical_root, Path::new(""), &mut count).unwrap();
        assert!(entries
            .iter()
            .any(|entry| entry.path == "config/nested/options.json"));
        assert!(!entries.iter().any(|entry| entry.path == "accounts.json"));
        assert!(!entries.iter().any(|entry| entry.path.starts_with("logs/")));
        let files =
            selected_export_files(&canonical_root, &["config/nested/options.json".to_string()])
                .unwrap();
        assert_eq!(files.files.len(), 1);
        assert_eq!(files.files[0].1, 8);
        let empty_folder =
            selected_export_files(&canonical_root, &["empty-folder".to_string()]).unwrap();
        assert!(empty_folder.files.is_empty());
        assert_eq!(
            empty_folder.empty_directories,
            vec![PathBuf::from("empty-folder")]
        );
        assert!(selected_export_files(&canonical_root, &["../accounts.json".to_string()]).is_err());
        assert!(selected_export_files(&canonical_root, &["accounts.json".to_string()]).is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn validates_pack_versions_and_icon_signatures() {
        assert!(validate_pack_version("1.2.3-beta.1").is_ok());
        assert!(validate_pack_version("v1.2").is_err());
        let icon_path = std::env::temp_dir().join(format!("fable-icon-{}", uuid::Uuid::new_v4()));
        fs::write(&icon_path, b"not an image").unwrap();
        assert!(export_icon_data(&icon_path).is_err());
        fs::remove_file(icon_path).unwrap();
    }

    #[test]
    fn reports_unsupported_instance_metadata_instead_of_silently_dropping_it() {
        let metadata = serde_json::json!({
            "id": uuid::Uuid::new_v4().to_string(),
            "name": "Old Archive",
            "settings": { "controls": [] }
        });
        assert!(reject_unsupported_metadata(&metadata)
            .unwrap_err()
            .contains("unsupported settings metadata: controls"));
    }

    #[test]
    fn inspects_a_valid_fable_archive_and_rejects_unsupported_entries() {
        let archive_path = std::env::temp_dir().join(format!("{}.fablepack", uuid::Uuid::new_v4()));
        let game_root = std::env::temp_dir().join(format!("fable-game-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&game_root).unwrap();
        fs::write(game_root.join("options.txt"), b"music:0.5").unwrap();
        fs::write(game_root.join("not-selected.txt"), b"excluded").unwrap();
        fs::create_dir(game_root.join("empty-export")).unwrap();
        let canonical_game_root = fs::canonicalize(&game_root).unwrap();
        let mut instance = sample_instance();
        instance.managed_target_version = Some("1.22".to_string());
        instance.managed_target_used_snapshot_fallback = true;
        instance.verified_minecraft_version = Some("1.21.8".to_string());
        instance.snapshot_worlds_backed_up_for = Some("1.21.8".to_string());
        instance.version_update_error_code =
            Some(crate::instances::ManagedVersionWarning::AutomaticUpdateFailed);
        let selection = selected_export_files(
            &canonical_game_root,
            &["options.txt".to_string(), "empty-export".to_string()],
        )
        .unwrap();
        let files = selection.files;
        let total = files.iter().map(|(_, size)| *size).sum();
        write_archive(
            File::create(&archive_path).unwrap(),
            &instance,
            &canonical_game_root,
            &files,
            &selection.empty_directories,
            None,
            total,
            Some("2.3.4"),
        )
        .unwrap();
        let preview = inspect_archive(&archive_path).unwrap();
        assert_eq!(preview.name, "Archive Test");
        assert_eq!(preview.pack_version.as_deref(), Some("2.3.4"));
        assert_eq!(preview.loader, "Fabric");
        assert_eq!(preview.files, 1);
        assert_eq!(preview.total_bytes, 9);
        let mut exported = ZipArchive::new(File::open(&archive_path).unwrap()).unwrap();
        {
            let mut metadata_entry = exported.by_name("fable-instance/metadata.json").unwrap();
            let mut metadata_bytes = Vec::new();
            metadata_entry.read_to_end(&mut metadata_bytes).unwrap();
            let metadata: serde_json::Value = serde_json::from_slice(&metadata_bytes).unwrap();
            for field in [
                "versionUpdateErrorCode",
                "managedTargetVersion",
                "managedTargetUsedSnapshotFallback",
                "verifiedMinecraftVersion",
                "snapshotWorldsBackedUpFor",
            ] {
                assert!(metadata.get(field).is_none(), "unexpected exported {field}");
            }
        }
        assert!(exported.by_name("fable-instance/game/options.txt").is_ok());
        assert!(exported
            .by_name("fable-instance/game/not-selected.txt")
            .is_err());
        assert!(exported
            .by_name("fable-instance/game/empty-export/")
            .is_ok());
        fs::remove_file(&archive_path).unwrap();
        fs::remove_dir_all(game_root).unwrap();

        let invalid_path = std::env::temp_dir().join(format!("{}.fablepack", uuid::Uuid::new_v4()));
        let file = File::create(&invalid_path).unwrap();
        let mut writer = ZipWriter::new(file);
        let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        writer.start_file("unrecognized/payload", options).unwrap();
        writer.write_all(b"unsupported").unwrap();
        writer.finish().unwrap();
        assert!(inspect_archive(&invalid_path).is_err());
        fs::remove_file(invalid_path).unwrap();
    }
}
