// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use super::model::ManagedInstanceKind;
use super::{storage, InstanceStatus};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Component, Path, PathBuf};
use tauri::{AppHandle, Manager};
use uuid::Uuid;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

const MAX_WORLD_FILES: usize = 100_000;
const MAX_WORLD_BYTES: u64 = 20 * 1024 * 1024 * 1024;

fn canonical_roots(
    app: &AppHandle,
    instance_id: &str,
    create_saves: bool,
) -> Result<(PathBuf, PathBuf), String> {
    let instance = storage::get_instance(app, instance_id)?;
    if instance.status == InstanceStatus::Installing
        || crate::downloads::is_install_active(instance_id)
    {
        return Err(
            "Wait for instance installation or downloads to finish before managing worlds."
                .to_string(),
        );
    }
    if crate::minecraft::get_running_instances()
        .iter()
        .any(|running| running.instance_id == instance_id)
    {
        return Err("Stop Minecraft before managing worlds in this instance.".to_string());
    }
    let root = PathBuf::from(instance.game_directory)
        .canonicalize()
        .map_err(|_| "The instance game directory is unavailable.".to_string())?;
    if !root.is_dir() {
        return Err("The instance game directory is unavailable.".to_string());
    }
    let saves = root.join("saves");
    match fs::symlink_metadata(&saves) {
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_dir() => {
            return Err("The instance saves directory is not a safe directory.".to_string());
        }
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound && create_saves => {
            fs::create_dir(&saves)
                .map_err(|_| "Unable to create the instance saves directory.".to_string())?;
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return Err("The instance saves directory is unavailable.".to_string());
        }
        Err(_) => return Err("Unable to access the instance saves directory.".to_string()),
    }
    let saves = saves
        .canonicalize()
        .map_err(|_| "Unable to verify the instance saves directory.".to_string())?;
    if !saves.starts_with(&root) {
        return Err("The instance saves directory is outside this instance.".to_string());
    }
    Ok((root, saves))
}

fn validate_world_name(name: &str) -> Result<(), String> {
    let path = Path::new(name);
    if name.is_empty()
        || name.chars().any(char::is_control)
        || name.contains(['/', '\\', ':'])
        || path.components().count() != 1
        || !matches!(path.components().next(), Some(Component::Normal(_)))
    {
        return Err("The selected world has an invalid folder name.".to_string());
    }
    Ok(())
}

fn world_path(saves: &Path, name: &str) -> Result<PathBuf, String> {
    validate_world_name(name)?;
    let path = saves.join(name);
    let metadata = fs::symlink_metadata(&path)
        .map_err(|_| "The selected world no longer exists.".to_string())?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err("The selected world is not a safe folder.".to_string());
    }
    let canonical = path
        .canonicalize()
        .map_err(|_| "Unable to access the selected world.".to_string())?;
    if !canonical.starts_with(saves) {
        return Err("The selected world is outside this instance.".to_string());
    }
    Ok(canonical)
}

fn validate_relative_entry(name: &str) -> Result<PathBuf, String> {
    let path = Path::new(name);
    if path.is_absolute()
        || path
            .components()
            .any(|component| !matches!(component, Component::Normal(_) | Component::CurDir))
    {
        return Err("The world archive contains an unsafe path.".to_string());
    }
    Ok(path.to_path_buf())
}

fn copy_directory(source: &Path, destination: &Path) -> Result<(usize, u64), String> {
    let mut pending = vec![(source.to_path_buf(), destination.to_path_buf())];
    let mut files = 0usize;
    let mut total = 0u64;
    while let Some((from, to)) = pending.pop() {
        fs::create_dir_all(&to).map_err(|_| "Unable to prepare the imported world.".to_string())?;
        for entry in
            fs::read_dir(&from).map_err(|_| "Unable to read the selected world.".to_string())?
        {
            let entry =
                entry.map_err(|_| "Unable to read an entry in the selected world.".to_string())?;
            let source_path = entry.path();
            let metadata = fs::symlink_metadata(&source_path)
                .map_err(|_| "Unable to inspect an entry in the selected world.".to_string())?;
            if metadata.file_type().is_symlink() {
                return Err(
                    "World folders containing symbolic links cannot be imported.".to_string(),
                );
            }
            let target = to.join(entry.file_name());
            if metadata.is_dir() {
                pending.push((source_path, target));
            } else if metadata.is_file() {
                files += 1;
                total = total.saturating_add(metadata.len());
                if files > MAX_WORLD_FILES || total > MAX_WORLD_BYTES {
                    return Err("The selected world exceeds the import size limits.".to_string());
                }
                fs::copy(source_path, target)
                    .map_err(|_| "Unable to copy a file from the selected world.".to_string())?;
            }
        }
    }
    Ok((files, total))
}

