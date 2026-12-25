// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use super::model::{Instance, MinecraftLoader};
use super::storage;
use crate::structured_error::{
    launcher_import_error, StructuredError, LAUNCHER_DISCOVERY_FAILED, LAUNCHER_FORMAT_UNSUPPORTED,
    LAUNCHER_METADATA_INVALID, LAUNCHER_PROFILES_NOT_FOUND,
    LAUNCHER_PROFILE_DIRECTORY_INACCESSIBLE, LAUNCHER_PROFILE_DIRECTORY_MISSING,
};
use base64::Engine as _;
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};
use uuid::Uuid;

const MAX_METADATA_BYTES: u64 = 2 * 1024 * 1024;
const MAX_PROFILE_ICON_BYTES: usize = 512 * 1024;
const MAX_IMPORT_FILES: usize = 50_000;
const MAX_IMPORT_BYTES: u64 = 20 * 1024 * 1024 * 1024;
const COPY_DIRS: &[&str] = &[
    "mods",
    "config",
    "defaultconfigs",
    "resourcepacks",
    "shaderpacks",
    "saves",
    "datapacks",
];
const COPY_FILES: &[&str] = &["options.txt", "optionsof.txt"];

#[derive(Default)]
struct CopyBudget {
    files: usize,
    bytes: u64,
}

fn is_sensitive_or_runtime_file(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower == ".env"
        || lower.starts_with(".env.")
        || [
            "accounts.json",
            "auth.json",
            "authentication.json",
            "credentials.json",
            "launcher_accounts.json",
            "launcher_profiles.json",
            "tokens.json",
            "client_token.txt",
            "usercache.json",
            "usernamecache.json",
            "servers.dat",
            "session.lock",
            "latest.log",
            "launcher_log.txt",
            "logs",
            "crash-reports",
            "natives",
            "versions",
            "libraries",
            "assets",
            "cache",
        ]
        .contains(&lower.as_str())
        || ["token", "credential", "auth", "account"]
            .iter()
            .any(|term| lower.contains(term))
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ImportSource {
    Official,
    Curseforge,
    Modrinth,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportCandidate {
    pub candidate_id: String,
    pub name: String,
    pub minecraft_version: Option<String>,
    pub loader: Option<String>,
    pub loader_version: Option<String>,
    pub icon: Option<String>,
    pub shared_game_directory_hint: Option<String>,
    pub importable: bool,
    pub reason: Option<String>,
    pub supported_file_count: usize,
    pub supported_bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LauncherProfile {
    pub profile_id: String,
    pub source_directory: String,
    pub name: String,
    pub minecraft_version: Option<String>,
    pub loader: Option<String>,
    pub loader_version: Option<String>,
    pub icon: Option<String>,
    pub supported: bool,
    pub reason: Option<String>,
    pub source_path: Option<String>,
    pub shared_directory: bool,
    pub shared_directory_hint: Option<String>,
    pub file_count: usize,
    pub total_bytes: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LauncherProfileRequest {
    pub profile_id: String,
    pub source_directory: String,
    pub name: String,
}

struct Discovered {
    public: ImportCandidate,
    game_root: Option<PathBuf>,
    loader: Option<MinecraftLoader>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DiscoveryIssue {
    ProfileDirectoryMissing,
    ProfileDirectoryInaccessible,
    ProfilesNotFound,
    MetadataInvalid,
    UnsupportedFormat,
    Failed,
}

impl DiscoveryIssue {
    fn stage(self) -> &'static str {
        match self {
            Self::ProfileDirectoryMissing | Self::ProfileDirectoryInaccessible => {
                "profileDirectory"
            }
            Self::ProfilesNotFound => "profileEnumeration",
            Self::MetadataInvalid => "profileMetadata",
            Self::UnsupportedFormat => "databaseSchema",
            Self::Failed => "discoveryOperation",
        }
    }

    fn message(self) -> &'static str {
        match self {
            Self::ProfileDirectoryMissing => "The profile directory is missing.",
            Self::ProfileDirectoryInaccessible => "The profile directory is inaccessible.",
            Self::ProfilesNotFound => "No launcher profiles were found.",
            Self::MetadataInvalid => "Launcher profile metadata is invalid or unreadable.",
            Self::UnsupportedFormat => "The launcher profile format is unsupported.",
            Self::Failed => "Launcher profile discovery failed.",
        }
    }

    fn structured_error(self, stage: &'static str, detail: impl Into<String>) -> StructuredError {
        let code = match self {
            Self::ProfileDirectoryMissing => LAUNCHER_PROFILE_DIRECTORY_MISSING,
            Self::ProfileDirectoryInaccessible => LAUNCHER_PROFILE_DIRECTORY_INACCESSIBLE,
            Self::ProfilesNotFound => LAUNCHER_PROFILES_NOT_FOUND,
            Self::MetadataInvalid => LAUNCHER_METADATA_INVALID,
            Self::UnsupportedFormat => LAUNCHER_FORMAT_UNSUPPORTED,
            Self::Failed => LAUNCHER_DISCOVERY_FAILED,
        };
        launcher_import_error(code, stage, detail)
    }
}

fn directory_discovery_issue(path: &Path) -> DiscoveryIssue {
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            DiscoveryIssue::ProfileDirectoryMissing
        }
        Err(_) => DiscoveryIssue::ProfileDirectoryInaccessible,
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_dir() => {
            DiscoveryIssue::ProfileDirectoryInaccessible
        }
        Ok(_) => DiscoveryIssue::Failed,
    }
}

fn safe_directory(path: &Path) -> Result<PathBuf, String> {
    let metadata = fs::symlink_metadata(path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            format!(
                "The selected source directory does not exist: {}",
                path.display()
            )
        } else if error.kind() == std::io::ErrorKind::PermissionDenied {
            format!(
                "The selected source directory is inaccessible: {}",
                path.display()
            )
        } else {
            format!(
                "Unable to inspect the selected source directory {}: {error}",
                path.display()
            )
        }
    })?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err("Select a regular, non-symlink source directory.".to_string());
    }
    path.canonicalize().map_err(|error| {
        format!(
            "Unable to access the selected source directory {}: {error}",
            path.display()
        )
    })
}

fn read_json(path: &Path) -> Result<Value, String> {
    let metadata = fs::symlink_metadata(path).map_err(|error| {
        format!(
            "Source metadata is unavailable at {}: {error}",
            path.display()
        )
    })?;
    if metadata.file_type().is_symlink()
        || !metadata.is_file()
        || metadata.len() > MAX_METADATA_BYTES
    {
        return Err("Source metadata is not a regular supported file.".to_string());
    }
    let bytes = fs::read(path).map_err(|_| "Unable to read source metadata.".to_string())?;
    serde_json::from_slice(&bytes).map_err(|_| "Source metadata is invalid.".to_string())
}

fn raster_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

fn image_data_uri(bytes: &[u8]) -> Option<String> {
    if bytes.is_empty() || bytes.len() > MAX_PROFILE_ICON_BYTES {
        return None;
    }
    let mime = raster_image_mime(bytes)?;
    let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
    Some(format!("data:{mime};base64,{encoded}"))
}

fn safe_profile_icon(value: &str) -> Option<String> {
    let (header, payload) = value.split_once(',')?;
    let declared_mime = header.strip_prefix("data:")?.strip_suffix(";base64")?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(payload)
        .ok()?;
    (raster_image_mime(&bytes) == Some(declared_mime)).then(|| image_data_uri(&bytes))?
}

fn profile_icon_from_file(path: &str, roots: &[&Path]) -> Option<String> {
    let supplied_path = Path::new(path);
    let allowed_roots = roots
        .iter()
        .filter_map(|root| root.canonicalize().ok())
        .collect::<Vec<_>>();
    let candidates = if supplied_path.is_absolute() {
        vec![supplied_path.to_path_buf()]
    } else {
        allowed_roots
            .iter()
            .map(|root| root.join(supplied_path))
            .collect()
    };

    for candidate in candidates {
        let Ok(metadata) = fs::symlink_metadata(&candidate) else {
            continue;
        };
        if metadata.file_type().is_symlink()
            || !metadata.is_file()
            || metadata.len() > MAX_PROFILE_ICON_BYTES as u64
        {
            continue;
        }
        let Ok(canonical) = candidate.canonicalize() else {
            continue;
        };
        if !allowed_roots.iter().any(|root| canonical.starts_with(root)) {
            continue;
        }
        let Ok(bytes) = fs::read(canonical) else {
            continue;
        };
        if let Some(icon) = image_data_uri(&bytes) {
            return Some(icon);
        }
    }
    None
}

