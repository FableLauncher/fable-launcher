use super::model::{validate_name, Instance, MinecraftLoader};
use super::storage;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::path::{Component, Path, PathBuf};
use tauri::{AppHandle, Manager};
use uuid::Uuid;

const MAX_METADATA_BYTES: u64 = 2 * 1024 * 1024;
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
                    Err(error) => {
                        reason = Some(format!(
                            "The selected version metadata is unavailable: {error}"
                        ))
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
                reason = Some(format!(
                    "Profile '{name}' game directory is missing or inaccessible: {}",
                    hinted.display()
                ))
            }
            Err(_) => {}
        }
        candidates.push(make_candidate(
            format!("profile:{key}"),
            name,
            version,
            loader,
            loader_version,
            game_root,
            hinted_text,
            reason,
        ));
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
                loader = parse_loader_name(loader_name);
                loader_version = base
                    .get("version")
                    .or_else(|| base.get("forgeVersion"))
                    .and_then(Value::as_str)
                    .map(str::to_string);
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
        candidates.push(make_candidate(
            id,
            name,
            version,
            loader,
            loader_version,
            game_root,
            hint,
            reason,
        ));
    }
    (candidates, Vec::new())
}

fn discover_modrinth(root: &Path) -> (Vec<Discovered>, Vec<String>) {
    let roots = profile_roots(root, "profile.json");
    if roots.is_empty() {
        return (
            Vec::new(),
            vec![
                "No Modrinth profile.json metadata was found in the selected profile directory."
                    .to_string(),
            ],
        );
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
        candidates.push(make_candidate(
            id,
            name,
            version,
            loader,
            loader_version,
            game_root,
            hint,
            reason,
        ));
    }
    (candidates, Vec::new())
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
) -> Result<(PathBuf, Vec<Discovered>, Vec<String>), String> {
    let root = safe_directory(Path::new(source_root))?;
    let (candidates, warnings) = match source {
        ImportSource::Official => discover_official(&root)?,
        ImportSource::Curseforge => discover_curseforge(&root),
        ImportSource::Modrinth => discover_modrinth(&root),
    };
    Ok((root, candidates, warnings))
}

#[tauri::command]
pub async fn discover_launcher_profiles(
    launcher: String,
    source_directory: String,
) -> Result<Vec<LauncherProfile>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let source = launcher_source(&launcher)?;
        let (root, discovered, warnings) = discover_internal(source, &source_directory)?;
        if discovered.is_empty()
            && !warnings.is_empty()
            && !is_empty_source_container(source, &root)
        {
            return Err(warnings.join(" "));
        }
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
    .map_err(|error| format!("Source discovery task failed: {error}"))?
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
pub async fn detect_launcher_import_source(launcher: String) -> Option<String> {
    let source = launcher_source(&launcher).ok()?;
    tauri::async_runtime::spawn_blocking(move || {
        known_source_directories(source)
            .into_iter()
            .find_map(|path| {
                let path = safe_directory(&path).ok()?;
                let marker = match source {
                    ImportSource::Official => None,
                    ImportSource::Curseforge => Some("minecraftinstance.json"),
                    ImportSource::Modrinth => Some("profile.json"),
                };
                let has_profiles =
                    marker.is_some_and(|marker| !profile_roots(&path, marker).is_empty());
                (has_profiles || is_empty_source_container(source, &path)).then_some(path)
            })
            .map(|path| path.to_string_lossy().into_owned())
    })
    .await
    .ok()
    .flatten()
}