pub(crate) fn backup_snapshot_worlds_before_launch(
    app: &AppHandle,
    instance_id: &str,
    version: &str,
) -> Result<(), String> {
    let instance = storage::get_instance(app, instance_id)?;
    if instance.managed_instance != Some(ManagedInstanceKind::LatestSnapshot)
        || instance.minecraft_version != version
    {
        return Ok(());
    }
    if instance.status != InstanceStatus::Ready {
        return Err(
            "The snapshot installation is not verified, so its worlds cannot be opened safely."
                .to_string(),
        );
    }
    if instance.verified_minecraft_version.as_deref() != Some(version) {
        crate::minecraft::verify_managed_installation_sync(&instance)?;
        super::mark_instance_install_verified(app, instance_id)?;
    }
    if instance.snapshot_worlds_backed_up_for.as_deref() == Some(version) {
        return Ok(());
    }
    if crate::minecraft::get_running_instances()
        .iter()
        .any(|running| running.instance_id == instance_id)
    {
        return Err("Stop Minecraft before backing up snapshot worlds.".to_string());
    }

    crate::minecraft::safe_version_identifier(version)?;
    let game_root = PathBuf::from(&instance.game_directory)
        .canonicalize()
        .map_err(|_| "The snapshot game directory is unavailable.".to_string())?;
    let saves = game_root.join("saves");
    match fs::symlink_metadata(&saves) {
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_dir() => {
            return Err("The snapshot saves directory is not a safe directory.".to_string());
        }
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return super::mark_snapshot_worlds_backed_up(app, instance_id, version);
        }
        Err(_) => return Err("Unable to access the snapshot saves directory.".to_string()),
    }
    let saves = saves
        .canonicalize()
        .map_err(|_| "Unable to verify the snapshot saves directory.".to_string())?;
    if !saves.starts_with(&game_root) {
        return Err("The snapshot saves directory is outside this instance.".to_string());
    }

    let data_directory = app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?;
    let backup_root = snapshot_world_backup_directory(&data_directory, instance_id);
    fs::create_dir_all(&backup_root)
        .map_err(|_| "Unable to create a safe snapshot world backup location.".to_string())?;
    let backup_name = format!("{version}-{}", Uuid::new_v4());
    let temporary = backup_root.join(format!(".{backup_name}.tmp"));
    let destination = backup_root.join(&backup_name);
    fs::create_dir(&temporary)
        .map_err(|_| "Unable to prepare a snapshot world backup.".to_string())?;
    let result = copy_snapshot_worlds(&saves, &temporary);
    let has_worlds = match result {
        Ok(has_worlds) => has_worlds,
        Err(error) => {
            let _ = fs::remove_dir_all(&temporary);
            return Err(error);
        }
    };
    if !has_worlds {
        fs::remove_dir(&temporary)
            .map_err(|_| "Unable to clean up an empty snapshot world backup.".to_string())?;
        return super::mark_snapshot_worlds_backed_up(app, instance_id, version);
    }
    let result = if destination.exists() {
        Err("A snapshot world backup already exists at its destination.".to_string())
    } else {
        fs::rename(&temporary, &destination)
            .map_err(|_| "Unable to safely finalize the snapshot world backup.".to_string())
    };
    if let Err(error) = result {
        let _ = fs::remove_dir_all(&temporary);
        return Err(error);
    }
    super::mark_snapshot_worlds_backed_up(app, instance_id, version)
}

fn snapshot_world_backup_directory(data_directory: &Path, instance_id: &str) -> PathBuf {
    data_directory.join("world-backups").join(instance_id)
}

#[tauri::command]
pub fn get_snapshot_world_backup_directory(
    app: AppHandle,
    instance_id: String,
) -> Result<String, String> {
    let instance = storage::get_instance(&app, &instance_id)?;
    if instance.managed_instance != Some(ManagedInstanceKind::LatestSnapshot) {
        return Err(
            "World backup locations are only available for the managed snapshot instance."
                .to_string(),
        );
    }
    let directory = app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?;
    Ok(snapshot_world_backup_directory(&directory, &instance_id)
        .to_string_lossy()
        .into_owned())
}