fn expand_path_variables(value: &str) -> PathBuf {
    let mut expanded = String::with_capacity(value.len());
    let mut chars = value.chars().peekable();
    while let Some(character) = chars.next() {
        if character == '%' {
            let mut variable = String::new();
            while let Some(next) = chars.peek().copied() {
                chars.next();
                if next == '%' {
                    break;
                }
                variable.push(next);
            }
            if let Some(path) = std::env::var_os(&variable) {
                expanded.push_str(&path.to_string_lossy());
            } else {
                expanded.push('%');
                expanded.push_str(&variable);
                if value.contains(&format!("%{variable}%")) {
                    expanded.push('%');
                }
            }
        } else if character == '$' {
            let braced = chars.peek() == Some(&'{');
            if braced {
                chars.next();
            }
            let mut variable = String::new();
            while let Some(next) = chars.peek().copied() {
                if next == '_' || next.is_ascii_alphanumeric() {
                    chars.next();
                    variable.push(next);
                } else {
                    break;
                }
            }
            if braced && chars.peek() == Some(&'}') {
                chars.next();
            }
            if variable.is_empty() {
                expanded.push(character);
                if braced {
                    expanded.push('{');
                }
            } else if let Some(path) = std::env::var_os(&variable) {
                expanded.push_str(&path.to_string_lossy());
            } else {
                expanded.push('$');
                if braced {
                    expanded.push('{');
                }
                expanded.push_str(&variable);
                if braced {
                    expanded.push('}');
                }
            }
        } else {
            expanded.push(character);
        }
    }
    if let Some(tail) = expanded
        .strip_prefix("~/")
        .or_else(|| expanded.strip_prefix("~\\"))
    {
        if let Some(home) = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")) {
            return PathBuf::from(home).join(tail);
        }
    }
    PathBuf::from(expanded)
}

fn resolve_directory(value: &str, relative_to: &Path) -> Result<PathBuf, String> {
    let value = value.trim();
    if value.is_empty() {
        return Err("The profile does not specify a game directory.".to_string());
    }
    let path = expand_path_variables(value);
    let path = if path.is_absolute() {
        path
    } else {
        relative_to.join(path)
    };
    safe_directory(&path).map_err(|_| {
        format!(
            "The configured game directory is missing or inaccessible: {}",
            path.display()
        )
    })
}

fn metadata_directory(
    metadata: &Value,
    keys: &[&str],
    relative_to: &Path,
    fallback: &Path,
) -> Result<PathBuf, String> {
    if let Some(value) = keys
        .iter()
        .find_map(|key| metadata.get(*key).and_then(Value::as_str))
        .filter(|value| !value.trim().is_empty())
    {
        resolve_directory(value, relative_to)
    } else {
        safe_directory(fallback).map_err(|_| {
            format!(
                "The profile game directory is missing or inaccessible: {}",
                fallback.display()
            )
        })
    }
}

fn safe_version_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value != "."
        && value != ".."
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

fn parse_loader_name(value: &str) -> Option<MinecraftLoader> {
    match value.to_ascii_lowercase().as_str() {
        "vanilla" => Some(MinecraftLoader::Vanilla),
        "fabric" | "fabric-loader" => Some(MinecraftLoader::Fabric),
        "forge" => Some(MinecraftLoader::Forge),
        "neoforge" | "neo-forge" => Some(MinecraftLoader::NeoForge),
        "quilt" | "quilt-loader" => Some(MinecraftLoader::Quilt),
        _ => None,
    }
}

fn parse_curseforge_loader_name(value: &str) -> Option<(MinecraftLoader, Option<String>)> {
    let normalized = value.to_ascii_lowercase();
    for (prefix, loader) in [
        ("neoforge-", MinecraftLoader::NeoForge),
        ("neo-forge-", MinecraftLoader::NeoForge),
        ("fabric-loader-", MinecraftLoader::Fabric),
        ("fabric-", MinecraftLoader::Fabric),
        ("forge-", MinecraftLoader::Forge),
        ("quilt-loader-", MinecraftLoader::Quilt),
        ("quilt-", MinecraftLoader::Quilt),
    ] {
        if let Some(version) = normalized.strip_prefix(prefix) {
            let version = version
                .split('-')
                .next()
                .filter(|value| safe_version_id(value))
                .map(str::to_string);
            return Some((loader, version));
        }
    }
    parse_loader_name(value).map(|loader| (loader, None))
}

fn version_loader(metadata: &Value) -> Result<(MinecraftLoader, String), String> {
    let libraries = metadata
        .get("libraries")
        .and_then(Value::as_array)
        .ok_or_else(|| "Version metadata does not list its loader libraries.".to_string())?;
    let mut found = None;
    for library in libraries {
        let Some(coordinate) = library.get("name").and_then(Value::as_str) else {
            continue;
        };
        let parts = coordinate.split(':').collect::<Vec<_>>();
        if parts.len() < 3 {
            continue;
        }
        let loader = match (parts[0], parts[1]) {
            ("net.fabricmc", "fabric-loader") => Some(MinecraftLoader::Fabric),
            ("org.quiltmc", "quilt-loader") => Some(MinecraftLoader::Quilt),
            ("net.minecraftforge", "forge") => Some(MinecraftLoader::Forge),
            ("net.neoforged", "neoforge") => Some(MinecraftLoader::NeoForge),
            _ => None,
        };
        if let Some(loader) = loader {
            if found.is_some() {
                return Err("Version metadata declares multiple recognized loaders.".to_string());
            }
            found = Some((loader, parts[2].to_string()));
        }
    }
    found.ok_or_else(|| {
        "Version metadata inherits another version but has no recognized loader.".to_string()
    })
}

fn scan_supported_files(root: &Path) -> Result<(usize, u64), String> {
    let mut files = Vec::new();
    for entry in fs::read_dir(root).map_err(|_| "Unable to read source game files.".to_string())? {
        let entry = entry.map_err(|_| "Unable to read a source file entry.".to_string())?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        let ty = entry
            .file_type()
            .map_err(|_| "Unable to inspect a source file entry.".to_string())?;
        if ty.is_symlink() {
            continue;
        }
        if ty.is_dir() && COPY_DIRS.contains(&name.to_ascii_lowercase().as_str()) {
            collect_regular_files(&entry.path(), &mut files)?;
        } else if ty.is_file()
            && COPY_FILES.contains(&name.to_ascii_lowercase().as_str())
            && !is_sensitive_or_runtime_file(name)
        {
            files.push((
                entry.path(),
                entry
                    .metadata()
                    .map_err(|_| "Unable to inspect a source file.".to_string())?
                    .len(),
            ));
        }
        if files.len() > MAX_IMPORT_FILES {
            return Err("Source contains too many supported files to import.".to_string());
        }
    }
    let total = files
        .iter()
        .fold(0u64, |total, (_, size)| total.saturating_add(*size));
    if total > MAX_IMPORT_BYTES {
        return Err("Supported source files exceed the 20 GB import limit.".to_string());
    }
    Ok((files.len(), total))
}

fn collect_regular_files(root: &Path, files: &mut Vec<(PathBuf, u64)>) -> Result<(), String> {
    let mut pending = vec![root.to_path_buf()];
    while let Some(directory) = pending.pop() {
        for entry in fs::read_dir(&directory)
            .map_err(|_| "Unable to read supported source files.".to_string())?
        {
            let entry = entry.map_err(|_| "Unable to read a supported source file.".to_string())?;
            let ty = entry
                .file_type()
                .map_err(|_| "Unable to inspect a supported source file.".to_string())?;
            if ty.is_symlink() {
                continue;
            }
            let name = entry.file_name();
            if name.to_str().is_some_and(is_sensitive_or_runtime_file) {
                continue;
            }
            if ty.is_dir() {
                pending.push(entry.path());
            } else if ty.is_file() {
                files.push((
                    entry.path(),
                    entry
                        .metadata()
                        .map_err(|_| "Unable to inspect a supported source file.".to_string())?
                        .len(),
                ));
                if files.len() > MAX_IMPORT_FILES {
                    return Err("Source contains too many supported files to import.".to_string());
                }
            }
        }
    }
    Ok(())
}

fn make_candidate(
    candidate_id: String,
    name: String,
    version: Option<String>,
    loader: Option<MinecraftLoader>,
    loader_version: Option<String>,
    game_root: Option<PathBuf>,
    hint: Option<String>,
    reason: Option<String>,
) -> Discovered {
    let (supported_file_count, supported_bytes, scan_error) = match game_root.as_deref() {
        Some(root) => match scan_supported_files(root) {
            Ok((count, bytes)) => (count, bytes, None),
            Err(error) => (0, 0, Some(error)),
        },
        None => (0, 0, None),
    };
    let reason = reason.or(scan_error).or_else(|| {
        (supported_file_count == 0)
            .then(|| "No supported game files were found in this profile.".to_string())
    });
    let importable =
        version.is_some() && loader.is_some() && game_root.is_some() && reason.is_none();
    Discovered {
        public: ImportCandidate {
            candidate_id,
            name,
            minecraft_version: version,
            loader: loader
                .as_ref()
                .map(|value| value.display_name().to_string()),
            loader_version,
            icon: None,
            shared_game_directory_hint: hint,
            importable,
            reason,
            supported_file_count,
            supported_bytes,
        },
        game_root,
        loader,
    }
}

