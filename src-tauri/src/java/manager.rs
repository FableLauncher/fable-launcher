// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use super::{detection, JavaRuntime};
use crate::downloads::{download_files, DownloadSpec};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use tauri::Manager;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const MOJANG_RUNTIME_INDEX: &str =
    "https://launchermeta.mojang.com/v1/products/java-runtime/2ec0cc96c44e5a76b9c8b7c39df7210883d12871/all.json";
const MAX_RUNTIME_ARCHIVE_BYTES: u64 = 1024 * 1024 * 1024;

struct RuntimeArchiveCleanup(PathBuf);

impl Drop for RuntimeArchiveCleanup {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum JavaSource {
    Mojang,
    Temurin,
    Zulu,
}

impl Default for JavaSource {
    fn default() -> Self {
        Self::Mojang
    }
}

impl JavaSource {
    fn label(self) -> &'static str {
        match self {
            Self::Mojang => "Mojang",
            Self::Temurin => "Eclipse Temurin",
            Self::Zulu => "Azul Zulu",
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JavaRuntimeInstallResult {
    pub runtime: JavaRuntime,
    pub requested_source: JavaSource,
    pub source: JavaSource,
    pub fallback_reason: Option<String>,
}

#[derive(Debug, Deserialize)]
struct MojangRuntimeEntry {
    manifest: RuntimeDownload,
    version: MojangRuntimeVersion,
}

#[derive(Debug, Deserialize)]
struct MojangRuntimeVersion {
    name: String,
}

#[derive(Debug, Deserialize)]
struct RuntimeDownload {
    sha1: String,
    size: u64,
    url: String,
}

#[derive(Debug, Deserialize)]
struct MojangRuntimeManifest {
    files: HashMap<String, MojangRuntimeFile>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum MojangRuntimeFile {
    File {
        executable: bool,
        downloads: MojangRuntimeFileDownloads,
    },
    Directory,
    Link {
        target: String,
    },
}

#[derive(Debug, Deserialize)]
struct MojangRuntimeFileDownloads {
    raw: RuntimeDownload,
}

fn runtime_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?
        .join("runtime")
        .join("java"))
}

fn runtime_id(major: u32) -> String {
    format!("java-{major}")
}

fn runtime_dir(app: &tauri::AppHandle, major: u32) -> Result<PathBuf, String> {
    Ok(runtime_root(app)?.join(runtime_id(major)))
}

fn executable_name() -> &'static str {
    if cfg!(windows) {
        "java.exe"
    } else {
        "java"
    }
}

fn java_executable(root: &Path) -> Option<PathBuf> {
    let direct = root.join("bin").join(executable_name());
    if direct.is_file() {
        return Some(direct);
    }
    let mut pending = vec![(root.to_path_buf(), 0usize)];
    while let Some((directory, depth)) = pending.pop() {
        if depth >= 5 {
            continue;
        }
        let entries = fs::read_dir(directory).ok()?;
        for entry in entries.flatten() {
            if !entry.file_type().ok().is_some_and(|kind| kind.is_dir()) {
                continue;
            }
            let candidate = entry.path().join("bin").join(executable_name());
            if candidate.is_file() {
                return Some(candidate);
            }
            pending.push((entry.path(), depth + 1));
        }
    }
    None
}

fn read_managed_runtime(directory: &Path) -> Option<JavaRuntime> {
    let metadata_path = directory.join("fable-java.json");
    let metadata: serde_json::Value =
        serde_json::from_slice(&fs::read(metadata_path).ok()?).ok()?;
    let path = metadata.get("path")?.as_str()?;
    let runtime_root = directory.canonicalize().ok()?;
    let executable = Path::new(path).canonicalize().ok()?;
    if !executable.starts_with(runtime_root) {
        return None;
    }
    let mut runtime = detection::inspect_java(&executable)?;
    runtime.provider = metadata
        .get("provider")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("Managed")
        .to_string();
    runtime.managed = true;
    Some(runtime)
}

pub fn get_managed_java_runtimes(app: &tauri::AppHandle) -> Vec<JavaRuntime> {
    let Ok(root) = runtime_root(app) else {
        return Vec::new();
    };
    let Ok(entries) = fs::read_dir(root) else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter_map(|entry| read_managed_runtime(&entry.path()))
        .collect()
}

fn validate_major(major: u32) -> Result<(), String> {
    if [8, 16, 17, 21, 25].contains(&major) {
        Ok(())
    } else {
        Err("Choose one of the supported Java versions: 8, 16, 17, 21, or 25.".to_string())
    }
}

fn platform_key() -> Result<&'static str, String> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("windows", "x86_64") => Ok("windows-x64"),
        ("windows", "aarch64") => Ok("windows-arm64"),
        ("linux", "x86_64") => Ok("linux"),
        ("linux", "aarch64") => {
            Err("Mojang does not provide this runtime architecture.".to_string())
        }
        ("macos", "x86_64") => Ok("mac-os"),
        ("macos", "aarch64") => Ok("mac-os-arm64"),
        _ => Err("Java runtime installation is not supported on this platform.".to_string()),
    }
}