fn copy_snapshot_worlds(saves: &Path, destination: &Path) -> Result<bool, String> {
    let saves = saves
        .canonicalize()
        .map_err(|_| "Unable to verify the snapshot saves directory.".to_string())?;
    let mut worlds = Vec::new();
    let mut total_files = 0usize;
    let mut total_bytes = 0u64;
    for entry in fs::read_dir(&saves)
        .map_err(|_| "Unable to read snapshot worlds before backing them up.".to_string())?
    {
        let entry = entry
            .map_err(|_| "Unable to inspect a snapshot world before backing it up.".to_string())?;
        let source = entry.path();
        let metadata = fs::symlink_metadata(&source)
            .map_err(|_| "Unable to inspect a snapshot world before backing it up.".to_string())?;
        if metadata.file_type().is_symlink() {
            return Err(
                "Snapshot worlds containing symbolic links cannot be backed up safely.".to_string(),
            );
        }
        if !metadata.is_dir() {
            continue;
        }
        let name = entry
            .file_name()
            .into_string()
            .map_err(|_| "A snapshot world has an unsupported folder name.".to_string())?;
        validate_world_name(&name)?;
        let source = source
            .canonicalize()
            .map_err(|_| "Unable to access a snapshot world before backing it up.".to_string())?;
        if !source.starts_with(&saves) {
            return Err("A snapshot world is outside this instance.".to_string());
        }
        let files = world_files(&source)?;
        let world_bytes = files.iter().map(|(_, size)| *size).sum::<u64>();
        total_files = total_files.saturating_add(files.len());
        total_bytes = total_bytes.saturating_add(world_bytes);
        if total_files > MAX_WORLD_FILES || total_bytes > MAX_WORLD_BYTES {
            return Err("Snapshot worlds exceed the safe backup size limits.".to_string());
        }
        worlds.push((name, source, files.len(), world_bytes));
    }
    if worlds.is_empty() {
        return Ok(false);
    }

    let backup_saves = destination.join("saves");
    fs::create_dir(&backup_saves)
        .map_err(|_| "Unable to prepare a snapshot world backup.".to_string())?;
    for (name, source, expected_files, expected_bytes) in worlds {
        let world_destination = backup_saves.join(name);
        let (copied_files, copied_bytes) = copy_directory(&source, &world_destination)?;
        let verified_files = world_files(&world_destination)?;
        let verified_bytes = verified_files.iter().map(|(_, size)| *size).sum::<u64>();
        if copied_files != expected_files
            || copied_bytes != expected_bytes
            || verified_files.len() != expected_files
            || verified_bytes != expected_bytes
        {
            return Err("A snapshot world backup could not be verified.".to_string());
        }
    }
    Ok(true)
}

fn world_files(root: &Path) -> Result<Vec<(PathBuf, u64)>, String> {
    let mut files = Vec::new();
    let mut pending = vec![root.to_path_buf()];
    let mut total = 0u64;
    while let Some(directory) = pending.pop() {
        for entry in
            fs::read_dir(&directory).map_err(|_| "Unable to read world files.".to_string())?
        {
            let entry = entry.map_err(|_| "Unable to read a world file entry.".to_string())?;
            let path = entry.path();
            let metadata = fs::symlink_metadata(&path)
                .map_err(|_| "Unable to inspect a world file entry.".to_string())?;
            if metadata.file_type().is_symlink() {
                return Err(
                    "World folders containing symbolic links cannot be exported.".to_string(),
                );
            }
            if metadata.is_dir() {
                pending.push(path);
            } else if metadata.is_file() {
                let relative = path
                    .strip_prefix(root)
                    .map_err(|_| "World file is outside its folder.".to_string())?
                    .to_path_buf();
                total = total.saturating_add(metadata.len());
                files.push((relative, metadata.len()));
                if files.len() > MAX_WORLD_FILES || total > MAX_WORLD_BYTES {
                    return Err("The world exceeds the export size limits.".to_string());
                }
            }
        }
    }
    if !files.iter().any(|(path, _)| path == Path::new("level.dat")) {
        return Err(
            "The selected folder is not a Minecraft world (level.dat is missing).".to_string(),
        );
    }
    files.sort_by(|left, right| left.0.cmp(&right.0));
    Ok(files)
}