fn import_one(
    app: &AppHandle,
    source: ImportSource,
    source_root: &str,
    candidate_id: &str,
    instance_name: &str,
) -> Result<Instance, String> {
    let (_, candidates, _) = discover_internal(source, source_root)?;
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
            None,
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
    tauri::async_runtime::spawn_blocking(move || {
        let source = launcher_source(&launcher)?;
        if profiles.is_empty() {
            return Err("Select at least one supported profile to import.".to_string());
        }
        let existing_names = storage::load_instances(&app)?
            .into_iter()
            .map(|instance| instance.name.to_lowercase())
            .collect::<std::collections::HashSet<_>>();
        let mut names = std::collections::HashSet::new();
        for profile in &profiles {
            let normalized = profile.name.trim().to_lowercase();
            validate_name(&profile.name)?;
            if existing_names.contains(&normalized) {
                return Err(format!(
                    "An instance named '{}' already exists. Choose a different name.",
                    profile.name.trim()
                ));
            }
            if !names.insert(normalized) {
                return Err("Each selected profile must have a unique instance name.".to_string());
            }
            let (_, candidates, _) = discover_internal(source, &profile.source_directory)?;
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

fn safe_candidate_directory(root: &Path, candidate_id: &str) -> Result<PathBuf, String> {
    if candidate_id == "." {
        return Ok(root.to_path_buf());
    }
    let relative = Path::new(candidate_id);
    if relative.is_absolute()
        || relative
            .components()
            .any(|component| !matches!(component, Component::Normal(_)))
        || relative.components().count() != 1
    {
        return Err("Invalid source candidate identifier.".to_string());
    }
    let candidate = root.join(relative);
    let metadata = fs::symlink_metadata(&candidate)
        .map_err(|_| "The selected source profile is unavailable.".to_string())?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err("The selected source profile is not a regular directory.".to_string());
    }
    Ok(candidate)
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
    let name = proposed.trim();
    validate_name(name)?;
    let existing = storage::load_instances(app)?;
    if existing
        .iter()
        .any(|instance| instance.name.eq_ignore_ascii_case(name))
    {
        return Err(
            "An instance with this name already exists. Choose a different name.".to_string(),
        );
    }
    Ok(name.to_string())
}

#[tauri::command]
pub async fn import_library_candidate(
    app: AppHandle,
    source: ImportSource,
    source_root: String,
    candidate_id: String,
    instance_name: Option<String>,
) -> Result<Instance, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (root, candidates, _) = discover_internal(source, &source_root)?;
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
        let source_directory = if source == ImportSource::Official {
            root.clone()
        } else {
            safe_candidate_directory(&root, &candidate_id)?
        };
        let game_root = candidate
            .game_root
            .ok_or_else(|| "The source game directory is unavailable.".to_string())?;
        if !game_root.starts_with(&root) {
            return Err(
                "The profile game directory is outside the selected source root.".to_string(),
            );
        }
        let name = unique_name(
            &app,
            instance_name.as_deref().unwrap_or(&candidate.public.name),
        )?;
        let loader = candidate
            .loader
            .ok_or_else(|| "The profile loader is unsupported.".to_string())?;
        let minecraft_version = candidate
            .public
            .minecraft_version
            .ok_or_else(|| "Minecraft version metadata is unavailable.".to_string())?;
        let loader_version = candidate.public.loader_version.clone();
        let expected_version_id = match source {
            ImportSource::Official => Some(format!("profile:{candidate_id}")),
            _ => None,
        };
        if expected_version_id.is_some() && !candidate_id.starts_with("profile:") {
            return Err("Invalid official launcher profile identifier.".to_string());
        }
        let config = crate::settings::read_launcher_config(&app)?;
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
            let instance = storage::create_instance(
                &app,
                &name,
                &minecraft_version,
                loader,
                loader_version,
                None,
                None,
                memory_min,
                memory_max,
                Some(game_directory.to_string_lossy().into_owned()),
                None,
            )?;
            Ok(instance)
        })();
        if result.is_err() {
            let _ = fs::remove_dir_all(&stage);
            if game_directory.exists() {
                let _ = fs::remove_dir_all(&game_directory);
            }
        }
        let _ = source_directory;
        let _ = expected_version_id;
        result
    })
    .await
    .map_err(|error| format!("Profile import task failed: {error}"))?
}

#[cfg(test)]
mod tests {
    use super::{
        discover_curseforge, discover_modrinth, discover_official, expand_path_variables,
        is_empty_source_container, is_sensitive_or_runtime_file, parse_loader_name,
        safe_version_id, ImportSource,
    };
    use crate::instances::model::MinecraftLoader;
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

        let (profiles, warnings) = discover_modrinth(&root);
        assert!(warnings.is_empty());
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