fn mojang_component(major: u32) -> &'static str {
    match major {
        8 => "jre-legacy",
        16 => "java-runtime-alpha",
        17 => "java-runtime-beta",
        21 => "java-runtime-delta",
        25 => "java-runtime-epsilon",
        _ => unreachable!(),
    }
}

fn safe_runtime_path(path: &str) -> Result<PathBuf, String> {
    let candidate = Path::new(path);
    if path.is_empty()
        || candidate
            .components()
            .any(|component| !matches!(component, Component::Normal(_)))
    {
        return Err("Java runtime metadata contains an unsafe file path.".to_string());
    }
    Ok(candidate.to_path_buf())
}

async fn json_request<T: for<'de> Deserialize<'de>>(
    url: &str,
    policy: crate::downloads::DownloadUrlPolicy,
) -> Result<T, String> {
    let response = crate::downloads::get_download_response(url, policy)
        .await?
        .error_for_status()
        .map_err(|_| "Java runtime provider returned an unsuccessful status.".to_string())?;
    if response
        .content_length()
        .is_some_and(|size| size > 16 * 1024 * 1024)
    {
        return Err("Java runtime metadata exceeds the accepted size limit.".to_string());
    }
    let bytes = response
        .bytes()
        .await
        .map_err(|_| "Unable to read Java runtime metadata.".to_string())?;
    if bytes.len() > 16 * 1024 * 1024 {
        return Err("Java runtime metadata exceeds the accepted size limit.".to_string());
    }
    serde_json::from_slice(&bytes).map_err(|_| "Java runtime metadata is invalid.".to_string())
}

fn optional_sha256(
    value: Option<&serde_json::Value>,
    provider: &str,
) -> Result<Option<String>, String> {
    match value {
        None | Some(serde_json::Value::Null) => Ok(None),
        Some(serde_json::Value::String(value))
            if value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit()) =>
        {
            Ok(Some(value.to_ascii_lowercase()))
        }
        Some(_) => Err(format!("{provider} returned an invalid SHA-256 checksum.")),
    }
}

fn optional_size(value: Option<&serde_json::Value>, provider: &str) -> Result<u64, String> {
    match value {
        None | Some(serde_json::Value::Null) => Ok(0),
        Some(serde_json::Value::Number(value)) => value
            .as_u64()
            .ok_or_else(|| format!("{provider} returned an invalid archive size.")),
        Some(_) => Err(format!("{provider} returned an invalid archive size.")),
    }
}

