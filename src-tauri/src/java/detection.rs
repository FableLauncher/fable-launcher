// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use serde::Serialize;
use std::collections::HashSet;
use std::env;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use std::time::SystemTime;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JavaRuntime {
    pub path: String,
    pub major_version: u32,
    pub runtime_version: String,
    pub architecture: String,
    pub vendor: String,
    pub provider: String,
    pub managed: bool,
}

fn add_java_home(candidates: &mut Vec<PathBuf>, home: PathBuf) {
    candidates.push(home.join("bin").join("java.exe"));
    candidates.push(home.join("java.exe"));
}

fn collect_candidates() -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(java_home) = env::var_os("JAVA_HOME") {
        add_java_home(&mut candidates, PathBuf::from(java_home));
    }
    if let Some(path) = env::var_os("PATH") {
        candidates.extend(env::split_paths(&path).map(|directory| directory.join("java.exe")));
    }
    for program_files in ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"] {
        let Ok(program_files) = env::var(program_files) else {
            continue;
        };
        let root = PathBuf::from(program_files);
        for vendor in [
            "Java",
            "Eclipse Adoptium",
            "Microsoft",
            "Amazon Corretto",
            "Zulu",
            "BellSoft",
        ] {
            let vendor_directory = root.join(vendor);
            if let Ok(entries) = std::fs::read_dir(vendor_directory) {
                for entry in entries.flatten() {
                    if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                        add_java_home(&mut candidates, entry.path());
                    }
                }
            }
        }
    }
    #[cfg(windows)]
    collect_registry_candidates(&mut candidates);
    candidates
}

#[cfg(windows)]
fn collect_registry_candidates(candidates: &mut Vec<PathBuf>) {
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::Foundation::{ERROR_NO_MORE_ITEMS, ERROR_SUCCESS};
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegEnumKeyExW, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER,
        HKEY_LOCAL_MACHINE, KEY_READ, KEY_WOW64_32KEY, KEY_WOW64_64KEY, REG_EXPAND_SZ, REG_SZ,
    };

    const MAX_REGISTRY_DEPTH: usize = 4;
    const MAX_CHILD_KEYS_PER_NODE: u32 = 128;
    const MAX_REGISTRY_KEY_VISITS: usize = 4096;
    const ROOTS: &[(HKEY, &str)] = &[
        (HKEY_LOCAL_MACHINE, r"SOFTWARE\JavaSoft\JDK"),
        (
            HKEY_LOCAL_MACHINE,
            r"SOFTWARE\JavaSoft\Java Development Kit",
        ),
        (HKEY_LOCAL_MACHINE, r"SOFTWARE\Eclipse Adoptium\JDK"),
        (HKEY_LOCAL_MACHINE, r"SOFTWARE\Adoptium\JDK"),
        (HKEY_LOCAL_MACHINE, r"SOFTWARE\Azul Systems\Zulu"),
        (HKEY_CURRENT_USER, r"SOFTWARE\JavaSoft\JDK"),
        (HKEY_CURRENT_USER, r"SOFTWARE\Eclipse Adoptium\JDK"),
        (HKEY_CURRENT_USER, r"SOFTWARE\Adoptium\JDK"),
    ];

    unsafe fn read_string_value(key: HKEY, name: &str) -> Option<String> {
        let name = name
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect::<Vec<_>>();
        let mut value_type = 0;
        let mut byte_count = 0;
        if RegQueryValueExW(
            key,
            name.as_ptr(),
            std::ptr::null(),
            &mut value_type,
            std::ptr::null_mut(),
            &mut byte_count,
        ) != ERROR_SUCCESS
            || !matches!(value_type, REG_SZ | REG_EXPAND_SZ)
            || byte_count < 2
        {
            return None;
        }
        let mut value = vec![0u16; (byte_count as usize).div_ceil(2)];
        if RegQueryValueExW(
            key,
            name.as_ptr(),
            std::ptr::null(),
            &mut value_type,
            value.as_mut_ptr().cast(),
            &mut byte_count,
        ) != ERROR_SUCCESS
        {
            return None;
        }
        value.truncate((byte_count as usize) / 2);
        while value.last() == Some(&0) {
            value.pop();
        }
        Some(
            std::ffi::OsString::from_wide(&value)
                .to_string_lossy()
                .into_owned(),
        )
    }

    unsafe fn visit_key(
        key: HKEY,
        depth: usize,
        candidates: &mut Vec<PathBuf>,
        visited: &mut usize,
    ) {
        if depth > MAX_REGISTRY_DEPTH || *visited >= MAX_REGISTRY_KEY_VISITS {
            return;
        }
        *visited += 1;
        for name in ["JavaHome", "InstallLocation"] {
            if let Some(value) =
                read_string_value(key, name).filter(|value| !value.trim().is_empty())
            {
                let home = PathBuf::from(value);
                add_java_home(candidates, home.clone());
                candidates.push(home);
            }
        }

        if depth >= MAX_REGISTRY_DEPTH {
            return;
        }
        for index in 0..MAX_CHILD_KEYS_PER_NODE {
            if *visited >= MAX_REGISTRY_KEY_VISITS {
                break;
            }
            let mut child_name = [0u16; 512];
            let mut child_name_length = child_name.len() as u32;
            let status = RegEnumKeyExW(
                key,
                index,
                child_name.as_mut_ptr(),
                &mut child_name_length,
                std::ptr::null(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            );
            if status == ERROR_NO_MORE_ITEMS {
                break;
            }
            if status != ERROR_SUCCESS {
                continue;
            }
            let child_name =
                std::ffi::OsString::from_wide(&child_name[..child_name_length as usize]);
            let child_name = child_name.to_string_lossy();
            let child_path = format!("{child_name}");
            let wide_child_path = child_path
                .encode_utf16()
                .chain(std::iter::once(0))
                .collect::<Vec<_>>();
            let mut child_key = std::ptr::null_mut();
            if RegOpenKeyExW(key, wide_child_path.as_ptr(), 0, KEY_READ, &mut child_key)
                == ERROR_SUCCESS
            {
                visit_key(child_key, depth + 1, candidates, visited);
                RegCloseKey(child_key);
            }
        }
    }

    let mut visited = 0;
    for (root, path) in ROOTS {
        let wide_path = path
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect::<Vec<_>>();
        for view in [KEY_WOW64_64KEY, KEY_WOW64_32KEY] {
            let mut key = std::ptr::null_mut();
            if unsafe { RegOpenKeyExW(*root, wide_path.as_ptr(), 0, KEY_READ | view, &mut key) }
                == ERROR_SUCCESS
            {
                unsafe { visit_key(key, 0, candidates, &mut visited) };
                unsafe { RegCloseKey(key) };
            }
        }
    }
}

