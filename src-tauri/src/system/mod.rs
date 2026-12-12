// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::{fs, io};
use sysinfo::Disks;
use sysinfo::System;
use tauri::Manager;

mod process;

pub(crate) use process::{configure_background_command, run_command_with_timeout};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemMemory {
    pub total_bytes: u64,
    pub recommended_max_mb: u32,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskSpace {
    pub total_bytes: u64,
    pub used_bytes: u64,
    pub available_bytes: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplicationInfo {
    pub os_version: String,
    pub architecture: String,
}

pub fn atomic_replace(source: &Path, destination: &Path) -> io::Result<()> {
    #[cfg(windows)]
    if destination.exists() {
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
        return if replaced == 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(())
        };
    }

    fs::rename(source, destination)
}

#[tauri::command]
pub fn get_system_memory() -> SystemMemory {
    let mut system = System::new();
    system.refresh_memory();
    let total_bytes = system.total_memory();
    let total_mb = total_bytes / (1024 * 1024);
    let recommended_max_mb = total_mb.saturating_sub(4096).min(8192).max(1024) as u32;
    SystemMemory {
        total_bytes,
        recommended_max_mb,
    }
}

#[tauri::command]
pub fn get_application_info() -> ApplicationInfo {
    let os_version = System::long_os_version()
        .or_else(System::os_version)
        .or_else(System::name)
        .unwrap_or_else(|| std::env::consts::OS.to_string());
    ApplicationInfo {
        os_version,
        architecture: application_architecture(std::env::consts::OS, std::env::consts::ARCH),
    }
}

fn application_architecture(os: &str, arch: &str) -> String {
    let label = match arch {
        "x86_64" => "x64",
        "x86" => "x86",
        "aarch64" => "arm64",
        other => other,
    };
    let target_arch = match arch {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    };
    format!("{label} ({os}-{target_arch})")
}

#[tauri::command]
pub fn get_disk_space(app: tauri::AppHandle, path: Option<String>) -> Result<DiskSpace, String> {
    let target = match path {
        Some(path) => PathBuf::from(path),
        None => app
            .path()
            .app_local_data_dir()
            .map_err(|error| error.to_string())?,
    };
    disk_space_for_path(&target)
}

pub fn disk_space_for_path(path: &Path) -> Result<DiskSpace, String> {
    let target = resolve_existing_directory(path).map_err(|error| {
        eprintln!(
            "Could not resolve disk-space target {}: {error}",
            path.display()
        );
        format!("Unable to determine available disk space: {error}")
    })?;
    query_disk_space(&target).map_err(|error| {
        eprintln!(
            "Could not query disk space for {}: {error}",
            target.display()
        );
        format!("Unable to determine available disk space: {error}")
    })
}

fn resolve_existing_directory(path: &Path) -> io::Result<PathBuf> {
    let absolute_path = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()?.join(path)
    };
    let mut current = absolute_path.as_path();
    loop {
        if current.is_dir() {
            return Ok(current.to_path_buf());
        }
        current = current.parent().ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::NotFound,
                format!("no existing parent directory for {}", path.display()),
            )
        })?;
    }
}

pub fn disk_mount_point_for_path(path: &Path) -> Result<PathBuf, String> {
    let target = resolve_existing_directory(path).map_err(|error| error.to_string())?;
    let comparable_target = normalized_disk_path(&target);
    let disks = Disks::new_with_refreshed_list();
    disks
        .iter()
        .filter(|disk| comparable_target.starts_with(normalized_disk_path(disk.mount_point())))
        .max_by_key(|disk| disk.mount_point().components().count())
        .map(|disk| disk.mount_point().to_path_buf())
        .ok_or_else(|| format!("No mounted filesystem matched {}", target.display()))
}

#[cfg(windows)]
fn normalized_disk_path(path: &Path) -> PathBuf {
    let path = path.to_string_lossy();
    let path_ref: &str = &path;
    if let Some(path) = path_ref.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{path}"))
    } else if let Some(path) = path_ref.strip_prefix(r"\\?\") {
        if path.as_bytes().get(1) == Some(&b':')
            && path
                .as_bytes()
                .first()
                .map(|drive| drive.is_ascii_alphabetic())
                .unwrap_or(false)
        {
            PathBuf::from(path)
        } else {
            PathBuf::from(path_ref)
        }
    } else {
        PathBuf::from(path_ref)
    }
}