fn sha256_file(path: &Path) -> Result<String, String> {
    let mut file = fs::File::open(path).map_err(|error| error.to_string())?;
    let mut hasher = Sha256::new();
    let mut buffer = [0; 64 * 1024];
    loop {
        let count = file.read(&mut buffer).map_err(|error| error.to_string())?;
        if count == 0 {
            break;
        }
        hasher.update(&buffer[..count]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

async fn temurin_download(major: u32) -> Result<(String, String, u64, Option<String>), String> {
    let os = match std::env::consts::OS {
        "windows" => "windows",
        "linux" => "linux",
        "macos" => "mac",
        _ => return Err("Eclipse Temurin does not support this platform.".to_string()),
    };
    let architecture = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "aarch64",
        "x86" => "x32",
        _ => return Err("Eclipse Temurin does not support this processor.".to_string()),
    };
    let url = format!(
        "https://api.adoptium.net/v3/assets/latest/{major}/hotspot?architecture={architecture}&archive_type=zip&image_type=jdk&os={os}&vendor=eclipse"
    );
    let values: serde_json::Value =
        json_request(&url, crate::downloads::DownloadUrlPolicy::Temurin).await?;
    let entry = values
        .as_array()
        .and_then(|entries| entries.first())
        .ok_or_else(|| format!("Eclipse Temurin Java {major} is unavailable for this platform."))?;
    let binary = &entry["binary"]["package"];
    let link = binary["link"]
        .as_str()
        .ok_or_else(|| "Eclipse Temurin metadata omitted the download URL.".to_string())?;
    let version = entry["version"]["semver"]
        .as_str()
        .or_else(|| entry["version"]["openjdk_version"].as_str())
        .unwrap_or("latest")
        .to_string();
    let size = optional_size(binary.get("size"), "Eclipse Temurin")?;
    let checksum = optional_sha256(binary.get("checksum"), "Eclipse Temurin")?;
    Ok((link.to_string(), version, size, checksum))
}

async fn zulu_download(major: u32) -> Result<(String, String, u64, Option<String>), String> {
    let os = match std::env::consts::OS {
        "windows" => "windows",
        "linux" => "linux",
        "macos" => "macos",
        _ => return Err("Azul Zulu does not support this platform.".to_string()),
    };
    let architecture = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "aarch64",
        "x86" => "i686",
        _ => return Err("Azul Zulu does not support this processor.".to_string()),
    };
    let url = format!(
        "https://api.azul.com/metadata/v1/zulu/packages/?java_version={major}&os={os}&arch={architecture}&archive_type=zip&java_package_type=jdk&release_status=ga&availability_types=CA&javafx_bundled=false&crac_supported=false&latest=true"
    );
    let values: serde_json::Value =
        json_request(&url, crate::downloads::DownloadUrlPolicy::Zulu).await?;
    let entry = values
        .as_array()
        .and_then(|entries| entries.first())
        .ok_or_else(|| format!("Azul Zulu Java {major} is unavailable for this platform."))?;
    let link = entry["download_url"]
        .as_str()
        .ok_or_else(|| "Azul Zulu metadata omitted the download URL.".to_string())?;
    let version = entry["name"].as_str().unwrap_or("latest").to_string();
    let checksum_value = entry
        .get("sha256_hash")
        .filter(|value| !value.is_null())
        .or_else(|| entry.get("sha256"));
    let checksum = optional_sha256(checksum_value, "Azul Zulu")?;
    let size = optional_size(entry.get("size"), "Azul Zulu")?;
    Ok((link.to_string(), version, size, checksum))
}

async fn download_archive(
    app: &tauri::AppHandle,
    operation_id: &str,
    source: JavaSource,
    major: u32,
    cancellation: CancellationToken,
) -> Result<JavaRuntime, String> {
    let (url, version, size, checksum) = match source {
        JavaSource::Temurin => temurin_download(major).await?,
        JavaSource::Zulu => zulu_download(major).await?,
        JavaSource::Mojang => unreachable!(),
    };
    if size > MAX_RUNTIME_ARCHIVE_BYTES {
        return Err("Java runtime archive exceeds the accepted size limit.".to_string());
    }
    let download_policy = match source {
        JavaSource::Temurin => crate::downloads::DownloadUrlPolicy::Temurin,
        JavaSource::Zulu => crate::downloads::DownloadUrlPolicy::Zulu,
        JavaSource::Mojang => unreachable!(),
    };
    let base = runtime_root(app)?;
    fs::create_dir_all(&base).map_err(|error| error.to_string())?;
    let archive = base.join(format!("java-{major}-{}.zip", Uuid::new_v4()));
    let _archive_cleanup = RuntimeArchiveCleanup(archive.clone());
    download_files(
        app.clone(),
        operation_id.to_string(),
        vec![DownloadSpec {
            url,
            fallback_urls: Vec::new(),
            url_policy: download_policy,
            target: archive.clone(),
            sha1: None,
            size,
            phase: format!("Installing Java {major} · {}", source.label()),
        }],
        cancellation,
    )
    .await?;
    let downloaded_size = fs::metadata(&archive)
        .map_err(|error| error.to_string())?
        .len();
    if downloaded_size > MAX_RUNTIME_ARCHIVE_BYTES {
        let _ = fs::remove_file(&archive);
        return Err("Java runtime archive exceeds the accepted size limit.".to_string());
    }
    if let Some(expected) = checksum {
        let actual = sha256_file(&archive)?;
        if !actual.eq_ignore_ascii_case(&expected) {
            let _ = fs::remove_file(&archive);
            return Err("Downloaded Java runtime archive failed SHA-256 verification.".to_string());
        }
    }
    let staging = base.join(format!(".java-{major}-{}", Uuid::new_v4()));
    fs::create_dir(&staging).map_err(|error| error.to_string())?;
    let result = (|| async {
        let file = fs::File::open(&archive).map_err(|error| error.to_string())?;
        let mut zip = zip::ZipArchive::new(file)
            .map_err(|_| "Java runtime archive is invalid.".to_string())?;
        let mut total = 0u64;
        for index in 0..zip.len() {
            let mut entry = zip.by_index(index).map_err(|error| error.to_string())?;
            #[cfg(unix)]
            let unix_mode = entry.unix_mode();
            let Some(relative) = entry.enclosed_name() else {
                return Err("Java runtime archive contains an unsafe path.".to_string());
            };
            total = total.saturating_add(entry.size());
            if total > MAX_RUNTIME_ARCHIVE_BYTES {
                return Err("Extracted Java runtime exceeds the accepted size limit.".to_string());
            }
            let destination = staging.join(relative);
            if entry.is_dir() {
                fs::create_dir_all(destination).map_err(|error| error.to_string())?;
                continue;
            }
            if let Some(parent) = destination.parent() {
                fs::create_dir_all(parent).map_err(|error| error.to_string())?;
            }
            let mut output = fs::File::create(&destination).map_err(|error| error.to_string())?;
            std::io::copy(&mut entry, &mut output).map_err(|error| error.to_string())?;
            #[cfg(unix)]
            if let Some(mode) = unix_mode {
                use std::os::unix::fs::PermissionsExt;
                let mut permissions = fs::metadata(&destination)
                    .map_err(|error| error.to_string())?
                    .permissions();
                permissions.set_mode(mode & 0o777);
                fs::set_permissions(&destination, permissions)
                    .map_err(|error| error.to_string())?;
            }
        }
        let executable = java_executable(&staging)
            .ok_or_else(|| "Downloaded archive does not contain a Java executable.".to_string())?;
        let executable_for_check = executable.clone();
        let mut runtime = tauri::async_runtime::spawn_blocking(move || {
            detection::inspect_java(&executable_for_check)
        })
        .await
        .map_err(|error| format!("Java verification task failed: {error}"))?
        .ok_or_else(|| "Downloaded Java runtime could not be started or inspected.".to_string())?;
        if runtime.major_version != major {
            return Err(format!(
                "Java provider returned Java {}, but Java {major} was requested.",
                runtime.major_version
            ));
        }
        let installation = runtime_dir(app, major)?;
        if installation.exists() {
            fs::remove_dir_all(&installation).map_err(|error| error.to_string())?;
        }
        fs::rename(&staging, &installation).map_err(|error| error.to_string())?;
        let executable = java_executable(&installation)
            .ok_or_else(|| "Installed Java executable is missing.".to_string())?;
        runtime.path = executable
            .canonicalize()
            .unwrap_or(executable)
            .to_string_lossy()
            .into_owned();
        let metadata_path = installation.join("fable-java.json");
        fs::write(
            metadata_path,
            serde_json::to_vec(&serde_json::json!({
                "path": runtime.path,
                "provider": source.label(),
                "version": version,
            }))
            .map_err(|error| error.to_string())?,
        )
        .map_err(|error| error.to_string())?;
        runtime.provider = source.label().to_string();
        runtime.managed = true;
        Ok(runtime)
    })()
    .await;
    let _ = fs::remove_file(archive);
    if result.is_err() {
        let _ = fs::remove_dir_all(staging);
    }
    result
}

async fn install_mojang(
    app: &tauri::AppHandle,
    operation_id: &str,
    major: u32,
    cancellation: CancellationToken,
) -> Result<JavaRuntime, String> {
    let index: HashMap<String, HashMap<String, Vec<MojangRuntimeEntry>>> = json_request(
        MOJANG_RUNTIME_INDEX,
        crate::downloads::DownloadUrlPolicy::Minecraft,
    )
    .await?;
    let platform = platform_key()?;
    let entries = index
        .get(platform)
        .and_then(|platform| platform.get(mojang_component(major)))
        .and_then(|entries| entries.first())
        .ok_or_else(|| format!("Mojang does not provide Java {major} for {platform}."))?;
    let manifest: MojangRuntimeManifest = json_request(
        &entries.manifest.url,
        crate::downloads::DownloadUrlPolicy::Minecraft,
    )
    .await?;
    let installation = runtime_dir(app, major)?;
    let staging = runtime_root(app)?.join(format!(".java-{major}-{}", Uuid::new_v4()));
    let mut specs = Vec::new();
    let mut directories = Vec::new();
    let mut links = Vec::new();
    let mut _executable_paths = Vec::new();
    if manifest.files.len() > 20_000 {
        return Err("Mojang runtime contains too many files.".to_string());
    }
    let mut total_download_size = 0u64;
    for (path, entry) in &manifest.files {
        let relative = safe_runtime_path(path)?;
        match entry {
            MojangRuntimeFile::Directory => directories.push(relative),
            MojangRuntimeFile::Link { target } => {
                links.push((relative, safe_runtime_path(target)?))
            }
            MojangRuntimeFile::File {
                executable,
                downloads,
            } => {
                if !downloads.raw.url.starts_with("https://")
                    || downloads.raw.size > MAX_RUNTIME_ARCHIVE_BYTES
                    || downloads.raw.sha1.len() != 40
                {
                    return Err(
                        "Mojang runtime manifest contains invalid download metadata.".to_string(),
                    );
                }
                total_download_size = total_download_size.saturating_add(downloads.raw.size);
                if total_download_size > MAX_RUNTIME_ARCHIVE_BYTES * 4 {
                    return Err(
                        "Mojang runtime exceeds the accepted download size limit.".to_string()
                    );
                }
                specs.push(DownloadSpec {
                    url: downloads.raw.url.clone(),
                    fallback_urls: Vec::new(),
                    url_policy: crate::downloads::DownloadUrlPolicy::Minecraft,
                    target: staging.join(&relative),
                    sha1: Some(downloads.raw.sha1.clone()),
                    size: downloads.raw.size,
                    phase: format!("Installing Java {major} · Mojang"),
                });
                if *executable {
                    _executable_paths.push(staging.join(relative));
                }
            }
        }
    }
    for directory in directories {
        fs::create_dir_all(staging.join(directory)).map_err(|error| error.to_string())?;
    }
    fs::create_dir_all(&staging).map_err(|error| error.to_string())?;
    if let Err(error) =
        download_files(app.clone(), operation_id.to_string(), specs, cancellation).await
    {
        let _ = fs::remove_dir_all(&staging);
        return Err(error);
    }
    #[cfg(unix)]
    for executable in _executable_paths {
        use std::os::unix::fs::PermissionsExt;
        let metadata = fs::metadata(&executable).map_err(|error| error.to_string())?;
        let mut permissions = metadata.permissions();
        permissions.set_mode(permissions.mode() | 0o111);
        fs::set_permissions(executable, permissions).map_err(|error| error.to_string())?;
    }
    for (link, target) in links {
        let target_path = staging.join(target);
        let link_path = staging.join(link);
        if let Some(parent) = link_path.parent() {
            fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        if target_path.is_file() {
            fs::copy(target_path, link_path).map_err(|error| error.to_string())?;
        }
    }
    let executable = java_executable(&staging)
        .ok_or_else(|| "Mojang runtime does not contain a Java executable.".to_string())?;
    let executable_for_check = executable.clone();
    let mut runtime = tauri::async_runtime::spawn_blocking(move || {
        detection::inspect_java(&executable_for_check)
    })
    .await
    .map_err(|error| format!("Java verification task failed: {error}"))?
    .ok_or_else(|| "Downloaded Mojang runtime could not be started or inspected.".to_string())?;
    if runtime.major_version != major {
        let _ = fs::remove_dir_all(&staging);
        return Err(format!(
            "Mojang returned Java {}, not Java {major}.",
            runtime.major_version
        ));
    }
    if installation.exists() {
        fs::remove_dir_all(&installation).map_err(|error| error.to_string())?;
    }
    fs::rename(&staging, &installation).map_err(|error| error.to_string())?;
    let executable = java_executable(&installation)
        .ok_or_else(|| "Installed Mojang Java executable is missing.".to_string())?;
    runtime.path = executable
        .canonicalize()
        .unwrap_or(executable)
        .to_string_lossy()
        .into_owned();
    fs::write(
        installation.join("fable-java.json"),
        serde_json::to_vec(&serde_json::json!({
            "path": runtime.path,
            "provider": JavaSource::Mojang.label(),
            "version": entries.version.name,
        }))
        .map_err(|error| error.to_string())?,
    )
    .map_err(|error| error.to_string())?;
    runtime.provider = JavaSource::Mojang.label().to_string();
    runtime.managed = true;
    Ok(runtime)
}

async fn install_requested_source(
    app: &tauri::AppHandle,
    operation_id: &str,
    major: u32,
    source: JavaSource,
    cancellation: CancellationToken,
) -> Result<JavaRuntimeInstallResult, String> {
    let directory = runtime_dir(app, major)?;
    let directory_for_check = directory.clone();
    if let Some(runtime) =
        tauri::async_runtime::spawn_blocking(move || read_managed_runtime(&directory_for_check))
            .await
            .map_err(|error| format!("Managed Java verification task failed: {error}"))?
    {
        return Ok(JavaRuntimeInstallResult {
            runtime,
            requested_source: source,
            source,
            fallback_reason: None,
        });
    }
    let result = match source {
        JavaSource::Mojang => {
            match install_mojang(app, operation_id, major, cancellation.clone()).await {
                Ok(runtime) => Ok(JavaRuntimeInstallResult {
                    runtime,
                    requested_source: source,
                    source,
                    fallback_reason: None,
                }),
                Err(mojang_error) if cancellation.is_cancelled() => Err(mojang_error),
                Err(mojang_error) if mojang_error.starts_with("Mojang does not provide") => {
                    let runtime = download_archive(
                        app,
                        operation_id,
                        JavaSource::Temurin,
                        major,
                        cancellation,
                    )
                    .await
                    .map_err(|temurin_error| {
                        format!("Mojang runtime unavailable ({mojang_error}); Eclipse Temurin fallback failed: {temurin_error}")
                    })?;
                    Ok(JavaRuntimeInstallResult {
                        runtime,
                        requested_source: source,
                        source: JavaSource::Temurin,
                        fallback_reason: Some(format!(
                            "Mojang does not provide this runtime on this platform; using Eclipse Temurin. ({mojang_error})"
                        )),
                    })
                }
                Err(mojang_error) => Err(mojang_error),
            }
        }
        other => {
            let runtime = download_archive(app, operation_id, other, major, cancellation).await?;
            Ok(JavaRuntimeInstallResult {
                runtime,
                requested_source: source,
                source,
                fallback_reason: None,
            })
        }
    };
    result
}

pub async fn install_java_runtime(
    app: &tauri::AppHandle,
    operation_id: &str,
    major: u32,
    source: JavaSource,
    cancellation: CancellationToken,
) -> Result<JavaRuntimeInstallResult, String> {
    validate_major(major)?;
    if operation_id.is_empty()
        || operation_id.len() > 80
        || !operation_id
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || "-_".contains(character))
    {
        return Err("Invalid Java runtime operation identifier.".to_string());
    }
    install_requested_source(app, operation_id, major, source, cancellation).await
}

pub async fn ensure_java_runtime(
    app: &tauri::AppHandle,
    operation_id: &str,
    major: u32,
    preferred_path: Option<&str>,
    cancellation: CancellationToken,
) -> Result<JavaRuntime, String> {
    validate_major(major)?;
    let app_for_discovery = app.clone();
    let preferred_path = preferred_path.map(str::to_string);
    let existing_runtime = tauri::async_runtime::spawn_blocking(move || {
        select_existing_runtime(
            get_managed_java_runtimes(&app_for_discovery),
            detection::detect_java_runtimes(),
            major,
            preferred_path.as_deref(),
        )
    })
    .await
    .map_err(|error| format!("Java discovery task failed: {error}"))?;
    if let Some(runtime) = existing_runtime {
        return Ok(runtime);
    }
    let source = crate::settings::read_launcher_config(app)?.preferred_java_source;
    install_requested_source(app, operation_id, major, source, cancellation)
        .await
        .map(|result| result.runtime)
}

fn select_existing_runtime(
    managed: Vec<JavaRuntime>,
    system: Vec<JavaRuntime>,
    major: u32,
    preferred_path: Option<&str>,
) -> Option<JavaRuntime> {
    managed
        .into_iter()
        .find(|runtime| runtime.major_version == major)
        .or_else(|| {
            preferred_path.and_then(|path| {
                system
                    .iter()
                    .find(|runtime| {
                        runtime.major_version == major && runtime.path.eq_ignore_ascii_case(path)
                    })
                    .cloned()
            })
        })
        .or_else(|| {
            system
                .into_iter()
                .find(|runtime| runtime.major_version == major)
        })
}

pub fn remove_java_runtime(app: &tauri::AppHandle, path: &str) -> Result<(), String> {
    let managed = get_managed_java_runtimes(app)
        .into_iter()
        .find(|runtime| runtime.path.eq_ignore_ascii_case(path) && runtime.managed)
        .ok_or_else(|| "Select a Fable-managed Java runtime to remove.".to_string())?;
    let directory = Path::new(&managed.path)
        .parent()
        .and_then(Path::parent)
        .ok_or_else(|| "Managed Java runtime location is invalid.".to_string())?
        .canonicalize()
        .map_err(|error| error.to_string())?;
    let expected_root = runtime_root(app)?
        .canonicalize()
        .map_err(|error| error.to_string())?;
    if !directory.starts_with(&expected_root) {
        return Err(
            "Refusing to remove a Java runtime outside Fable's managed directory.".to_string(),
        );
    }
    fs::remove_dir_all(directory).map_err(|error| format!("Unable to remove Java runtime: {error}"))
}

#[cfg(test)]
mod tests {
    use super::{
        mojang_component, optional_sha256, optional_size, safe_runtime_path,
        select_existing_runtime, validate_major, JavaSource, RuntimeArchiveCleanup,
    };
    use crate::java::JavaRuntime;

    fn runtime(path: &str, major_version: u32, managed: bool) -> JavaRuntime {
        JavaRuntime {
            path: path.to_string(),
            major_version,
            runtime_version: format!("{major_version}.0"),
            architecture: "x86_64".to_string(),
            vendor: "Test".to_string(),
            provider: if managed { "Mojang" } else { "System" }.to_string(),
            managed,
        }
    }

    #[test]
    fn runtime_resolution_prefers_managed_then_selected_system_runtime() {
        let managed = runtime("managed-java.exe", 25, true);
        let system = runtime("system-java.exe", 25, false);
        let other_system = runtime("other-java.exe", 25, false);
        assert_eq!(
            select_existing_runtime(
                vec![managed.clone()],
                vec![system.clone()],
                25,
                Some("system-java.exe")
            )
            .unwrap()
            .path,
            managed.path
        );
        assert_eq!(
            select_existing_runtime(
                vec![],
                vec![other_system, system.clone()],
                25,
                Some("system-java.exe")
            )
            .unwrap()
            .path,
            system.path
        );
        assert!(select_existing_runtime(vec![], vec![system], 21, None).is_none());
    }

    #[test]
    fn java_manager_offers_only_supported_runtime_majors() {
        for major in [8, 16, 17, 21, 25] {
            assert!(validate_major(major).is_ok());
        }
        for major in [0, 11, 24, 26] {
            assert!(validate_major(major).is_err());
        }
    }

    #[test]
    fn mojang_java_majors_map_to_their_official_runtime_components() {
        assert_eq!(mojang_component(8), "jre-legacy");
        assert_eq!(mojang_component(16), "java-runtime-alpha");
        assert_eq!(mojang_component(17), "java-runtime-beta");
        assert_eq!(mojang_component(21), "java-runtime-delta");
        assert_eq!(mojang_component(25), "java-runtime-epsilon");
    }

    #[test]
    fn runtime_sources_default_to_mojang_and_serialize_for_settings() {
        assert_eq!(JavaSource::default(), JavaSource::Mojang);
        assert_eq!(
            serde_json::to_string(&JavaSource::Temurin).unwrap(),
            "\"temurin\""
        );
        assert_eq!(
            serde_json::to_string(&JavaSource::Zulu).unwrap(),
            "\"zulu\""
        );
    }

    #[test]
    fn optional_provider_sha256_accepts_absent_values_but_rejects_malformed_values() {
        assert_eq!(optional_sha256(None, "Test").unwrap(), None);
        assert_eq!(
            optional_sha256(Some(&serde_json::Value::Null), "Test").unwrap(),
            None
        );
        assert_eq!(
            optional_sha256(Some(&serde_json::Value::String("A".repeat(64))), "Test").unwrap(),
            Some("a".repeat(64))
        );
        assert!(optional_sha256(
            Some(&serde_json::Value::String("not-a-digest".to_string())),
            "Test"
        )
        .is_err());
        assert!(optional_sha256(
            Some(&serde_json::Value::Number(serde_json::Number::from(42))),
            "Test"
        )
        .is_err());
    }

    #[test]
    fn optional_provider_size_accepts_absence_and_rejects_malformed_values() {
        assert_eq!(optional_size(None, "Test").unwrap(), 0);
        assert_eq!(
            optional_size(
                Some(&serde_json::Value::Number(serde_json::Number::from(0))),
                "Test"
            )
            .unwrap(),
            0
        );
        assert_eq!(
            optional_size(
                Some(&serde_json::Value::Number(serde_json::Number::from(123))),
                "Test"
            )
            .unwrap(),
            123
        );
        assert!(
            optional_size(Some(&serde_json::Value::String("123".to_string())), "Test").is_err()
        );
    }

    #[test]
    fn temporary_java_archive_guard_removes_files_on_early_errors() {
        let root =
            std::env::temp_dir().join(format!("fable-java-archive-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join("runtime.zip");
        std::fs::write(&path, b"partial").unwrap();
        {
            let _guard = RuntimeArchiveCleanup(path.clone());
        }
        assert!(!path.exists());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn runtime_paths_reject_archive_traversal() {
        assert!(safe_runtime_path("bin/java.exe").is_ok());
        for value in [
            "../outside.exe",
            "bin/../../outside.exe",
            "C:\\Windows\\java.exe",
        ] {
            assert!(safe_runtime_path(value).is_err(), "{value}");
        }
    }
}
