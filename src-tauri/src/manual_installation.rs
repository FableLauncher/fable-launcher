// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use std::path::{Path, PathBuf};
use std::time::Duration;

pub const PRODUCT_ID: &str = "com.fablelauncher.app";
pub const MANUAL_INSTALLATION_ID: &str = "com.fablelauncher.app-manual";

pub fn normalize_windows_path(path: &Path) -> Result<PathBuf, String> {
    let value = path
        .to_str()
        .ok_or_else(|| "The installation path is not valid Unicode.".to_string())?;
    normalize_windows_path_text(value).map(PathBuf::from)
}

pub fn normalize_windows_path_text(value: &str) -> Result<String, String> {
    let value = value.replace('/', "\\");
    if value.is_empty() || value.contains('\0') {
        return Err("The installation path is empty or malformed.".to_string());
    }

    let value = if strip_prefix_ignore_ascii_case(&value, r"\\?\UNC\").is_some() {
        let tail = &value[r"\\?\UNC\".len()..];
        format!(r"\\{tail}")
    } else if let Some(tail) = strip_prefix_ignore_ascii_case(&value, r"\\?\") {
        if !is_drive_absolute(tail) {
            return Err("Unsupported extended-length device path for Inno Setup.".to_string());
        }
        tail.to_string()
    } else {
        value
    };

    if value.starts_with(r"\\.\") || value.starts_with(r"\??\") {
        return Err("Unsupported Windows device path for Inno Setup.".to_string());
    }

    if is_drive_absolute(&value) {
        if value.len() == 3 {
            return Ok(value);
        }
        let trimmed = value.trim_end_matches('\\');
        if trimmed.len() == 2 {
            return Ok(format!("{trimmed}\\"));
        }
        validate_windows_components(&trimmed[3..])?;
        return Ok(trimmed.to_string());
    }
    if value.starts_with(r"\\") {
        let unc = &value[2..];
        let unc = unc.trim_end_matches('\\');
        let mut components = unc.split('\\');
        let server = components.next().unwrap_or_default();
        let share = components.next().unwrap_or_default();
        if server.is_empty() || share.is_empty() {
            return Err("The UNC installation path must include a server and share.".to_string());
        }
        validate_windows_components(unc)?;
        return Ok(format!(r"\\{unc}"));
    }
    Err("The installation path must be an absolute drive or UNC path.".to_string())
}

fn strip_prefix_ignore_ascii_case<'a>(value: &'a str, prefix: &str) -> Option<&'a str> {
    value
        .get(..prefix.len())
        .filter(|candidate| candidate.eq_ignore_ascii_case(prefix))
        .map(|_| &value[prefix.len()..])
}

fn is_drive_absolute(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'\\'
}

fn validate_windows_components(value: &str) -> Result<(), String> {
    for component in value.split('\\') {
        if component.is_empty() {
            return Err("The installation path contains an empty component.".to_string());
        }
        if component == "." || component == ".." {
            return Err("The installation path contains an ambiguous component.".to_string());
        }
        if component.chars().any(|character| {
            matches!(
                character,
                '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*'
            )
        }) {
            return Err("The installation path contains an invalid folder character.".to_string());
        }
    }
    Ok(())
}

pub fn secure_windows_directory(path: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        let username = std::env::var("USERNAME").map_err(|_| {
            "Unable to identify the current Windows user for ACL protection.".to_string()
        })?;
        let mut command = std::process::Command::new("icacls.exe");
        command
            .arg(path)
            .arg("/inheritance:r")
            .arg("/grant")
            .arg(format!("{username}:(OI)(CI)M"))
            .arg("/grant")
            .arg("SYSTEM:(OI)(CI)F")
            .arg("/grant")
            .arg("Administrators:(OI)(CI)F")
            .arg("/remove")
            .arg("Users")
            .arg("/remove")
            .arg("Everyone")
            .arg("/q")
            .arg("/c");
        let output = crate::system::run_command_with_timeout(
            &mut command,
            "secure updater directory",
            "manual_installation::secure_windows_directory",
            Duration::from_secs(15),
        )
        .map_err(|error| {
            format!(
                "Unable to launch ACL protection for the update staging directory (Windows error {:?}).",
                error.raw_os_error()
            )
        })?;
        if !output.status.success() {
            return Err(format!(
                "Unable to secure the update staging directory (icacls exit code {:?}).",
                output.status.code()
            ));
        }
    }
    #[cfg(not(windows))]
    let _ = path;
    Ok(())
}

pub fn is_real_directory(path: &Path) -> bool {
    let Ok(metadata) = std::fs::symlink_metadata(path) else {
        return false;
    };
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return false;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        return metadata.file_attributes() & 0x400 == 0;
    }
    #[cfg(not(windows))]
    {
        true
    }
}

pub fn registered_manual_installation_directory() -> Option<PathBuf> {
    registered_installation_directory(
        r"HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\com.fablelauncher.app-manual_is1",
    )
}

pub fn registered_nsis_installation_directory() -> Option<PathBuf> {
    registered_installation_directory(
        r"HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\com.fablelauncher.app_is1",
    )
}