fn discover_official(root: &Path) -> Result<(Vec<Discovered>, Vec<String>), String> {
    let profiles_path = root.join("launcher_profiles.json");
    if !profiles_path.exists() {
        return Ok((Vec::new(), vec![
            "No launcher_profiles.json was found at the selected root. Select the official launcher game directory.".to_string()
        ]));
    }
    let profiles_json = read_json(&profiles_path)?;
    let Some(profiles) = profiles_json.get("profiles").and_then(Value::as_object) else {
        return Ok((
            Vec::new(),
            vec![
                "launcher_profiles.json does not contain a supported profiles object.".to_string(),
            ],
        ));
    };
    let mut candidates = Vec::new();
    for (key, profile) in profiles {
        let name = profile
            .get("name")
            .and_then(Value::as_str)
            .filter(|name| !name.trim().is_empty())
            .unwrap_or(key)
            .to_string();
        let version_id = profile.get("lastVersionId").and_then(Value::as_str);
        let profile_type = profile.get("type").and_then(Value::as_str).unwrap_or("");
        let custom_game_dir = profile
            .get("gameDir")
            .and_then(Value::as_str)
            .filter(|value| !value.trim().is_empty());
        let hinted = custom_game_dir
            .map(|value| expand_path_variables(value))
            .map(|path| {
                if path.is_absolute() {
                    path
                } else {
                    root.join(path)
                }
            })
            .unwrap_or_else(|| root.to_path_buf());
        let hinted_text = Some(hinted.to_string_lossy().into_owned());
        let mut reason = None;
        let mut game_root = None;
        let mut version = None;
        let mut loader = None;
        let mut loader_version = None;
        if matches!(profile_type, "latest-release" | "latest-snapshot") {
            reason = Some(
                "This is an official launcher default profile. Use Fable Launcher's existing Latest Release or Latest Snapshot instance."
                    .to_string(),
            );
        } else if !profile_type.is_empty() && profile_type != "custom" {
            reason = Some(
                "This official launcher profile uses an unsupported profile type.".to_string(),
            );
        }
        if reason.is_none() {
            if let Some(id) = version_id.filter(|value| safe_version_id(value)) {
                let version_file = root.join("versions").join(id).join(format!("{id}.json"));
                match read_json(&version_file) {
                    Ok(metadata) if metadata.get("id").and_then(Value::as_str) == Some(id) => {
                        let inherited = metadata.get("inheritsFrom").and_then(Value::as_str);
                        let minecraft_version = inherited.unwrap_or(id);
                        if !safe_version_id(minecraft_version) {
                            reason = Some(
                            "Launcher version metadata contains an unsafe Minecraft version id."
                                .to_string(),
                        );
                        } else if inherited.is_some() {
                            match version_loader(&metadata) {
                                Ok((found_loader, found_version)) => {
                                    version = Some(minecraft_version.to_string());
                                    loader = Some(found_loader);
                                    loader_version = Some(found_version);
                                }
                                Err(error) => reason = Some(error),
                            }
                        } else {
                            version = Some(minecraft_version.to_string());
                            loader = Some(MinecraftLoader::Vanilla);
                        }
                    }
                    Ok(_) => {
                        reason = Some(
                            "Launcher version metadata does not match the selected profile."
                                .to_string(),
                        )
                    }
                    Err(_) => {
                        reason = Some(
                            "The selected version metadata is unavailable or invalid.".to_string(),
                        )
                    }
                }
            } else {
                reason = Some(
                    "The launcher profile has no safe, verifiable Minecraft version id."
                        .to_string(),
                );
            }
        }
        match safe_directory(&hinted) {
            Ok(path) => game_root = Some(path),
            Err(_) if reason.is_none() => {
                reason = Some("The profile game directory is missing or inaccessible.".to_string())
            }
            Err(_) => {}
        }
        let mut candidate = make_candidate(
            format!("profile:{key}"),
            name,
            version,
            loader,
            loader_version,
            game_root,
            hinted_text,
            reason,
        );
        candidate.public.icon = profile
            .get("icon")
            .and_then(Value::as_str)
            .and_then(safe_profile_icon);
        candidates.push(candidate);
    }
    if candidates.is_empty() {
        return Ok((
            candidates,
            vec!["No launcher profiles were found in launcher_profiles.json.".to_string()],
        ));
    }
    Ok((candidates, Vec::new()))
}

fn profile_roots(root: &Path, marker: &str) -> Vec<(String, PathBuf)> {
    let mut roots = Vec::new();
    let mut pending = vec![(root.to_path_buf(), 0usize)];
    let mut visited = 0usize;
    while let Some((directory, depth)) = pending.pop() {
        visited += 1;
        if visited > 10_000 {
            break;
        }
        let metadata_path = directory.join(marker);
        if fs::symlink_metadata(&metadata_path)
            .is_ok_and(|metadata| metadata.is_file() && !metadata.file_type().is_symlink())
        {
            let id = directory
                .strip_prefix(root)
                .ok()
                .filter(|relative| !relative.as_os_str().is_empty())
                .map(|relative| relative.to_string_lossy().into_owned())
                .unwrap_or_else(|| ".".to_string());
            roots.push((id, directory));
            continue;
        }
        if depth >= 3 {
            continue;
        }
        if let Ok(entries) = fs::read_dir(&directory) {
            for entry in entries.flatten() {
                if entry
                    .file_type()
                    .is_ok_and(|kind| kind.is_dir() && !kind.is_symlink())
                {
                    pending.push((entry.path(), depth + 1));
                }
            }
        }
    }
    roots.sort_by(|left, right| left.0.cmp(&right.0));
    roots
}

fn discover_curseforge(root: &Path) -> (Vec<Discovered>, Vec<String>) {
    let roots = profile_roots(root, "minecraftinstance.json");
    if roots.is_empty() {
        return (Vec::new(), vec![
            "No CurseForge minecraftinstance.json profile metadata was found. Exported manifest.json archives and other app layouts are not currently imported.".to_string()
        ]);
    }
    let mut candidates = Vec::new();
    for (id, directory) in roots {
        let metadata = read_json(&directory.join("minecraftinstance.json"));
        let name = metadata
            .as_ref()
            .ok()
            .and_then(|json| json.get("name").and_then(Value::as_str))
            .filter(|name| !name.trim().is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| {
                if id == "." {
                    "CurseForge profile".to_string()
                } else {
                    id.clone()
                }
            });
        let mut reason = None;
        let mut version = None;
        let mut loader = None;
        let mut loader_version = None;
        if let Ok(json) = &metadata {
            version = json
                .get("gameVersion")
                .and_then(Value::as_str)
                .map(str::to_string);
            if let Some(base) = json.get("baseModLoader").filter(|value| !value.is_null()) {
                let loader_name = base.get("name").and_then(Value::as_str).unwrap_or("");
                let parsed_loader = parse_curseforge_loader_name(loader_name);
                loader = parsed_loader.as_ref().map(|(loader, _)| loader.clone());
                loader_version = base
                    .get("version")
                    .or_else(|| base.get("forgeVersion"))
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .or_else(|| parsed_loader.and_then(|(_, version)| version));
                if loader.is_none() {
                    reason = Some(
                        "This CurseForge profile uses an unsupported or unrecognized loader."
                            .to_string(),
                    );
                } else if loader_version.as_deref().unwrap_or("").is_empty() {
                    reason = Some("CurseForge loader metadata is missing its version.".to_string());
                }
            } else {
                loader = Some(MinecraftLoader::Vanilla);
            }
            if version.as_deref().unwrap_or("").is_empty() {
                reason = Some("CurseForge metadata is missing gameVersion.".to_string());
            }
        } else {
            reason =
                Some("CurseForge minecraftinstance.json is invalid or unsupported.".to_string());
        }
        let fallback = directory.join("minecraft");
        let fallback = if fallback.is_dir() {
            fallback
        } else {
            directory.clone()
        };
        let game_root = match metadata.as_ref() {
            Ok(json) => match metadata_directory(
                json,
                &["gameDir", "gameDirectory", "minecraftDirectory"],
                &directory,
                &fallback,
            ) {
                Ok(path) => Some(path),
                Err(error) => {
                    if reason.is_none() {
                        reason = Some(format!("Profile '{name}': {error}"));
                    }
                    None
                }
            },
            Err(_) => None,
        };
        let hint = game_root
            .as_ref()
            .map(|path| path.to_string_lossy().into_owned());
        let mut candidate = make_candidate(
            id,
            name,
            version,
            loader,
            loader_version,
            game_root,
            hint,
            reason,
        );
        candidate.public.icon = metadata
            .as_ref()
            .ok()
            .and_then(|json| json.get("icon").and_then(Value::as_str))
            .and_then(safe_profile_icon);
        candidates.push(candidate);
    }
    (candidates, Vec::new())
}