#[tauri::command]
pub fn delete_instance_world(
    app: AppHandle,
    instance_id: String,
    world_name: String,
) -> Result<(), String> {
    let (_, saves) = canonical_roots(&app, &instance_id, false)?;
    let target = world_path(&saves, &world_name)?;
    let quarantine = saves.join(format!(".fable-world-delete-{}", Uuid::new_v4()));
    fs::rename(&target, &quarantine)
        .map_err(|_| "Unable to safely remove the selected world.".to_string())?;
    fs::remove_dir_all(quarantine).map_err(|_| {
        "The world was moved into a temporary safe location, but could not be fully removed."
            .to_string()
    })
}

#[tauri::command]
pub fn export_instance_world(
    app: AppHandle,
    instance_id: String,
    world_name: String,
    destination: String,
) -> Result<(), String> {
    let (_, saves) = canonical_roots(&app, &instance_id, false)?;
    let root = world_path(&saves, &world_name)?;
    let files = world_files(&root)?;
    let destination = PathBuf::from(destination);
    let parent = destination
        .parent()
        .ok_or_else(|| "Choose a valid location for the world archive.".to_string())?;
    let temporary = parent.join(format!(".fable-world-export-{}.tmp", Uuid::new_v4()));
    let output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)
        .map_err(|_| "Unable to create the world archive at the selected location.".to_string())?;
    let result = (|| -> Result<(), String> {
        let mut archive = ZipWriter::new(output);
        let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        for (relative, _) in files {
            let archive_name = relative
                .components()
                .map(|component| match component {
                    Component::Normal(part) => part.to_string_lossy().into_owned(),
                    _ => String::new(),
                })
                .collect::<Vec<_>>()
                .join("/");
            archive
                .start_file(archive_name, options)
                .map_err(|_| "Unable to write the world archive.".to_string())?;
            let mut input = File::open(root.join(&relative))
                .map_err(|_| "Unable to read a file from the selected world.".to_string())?;
            io::copy(&mut input, &mut archive)
                .map_err(|_| "Unable to write a file to the world archive.".to_string())?;
        }
        archive
            .finish()
            .map_err(|_| "Unable to finish the world archive.".to_string())?;
        Ok(())
    })();
    if result.is_ok() {
        if fs::rename(&temporary, &destination).is_err() {
            let _ = fs::remove_file(&temporary);
            return Err("Unable to save the world archive at the selected location.".to_string());
        }
    } else {
        let _ = fs::remove_file(&temporary);
    }
    result
}

fn import_directory(source: &Path, stage: &Path) -> Result<(), String> {
    let source = source
        .canonicalize()
        .map_err(|_| "The selected world folder is unavailable.".to_string())?;
    if !source.is_dir() {
        return Err("Choose a world folder to import.".to_string());
    }
    world_files(&source)?;
    copy_directory(&source, stage)?;
    Ok(())
}

fn import_archive(source: &Path, stage: &Path) -> Result<(), String> {
    let file =
        File::open(source).map_err(|_| "Unable to open the selected world archive.".to_string())?;
    let mut archive = ZipArchive::new(file)
        .map_err(|_| "The selected file is not a valid ZIP archive.".to_string())?;
    if archive.len() > MAX_WORLD_FILES {
        return Err("The world archive contains too many entries.".to_string());
    }
    let mut total = 0u64;
    for index in 0..archive.len() {
        let entry = archive
            .by_index(index)
            .map_err(|_| "The world archive is invalid.".to_string())?;
        let raw_name = entry.name().to_string();
        let relative = validate_relative_entry(&raw_name)?;
        if entry
            .unix_mode()
            .is_some_and(|mode| mode & 0o170000 == 0o120000)
        {
            return Err("World archives containing symbolic links cannot be imported.".to_string());
        }
        let target = stage.join(relative);
        if entry.is_dir() {
            fs::create_dir_all(target)
                .map_err(|_| "Unable to extract the world archive.".to_string())?;
        } else {
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent)
                    .map_err(|_| "Unable to prepare the world archive.".to_string())?;
            }
            let mut output = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&target)
                .map_err(|_| "The world archive contains conflicting file paths.".to_string())?;
            let remaining = MAX_WORLD_BYTES.saturating_sub(total);
            let copied = io::copy(&mut entry.take(remaining.saturating_add(1)), &mut output)
                .map_err(|_| "Unable to extract a world archive file.".to_string())?;
            total = total.saturating_add(copied);
            if total > MAX_WORLD_BYTES {
                return Err("The world archive exceeds the import size limit.".to_string());
            }
            output
                .flush()
                .map_err(|_| "Unable to finish extracting the world archive.".to_string())?;
        }
    }
    let root_has_world = stage.join("level.dat").is_file();
    if !root_has_world {
        let mut candidate = None;
        for entry in fs::read_dir(stage)
            .map_err(|_| "Unable to inspect the extracted world archive.".to_string())?
        {
            let entry =
                entry.map_err(|_| "Unable to inspect an extracted world entry.".to_string())?;
            let path = entry.path();
            if path.is_dir() && path.join("level.dat").is_file() {
                if candidate.is_some() {
                    return Err(
                        "The ZIP must contain one Minecraft world folder with level.dat."
                            .to_string(),
                    );
                }
                candidate = Some(path);
            }
        }
        let candidate =
            candidate.ok_or_else(|| "The ZIP does not contain a Minecraft world.".to_string())?;
        if !candidate.is_dir() {
            return Err(
                "The ZIP must contain one Minecraft world folder with level.dat.".to_string(),
            );
        }
        let nested = stage.with_extension("world-root");
        fs::rename(candidate, &nested)
            .map_err(|_| "Unable to prepare the imported world.".to_string())?;
        fs::remove_dir_all(stage)
            .map_err(|_| "Unable to clean up the extracted archive.".to_string())?;
        fs::rename(nested, stage)
            .map_err(|_| "Unable to finish preparing the imported world.".to_string())?;
    }
    world_files(stage)?;
    Ok(())
}