#[cfg(not(windows))]
fn normalized_disk_path(path: &Path) -> PathBuf {
    path.to_path_buf()
}

#[cfg(windows)]
fn query_disk_space(path: &Path) -> io::Result<DiskSpace> {
    use std::os::windows::ffi::OsStrExt;

    let wide_path = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect::<Vec<_>>();
    let mut available_bytes = 0u64;
    let mut total_bytes = 0u64;
    let mut total_free_bytes = 0u64;
    let succeeded = unsafe {
        windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW(
            wide_path.as_ptr(),
            &mut available_bytes,
            &mut total_bytes,
            &mut total_free_bytes,
        )
    };
    if succeeded == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(DiskSpace {
        total_bytes,
        used_bytes: total_bytes.saturating_sub(total_free_bytes),
        available_bytes,
    })
}

#[cfg(not(windows))]
fn query_disk_space(path: &Path) -> io::Result<DiskSpace> {
    let disks = Disks::new_with_refreshed_list();
    let disk = disks
        .iter()
        .filter(|disk| path.starts_with(disk.mount_point()))
        .max_by_key(|disk| disk.mount_point().components().count())
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::NotFound,
                format!("no mounted filesystem matched {}", path.display()),
            )
        })?;
    Ok(DiskSpace {
        total_bytes: disk.total_space(),
        used_bytes: disk.total_space().saturating_sub(disk.available_space()),
        available_bytes: disk.available_space(),
    })
}

#[cfg(test)]
mod tests {
    use super::{
        application_architecture, atomic_replace, disk_mount_point_for_path, disk_space_for_path,
        resolve_existing_directory,
    };
    use std::fs;

    #[test]
    fn atomic_replace_overwrites_existing_files() {
        let directory = std::env::temp_dir().join(format!("fable-atomic-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        let source = directory.join("new.tmp");
        let destination = directory.join("settings.json");
        fs::write(&source, "new value").unwrap();
        fs::write(&destination, "old value").unwrap();

        atomic_replace(&source, &destination).unwrap();

        assert_eq!(fs::read_to_string(&destination).unwrap(), "new value");
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn application_architecture_uses_runtime_target_constants() {
        assert_eq!(
            application_architecture("windows", "x86_64"),
            "x64 (windows-x64)"
        );
        assert_eq!(
            application_architecture("windows", "aarch64"),
            "arm64 (windows-arm64)"
        );
        assert_eq!(application_architecture("linux", "x86"), "x86 (linux-x86)");
    }

    #[test]
    fn application_info_reports_detected_os_version_and_architecture() {
        let info = super::get_application_info();
        assert!(!info.os_version.trim().is_empty());
        assert!(info.architecture.contains(&application_architecture(
            std::env::consts::OS,
            std::env::consts::ARCH
        )));
    }

    #[test]
    fn disk_space_uses_existing_target_directory() {
        let directory = std::env::temp_dir().join(format!("fable-disk-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();

        let space = disk_space_for_path(&directory).unwrap();

        assert!(space.available_bytes > 0);
        assert!(space.total_bytes >= space.available_bytes);
        let mount_point = disk_mount_point_for_path(&directory).unwrap();
        assert!(directory.starts_with(mount_point));
        fs::remove_dir_all(directory).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn disk_mount_point_matches_extended_length_paths() {
        let directory =
            std::path::PathBuf::from(format!(r"\\?\{}", std::env::temp_dir().display()));

        assert!(directory.is_dir());
        assert!(disk_mount_point_for_path(&directory).is_ok());
    }

    #[test]
    fn missing_disk_target_resolves_to_existing_parent() {
        let directory =
            std::env::temp_dir().join(format!("fable-disk-parent-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        let missing = directory.join("not-created").join("game");

        assert_eq!(resolve_existing_directory(&missing).unwrap(), directory);
        let space = disk_space_for_path(&missing).unwrap();
        assert!(space.available_bytes > 0);
        assert!(space.total_bytes >= space.available_bytes);

        fs::remove_dir_all(directory).unwrap();
    }
}