fn discover_modrinth(root: &Path) -> Result<Vec<Discovered>, DiscoveryIssue> {
    let roots = profile_roots(root, "profile.json");
    if roots.is_empty() {
        let database_path = find_modrinth_database(root).ok_or(DiscoveryIssue::ProfilesNotFound)?;
        return discover_modrinth_database(root, &database_path);
    }
    let mut candidates = Vec::new();
    for (id, directory) in roots {
        let metadata = read_json(&directory.join("profile.json"));
        let json = metadata.as_ref().ok();
        let name = json
            .and_then(|value| value.get("name").and_then(Value::as_str))
            .filter(|name| !name.trim().is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| {
                if id == "." {
                    "Modrinth profile".to_string()
                } else {
                    id.clone()
                }
            });
        let mut reason = None;
        let mut version = None;
        let mut loader = None;
        let mut loader_version = None;
        if let Some(json) = json {
            if json.get("game").and_then(Value::as_str) != Some("minecraft") {
                reason = Some("This Modrinth profile is not a Minecraft profile.".to_string());
            }
            let dependencies = json.get("dependencies").and_then(Value::as_object);
            version = dependencies
                .and_then(|items| items.get("minecraft"))
                .and_then(Value::as_str)
                .map(str::to_string);
            let loaders = ["fabric-loader", "forge", "neoforge", "quilt-loader"]
                .into_iter()
                .filter_map(|key| {
                    dependencies
                        .and_then(|deps| deps.get(key))
                        .and_then(Value::as_str)
                        .map(|value| (key, value))
                })
                .collect::<Vec<_>>();
            if loaders.len() > 1 {
                reason = Some(
                    "Modrinth profile declares multiple loaders; it cannot be imported safely."
                        .to_string(),
                );
            } else if let Some((key, value)) = loaders.first() {
                loader = parse_loader_name(key);
                loader_version = Some((*value).to_string());
            } else if dependencies.is_some() {
                loader = Some(MinecraftLoader::Vanilla);
            }
            if version.is_none() {
                reason = Some(
                    "Modrinth profile metadata is missing dependencies.minecraft.".to_string(),
                );
            }
        } else {
            reason = Some("Modrinth profile.json is invalid or unsupported.".to_string());
        }
        let nested = directory.join(".minecraft");
        let fallback = if nested.is_dir() {
            nested
        } else {
            directory.clone()
        };
        let game_root = match json {
            Some(metadata) => match metadata_directory(
                metadata,
                &["gameDir", "gameDirectory", "game_directory"],
                &directory,
                &fallback,
            ) {
                Ok(path) => Some(path),
                Err(error) => {
                    if reason.is_none() {
                        reason = Some(format!("Profile '{name}': {error}"));
                    }
                    None
                }
            },
            None => None,
        };
        let hint = game_root
            .as_ref()
            .map(|path| path.to_string_lossy().into_owned());
        let mut candidate = make_candidate(
            id,
            name,
            version,
            loader,
            loader_version,
            game_root,
            hint,
            reason,
        );
        candidate.public.icon = json
            .and_then(|metadata| metadata.get("icon").and_then(Value::as_str))
            .and_then(safe_profile_icon);
        candidates.push(candidate);
    }
    Ok(candidates)
}

fn find_modrinth_database(root: &Path) -> Option<PathBuf> {
    let mut candidates = root
        .ancestors()
        .take(4)
        .map(|directory| directory.join("app.db"))
        .collect::<Vec<_>>();
    candidates.extend(known_modrinth_database_paths());
    candidates.into_iter().find(|path| {
        fs::symlink_metadata(path)
            .is_ok_and(|metadata| !metadata.file_type().is_symlink() && metadata.is_file())
    })
}

fn known_modrinth_database_paths() -> Vec<PathBuf> {
    ["APPDATA", "LOCALAPPDATA"]
        .into_iter()
        .filter_map(std::env::var_os)
        .map(PathBuf::from)
        .flat_map(|base| {
            [
                base.join("ModrinthApp/app.db"),
                base.join("com.modrinth.theseus/app.db"),
            ]
        })
        .collect()
}

fn modrinth_custom_directory(
    connection: &Connection,
    database_path: &Path,
) -> Result<PathBuf, DiscoveryIssue> {
    let path = connection
        .query_row(
            "SELECT custom_dir FROM settings ORDER BY id LIMIT 1",
            [],
            |row| row.get::<_, Option<String>>(0),
        )
        .map_err(|_| DiscoveryIssue::MetadataInvalid)?
        .filter(|path| !path.trim().is_empty())
        .map(|path| expand_path_variables(&path))
        .unwrap_or_else(|| {
            database_path
                .parent()
                .unwrap_or_else(|| Path::new(""))
                .to_path_buf()
        });
    if path.is_absolute() {
        Ok(path)
    } else {
        Ok(database_path
            .parent()
            .unwrap_or_else(|| Path::new(""))
            .join(path))
    }
}

fn modrinth_source_directory_from_database(
    database_path: &Path,
) -> Result<PathBuf, DiscoveryIssue> {
    let metadata =
        fs::symlink_metadata(database_path).map_err(|_| DiscoveryIssue::MetadataInvalid)?;
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err(DiscoveryIssue::MetadataInvalid);
    }
    let connection = Connection::open_with_flags(
        database_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|_| DiscoveryIssue::MetadataInvalid)?;
    Ok(modrinth_custom_directory(&connection, database_path)?.join("profiles"))
}

fn discover_modrinth_database(
    selected_root: &Path,
    database_path: &Path,
) -> Result<Vec<Discovered>, DiscoveryIssue> {
    let connection = match Connection::open_with_flags(
        database_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) {
        Ok(connection) => connection,
        Err(_) => return Err(DiscoveryIssue::MetadataInvalid),
    };
    let custom_dir = modrinth_custom_directory(&connection, database_path)?;
    let app_root = database_path
        .parent()
        .and_then(|path| path.canonicalize().ok());
    let custom_dir = match safe_directory(&custom_dir) {
        Ok(path) => path,
        Err(_) => return Err(directory_discovery_issue(&custom_dir)),
    };
    let profiles_root = match safe_directory(&custom_dir.join("profiles")) {
        Ok(path) => path,
        Err(_) => return Err(directory_discovery_issue(&custom_dir.join("profiles"))),
    };
    let selected_root = match selected_root.canonicalize() {
        Ok(path) => path,
        Err(_) => return Err(directory_discovery_issue(selected_root)),
    };
    let selected_is_known_root = selected_root == profiles_root
        || selected_root == custom_dir
        || app_root.as_ref().is_some_and(|path| &selected_root == path);
    if !selected_is_known_root {
        return Err(DiscoveryIssue::ProfilesNotFound);
    }

    let icon_column = connection
        .prepare("SELECT icon_path FROM instances LIMIT 0")
        .is_ok();
    let query = if icon_column {
        "SELECT instances.id, instances.path, instances.name,
                instance_content_sets.game_version, instance_content_sets.loader,
                instance_content_sets.loader_version, instances.icon_path
         FROM instances
         LEFT JOIN instance_content_sets
           ON instance_content_sets.id = instances.applied_content_set_id
          AND instance_content_sets.instance_id = instances.id
          AND instance_content_sets.status = 'available'
         ORDER BY instances.name"
    } else {
        "SELECT instances.id, instances.path, instances.name,
                instance_content_sets.game_version, instance_content_sets.loader,
                instance_content_sets.loader_version, NULL
         FROM instances
         LEFT JOIN instance_content_sets
           ON instance_content_sets.id = instances.applied_content_set_id
          AND instance_content_sets.instance_id = instances.id
          AND instance_content_sets.status = 'available'
         ORDER BY instances.name"
    };
    let mut statement = match connection.prepare(query) {
        Ok(statement) => statement,
        Err(_) => return Err(DiscoveryIssue::UnsupportedFormat),
    };
    let rows = match statement.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, Option<String>>(3)?,
            row.get::<_, Option<String>>(4)?,
            row.get::<_, Option<String>>(5)?,
            row.get::<_, Option<String>>(6)?,
        ))
    }) {
        Ok(rows) => rows,
        Err(_) => return Err(DiscoveryIssue::MetadataInvalid),
    };

    let mut candidates = Vec::new();
    for row in rows {
        let (instance_id, relative_path, name, version, loader_name, loader_version, icon_path) =
            match row {
                Ok(row) => row,
                Err(_) => return Err(DiscoveryIssue::MetadataInvalid),
            };
        let path = Path::new(&relative_path);
        let game_root = if path.is_absolute()
            || path.components().any(|component| {
                matches!(
                    component,
                    std::path::Component::ParentDir
                        | std::path::Component::RootDir
                        | std::path::Component::Prefix(_)
                )
            }) {
            None
        } else {
            let profile_path = profiles_root.join(path);
            match safe_directory(&profile_path) {
                Ok(path) if path.starts_with(&profiles_root) => Some(path),
                _ => None,
            }
        };
        let loader = loader_name.as_deref().and_then(parse_loader_name);
        let reason = if game_root.is_none() {
            Some("The Modrinth profile directory is missing, inaccessible, or unsafe.".to_string())
        } else if version.is_none() || loader.is_none() {
            Some("The active Modrinth profile metadata is missing or unsupported.".to_string())
        } else {
            None
        };
        let hint = game_root
            .as_ref()
            .map(|path| path.to_string_lossy().into_owned());
        let mut candidate = make_candidate(
            format!("modrinth:{instance_id}"),
            name,
            version,
            loader,
            loader_version,
            game_root,
            hint,
            reason,
        );
        let mut icon_roots = vec![custom_dir.as_path()];
        if let Some(app_root) = app_root.as_deref() {
            icon_roots.push(app_root);
        }
        candidate.public.icon = icon_path
            .as_deref()
            .and_then(|path| profile_icon_from_file(path, &icon_roots));
        candidates.push(candidate);
    }
    if candidates.is_empty() {
        return Err(DiscoveryIssue::ProfilesNotFound);
    }
    Ok(candidates)
}

fn launcher_source(value: &str) -> Result<ImportSource, String> {
    match value.to_ascii_lowercase().as_str() {
        "official" | "minecraft" | "official_minecraft_launcher" => Ok(ImportSource::Official),
        "curseforge" => Ok(ImportSource::Curseforge),
        "modrinth" => Ok(ImportSource::Modrinth),
        _ => Err("Choose Official Minecraft Launcher, CurseForge, or Modrinth.".to_string()),
    }
}