pub fn is_manual_installation(executable: &Path) -> bool {
    let Some(registered) = registered_manual_installation_directory() else {
        return false;
    };
    let Some(parent) = executable.parent() else {
        return false;
    };
    same_path(parent, &registered)
        && !registered_nsis_installation_directory()
            .is_some_and(|nsis| same_path(&registered, &nsis))
}

pub fn same_path(left: &Path, right: &Path) -> bool {
    let left = std::fs::canonicalize(left).unwrap_or_else(|_| left.to_path_buf());
    let right = std::fs::canonicalize(right).unwrap_or_else(|_| right.to_path_buf());
    #[cfg(windows)]
    {
        same_windows_path(&left, &right)
    }
    #[cfg(not(windows))]
    {
        left.to_string_lossy()
            .eq_ignore_ascii_case(&right.to_string_lossy())
    }
}

pub fn same_windows_path(left: &Path, right: &Path) -> bool {
    let Ok(left) = normalize_windows_path(left) else {
        return false;
    };
    let Ok(right) = normalize_windows_path(right) else {
        return false;
    };
    left.to_string_lossy()
        .eq_ignore_ascii_case(&right.to_string_lossy())
}

pub fn process_creation_time(pid: u32) -> Result<u64, String> {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::GetLastError;
        use windows_sys::Win32::Foundation::FILETIME;
        use windows_sys::Win32::System::Threading::{
            GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        };
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if handle.is_null() {
            return Err(format!(
                "Unable to open the launcher process for identity verification (Windows error {}).",
                std::io::Error::last_os_error()
                    .raw_os_error()
                    .unwrap_or_default()
            ));
        }
        let mut created = FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        };
        let mut exited = FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        };
        let mut kernel = FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        };
        let mut user = FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        };
        let succeeded = unsafe {
            GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user) != 0
        };
        let error = if succeeded {
            0
        } else {
            unsafe { GetLastError() }
        };
        unsafe { windows_sys::Win32::Foundation::CloseHandle(handle) };
        if !succeeded {
            return Err(format!(
                "Unable to read launcher process identity (Windows error {error})."
            ));
        }
        Ok((u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime))
    }
    #[cfg(not(windows))]
    {
        let _ = pid;
        Err("Launcher process identity is available only on Windows.".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::{normalize_windows_path_text, same_windows_path};
    use std::path::Path;

    #[test]
    fn normal_drive_paths_and_spaces_are_preserved() {
        let path = r"C:\Users\Fable User\AppData\Local\Fable Launcher";
        assert_eq!(normalize_windows_path_text(path).unwrap(), path);
    }

    #[test]
    fn extended_drive_paths_become_normal_drive_paths() {
        assert_eq!(
            normalize_windows_path_text(r"\\?\C:\Users\Fable User\Fable Launcher").unwrap(),
            r"C:\Users\Fable User\Fable Launcher"
        );
    }

    #[test]
    fn extended_unc_paths_become_normal_unc_paths() {
        assert_eq!(
            normalize_windows_path_text(r"\\?\UNC\server\share\Fable Launcher").unwrap(),
            r"\\server\share\Fable Launcher"
        );
    }

    #[test]
    fn normal_and_extended_representations_compare_equally() {
        assert!(same_windows_path(
            Path::new(r"C:\Users\Fable User\Fable Launcher"),
            Path::new(r"\\?\C:\Users\Fable User\Fable Launcher")
        ));
        assert!(same_windows_path(
            Path::new(r"\\server\share\Fable Launcher"),
            Path::new(r"\\?\UNC\server\share\Fable Launcher")
        ));
        #[cfg(windows)]
        assert!(super::same_path(
            Path::new(r"C:\Users\Fable User\Fable Launcher"),
            Path::new(r"\\?\C:\Users\Fable User\Fable Launcher\")
        ));
    }

    #[test]
    fn unsupported_device_paths_are_rejected() {
        for path in [
            r"\\.\PhysicalDrive0",
            r"\\?\GLOBALROOT\Device\HarddiskVolume1",
            r"\??\C:\Fable Launcher",
        ] {
            assert!(normalize_windows_path_text(path).is_err(), "{path}");
        }
    }

    #[test]
    fn relative_and_malformed_paths_are_rejected() {
        for path in [
            r"Fable Launcher",
            r"C:relative\Fable Launcher",
            r"\rooted\Fable Launcher",
            r"\\server",
            r"C:\Users\..\Fable Launcher",
            r"C:\Users\Fable?Launcher",
            r"C:\Users\\Fable Launcher",
        ] {
            assert!(normalize_windows_path_text(path).is_err(), "{path}");
        }
    }
}

fn registered_installation_directory(key: &str) -> Option<PathBuf> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let windir = std::env::var_os("WINDIR").unwrap_or_else(|| "C:\\Windows".into());
        let reg = PathBuf::from(windir).join("System32").join("reg.exe");
        let output = std::process::Command::new(reg)
            .args(["query", key, "/v", "InstallLocation"])
            .creation_flags(0x08000000)
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        let value = stdout
            .lines()
            .find(|line| line.trim_start().starts_with("InstallLocation"))?
            .split_once("REG_SZ")?
            .1
            .trim();
        let path = PathBuf::from(value);
        return path.is_absolute().then_some(path);
    }
    #[cfg(not(windows))]
    {
        let _ = key;
        None
    }
}