fn parse_major_version(value: &str) -> Option<u32> {
    let version = value.trim().trim_matches('"');
    let mut parts = version.split('.');
    let first = parts.next()?.parse::<u32>().ok()?;
    if first == 1 {
        parts.next()?.parse().ok()
    } else {
        Some(first)
    }
}

pub(crate) fn inspect_java(path: &Path) -> Option<JavaRuntime> {
    let executable = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    let metadata = std::fs::metadata(&executable).ok()?;
    if !metadata.is_file() {
        return None;
    }
    let modified = metadata.modified().ok();
    let cache_key = executable.to_string_lossy().to_ascii_lowercase();
    let cache = JAVA_RUNTIME_CACHE.get_or_init(|| Mutex::new(std::collections::HashMap::new()));
    if let Ok(cache) = cache.lock() {
        if let Some(entry) = cache.get(&cache_key) {
            if entry.file_size == metadata.len()
                && entry.modified == modified
                && entry.checked_at.elapsed() < Duration::from_secs(60)
            {
                eprintln!(
                    "Java executable verification cache hit: {}",
                    executable.display()
                );
                return entry.runtime.clone();
            }
        }
    }

    let runtime = inspect_java_uncached(&executable);
    if let Ok(mut cache) = cache.lock() {
        cache.insert(
            cache_key,
            JavaRuntimeCacheEntry {
                file_size: metadata.len(),
                modified,
                checked_at: std::time::Instant::now(),
                runtime: runtime.clone(),
            },
        );
    }
    runtime
}

struct JavaRuntimeCacheEntry {
    file_size: u64,
    modified: Option<SystemTime>,
    checked_at: std::time::Instant,
    runtime: Option<JavaRuntime>,
}

static JAVA_RUNTIME_CACHE: OnceLock<
    Mutex<std::collections::HashMap<String, JavaRuntimeCacheEntry>>,
> = OnceLock::new();

fn inspect_java_uncached(path: &Path) -> Option<JavaRuntime> {
    let mut command = Command::new(path);
    command.args(["-XshowSettings:properties", "-version"]);
    let output = crate::system::run_command_with_timeout(
        &mut command,
        "java-version-verification",
        "java::detection::inspect_java",
        Duration::from_secs(10),
    )
    .ok()?;
    if !output.status.success() {
        return None;
    }
    let details = format!(
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let property = |name: &str| {
        details.lines().find_map(|line| {
            line.trim()
                .strip_prefix(name)
                .map(str::trim)
                .map(str::to_string)
        })
    };
    let version = property("java.specification.version = ").or_else(|| {
        details.lines().find_map(|line| {
            line.split_once('"')
                .and_then(|(_, rest)| rest.split_once('"').map(|(version, _)| version.to_string()))
        })
    })?;
    let major_version = parse_major_version(&version)?;
    Some(JavaRuntime {
        path: path.to_string_lossy().into_owned(),
        major_version,
        runtime_version: property("java.runtime.version = ")
            .or_else(|| property("java.version = "))
            .unwrap_or_else(|| version.clone()),
        architecture: property("os.arch = ").unwrap_or_else(|| "Unknown".to_string()),
        vendor: property("java.vendor = ").unwrap_or_else(|| "Unknown".to_string()),
        provider: "System".to_string(),
        managed: false,
    })
}

pub fn detect_java_runtimes() -> Vec<JavaRuntime> {
    detect_java_runtimes_excluding(HashSet::new())
}

pub(crate) fn detect_java_runtimes_excluding(mut seen: HashSet<String>) -> Vec<JavaRuntime> {
    let mut runtimes = collect_candidates()
        .into_iter()
        .filter_map(|candidate| {
            let canonical = candidate.canonicalize().unwrap_or(candidate);
            if !seen.insert(canonical.to_string_lossy().to_ascii_lowercase()) {
                return None;
            }
            inspect_java(&canonical)
        })
        .collect::<Vec<_>>();
    runtimes.sort_by(|left, right| right.major_version.cmp(&left.major_version));
    runtimes
}

#[cfg(all(test, windows))]
mod tests {
    use super::detect_java_runtimes;
    use std::path::Path;

    #[test]
    fn detected_java_runtimes_have_verified_versions() {
        let runtimes = detect_java_runtimes();
        assert!(runtimes.iter().all(|runtime| runtime.major_version > 0));
        if std::env::var_os("JAVA_HOME").is_some() || std::env::var_os("PATH").is_some() {
            assert!(runtimes
                .iter()
                .all(|runtime| Path::new(&runtime.path).is_file()));
        }
    }
}