#[tauri::command]
pub fn import_instance_world(
    app: AppHandle,
    instance_id: String,
    source: String,
    archive: bool,
) -> Result<String, String> {
    let (_, saves) = canonical_roots(&app, &instance_id, true)?;
    let source = PathBuf::from(source);
    let suggested = source
        .file_stem()
        .and_then(|stem| stem.to_str())
        .or_else(|| source.file_name().and_then(|name| name.to_str()))
        .unwrap_or("World")
        .to_string();
    let mut world_name = suggested.clone();
    let mut suffix = 2;
    while saves.join(&world_name).exists() {
        world_name = format!("{suggested} ({suffix})");
        suffix += 1;
    }
    validate_world_name(&world_name)?;
    let stage = saves.join(format!(".fable-world-import-{}", Uuid::new_v4()));
    fs::create_dir(&stage).map_err(|_| "Unable to prepare a safe import location.".to_string())?;
    let result = if archive {
        import_archive(&source, &stage)
    } else {
        import_directory(&source, &stage)
    };
    if let Err(error) = result {
        let _ = fs::remove_dir_all(&stage);
        return Err(error);
    }
    let destination = saves.join(&world_name);
    if destination.exists() {
        let _ = fs::remove_dir_all(&stage);
        return Err("A world with that name already exists. Try again.".to_string());
    }
    fs::rename(&stage, &destination).map_err(|_| {
        let _ = fs::remove_dir_all(&stage);
        "Unable to place the imported world in this instance.".to_string()
    })?;
    Ok(world_name)
}

#[cfg(test)]
mod tests {
    use super::copy_snapshot_worlds;
    use std::fs;
    use uuid::Uuid;

    #[test]
    fn snapshot_world_backup_copies_world_data_without_overwriting_existing_backup() {
        let root = std::env::temp_dir().join(format!("fable-world-backup-{}", Uuid::new_v4()));
        let saves = root.join("source");
        let backup = root.join("backup");
        let world = saves.join("World");
        fs::create_dir_all(world.join("region")).unwrap();
        fs::write(world.join("level.dat"), b"level data").unwrap();
        fs::write(world.join("region/r.0.0.mca"), b"region data").unwrap();
        fs::create_dir(&backup).unwrap();

        assert!(copy_snapshot_worlds(&saves, &backup).unwrap());
        assert_eq!(
            fs::read(backup.join("saves/World/level.dat")).unwrap(),
            b"level data"
        );
        assert_eq!(
            fs::read(backup.join("saves/World/region/r.0.0.mca")).unwrap(),
            b"region data"
        );
        assert!(copy_snapshot_worlds(&saves, &backup).is_err());
        assert_eq!(
            fs::read(backup.join("saves/World/level.dat")).unwrap(),
            b"level data"
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn snapshot_world_backup_accepts_empty_saves_without_creating_data() {
        let root = std::env::temp_dir().join(format!("fable-world-backup-{}", Uuid::new_v4()));
        let saves = root.join("source");
        let backup = root.join("backup");
        fs::create_dir_all(&saves).unwrap();
        fs::create_dir(&backup).unwrap();

        assert!(!copy_snapshot_worlds(&saves, &backup).unwrap());
        assert!(!backup.join("saves").exists());
        fs::remove_dir_all(root).unwrap();
    }
}