fn discover_internal(
    source: ImportSource,
    source_root: &str,
) -> Result<(PathBuf, Vec<Discovered>, Vec<String>), DiscoveryIssue> {
    let source_path = Path::new(source_root);
    let root = safe_directory(source_path).map_err(|_| directory_discovery_issue(source_path))?;
    let (candidates, warnings) = match source {
        ImportSource::Official => {
            discover_official(&root).map_err(|_| DiscoveryIssue::MetadataInvalid)?
        }
        ImportSource::Curseforge => discover_curseforge(&root),
        ImportSource::Modrinth => (discover_modrinth(&root)?, Vec::new()),
    };
    if candidates.is_empty() {
        let issue = if source == ImportSource::Official
            && warnings
                .iter()
                .any(|warning| warning.contains("does not contain a supported profiles object"))
        {
            DiscoveryIssue::UnsupportedFormat
        } else {
            DiscoveryIssue::ProfilesNotFound
        };
        return Err(issue);
    }
    Ok((root, candidates, warnings))
}

#[tauri::command]
pub async fn discover_launcher_profiles(
    launcher: String,
    source_directory: String,
) -> Result<Vec<LauncherProfile>, StructuredError> {
    if crate::isolated_test_mode() {
        return Err(DiscoveryIssue::Failed
            .structured_error("isolatedTest", "Launcher import discovery is disabled."));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let source = launcher_source(&launcher).map_err(|detail| {
            DiscoveryIssue::Failed.structured_error("launcherSelection", detail)
        })?;
        let (root, discovered, _) = discover_internal(source, &source_directory)
            .map_err(|issue| issue.structured_error(issue.stage(), issue.message()))?;
        let profiles = discovered
            .into_iter()
            .map(|candidate| {
                let shared_directory_hint = candidate.public.shared_game_directory_hint.clone();
                let source_path = candidate
                    .game_root
                    .as_ref()
                    .map(|path| path.to_string_lossy().into_owned());
                LauncherProfile {
                    profile_id: candidate.public.candidate_id,
                    source_directory: root.to_string_lossy().into_owned(),
                    name: candidate.public.name,
                    minecraft_version: candidate.public.minecraft_version,
                    loader: candidate.public.loader,
                    loader_version: candidate.public.loader_version,
                    icon: candidate.public.icon,
                    supported: candidate.public.importable,
                    reason: candidate.public.reason,
                    shared_directory: source_path
                        .as_deref()
                        .is_some_and(|path| Path::new(path) == root),
                    shared_directory_hint,
                    source_path,
                    file_count: candidate.public.supported_file_count,
                    total_bytes: candidate.public.supported_bytes,
                }
            })
            .collect::<Vec<_>>();
        Ok(profiles)
    })
    .await
    .map_err(|error| DiscoveryIssue::Failed.structured_error("discoveryTask", error.to_string()))?
}

fn push_unique_path(paths: &mut Vec<PathBuf>, path: PathBuf) {
    if !paths.contains(&path) {
        paths.push(path);
    }
}

fn collect_configured_paths(value: &Value, paths: &mut Vec<PathBuf>) {
    const PATH_KEYS: &[&str] = &[
        "gamedir",
        "gamedirectory",
        "game_directory",
        "minecraftdirectory",
        "minecraftpath",
        "minecraft_path",
        "minecraftinstallpath",
        "minecraft_install_path",
        "gamepath",
        "game_path",
        "installpath",
        "install_path",
        "installlocation",
        "install_location",
        "instancespath",
        "instances_path",
        "instancedirectory",
        "instance_directory",
        "profilespath",
        "profiles_path",
        "profiledirectory",
        "profile_directory",
    ];
    match value {
        Value::Object(object) => {
            for (key, value) in object {
                if PATH_KEYS.contains(&key.to_ascii_lowercase().as_str()) {
                    if let Some(value) = value.as_str().filter(|value| !value.trim().is_empty()) {
                        push_unique_path(paths, expand_path_variables(value));
                    }
                }
                collect_configured_paths(value, paths);
            }
        }
        Value::Array(values) => {
            for value in values {
                collect_configured_paths(value, paths);
            }
        }
        _ => {}
    }
}

fn configured_source_directories(launcher: ImportSource) -> Vec<PathBuf> {
    let appdata = std::env::var_os("APPDATA").map(PathBuf::from);
    let local_appdata = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    let mut config_files = Vec::new();
    match launcher {
        ImportSource::Curseforge => {
            for base in appdata.into_iter().chain(local_appdata) {
                config_files.extend([
                    base.join("CurseForge/CurseForge.settings.json"),
                    base.join("CurseForge/settings.json"),
                    base.join("CurseForge/instance.json"),
                ]);
            }
        }
        ImportSource::Modrinth => {
            for base in appdata.into_iter().chain(local_appdata) {
                config_files.extend([
                    base.join("com.modrinth.theseus/settings.json"),
                    base.join("com.modrinth.theseus/config.json"),
                    base.join("ModrinthApp/settings.json"),
                    base.join("ModrinthApp/config.json"),
                ]);
            }
        }
        ImportSource::Official => return Vec::new(),
    }
    let mut configured = Vec::new();
    for file in config_files {
        if let Ok(json) = read_json(&file) {
            collect_configured_paths(&json, &mut configured);
        }
    }
    let mut candidates = Vec::new();
    for path in configured {
        push_unique_path(&mut candidates, path.clone());
        match launcher {
            ImportSource::Curseforge => {
                push_unique_path(&mut candidates, path.join("Instances"));
                push_unique_path(&mut candidates, path.join("minecraft/Instances"));
            }
            ImportSource::Modrinth => {
                push_unique_path(&mut candidates, path.join("profiles"));
            }
            ImportSource::Official => {}
        }
    }
    candidates
}

fn known_source_directories(launcher: ImportSource) -> Vec<PathBuf> {
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from);
    let appdata = std::env::var_os("APPDATA").map(PathBuf::from);
    let local_appdata = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    let mut paths = Vec::new();
    match launcher {
        ImportSource::Official => {
            #[cfg(target_os = "windows")]
            {
                for base in appdata.into_iter().chain(local_appdata) {
                    push_unique_path(&mut paths, base.join(".minecraft"));
                }
            }
            #[cfg(target_os = "macos")]
            {
                if let Some(home) = home {
                    push_unique_path(
                        &mut paths,
                        home.join("Library/Application Support/minecraft"),
                    );
                }
            }
            #[cfg(all(unix, not(target_os = "macos")))]
            {
                if let Some(home) = home {
                    push_unique_path(&mut paths, home.join(".minecraft"));
                }
            }
        }
        ImportSource::Curseforge => {
            if let Some(home) = home {
                push_unique_path(&mut paths, home.join("curseforge/minecraft/Instances"));
            }
            for base in appdata.into_iter().chain(local_appdata) {
                push_unique_path(&mut paths, base.join("CurseForge/Minecraft/Instances"));
            }
            #[cfg(target_os = "macos")]
            if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
                push_unique_path(
                    &mut paths,
                    home.join("Library/Application Support/curseforge/minecraft/Instances"),
                );
            }
            #[cfg(all(unix, not(target_os = "macos")))]
            if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
                push_unique_path(
                    &mut paths,
                    home.join(".local/share/curseforge/minecraft/Instances"),
                );
            }
            paths.extend(configured_source_directories(launcher));
        }
        ImportSource::Modrinth => {
            for base in appdata.into_iter().chain(local_appdata) {
                push_unique_path(&mut paths, base.join("com.modrinth.theseus/profiles"));
                push_unique_path(&mut paths, base.join("ModrinthApp/profiles"));
            }
            #[cfg(target_os = "macos")]
            if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
                push_unique_path(
                    &mut paths,
                    home.join("Library/Application Support/com.modrinth.theseus/profiles"),
                );
            }
            #[cfg(all(unix, not(target_os = "macos")))]
            if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
                push_unique_path(
                    &mut paths,
                    home.join(".local/share/com.modrinth.theseus/profiles"),
                );
            }
            paths.extend(configured_source_directories(launcher));
        }
    }
    paths
}

fn is_empty_source_container(source: ImportSource, path: &Path) -> bool {
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    match source {
        ImportSource::Official => path.join("launcher_profiles.json").is_file(),
        ImportSource::Curseforge => {
            name == "instances"
                || ["Instances", "minecraft/Instances"]
                    .iter()
                    .any(|child| path.join(child).is_dir())
        }
        ImportSource::Modrinth => name == "profiles" || path.join("profiles").is_dir(),
    }
}

#[tauri::command]
pub async fn detect_launcher_import_source(
    launcher: String,
) -> Result<Option<String>, StructuredError> {
    if crate::isolated_test_mode() {
        return Err(DiscoveryIssue::Failed
            .structured_error("isolatedTest", "Launcher import discovery is disabled."));
    }
    let source = launcher_source(&launcher)
        .map_err(|detail| DiscoveryIssue::Failed.structured_error("launcherSelection", detail))?;
    tauri::async_runtime::spawn_blocking(move || {
        detect_source_directory(source)
            .map(|path| path.map(|path| path.to_string_lossy().into_owned()))
            .map_err(|issue| issue.structured_error(issue.stage(), issue.message()))
    })
    .await
    .map_err(|error| DiscoveryIssue::Failed.structured_error("detectionTask", error.to_string()))?
}

fn detect_source_directory(source: ImportSource) -> Result<Option<PathBuf>, DiscoveryIssue> {
    let mut previous_directory_issue = None;
    if source == ImportSource::Modrinth {
        for database_path in known_modrinth_database_paths() {
            match fs::symlink_metadata(&database_path) {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(_) => {
                    previous_directory_issue = Some(DiscoveryIssue::ProfileDirectoryInaccessible);
                    continue;
                }
                Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_file() => {
                    previous_directory_issue = Some(DiscoveryIssue::ProfileDirectoryInaccessible);
                    continue;
                }
                Ok(_) => {
                    return modrinth_source_directory_from_database(&database_path).map(Some);
                }
            }
        }
    }

    for candidate in known_source_directories(source) {
        match fs::symlink_metadata(&candidate) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => {
                previous_directory_issue = Some(DiscoveryIssue::ProfileDirectoryInaccessible);
                continue;
            }
            Ok(_) => {}
        }
        let directory = match safe_directory(&candidate) {
            Ok(directory) => directory,
            Err(_) => {
                previous_directory_issue = Some(directory_discovery_issue(&candidate));
                continue;
            }
        };
        let marker = match source {
            ImportSource::Official => None,
            ImportSource::Curseforge => Some("minecraftinstance.json"),
            ImportSource::Modrinth => Some("profile.json"),
        };
        let has_profiles =
            marker.is_some_and(|marker| !profile_roots(&directory, marker).is_empty());
        if has_profiles || is_empty_source_container(source, &directory) {
            return Ok(Some(directory));
        }
    }
    match previous_directory_issue {
        Some(issue) => Err(issue),
        None => Ok(None),
    }
}

fn import_one(
    app: &AppHandle,
    source: ImportSource,
    source_root: &str,
    candidate_id: &str,
    instance_name: &str,
) -> Result<Instance, String> {
    let (_, candidates, _) =
        discover_internal(source, source_root).map_err(|issue| issue.message().to_string())?;
    let candidate = candidates
        .into_iter()
        .find(|candidate| candidate.public.candidate_id == candidate_id)
        .ok_or_else(|| "The selected profile is no longer available.".to_string())?;
    if !candidate.public.importable {
        return Err(candidate
            .public
            .reason
            .unwrap_or_else(|| "This profile cannot be imported.".to_string()));
    }
    let game_root = candidate
        .game_root
        .ok_or_else(|| "The source game directory is unavailable.".to_string())?;
    let name = unique_name(app, instance_name)?;
    let loader = candidate
        .loader
        .ok_or_else(|| "The profile loader is unsupported.".to_string())?;
    let minecraft_version = candidate
        .public
        .minecraft_version
        .ok_or_else(|| "Minecraft version metadata is unavailable.".to_string())?;
    let loader_version = candidate.public.loader_version.clone();
    let config = crate::settings::read_launcher_config(app)?;
    let system_memory = crate::system::get_system_memory();
    let total_memory_mb = (system_memory.total_bytes / (1024 * 1024)) as u32;
    let (memory_min, memory_max) = crate::settings::resolve_memory_defaults(
        &config.preferences,
        total_memory_mb,
        system_memory.recommended_max_mb,
    );
    let app_data = app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?;
    let target_root = config
        .preferences
        .default_minecraft_directory
        .map(PathBuf::from)
        .unwrap_or_else(|| app_data.join("instances"));
    fs::create_dir_all(&target_root).map_err(|error| error.to_string())?;
    let target_root = safe_directory(&target_root)?;
    let id = Uuid::new_v4();
    let stage = target_root.join(format!(".fable-import-stage-{id}"));
    let game_directory = target_root.join(format!("Imported-{id}"));
    if stage.exists() || game_directory.exists() {
        return Err("Unable to reserve a unique import staging directory.".to_string());
    }
    fs::create_dir(&stage).map_err(|error| error.to_string())?;
    let result = (|| {
        copy_game_files(&game_root, &stage)?;
        fs::rename(&stage, &game_directory).map_err(|error| error.to_string())?;
        storage::create_instance(
            app,
            &name,
            &minecraft_version,
            loader,
            loader_version,
            None,
            None,
            memory_min,
            memory_max,
            Some(game_directory.to_string_lossy().into_owned()),
            candidate.public.icon.clone(),
        )
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(&stage);
        if game_directory.exists() {
            let _ = fs::remove_dir_all(&game_directory);
        }
    }
    result
}

#[tauri::command]
pub async fn import_launcher_profiles(
    app: AppHandle,
    launcher: String,
    profiles: Vec<LauncherProfileRequest>,
) -> Result<Vec<Instance>, String> {
    if crate::isolated_test_mode() {
        return Err("Launcher profile import is disabled in isolated test mode.".to_string());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let source = launcher_source(&launcher)?;
        if profiles.is_empty() {
            return Err("Select at least one supported profile to import.".to_string());
        }
        for profile in &profiles {
            let sanitized = super::model::sanitize_instance_name(&profile.name);
            super::model::validate_name(&sanitized)?;
            let (_, candidates, _) = discover_internal(source, &profile.source_directory)
                .map_err(|issue| issue.message().to_string())?;
            if !candidates.iter().any(|candidate| {
                candidate.public.candidate_id == profile.profile_id && candidate.public.importable
            }) {
                return Err(
                    "A selected profile is no longer available or is unsupported.".to_string(),
                );
            }
        }
        let mut instances = Vec::with_capacity(profiles.len());
        for profile in profiles {
            instances.push(import_one(
                &app,
                source,
                &profile.source_directory,
                &profile.profile_id,
                &profile.name,
            )?);
        }
        Ok(instances)
    })
    .await
    .map_err(|error| format!("Profile import task failed: {error}"))?
}

fn copy_game_files(source: &Path, destination: &Path) -> Result<(), String> {
    let (count, total) = scan_supported_files(source)?;
    if count == 0 {
        return Err("No supported game files were found to import.".to_string());
    }
    if total > MAX_IMPORT_BYTES {
        return Err("Supported source files exceed the 20 GB import limit.".to_string());
    }
    let mut budget = CopyBudget::default();
    for entry in
        fs::read_dir(source).map_err(|_| "Unable to read source game files.".to_string())?
    {
        let entry = entry.map_err(|_| "Unable to read a source file entry.".to_string())?;
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        let ty = entry
            .file_type()
            .map_err(|_| "Unable to inspect a source file entry.".to_string())?;
        if ty.is_symlink() {
            continue;
        }
        let lower = name_str.to_ascii_lowercase();
        if ty.is_dir() && COPY_DIRS.contains(&lower.as_str()) {
            copy_tree_no_links(&entry.path(), &destination.join(name_str), &mut budget)?;
        } else if ty.is_file()
            && COPY_FILES.contains(&lower.as_str())
            && !is_sensitive_or_runtime_file(name_str)
        {
            copy_regular_file(&entry.path(), &destination.join(name_str), &mut budget)?;
        }
    }
    Ok(())
}

fn copy_tree_no_links(
    source: &Path,
    destination: &Path,
    budget: &mut CopyBudget,
) -> Result<(), String> {
    fs::create_dir_all(destination).map_err(|error| error.to_string())?;
    let mut pending = vec![(source.to_path_buf(), destination.to_path_buf())];
    while let Some((source_dir, destination_dir)) = pending.pop() {
        for entry in fs::read_dir(&source_dir)
            .map_err(|_| "Unable to read supported source files.".to_string())?
        {
            let entry = entry.map_err(|_| "Unable to read a supported source file.".to_string())?;
            let ty = entry
                .file_type()
                .map_err(|_| "Unable to inspect a supported source file.".to_string())?;
            if ty.is_symlink() {
                continue;
            }
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            if name.is_empty() || name.contains(['/', '\\', ':']) || name == "." || name == ".." {
                return Err("Source contains an unsafe file path.".to_string());
            }
            if is_sensitive_or_runtime_file(name) {
                continue;
            }
            let target = destination_dir.join(name);
            if ty.is_dir() {
                fs::create_dir_all(&target).map_err(|error| error.to_string())?;
                pending.push((entry.path(), target));
            } else if ty.is_file() {
                copy_regular_file(&entry.path(), &target, budget)?;
            }
        }
    }
    Ok(())
}

fn copy_regular_file(
    source: &Path,
    destination: &Path,
    budget: &mut CopyBudget,
) -> Result<(), String> {
    let metadata =
        fs::symlink_metadata(source).map_err(|_| "Unable to inspect a source file.".to_string())?;
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Ok(());
    }
    if let Some(parent) = destination.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    fs::copy(source, destination)
        .map_err(|_| "Unable to copy a supported source file.".to_string())?;
    let copied_size = fs::metadata(destination)
        .map_err(|_| "Unable to inspect a copied game file.".to_string())?
        .len();
    budget.files += 1;
    budget.bytes = budget.bytes.saturating_add(copied_size);
    if budget.files > MAX_IMPORT_FILES {
        return Err("Source contains too many supported files to import.".to_string());
    }
    if budget.bytes > MAX_IMPORT_BYTES {
        return Err("Supported source files exceed the 20 GB import limit.".to_string());
    }
    Ok(())
}

fn unique_name(app: &AppHandle, proposed: &str) -> Result<String, String> {
    storage::unique_instance_name(app, proposed)
}

#[cfg(test)]
mod tests {
    use super::{
        discover_curseforge, discover_modrinth, discover_official, expand_path_variables,
        is_empty_source_container, is_sensitive_or_runtime_file,
        modrinth_source_directory_from_database, parse_loader_name, profile_icon_from_file,
        safe_profile_icon, safe_version_id, DiscoveryIssue, ImportSource,
    };
    use crate::instances::model::MinecraftLoader;
    use base64::Engine as _;
    use rusqlite::{params, Connection};
    use serde_json::json;
    use std::fs;
    use std::path::PathBuf;
    use uuid::Uuid;

    fn test_directory(label: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!("fable-import-{label}-{}", Uuid::new_v4()));
        fs::create_dir_all(&path).unwrap();
        path
    }

    fn write_json(path: &std::path::Path, value: serde_json::Value) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, serde_json::to_vec(&value).unwrap()).unwrap();
    }

    fn write_supported_file(root: &std::path::Path) {
        fs::create_dir_all(root.join("config")).unwrap();
        fs::write(root.join("config/options.txt"), "renderDistance:12").unwrap();
    }

    fn create_modrinth_database(
        root: &std::path::Path,
        custom_dir: &std::path::Path,
    ) -> Connection {
        let connection = Connection::open(root.join("app.db")).unwrap();
        connection
            .execute_batch(
                "CREATE TABLE settings (id INTEGER PRIMARY KEY, custom_dir TEXT);
                 CREATE TABLE instances (
                     id TEXT PRIMARY KEY,
                     path TEXT NOT NULL,
                     applied_content_set_id TEXT NOT NULL,
                     name TEXT NOT NULL
                 );
                 CREATE TABLE instance_content_sets (
                     id TEXT PRIMARY KEY,
                     instance_id TEXT NOT NULL,
                     game_version TEXT,
                     loader TEXT,
                     loader_version TEXT,
                     status TEXT NOT NULL
                 );",
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO settings (id, custom_dir) VALUES (1, ?1)",
                params![custom_dir.to_string_lossy()],
            )
            .unwrap();
        connection
    }

    #[test]
    fn import_source_payload_names_are_stable() {
        assert_eq!(
            serde_json::to_string(&ImportSource::Curseforge).unwrap(),
            "\"curseforge\""
        );
        assert_eq!(
            serde_json::to_string(&ImportSource::Modrinth).unwrap(),
            "\"modrinth\""
        );
    }

    #[test]
    fn version_ids_reject_path_components() {
        assert!(safe_version_id("1.20.4"));
        assert!(!safe_version_id("../outside"));
        assert!(!safe_version_id(".."));
    }

    #[test]
    fn loader_names_are_provider_specific() {
        assert_eq!(
            parse_loader_name("neoforge"),
            Some(MinecraftLoader::NeoForge)
        );
        assert_eq!(parse_loader_name("mystery"), None);
    }

    #[test]
    fn sensitive_and_runtime_files_are_excluded() {
        assert!(is_sensitive_or_runtime_file("launcher_accounts.json"));
        assert!(is_sensitive_or_runtime_file("client-token.txt"));
        assert!(is_sensitive_or_runtime_file("session.lock"));
        assert!(!is_sensitive_or_runtime_file("options.txt"));
    }

    #[test]
    fn modrinth_discovers_profiles_nested_under_the_app_data_root() {
        let root = test_directory("modrinth");
        let profile = root.join("profiles/profile-1");
        let custom_game = root.join("custom game 世界");
        write_json(
            &profile.join("profile.json"),
            json!({
                "game": "minecraft",
                "name": "Modrinth Pack",
                "gameDir": custom_game.to_string_lossy(),
                "dependencies": {
                    "minecraft": "1.20.4",
                    "fabric-loader": "0.15.11"
                }
            }),
        );
        write_supported_file(&custom_game);

        let profiles = discover_modrinth(&root).unwrap();
        assert_eq!(profiles.len(), 1);
        assert_eq!(profiles[0].public.name, "Modrinth Pack");
        assert!(profiles[0].public.importable);
        assert_eq!(
            profiles[0].game_root.as_deref(),
            Some(custom_game.canonicalize().unwrap().as_path())
        );

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn modrinth_discovers_sqlite_profiles_from_app_data_or_profiles_root() {
        let root = test_directory("modrinth-sqlite");
        let custom_dir = root.join("custom Modrinth data 世界");
        let profile_name = "Fabric pack 世界";
        let profile_path = custom_dir.join("profiles").join(profile_name);
        write_supported_file(&profile_path);
        write_supported_file(&custom_dir.join("outside"));
        fs::create_dir_all(custom_dir.join("profiles/Unsupported loader")).unwrap();

        let connection = create_modrinth_database(&root, &custom_dir);
        connection
            .execute(
                "INSERT INTO instances (id, path, applied_content_set_id, name)
                 VALUES (?1, ?2, ?3, ?4)",
                params![
                    "legacy:fabric-pack",
                    profile_name,
                    "legacy:fabric-pack:default",
                    "Fabric pack 世界"
                ],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO instances (id, path, applied_content_set_id, name)
                 VALUES (?1, ?2, ?3, ?4)",
                params![
                    "legacy:path-traversal",
                    r"..\outside",
                    "legacy:path-traversal:default",
                    "Unsafe path profile"
                ],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO instance_content_sets
                 (id, instance_id, game_version, loader, loader_version, status)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![
                    "legacy:fabric-pack:default",
                    "legacy:fabric-pack",
                    "1.21",
                    "fabric",
                    "0.16.14",
                    "available"
                ],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO instance_content_sets
                 (id, instance_id, game_version, loader, loader_version, status)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![
                    "legacy:path-traversal:default",
                    "legacy:path-traversal",
                    "1.21",
                    "fabric",
                    "0.16.14",
                    "available"
                ],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO instances (id, path, applied_content_set_id, name)
                 VALUES (?1, ?2, ?3, ?4)",
                params![
                    "legacy:unsupported-loader",
                    "Unsupported loader",
                    "legacy:unsupported-loader:default",
                    "Unsupported loader"
                ],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO instance_content_sets
                 (id, instance_id, game_version, loader, loader_version, status)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![
                    "legacy:unsupported-loader:default",
                    "legacy:unsupported-loader",
                    "1.21",
                    "unknown",
                    "1.0",
                    "available"
                ],
            )
            .unwrap();
        drop(connection);

        for selected_root in [root.clone(), custom_dir.join("profiles")] {
            let profiles = discover_modrinth(&selected_root).unwrap();

            assert_eq!(profiles.len(), 3);
            let supported = profiles
                .iter()
                .find(|profile| profile.public.name == "Fabric pack 世界")
                .unwrap();
            assert_eq!(supported.public.minecraft_version.as_deref(), Some("1.21"));
            assert_eq!(supported.public.loader.as_deref(), Some("Fabric"));
            assert_eq!(supported.loader, Some(MinecraftLoader::Fabric));
            assert_eq!(supported.public.loader_version.as_deref(), Some("0.16.14"));
            assert!(supported.public.importable);
            assert_eq!(
                supported.game_root.as_deref(),
                Some(profile_path.canonicalize().unwrap().as_path())
            );
            let traversal = profiles
                .iter()
                .find(|profile| profile.public.name == "Unsafe path profile")
                .unwrap();
            assert!(!traversal.public.importable);
            assert!(traversal.game_root.is_none());
            let unsupported = profiles
                .iter()
                .find(|profile| profile.public.name == "Unsupported loader")
                .unwrap();
            assert!(!unsupported.public.importable);
        }

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn modrinth_database_profile_icons_are_loaded_from_allowed_data_roots() {
        const ICON: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf5sAAAAASUVORK5CYII=";
        let root = test_directory("modrinth-sqlite-icon");
        let custom_dir = root.join("custom data");
        let profile_path = custom_dir.join("profiles/Pack");
        let icon_path = custom_dir.join("icons/pack.png");
        write_supported_file(&profile_path);
        fs::create_dir_all(icon_path.parent().unwrap()).unwrap();
        fs::write(
            &icon_path,
            base64::engine::general_purpose::STANDARD
                .decode(ICON)
                .unwrap(),
        )
        .unwrap();

        let connection = Connection::open(root.join("app.db")).unwrap();
        connection
            .execute_batch(
                "CREATE TABLE settings (id INTEGER PRIMARY KEY, custom_dir TEXT);
                 CREATE TABLE instances (
                     id TEXT PRIMARY KEY,
                     path TEXT NOT NULL,
                     applied_content_set_id TEXT NOT NULL,
                     name TEXT NOT NULL,
                     icon_path TEXT
                 );
                 CREATE TABLE instance_content_sets (
                     id TEXT PRIMARY KEY,
                     instance_id TEXT NOT NULL,
                     game_version TEXT,
                     loader TEXT,
                     loader_version TEXT,
                     status TEXT NOT NULL
                 );",
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO settings (id, custom_dir) VALUES (1, ?1)",
                params![custom_dir.to_string_lossy()],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO instances (id, path, applied_content_set_id, name, icon_path)
                 VALUES ('pack', 'Pack', 'pack:default', 'Pack', ?1)",
                params![icon_path.to_string_lossy()],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO instance_content_sets
                 (id, instance_id, game_version, loader, loader_version, status)
                 VALUES ('pack:default', 'pack', '1.21', 'fabric', '0.16.14', 'available')",
                [],
            )
            .unwrap();
        drop(connection);

        let profiles = discover_modrinth(&root).unwrap();
        let expected = format!("data:image/png;base64,{ICON}");

        assert_eq!(profiles[0].public.icon.as_deref(), Some(expected.as_str()));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn modrinth_detection_uses_configured_profile_directory_even_when_missing() {
        let root = test_directory("modrinth-detection");
        let custom_dir = root.join("custom profile storage");
        let connection = create_modrinth_database(&root, &custom_dir);
        drop(connection);

        let detected = modrinth_source_directory_from_database(&root.join("app.db")).unwrap();

        assert_eq!(detected, custom_dir.join("profiles"));
        assert!(!detected.exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn modrinth_reports_missing_profiles_directory() {
        let root = test_directory("modrinth-missing-profiles");
        let custom_dir = root.join("custom-data");
        fs::create_dir_all(&custom_dir).unwrap();
        drop(create_modrinth_database(&root, &custom_dir));

        assert!(matches!(
            discover_modrinth(&root),
            Err(DiscoveryIssue::ProfileDirectoryMissing)
        ));

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn modrinth_reports_inaccessible_profiles_directory() {
        let root = test_directory("modrinth-inaccessible-profiles");
        let custom_dir = root.join("custom-data");
        fs::create_dir_all(&custom_dir).unwrap();
        fs::write(custom_dir.join("profiles"), "not a directory").unwrap();
        drop(create_modrinth_database(&root, &custom_dir));

        assert!(matches!(
            discover_modrinth(&root),
            Err(DiscoveryIssue::ProfileDirectoryInaccessible)
        ));

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn modrinth_reports_empty_profiles_directory() {
        let root = test_directory("modrinth-empty-profiles");
        let custom_dir = root.join("custom-data");
        fs::create_dir_all(custom_dir.join("profiles")).unwrap();
        drop(create_modrinth_database(&root, &custom_dir));

        assert!(matches!(
            discover_modrinth(&root),
            Err(DiscoveryIssue::ProfilesNotFound)
        ));

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn modrinth_reports_malformed_database_metadata() {
        let root = test_directory("modrinth-malformed-db");
        fs::write(root.join("app.db"), b"not a sqlite database").unwrap();

        assert!(matches!(
            discover_modrinth(&root),
            Err(DiscoveryIssue::MetadataInvalid)
        ));

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn modrinth_reports_unsupported_database_schema() {
        let root = test_directory("modrinth-unsupported-schema");
        let custom_dir = root.join("custom-data");
        fs::create_dir_all(custom_dir.join("profiles")).unwrap();
        let connection = Connection::open(root.join("app.db")).unwrap();
        connection
            .execute(
                "CREATE TABLE settings (id INTEGER PRIMARY KEY, custom_dir TEXT)",
                [],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO settings (id, custom_dir) VALUES (1, ?1)",
                params![custom_dir.to_string_lossy()],
            )
            .unwrap();
        drop(connection);

        assert!(matches!(
            discover_modrinth(&root),
            Err(DiscoveryIssue::UnsupportedFormat)
        ));

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn curseforge_discovers_instances_nested_below_the_minecraft_root() {
        let root = test_directory("curseforge");
        let profile = root.join("Minecraft/Instances/Pack with spaces");
        let custom_game = profile.join("custom game 世界");
        write_json(
            &profile.join("minecraftinstance.json"),
            json!({
                "name": "CurseForge Pack",
                "gameVersion": "1.20.1",
                "gameDir": "custom game 世界",
                "baseModLoader": {
                    "name": "forge",
                    "version": "47.2.0"
                }
            }),
        );
        write_supported_file(&custom_game);

        let (profiles, warnings) = discover_curseforge(&root);
        assert!(warnings.is_empty());
        assert_eq!(profiles.len(), 1);
        assert_eq!(profiles[0].public.name, "CurseForge Pack");
        assert!(profiles[0].public.importable);
        assert_eq!(
            profiles[0].game_root.as_deref(),
            Some(custom_game.canonicalize().unwrap().as_path())
        );

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn official_launcher_resolves_relative_custom_game_directories() {
        let root = test_directory("official");
        let custom_game = root.join("profile data 世界");
        write_supported_file(&custom_game);
        write_json(
            &root.join("launcher_profiles.json"),
            json!({
                "profiles": {
                    "custom-profile": {
                        "name": "Custom Profile",
                        "type": "custom",
                        "lastVersionId": "1.20.4",
                        "gameDir": "profile data 世界"
                    }
                }
            }),
        );
        write_json(
            &root.join("versions/1.20.4/1.20.4.json"),
            json!({"id": "1.20.4"}),
        );

        let (profiles, warnings) = discover_official(&root).unwrap();
        assert!(warnings.is_empty());
        assert_eq!(profiles.len(), 1);
        assert_eq!(profiles[0].public.name, "Custom Profile");
        assert!(profiles[0].public.importable);
        assert_eq!(
            profiles[0].game_root.as_deref(),
            Some(custom_game.canonicalize().unwrap().as_path())
        );

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn official_launcher_returns_valid_raster_profile_icons() {
        const ICON: &str = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf5sAAAAASUVORK5CYII=";
        let root = test_directory("official-icon");
        write_supported_file(&root);
        write_json(
            &root.join("launcher_profiles.json"),
            json!({
                "profiles": {
                    "custom-profile": {
                        "name": "Custom Profile",
                        "type": "custom",
                        "lastVersionId": "1.20.4",
                        "icon": ICON
                    }
                }
            }),
        );
        write_json(
            &root.join("versions/1.20.4/1.20.4.json"),
            json!({"id": "1.20.4"}),
        );

        let (profiles, _) = discover_official(&root).unwrap();

        assert_eq!(profiles[0].public.icon.as_deref(), Some(ICON));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn profile_icons_reject_remote_svg_and_files_outside_allowed_roots() {
        assert!(safe_profile_icon("https://example.invalid/icon.png").is_none());
        assert!(safe_profile_icon("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=").is_none());

        let root = test_directory("profile-icon-boundary");
        let allowed = root.join("allowed");
        let outside = root.join("outside.png");
        fs::create_dir_all(&allowed).unwrap();
        fs::write(
            &outside,
            base64::engine::general_purpose::STANDARD
                .decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf5sAAAAASUVORK5CYII=")
                .unwrap(),
        )
        .unwrap();

        assert!(profile_icon_from_file(&outside.to_string_lossy(), &[allowed.as_path()]).is_none());

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn official_profile_diagnostics_do_not_expose_source_paths() {
        let root = test_directory("official-diagnostics");
        let missing_game = root.join("private profile data 世界");
        write_json(
            &root.join("launcher_profiles.json"),
            json!({
                "profiles": {
                    "missing-game": {
                        "name": "Missing game directory",
                        "type": "custom",
                        "lastVersionId": "1.20.4",
                        "gameDir": missing_game.to_string_lossy()
                    },
                    "missing-version": {
                        "name": "Missing version metadata",
                        "type": "custom",
                        "lastVersionId": "1.20.5"
                    }
                }
            }),
        );
        write_json(
            &root.join("versions/1.20.4/1.20.4.json"),
            json!({"id": "1.20.4"}),
        );

        let (profiles, _) = discover_official(&root).unwrap();
        for profile in profiles {
            let reason = profile
                .public
                .reason
                .expect("profile should be unsupported");
            assert!(!reason.contains(&root.to_string_lossy().to_string()));
        }

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn curseforge_parses_combined_loader_names_from_instance_metadata() {
        let root = test_directory("curseforge-combined-loader");
        let profile = root.join("Instances/Fabric pack");
        write_json(
            &profile.join("minecraftinstance.json"),
            json!({
                "name": "Fabric pack",
                "gameVersion": "1.21",
                "baseModLoader": {
                    "name": "fabric-0.17.2-1.21",
                    "type": 0
                }
            }),
        );
        write_supported_file(&profile);

        let (profiles, warnings) = discover_curseforge(&root);

        assert!(warnings.is_empty());
        assert_eq!(profiles.len(), 1);
        assert!(profiles[0].public.importable);
        assert_eq!(profiles[0].public.loader.as_deref(), Some("Fabric"));
        assert_eq!(profiles[0].public.loader_version.as_deref(), Some("0.17.2"));

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn empty_launcher_instance_containers_are_not_reported_as_missing_installations() {
        let root = test_directory("empty");
        let curseforge = root.join("Instances");
        let modrinth = root.join("profiles");
        fs::create_dir_all(&curseforge).unwrap();
        fs::create_dir_all(&modrinth).unwrap();
        assert!(is_empty_source_container(
            ImportSource::Curseforge,
            &curseforge
        ));
        assert!(is_empty_source_container(ImportSource::Modrinth, &modrinth));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn expands_environment_based_profile_paths() {
        let variable = format!("FABLE_IMPORT_PATH_{}", Uuid::new_v4().simple());
        let expected = std::env::temp_dir().join("profile with spaces");
        std::env::set_var(&variable, &expected);
        assert_eq!(expand_path_variables(&format!("%{variable}%")), expected);
        std::env::remove_var(variable);
    }
}
