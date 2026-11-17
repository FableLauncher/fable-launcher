// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use super::model::{InstalledContent, Instance, InstanceStatus, MinecraftLoader};
use super::storage;
use crate::downloads::{
    download_files, get_modrinth_download, validate_modrinth_download_url, DownloadSpec,
    DownloadUrlPolicy,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use futures_util::{stream, StreamExt};
use reqwest::Url;
use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Cursor;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::AppHandle;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;
use zip::ZipArchive;

use super::archive::ImportPreview;

const MODRINTH_API: &str = "https://api.modrinth.com/v2";
const MAX_MODPACK_ARCHIVE_BYTES: usize = 1024 * 1024 * 1024;
const MAX_INSTANCE_ICON_BYTES: usize = 2 * 1024 * 1024;
const MAX_PACK_INDEX_BYTES: u64 = 4 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES: usize = 20_000;
const MAX_ARCHIVE_BYTES: u64 = 4 * 1024 * 1024 * 1024;
const FABRIC_API_PROJECT_ID: &str = "P7dR8mSH";
const FABRIC_API_CHECK_INTERVAL_SECS: u64 = 24 * 60 * 60;

static ACTIVE_UPDATE_CHECKS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
static ACTIVE_FABRIC_API_CHECKS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
static ACTIVE_LOCAL_MODPACK_NAMES: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();

struct LocalModpackNameReservation {
    normalized_name: String,
    instance_name: String,
}

impl LocalModpackNameReservation {
    fn acquire(app: &AppHandle, proposed: &str) -> Result<Self, String> {
        let active = ACTIVE_LOCAL_MODPACK_NAMES.get_or_init(|| Mutex::new(HashSet::new()));
        let mut active = active
            .lock()
            .map_err(|_| "Unable to reserve the local modpack name.".to_string())?;
        let mut existing = storage::load_instances(app)?
            .into_iter()
            .map(|instance| instance.name)
            .collect::<Vec<_>>();
        existing.extend(active.iter().cloned());
        let name = super::model::unique_instance_name(proposed, &existing)?;
        let normalized = name.to_lowercase();
        active.insert(normalized.clone());
        Ok(Self {
            normalized_name: normalized,
            instance_name: name,
        })
    }
}

impl Drop for LocalModpackNameReservation {
    fn drop(&mut self) {
        if let Some(active) = ACTIVE_LOCAL_MODPACK_NAMES.get() {
            if let Ok(mut active) = active.lock() {
                active.remove(&self.normalized_name);
            }
        }
    }
}

struct UpdateCheckGuard(String);

impl UpdateCheckGuard {
    fn acquire(instance_id: &str) -> Result<Self, String> {
        let active = ACTIVE_UPDATE_CHECKS.get_or_init(|| Mutex::new(HashSet::new()));
        let mut active = active
            .lock()
            .map_err(|_| "Unable to start an update check.".to_string())?;
        if !active.insert(instance_id.to_string()) {
            return Err("An update check is already running for this instance.".to_string());
        }
        Ok(Self(instance_id.to_string()))
    }
}

impl Drop for UpdateCheckGuard {
    fn drop(&mut self) {
        if let Some(active) = ACTIVE_UPDATE_CHECKS.get() {
            if let Ok(mut active) = active.lock() {
                active.remove(&self.0);
            }
        }
    }
}

struct FabricApiCheckGuard(String);

impl FabricApiCheckGuard {
    fn acquire(instance_id: &str) -> Result<Self, String> {
        let active = ACTIVE_FABRIC_API_CHECKS.get_or_init(|| Mutex::new(HashSet::new()));
        let mut active = active
            .lock()
            .map_err(|_| "Unable to start Fabric API setup.".to_string())?;
        if !active.insert(instance_id.to_string()) {
            return Err("Fabric API setup is already running for this instance.".to_string());
        }
        Ok(Self(instance_id.to_string()))
    }
}

impl Drop for FabricApiCheckGuard {
    fn drop(&mut self) {
        if let Some(active) = ACTIVE_FABRIC_API_CHECKS.get() {
            if let Ok(mut active) = active.lock() {
                active.remove(&self.0);
            }
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContentInstallResult {
    pub instance: Instance,
    pub already_installed: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ContentUpdateStatus {
    UpToDate,
    UpdateAvailable,
    UnableToCheck,
    Incompatible,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContentUpdateCheck {
    pub content_id: String,
    pub project_id: String,
    pub content_type: String,
    pub current_version: String,
    pub latest_version_id: Option<String>,
    pub latest_version: Option<String>,
    pub status: ContentUpdateStatus,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompatibleContentVersion {
    pub version_id: String,
    pub version: String,
    pub game_versions: Vec<String>,
    pub loaders: Vec<String>,
    pub version_type: String,
    pub published_at: String,
}

fn latest_compatible_version<'a>(
    versions: &'a [ModrinthVersion],
    instance: &Instance,
    project_type: ProjectType,
) -> Result<Option<&'a ModrinthVersion>, String> {
    let compatible = versions
        .iter()
        .filter(|version| is_compatible(version, instance, project_type))
        .collect::<Vec<_>>();
    let mut installable = Vec::new();
    for version in compatible {
        let file = primary_file(version)?;
        if primary_extension_matches(project_type, &file.filename) {
            installable.push(version);
        }
    }
    let releases = installable
        .iter()
        .copied()
        .filter(|version| version.version_type == "release");
    Ok(releases
        .max_by(|left, right| left.date_published.cmp(&right.date_published))
        .or_else(|| {
            installable
                .into_iter()
                .max_by(|left, right| left.date_published.cmp(&right.date_published))
        }))
}

fn latest_stable_fabric_api_version<'a>(
    versions: &'a [ModrinthVersion],
    instance: &Instance,
) -> Result<Option<&'a ModrinthVersion>, String> {
    let mut installable = versions
        .iter()
        .filter(|version| {
            version.version_type == "release" && is_compatible(version, instance, ProjectType::Mod)
        })
        .filter(|version| {
            primary_file(version)
                .is_ok_and(|file| primary_extension_matches(ProjectType::Mod, &file.filename))
        })
        .collect::<Vec<_>>();
    installable.sort_by(|left, right| left.date_published.cmp(&right.date_published));
    Ok(installable.pop())
}

fn fabric_api_record(instance: &Instance) -> Option<&InstalledContent> {
    instance.installed_content.iter().find(|content| {
        content.provider == "modrinth"
            && content.project_id == FABRIC_API_PROJECT_ID
            && content.content_type == ProjectType::Mod.as_str()
    })
}

fn supports_fabric_api(instance: &Instance) -> bool {
    instance.loader == MinecraftLoader::Fabric
}

fn installed_record_files_exist(instance: &Instance, record: &InstalledContent) -> bool {
    let game_directory = Path::new(&instance.game_directory);
    !record.installed_files.is_empty()
        && record.installed_files.iter().all(|path| {
            safe_relative_path(path).is_ok_and(|relative| game_directory.join(relative).is_file())
        })
}

fn fabric_api_record_has_file(instance: &Instance, record: &InstalledContent) -> bool {
    record
        .installed_files
        .iter()
        .all(|path| safe_relative_path(path).is_ok_and(|relative| relative.starts_with("mods")))
        && installed_record_files_exist(instance, record)
}

fn has_untracked_fabric_api_file(instance: &Instance) -> Result<bool, String> {
    let mods_directory = Path::new(&instance.game_directory).join("mods");
    let entries = match fs::read_dir(&mods_directory) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => {
            return Err(format!(
                "Unable to inspect the Fabric mods directory: {error}"
            ))
        }
    };
    for entry in entries {
        let entry = entry
            .map_err(|error| format!("Unable to inspect the Fabric mods directory: {error}"))?;
        let file_type = entry.file_type().map_err(|error| {
            format!("Unable to inspect a file in the Fabric mods directory: {error}")
        })?;
        if !file_type.is_file() {
            continue;
        }
        let filename = entry.file_name().to_string_lossy().to_ascii_lowercase();
        if filename.starts_with("fabric-api")
            && (filename.ends_with(".jar") || filename.ends_with(".jar.disabled"))
        {
            return Ok(true);
        }
    }
    Ok(false)
}

fn fabric_api_check_is_fresh(instance: &Instance, now: u64) -> bool {
    instance.fabric_api_checked_at.is_some_and(|checked_at| {
        now >= checked_at && now - checked_at < FABRIC_API_CHECK_INTERVAL_SECS
    }) && fabric_api_record(instance)
        .is_some_and(|record| fabric_api_record_has_file(instance, record))
}

fn compatible_content_versions(
    versions: &[ModrinthVersion],
    instance: &Instance,
    project_type: ProjectType,
) -> Result<Vec<CompatibleContentVersion>, String> {
    let mut compatible = Vec::new();
    for version in versions
        .iter()
        .filter(|version| is_compatible(version, instance, project_type))
    {
        let file = primary_file(version)?;
        if primary_extension_matches(project_type, &file.filename) {
            compatible.push(version);
        }
    }
    compatible.sort_by(|left, right| {
        let release_order =
            (right.version_type == "release").cmp(&(left.version_type == "release"));
        release_order.then_with(|| right.date_published.cmp(&left.date_published))
    });
    Ok(compatible
        .into_iter()
        .take(30)
        .map(|version| CompatibleContentVersion {
            version_id: version.id.clone(),
            version: version.version_number.clone(),
            game_versions: version.game_versions.clone(),
            loaders: version.loaders.clone(),
            version_type: version.version_type.clone(),
            published_at: version.date_published.clone(),
        })
        .collect())
}

fn version_matches_installed(record: &InstalledContent, version: &ModrinthVersion) -> bool {
    if record.version_id.is_empty() {
        version.version_number == record.version
    } else {
        version.id == record.version_id
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum ProjectType {
    Mod,
    Modpack,
    ResourcePack,
    Shader,
    DataPack,
    World,
}

impl ProjectType {
    fn parse(value: &str) -> Result<Self, String> {
        match value {
            "mod" => Ok(Self::Mod),
            "modpack" => Ok(Self::Modpack),
            "resourcepack" => Ok(Self::ResourcePack),
            "shader" => Ok(Self::Shader),
            "datapack" => Ok(Self::DataPack),
            "world" => Ok(Self::World),
            _ => Err("Modrinth returned an unsupported content type.".to_string()),
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Mod => "mod",
            Self::Modpack => "modpack",
            Self::ResourcePack => "resourcepack",
            Self::Shader => "shader",
            Self::DataPack => "datapack",
            Self::World => "world",
        }
    }

    fn directory(self) -> &'static str {
        match self {
            Self::Mod => "mods",
            Self::Modpack => "modpacks",
            Self::ResourcePack => "resourcepacks",
            Self::Shader => "shaderpacks",
            Self::DataPack => "datapacks",
            Self::World => "saves",
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
struct ModrinthProject {
    id: String,
    project_type: String,
    #[serde(default)]
    all_project_types: Vec<String>,
    title: String,
    icon_url: Option<String>,
    team: Option<String>,
    #[serde(skip)]
    author: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ModrinthTeamMember {
    role: String,
    user: ModrinthUser,
}

#[derive(Debug, Deserialize)]
struct ModrinthUser {
    username: String,
    name: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
struct ModrinthVersion {
    id: String,
    project_id: Option<String>,
    name: String,
    version_number: String,
    game_versions: Vec<String>,
    loaders: Vec<String>,
    files: Vec<ModrinthFile>,
    #[serde(default)]
    version_type: String,
    #[serde(default)]
    date_published: String,
    #[serde(default)]
    dependencies: Vec<ModrinthDependency>,
}

#[derive(Debug, Clone, Deserialize)]
struct ModrinthFile {
    filename: String,
    url: String,
    primary: bool,
    size: u64,
    hashes: HashMap<String, String>,
}

#[derive(Debug, Clone, Deserialize)]
struct ModrinthDependency {
    project_id: Option<String>,
    version_id: Option<String>,
    dependency_type: String,
}

#[derive(Debug, Deserialize)]
struct PackIndex {
    #[serde(rename = "formatVersion")]
    format_version: u32,
    game: String,
    dependencies: HashMap<String, String>,
    files: Vec<PackFile>,
    #[serde(default = "default_overrides")]
    overrides: String,
    #[serde(rename = "client-overrides")]
    client_overrides: Option<String>,
}

fn parse_pack_index_archive<R: Read + std::io::Seek>(
    archive: &mut ZipArchive<R>,
) -> Result<PackIndex, String> {
    if archive.len() > MAX_ARCHIVE_ENTRIES {
        return Err("Modrinth modpack contains too many archive entries.".to_string());
    }
    let mut seen = HashSet::new();
    let mut index_number = None;
    let mut expanded_size = 0u64;
    for number in 0..archive.len() {
        let entry = archive
            .by_index(number)
            .map_err(|_| "Modrinth modpack archive is invalid.".to_string())?;
        let name = entry.name();
        if entry.enclosed_name().is_none()
            || name.contains(['\\', ':'])
            || name.starts_with('/')
            || entry
                .unix_mode()
                .is_some_and(|mode| mode & 0o170000 == 0o120000)
        {
            return Err("Modrinth modpack archive contains an unsafe entry.".to_string());
        }
        if !seen.insert(name.to_ascii_lowercase()) {
            return Err("Modrinth modpack archive contains duplicate paths.".to_string());
        }
        if !entry.is_dir() {
            expanded_size = expanded_size.saturating_add(entry.size());
            if expanded_size > MAX_ARCHIVE_BYTES {
                return Err(
                    "Modrinth modpack archive exceeds the extraction size limit.".to_string(),
                );
            }
            if name == "modrinth.index.json" {
                if entry.size() > MAX_PACK_INDEX_BYTES {
                    return Err("Modrinth modpack index exceeds the accepted size.".to_string());
                }
                index_number = Some(number);
            }
        }
    }
    let index_number = index_number
        .ok_or_else(|| "Modrinth modpack is missing modrinth.index.json.".to_string())?;
    let entry = archive
        .by_index(index_number)
        .map_err(|_| "Modrinth modpack index is invalid.".to_string())?;
    let mut index_bytes = Vec::with_capacity(entry.size() as usize);
    entry
        .take(MAX_PACK_INDEX_BYTES + 1)
        .read_to_end(&mut index_bytes)
        .map_err(|error| error.to_string())?;
    if index_bytes.len() as u64 > MAX_PACK_INDEX_BYTES {
        return Err("Modrinth modpack index exceeds the accepted size.".to_string());
    }
    serde_json::from_slice(&index_bytes)
        .map_err(|_| "Modrinth modpack index is invalid.".to_string())
}

fn parse_pack_index_bytes(bytes: &[u8]) -> Result<PackIndex, String> {
    let mut archive = ZipArchive::new(Cursor::new(bytes))
        .map_err(|_| "Modrinth modpack archive is invalid.".to_string())?;
    parse_pack_index_archive(&mut archive)
}

fn default_overrides() -> String {
    "overrides".to_string()
}

#[derive(Debug, Deserialize)]
struct PackFile {
    path: String,
    hashes: HashMap<String, String>,
    downloads: Vec<String>,
    #[serde(rename = "fileSize")]
    file_size: u64,
    #[serde(default)]
    env: PackEnvironment,
}

#[derive(Debug, Default, Deserialize)]
struct PackEnvironment {
    client: Option<String>,
}

#[derive(Debug, Clone)]
struct PendingFile {
    staged: PathBuf,
    destination: String,
    sha1: String,
    size: u64,
}

#[derive(Debug, Clone)]
struct PackContentCandidate {
    project_type: ProjectType,
    sha1: String,
    destination: String,
    download_url: String,
}

#[derive(Debug, Clone)]
struct PackContentMetadata {
    project_type: ProjectType,
    project_id: String,
    version_id: String,
    destination: String,
}

#[derive(Debug, Clone)]
struct ProjectInstall {
    project: ModrinthProject,
    version: ModrinthVersion,
    project_type: ProjectType,
    optional: bool,
    files: Vec<(ModrinthFile, String)>,
}

async fn request_json<T: for<'de> Deserialize<'de>>(
    client: &reqwest::Client,
    url: String,
    cancellation: &CancellationToken,
) -> Result<T, String> {
    if cancellation.is_cancelled() {
        return Err("Installation cancelled.".to_string());
    }
    let response = tokio::select! {
        _ = cancellation.cancelled() => return Err("Installation cancelled.".to_string()),
        response = client.get(url).send() => response.map_err(|error| format!("Modrinth request failed: {error}"))?,
    }
    .error_for_status()
    .map_err(|error| format!("Modrinth request failed: {error}"))?;
    tokio::select! {
        _ = cancellation.cancelled() => Err("Installation cancelled.".to_string()),
        body = response.json::<T>() => body.map_err(|error| format!("Modrinth metadata is invalid: {error}")),
    }
}

fn modrinth_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(15))
        .timeout(std::time::Duration::from_secs(45))
        .user_agent(concat!("Fable Launcher/", env!("CARGO_PKG_VERSION")))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|error| error.to_string())
}

fn validate_identifier(value: &str) -> Result<(), String> {
    if value.is_empty()
        || value.len() > 128
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    {
        return Err("Modrinth returned an invalid project or version identifier.".to_string());
    }
    Ok(())
}

fn modrinth_url(segments: &[&str]) -> Result<String, String> {
    let mut url = Url::parse(MODRINTH_API).map_err(|error| error.to_string())?;
    {
        let mut path = url
            .path_segments_mut()
            .map_err(|_| "Unable to construct a Modrinth API URL.".to_string())?;
        for segment in segments {
            path.push(segment);
        }
    }
    Ok(url.to_string())
}

fn safe_relative_path(value: &str) -> Result<PathBuf, String> {
    if value.is_empty() || value.contains(['\\', ':']) || value.starts_with('/') {
        return Err("Content archive contains an unsafe file path.".to_string());
    }
    let path = Path::new(value);
    if path
        .components()
        .any(|component| !matches!(component, Component::Normal(_)))
    {
        return Err("Content archive contains an unsafe file path.".to_string());
    }
    Ok(path.to_path_buf())
}

fn safe_file_name(value: &str) -> Result<&str, String> {
    let path = Path::new(value);
    if value.is_empty()
        || value.contains(['/', '\\', ':'])
        || value.chars().any(char::is_control)
        || path.components().count() != 1
        || !matches!(path.components().next(), Some(Component::Normal(_)))
    {
        return Err("Modrinth returned an unsafe filename.".to_string());
    }
    Ok(value)
}

fn loader_coordinate(loader: &MinecraftLoader) -> &'static str {
    match loader {
        MinecraftLoader::Vanilla => "minecraft",
        MinecraftLoader::Fabric => "fabric",
        MinecraftLoader::Forge => "forge",
        MinecraftLoader::NeoForge => "neoforge",
        MinecraftLoader::Quilt => "quilt",
    }
}

fn is_compatible(
    version: &ModrinthVersion,
    instance: &Instance,
    project_type: ProjectType,
) -> bool {
    if !version
        .game_versions
        .iter()
        .any(|value| value == &instance.minecraft_version)
    {
        return false;
    }
    match project_type {
        ProjectType::Mod | ProjectType::Modpack => version
            .loaders
            .iter()
            .any(|loader| loader.eq_ignore_ascii_case(loader_coordinate(&instance.loader))),
        ProjectType::DataPack => version
            .loaders
            .iter()
            .any(|loader| loader.eq_ignore_ascii_case("datapack")),
        ProjectType::ResourcePack | ProjectType::Shader | ProjectType::World => true,
    }
}

#[cfg(test)]
fn dependency_ids<'a>(version: &'a ModrinthVersion, dependency_type: &str) -> HashSet<&'a str> {
    version
        .dependencies
        .iter()
        .filter(|dependency| dependency.dependency_type == dependency_type)
        .filter_map(|dependency| dependency.project_id.as_deref())
        .collect()
}

#[cfg(test)]
fn declares_incompatible(version: &ModrinthVersion, project_id: &str, version_id: &str) -> bool {
    version.dependencies.iter().any(|dependency| {
        dependency.dependency_type == "incompatible"
            && dependency.project_id.as_deref() == Some(project_id)
            && dependency
                .version_id
                .as_deref()
                .map_or(true, |incompatible_version| {
                    incompatible_version == version_id
                })
    })
}

async fn dependency_project_id(
    client: &reqwest::Client,
    dependency: &ModrinthDependency,
    cancellation: &CancellationToken,
) -> Result<String, String> {
    if let Some(project_id) = dependency.project_id.as_ref() {
        return Ok(project_id.clone());
    }
    let version_id = dependency
        .version_id
        .as_deref()
        .ok_or_else(|| "A Modrinth dependency has neither a project nor version ID.".to_string())?;
    let version = fetch_version(client, version_id, cancellation).await?;
    version
        .project_id
        .ok_or_else(|| format!("Modrinth dependency version {version_id} has no project ID."))
}

async fn declares_incompatible_with(
    client: &reqwest::Client,
    version: &ModrinthVersion,
    project_id: &str,
    version_id: &str,
    cancellation: &CancellationToken,
) -> Result<bool, String> {
    for dependency in version
        .dependencies
        .iter()
        .filter(|dependency| dependency.dependency_type == "incompatible")
    {
        let dependency_project_id = dependency_project_id(client, dependency, cancellation).await?;
        if dependency_project_id == project_id
            && dependency
                .version_id
                .as_deref()
                .map_or(true, |incompatible_version| {
                    incompatible_version == version_id
                })
        {
            return Ok(true);
        }
    }
    Ok(false)
}

async fn fetch_project(
    client: &reqwest::Client,
    project_id: &str,
    cancellation: &CancellationToken,
) -> Result<ModrinthProject, String> {
    let mut project = fetch_project_metadata(client, project_id, cancellation).await?;
    if let Some(team) = project.team.as_deref() {
        if let Ok(members) = request_json::<Vec<ModrinthTeamMember>>(
            client,
            modrinth_url(&["team", team, "members"])?,
            cancellation,
        )
        .await
        {
            project.author = members
                .iter()
                .find(|member| member.role == "owner")
                .map(|member| {
                    member
                        .user
                        .name
                        .clone()
                        .unwrap_or_else(|| member.user.username.clone())
                })
                .or_else(|| {
                    members.first().map(|member| {
                        member
                            .user
                            .name
                            .clone()
                            .unwrap_or_else(|| member.user.username.clone())
                    })
                });
        } else if cancellation.is_cancelled() {
            return Err("Installation cancelled.".to_string());
        }
    }
    Ok(project)
}

async fn fetch_project_metadata(
    client: &reqwest::Client,
    project_id: &str,
    cancellation: &CancellationToken,
) -> Result<ModrinthProject, String> {
    validate_identifier(project_id)?;
    let mut project: ModrinthProject = request_json(
        client,
        modrinth_url(&["project", project_id])?,
        cancellation,
    )
    .await?;
    if project.id != project_id {
        return Err("Modrinth project response did not match the requested project.".to_string());
    }
    if !project
        .all_project_types
        .iter()
        .any(|kind| kind == &project.project_type)
    {
        project.all_project_types.push(project.project_type.clone());
    }
    Ok(project)
}

async fn fetch_version(
    client: &reqwest::Client,
    version_id: &str,
    cancellation: &CancellationToken,
) -> Result<ModrinthVersion, String> {
    validate_identifier(version_id)?;
    let version: ModrinthVersion = request_json(
        client,
        modrinth_url(&["version", version_id])?,
        cancellation,
    )
    .await?;
    if version.id != version_id {
        return Err("Modrinth version response did not match the requested version.".to_string());
    }
    Ok(version)
}

fn modrinth_ids_from_file_url(value: &str) -> Option<(String, String)> {
    let url = Url::parse(value).ok()?;
    if url.host_str()? != "cdn.modrinth.com" {
        return None;
    }
    let segments = url.path_segments()?.collect::<Vec<_>>();
    let data_index = segments.iter().position(|segment| *segment == "data")?;
    let project_id = *segments.get(data_index + 1)?;
    let version_index = segments
        .iter()
        .enumerate()
        .skip(data_index + 2)
        .find_map(|(index, segment)| (*segment == "versions").then_some(index))?;
    let version_id = *segments.get(version_index + 1)?;
    validate_identifier(project_id).ok()?;
    validate_identifier(version_id).ok()?;
    Some((project_id.to_string(), version_id.to_string()))
}

async fn resolve_modrinth_file_ids(
    client: &reqwest::Client,
    candidate: &PackContentCandidate,
    cancellation: &CancellationToken,
) -> Result<(String, String), String> {
    if let Some(ids) = modrinth_ids_from_file_url(&candidate.download_url) {
        return Ok(ids);
    }
    let mut url = Url::parse(&modrinth_url(&["version_file", &candidate.sha1])?)
        .map_err(|error| error.to_string())?;
    url.query_pairs_mut().append_pair("algorithm", "sha1");
    let version: ModrinthVersion = request_json(client, url.to_string(), cancellation).await?;
    let project_id = version
        .project_id
        .ok_or_else(|| "Modrinth file metadata did not include its project ID.".to_string())?;
    validate_identifier(&project_id)?;
    validate_identifier(&version.id)?;
    Ok((project_id, version.id))
}

async fn resolve_pack_file_metadata(
    client: &reqwest::Client,
    candidates: &[PackContentCandidate],
    cancellation: &CancellationToken,
) -> HashMap<String, (String, String)> {
    let mut unique = HashMap::<String, PackContentCandidate>::new();
    for candidate in candidates {
        unique
            .entry(candidate.sha1.clone())
            .or_insert_with(|| candidate.clone());
    }
    stream::iter(unique.into_values().map(|candidate| {
        let client = client.clone();
        let cancellation = cancellation.clone();
        async move {
            let hash = candidate.sha1.clone();
            (
                hash,
                resolve_modrinth_file_ids(&client, &candidate, &cancellation).await,
            )
        }
    }))
    .buffer_unordered(4)
    .filter_map(|(hash, result)| async move {
        match result {
            Ok(ids) => Some((hash, ids)),
            Err(error) => {
                eprintln!("Unable to resolve Modrinth modpack content metadata: {error}");
                None
            }
        }
    })
    .collect()
    .await
}

fn modrinth_pack_content_type(destination: &str) -> Option<ProjectType> {
    let path = destination.to_ascii_lowercase();
    if path.starts_with("mods/") {
        Some(ProjectType::Mod)
    } else if path.starts_with("resourcepacks/") {
        Some(ProjectType::ResourcePack)
    } else if path.starts_with("shaderpacks/") {
        Some(ProjectType::Shader)
    } else if path.split('/').any(|segment| segment == "datapacks") && path.starts_with("saves/") {
        Some(ProjectType::DataPack)
    } else {
        None
    }
}

async fn resolve_modpack_content_records(
    app: &AppHandle,
    client: &reqwest::Client,
    instance: &Instance,
    candidates: Vec<PackContentCandidate>,
    cancellation: &CancellationToken,
) -> Result<Vec<InstalledContent>, String> {
    let resolved_files = resolve_pack_file_metadata(client, &candidates, cancellation).await;
    if cancellation.is_cancelled() {
        return Err("Installation cancelled.".to_string());
    }
    let metadata = candidates
        .into_iter()
        .filter_map(|candidate| {
            resolved_files
                .get(&candidate.sha1)
                .map(|(project_id, version_id)| PackContentMetadata {
                    project_type: candidate.project_type,
                    project_id: project_id.clone(),
                    version_id: version_id.clone(),
                    destination: candidate.destination,
                })
        })
        .collect::<Vec<_>>();
    let version_ids = metadata
        .iter()
        .map(|item| item.version_id.clone())
        .collect::<HashSet<_>>();
    let project_ids = metadata
        .iter()
        .map(|item| item.project_id.clone())
        .collect::<HashSet<_>>();
    let version_results = stream::iter(version_ids.into_iter().map(|version_id| {
        let client = client.clone();
        let cancellation = cancellation.clone();
        async move {
            let result = fetch_version(&client, &version_id, &cancellation).await;
            (version_id, result)
        }
    }))
    .buffer_unordered(6)
    .collect::<Vec<_>>()
    .await;
    let project_results = stream::iter(project_ids.into_iter().map(|project_id| {
        let client = client.clone();
        let cancellation = cancellation.clone();
        async move {
            let result = fetch_project_metadata(&client, &project_id, &cancellation).await;
            (project_id, result)
        }
    }))
    .buffer_unordered(4)
    .collect::<Vec<_>>()
    .await;
    let mut versions = HashMap::new();
    for (id, result) in version_results {
        match result {
            Ok(version) => {
                versions.insert(id, version);
            }
            Err(error) => eprintln!("Unable to resolve Modrinth version {id}: {error}"),
        }
    }
    let mut projects = HashMap::new();
    for (id, result) in project_results {
        match result {
            Ok(project) => {
                projects.insert(id, project);
            }
            Err(error) => eprintln!("Unable to resolve Modrinth project {id}: {error}"),
        }
    }
    if cancellation.is_cancelled() {
        return Err("Installation cancelled.".to_string());
    }
    let mut grouped = HashMap::<
        (ProjectType, String, String),
        (ModrinthProject, ModrinthVersion, Vec<String>),
    >::new();
    for item in metadata {
        let (Some(project), Some(version)) = (
            projects.get(&item.project_id),
            versions.get(&item.version_id),
        ) else {
            continue;
        };
        if project.id != item.project_id
            || version.id != item.version_id
            || version.project_id.as_deref() != Some(item.project_id.as_str())
            || (project.project_type != item.project_type.as_str()
                && !project
                    .all_project_types
                    .iter()
                    .any(|kind| kind == item.project_type.as_str()))
        {
            eprintln!(
                "Modrinth metadata did not match modpack content project {} version {}",
                item.project_id, item.version_id
            );
            continue;
        }
        let key = (
            item.project_type,
            item.project_id.clone(),
            item.version_id.clone(),
        );
        grouped
            .entry(key)
            .or_insert_with(|| (project.clone(), version.clone(), Vec::new()))
            .2
            .push(item.destination);
    }
    let mut icon_cache = HashMap::new();
    for (_, (project, _, _)) in &grouped {
        if icon_cache.contains_key(&project.id) {
            continue;
        }
        let icon = match fetch_project_icon(app, &project.id, project.icon_url.as_deref()).await {
            Ok(icon) => icon,
            Err(error) => {
                eprintln!(
                    "Unable to cache the Modrinth icon for {} ({}): {error}",
                    project.title, project.id
                );
                None
            }
        };
        icon_cache.insert(project.id.clone(), icon);
    }
    let mut records = Vec::with_capacity(grouped.len());
    for ((project_type, _, _), (project, version, files)) in grouped {
        let mut record = install_record(instance, &project, &version, project_type, files, None);
        record.icon_data = icon_cache.get(&project.id).cloned().flatten();
        records.push(record);
    }
    Ok(records)
}

fn primary_file(version: &ModrinthVersion) -> Result<ModrinthFile, String> {
    let file = version
        .files
        .iter()
        .find(|file| file.primary)
        .or_else(|| version.files.first())
        .ok_or_else(|| "The selected Modrinth version has no downloadable file.".to_string())?;
    safe_file_name(&file.filename)?;
    validate_modrinth_download_url(&file.url)?;
    if file.size == 0 {
        return Err("Modrinth file metadata is missing its size.".to_string());
    }
    let sha1 = file
        .hashes
        .get("sha1")
        .filter(|hash| hash.len() == 40 && hash.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .cloned()
        .ok_or_else(|| "Modrinth file metadata is missing a valid SHA-1 checksum.".to_string())?;
    let mut file = file.clone();
    file.hashes.insert("sha1".to_string(), sha1);
    Ok(file)
}

fn primary_modpack_file(version: &ModrinthVersion) -> Result<ModrinthFile, String> {
    let file = version
        .files
        .iter()
        .find(|file| {
            file.primary && primary_extension_matches(ProjectType::Modpack, &file.filename)
        })
        .or_else(|| {
            version
                .files
                .iter()
                .find(|file| primary_extension_matches(ProjectType::Modpack, &file.filename))
        })
        .ok_or_else(|| "The selected Modrinth version has no .mrpack archive.".to_string())?;
    safe_file_name(&file.filename)?;
    Ok(file.clone())
}

fn primary_extension_matches(project_type: ProjectType, filename: &str) -> bool {
    let filename = filename.to_ascii_lowercase();
    match project_type {
        ProjectType::Mod => filename.ends_with(".jar"),
        ProjectType::Modpack => filename.ends_with(".mrpack"),
        ProjectType::ResourcePack
        | ProjectType::Shader
        | ProjectType::DataPack
        | ProjectType::World => filename.ends_with(".zip"),
    }
}

fn content_target(
    project_type: ProjectType,
    filename: &str,
    world_name: Option<&str>,
) -> Result<String, String> {
    safe_file_name(filename)?;
    if project_type == ProjectType::DataPack {
        let world_name =
            world_name.ok_or_else(|| "Select a world for this data pack.".to_string())?;
        safe_file_name(world_name)?;
        return Ok(format!("saves/{world_name}/datapacks/{filename}"));
    }
    Ok(format!("{}/{filename}", project_type.directory()))
}

fn content_update_target(
    project_type: ProjectType,
    filename: &str,
    world_name: Option<&str>,
    enabled: Option<bool>,
) -> Result<String, String> {
    let mut target = content_target(project_type, filename, world_name)?;
    if project_type == ProjectType::Mod && enabled == Some(false) {
        target.push_str(".disabled");
    }
    Ok(target)
}

fn validate_world_target(root: &Path, world_name: &str) -> Result<(), String> {
    safe_file_name(world_name)?;
    let saves = root.join("saves");
    let saves_meta = fs::symlink_metadata(&saves)
        .map_err(|_| "The selected instance has no worlds directory.".to_string())?;
    if saves_meta.file_type().is_symlink() || !saves_meta.is_dir() {
        return Err("The selected worlds directory is not safe.".to_string());
    }
    let saves = saves
        .canonicalize()
        .map_err(|_| "Unable to access worlds in this instance.".to_string())?;
    if !saves.starts_with(root) {
        return Err("The worlds directory is outside this instance.".to_string());
    }
    let world = saves.join(world_name);
    let metadata = fs::symlink_metadata(&world)
        .map_err(|_| "The selected world no longer exists.".to_string())?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err("The selected world is not a safe directory.".to_string());
    }
    if !world
        .canonicalize()
        .is_ok_and(|path| path.starts_with(&saves))
    {
        return Err("The selected world is outside this instance.".to_string());
    }
    Ok(())
}

fn checksum_and_size(path: &Path) -> Result<(String, u64), String> {
    let mut file = fs::File::open(path).map_err(|error| error.to_string())?;
    let mut hasher = Sha1::new();
    let mut buffer = [0u8; 64 * 1024];
    let mut size = 0u64;
    loop {
        let count = file.read(&mut buffer).map_err(|error| error.to_string())?;
        if count == 0 {
            break;
        }
        hasher.update(&buffer[..count]);
        size = size.saturating_add(count as u64);
    }
    Ok((format!("{:x}", hasher.finalize()), size))
}

fn verify_pending_file(file: &PendingFile) -> Result<(), String> {
    safe_relative_path(&file.destination)?;
    let (hash, size) = checksum_and_size(&file.staged)?;
    if size != file.size || !hash.eq_ignore_ascii_case(&file.sha1) {
        return Err(format!(
            "Staged content file {} failed integrity validation.",
            file.destination
        ));
    }
    Ok(())
}

fn canonical_game_root(instance: &Instance) -> Result<PathBuf, String> {
    let root = PathBuf::from(&instance.game_directory)
        .canonicalize()
        .map_err(|_| "The instance directory is unavailable.".to_string())?;
    if !root.is_dir() {
        return Err("The instance directory is unavailable.".to_string());
    }
    Ok(root)
}

fn validate_pack_dependencies(index: &PackIndex, instance: &Instance) -> Result<(), String> {
    if index.format_version != 1 || index.game != "minecraft" {
        return Err("Unsupported Modrinth modpack manifest format.".to_string());
    }
    let minecraft = index
        .dependencies
        .get("minecraft")
        .ok_or_else(|| "Modrinth modpack manifest is missing its Minecraft version.".to_string())?;
    if minecraft != &instance.minecraft_version {
        return Err(format!(
            "Modpack requires Minecraft {minecraft}, not {}.",
            instance.minecraft_version
        ));
    }
    let loader_key = match instance.loader {
        MinecraftLoader::Vanilla => None,
        MinecraftLoader::Fabric => Some("fabric-loader"),
        MinecraftLoader::Forge => Some("forge"),
        MinecraftLoader::NeoForge => Some("neoforge"),
        MinecraftLoader::Quilt => Some("quilt-loader"),
    };
    let declares_loader = index.dependencies.keys().any(|key| {
        matches!(
            key.as_str(),
            "fabric-loader" | "forge" | "neoforge" | "quilt-loader"
        )
    });
    if declares_loader {
        let key = loader_key.ok_or_else(|| "This modpack requires a mod loader.".to_string())?;
        if !index.dependencies.contains_key(key) {
            return Err(format!(
                "Modpack does not support {}.",
                instance.loader.display_name()
            ));
        }
        let required_loader = index.dependencies.get(key).unwrap();
        let loader_version_matches = if instance.loader == MinecraftLoader::Forge {
            let minecraft_prefix = format!("{}-", instance.minecraft_version);
            let selected = instance
                .loader_version
                .as_deref()
                .map(|version| version.strip_prefix(&minecraft_prefix).unwrap_or(version));
            let required = required_loader
                .strip_prefix(&minecraft_prefix)
                .unwrap_or(required_loader);
            selected == Some(required)
        } else {
            instance.loader_version.as_deref() == Some(required_loader.as_str())
        };
        if !loader_version_matches {
            return Err(format!(
                "Modpack requires {} {required_loader}.",
                instance.loader.display_name()
            ));
        }
    } else if loader_key.is_some() {
        return Err(
            "Modrinth modpack does not declare the selected instance's loader.".to_string(),
        );
    }
    Ok(())
}

fn validate_pack_file(file: &PackFile) -> Result<String, String> {
    safe_relative_path(&file.path)?;
    if file.downloads.is_empty() {
        return Err(format!(
            "Modpack file {} is missing download metadata.",
            file.path
        ));
    }
    let sha1 = file
        .hashes
        .get("sha1")
        .filter(|hash| hash.len() == 40 && hash.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .cloned()
        .ok_or_else(|| {
            format!(
                "Modpack file {} is missing a valid SHA-1 checksum.",
                file.path
            )
        })?;
    for url in &file.downloads {
        validate_modrinth_download_url(url)?;
    }
    Ok(sha1)
}

fn download_urls_for_pack(file: &PackFile) -> Result<Vec<String>, String> {
    validate_pack_file(file)?;
    Ok(file.downloads.clone())
}

fn install_record(
    instance: &Instance,
    project: &ModrinthProject,
    version: &ModrinthVersion,
    project_type: ProjectType,
    files: Vec<String>,
    world_name: Option<String>,
) -> InstalledContent {
    let file_name = files
        .first()
        .and_then(|path| Path::new(path).file_name())
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| version.id.clone());
    InstalledContent {
        id: if project_type == ProjectType::DataPack {
            format!(
                "modrinth:{}:{}:{}:{}",
                project_type.as_str(),
                project.id,
                version.id,
                world_name.as_deref().unwrap_or_default()
            )
        } else {
            format!(
                "modrinth:{}:{}:{}",
                project_type.as_str(),
                project.id,
                version.id
            )
        },
        content_type: project_type.as_str().to_string(),
        provider: "modrinth".to_string(),
        project_id: project.id.clone(),
        name: project.title.clone(),
        version: version.version_number.clone(),
        version_name: version.name.clone(),
        version_id: version.id.clone(),
        minecraft_version: instance.minecraft_version.clone(),
        loader: loader_coordinate(&instance.loader).to_string(),
        author: project.author.clone(),
        icon_url: project.icon_url.clone(),
        icon_data: None,
        file_name,
        installed_files: files,
        world_name,
        installed_at: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |time| time.as_secs()),
        enabled: if project_type == ProjectType::Mod {
            Some(true)
        } else {
            None
        },
        update_available: false,
    }
}

fn validate_destination(root: &Path, relative: &str) -> Result<PathBuf, String> {
    let relative = safe_relative_path(relative)?;
    let first = relative
        .components()
        .next()
        .and_then(|component| match component {
            Component::Normal(name) => name.to_str(),
            _ => None,
        })
        .ok_or_else(|| "Content installation contains an unsafe path.".to_string())?;
    if matches!(
        first.to_ascii_lowercase().as_str(),
        "versions" | "libraries" | "assets" | ".fable-launcher"
    ) || relative == Path::new("instance.json")
    {
        return Err("Content archive targets a protected launcher path.".to_string());
    }
    let destination = root.join(relative);
    if destination.exists() {
        let metadata = fs::symlink_metadata(&destination)
            .map_err(|_| "Unable to inspect the content destination.".to_string())?;
        if metadata.file_type().is_symlink() || !metadata.is_file() {
            return Err("Content destination is not a regular file.".to_string());
        }
        if !destination
            .canonicalize()
            .is_ok_and(|path| path.starts_with(root))
        {
            return Err("Content destination is outside this instance.".to_string());
        }
    }
    Ok(destination)
}

fn create_safe_parent(root: &Path, relative: &str) -> Result<PathBuf, String> {
    let relative = safe_relative_path(relative)?;
    let parent = relative
        .parent()
        .ok_or_else(|| "Content path is missing its parent directory.".to_string())?;
    let mut current = root.to_path_buf();
    for component in parent.components() {
        let Component::Normal(name) = component else {
            return Err("Content path contains an unsafe directory.".to_string());
        };
        current.push(name);
        match fs::symlink_metadata(&current) {
            Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_dir() => {
                return Err("Content installation encountered an unsafe directory.".to_string());
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                fs::create_dir(&current).map_err(|error| error.to_string())?;
            }
            Err(error) => return Err(error.to_string()),
        }
        if !current
            .canonicalize()
            .is_ok_and(|path| path.starts_with(root))
        {
            return Err("Content directory resolves outside this instance.".to_string());
        }
    }
    Ok(current)
}

fn extract_zip_entries<F>(
    archive_path: &Path,
    destination_root: &Path,
    mut include: F,
) -> Result<Vec<(PathBuf, String)>, String>
where
    F: FnMut(&str) -> Option<String>,
{
    let file = fs::File::open(archive_path).map_err(|error| error.to_string())?;
    let mut archive =
        ZipArchive::new(file).map_err(|_| "Content archive is invalid.".to_string())?;
    if archive.len() > MAX_ARCHIVE_ENTRIES {
        return Err("Content archive has too many entries.".to_string());
    }
    let mut total_size = 0u64;
    let mut extracted = Vec::new();
    let mut seen = HashSet::new();
    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .map_err(|_| "Content archive is invalid.".to_string())?;
        let raw_name = entry.name().to_string();
        if entry.enclosed_name().is_none() {
            return Err("Content archive contains an unsafe file path.".to_string());
        }
        if raw_name.contains(['\\', ':']) || raw_name.starts_with('/') {
            return Err("Content archive contains an unsafe file path.".to_string());
        }
        if entry
            .unix_mode()
            .is_some_and(|mode| mode & 0o170000 == 0o120000)
        {
            return Err("Content archive contains a symbolic link.".to_string());
        }
        if entry.is_dir() {
            continue;
        }
        total_size = total_size.saturating_add(entry.size());
        if total_size > MAX_ARCHIVE_BYTES {
            return Err("Content archive exceeds the extraction size limit.".to_string());
        }
        let Some(destination_name) = include(&raw_name) else {
            continue;
        };
        let destination_relative = safe_relative_path(&destination_name)?;
        let key = destination_relative.to_string_lossy().to_lowercase();
        if !seen.insert(key) {
            return Err("Content archive contains duplicate file paths.".to_string());
        }
        let path = destination_root.join(&destination_relative);
        let parent = path
            .parent()
            .ok_or_else(|| "Content archive contains an invalid filename.".to_string())?;
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        if !parent
            .canonicalize()
            .is_ok_and(|path| path.starts_with(destination_root))
        {
            return Err("Content archive extraction escaped its staging directory.".to_string());
        }
        let mut output = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(|error| error.to_string())?;
        std::io::copy(&mut entry, &mut output).map_err(|error| error.to_string())?;
        output.flush().map_err(|error| error.to_string())?;
        let (sha1, size) = checksum_and_size(&path)?;
        extracted.push((
            path,
            destination_relative.to_string_lossy().replace('\\', "/"),
        ));
        let _ = (sha1, size);
    }
    Ok(extracted)
}

fn parse_pack_index(path: &Path) -> Result<PackIndex, String> {
    let file = fs::File::open(path).map_err(|error| error.to_string())?;
    let mut archive =
        ZipArchive::new(file).map_err(|_| "Modrinth modpack archive is invalid.".to_string())?;
    parse_pack_index_archive(&mut archive)
}

fn inspect_local_mrpack_path(path: &Path) -> Result<ImportPreview, String> {
    let metadata = fs::symlink_metadata(path)
        .map_err(|_| "The selected local modpack is unavailable.".to_string())?;
    if metadata.file_type().is_symlink()
        || !metadata.is_file()
        || !path
            .extension()
            .is_some_and(|extension| extension.eq_ignore_ascii_case("mrpack"))
    {
        return Err("Select a regular .mrpack file.".to_string());
    }
    if metadata.len() == 0 || metadata.len() > MAX_MODPACK_ARCHIVE_BYTES as u64 {
        return Err(
            "The selected Modrinth modpack archive has an invalid or unsupported size.".to_string(),
        );
    }
    let index = parse_pack_index(path)?;
    if index.format_version != 1 || index.game != "minecraft" {
        return Err("Unsupported Modrinth modpack manifest format.".to_string());
    }
    let minecraft_version = index
        .dependencies
        .get("minecraft")
        .filter(|version| !version.trim().is_empty())
        .ok_or_else(|| "Modrinth modpack manifest is missing its Minecraft version.".to_string())?
        .clone();
    let loader_keys = ["fabric-loader", "forge", "neoforge", "quilt-loader"];
    let declared_loaders = index
        .dependencies
        .iter()
        .filter(|(key, _)| loader_keys.contains(&key.as_str()))
        .collect::<Vec<_>>();
    if declared_loaders.len() > 1 {
        return Err(
            "Modrinth modpack declares multiple loaders and cannot be imported safely.".to_string(),
        );
    }
    let (loader, _loader_version) = if let Some((key, version)) = declared_loaders.first() {
        let loader = match key.as_str() {
            "fabric-loader" => MinecraftLoader::Fabric,
            "forge" => MinecraftLoader::Forge,
            "neoforge" => MinecraftLoader::NeoForge,
            "quilt-loader" => MinecraftLoader::Quilt,
            _ => return Err("Modrinth modpack uses an unsupported loader.".to_string()),
        };
        if version.trim().is_empty() {
            return Err("Modrinth modpack loader version is missing.".to_string());
        }
        (loader, Some((*version).clone()))
    } else {
        (MinecraftLoader::Vanilla, None)
    };
    safe_relative_path(&index.overrides)
        .map_err(|_| "Modrinth modpack has an unsafe overrides path.".to_string())?;
    if let Some(overrides) = index
        .client_overrides
        .as_deref()
        .filter(|value| !value.is_empty())
    {
        safe_relative_path(overrides)
            .map_err(|_| "Modrinth modpack has an unsafe client-overrides path.".to_string())?;
    }
    let mut total_bytes = 0u64;
    for file in &index.files {
        modpack_file_destination(&file.path)?;
        if file.file_size > MAX_ARCHIVE_BYTES {
            return Err("Modrinth modpack declares an unsupported file size.".to_string());
        }
        let sha1 = file.hashes.get("sha1").ok_or_else(|| {
            "Modrinth modpack file metadata is missing a SHA-1 checksum.".to_string()
        })?;
        if sha1.len() != 40 || !sha1.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err("Modrinth modpack contains an invalid SHA-1 checksum.".to_string());
        }
        if file.downloads.is_empty() {
            return Err("Modrinth modpack file metadata has no download source.".to_string());
        }
        for download in &file.downloads {
            validate_modrinth_download_url(download)?;
        }
        total_bytes = total_bytes.saturating_add(file.file_size);
        if total_bytes > MAX_ARCHIVE_BYTES {
            return Err("Modrinth modpack declared files exceed the 4 GB limit.".to_string());
        }
    }
    if index.files.len() > MAX_ARCHIVE_ENTRIES {
        return Err("Modrinth modpack contains too many file entries.".to_string());
    }
    let name = path
        .file_stem()
        .and_then(|stem| stem.to_str())
        .filter(|stem| !stem.trim().is_empty())
        .unwrap_or("Local Modrinth pack")
        .to_string();
    Ok(ImportPreview {
        name,
        pack_version: None,
        minecraft_version,
        loader: loader.display_name().to_string(),
        files: index.files.len(),
        total_bytes,
        source_bytes: metadata.len(),
        icon: None,
    })
}

#[tauri::command]
pub async fn inspect_local_modpack(path: String) -> Result<ImportPreview, String> {
    tokio::task::spawn_blocking(move || inspect_local_mrpack_path(Path::new(&path)))
        .await
        .map_err(|error| format!("Local modpack inspection task failed: {error}"))?
}

#[tauri::command]
pub async fn import_local_modpack(
    app: AppHandle,
    path: String,
    name: String,
) -> Result<Instance, String> {
    let name = super::model::sanitize_instance_name(&name);
    super::model::validate_name(&name)?;
    let name_reservation = LocalModpackNameReservation::acquire(&app, &name)?;
    let instance_name = name_reservation.instance_name.clone();
    let archive_path = PathBuf::from(path);
    let index_path = archive_path.clone();
    let index = tokio::task::spawn_blocking(move || {
        inspect_local_mrpack_path(&index_path)?;
        parse_pack_index(&index_path)
    })
    .await
    .map_err(|error| format!("Local modpack inspection task failed: {error}"))??;
    let (minecraft_version, loader, loader_version) = modpack_instance_requirements(&index)?;
    let instance = super::create_instance(
        app.clone(),
        instance_name,
        minecraft_version,
        Some(loader),
        loader_version,
        None,
        None,
        None,
        None,
        None,
    )
    .await?;
    let instance_id = instance.id.clone();
    let cancellation = match crate::downloads::register_install(&instance_id) {
        Ok(cancellation) => cancellation,
        Err(error) => {
            if let Err(cleanup_error) = super::delete_instance(app.clone(), instance_id).await {
                return Err(format!(
                    "{error} The unstarted instance could not be removed: {cleanup_error}"
                ));
            }
            return Err(error);
        }
    };
    if let Err(error) = super::set_instance_status(&app, &instance_id, InstanceStatus::Installing) {
        crate::downloads::unregister_install(&instance_id);
        if let Err(cleanup_error) = super::delete_instance(app.clone(), instance_id).await {
            return Err(format!(
                "{error} The unstarted instance could not be removed: {cleanup_error}"
            ));
        }
        return Err(error);
    }
    crate::downloads::report_install_stage(
        &app,
        &instance_id,
        "Local Modrinth modpack import",
        "started",
        &format!("Importing {}", archive_path.display()),
    );

    let result: Result<Instance, String> = async {
        crate::downloads::run_install_stage(
            &app,
            &instance_id,
            "Minecraft base files/assets",
            &format!(
                "Installing Minecraft {} files and assets",
                instance.minecraft_version
            ),
            crate::minecraft::install_minecraft_for_modpack(
                &app,
                &instance_id,
                cancellation.clone(),
            ),
        )
        .await?;
        install_local_modpack_contents(
            &app,
            &instance,
            &archive_path,
            &index,
            cancellation.clone(),
        )
        .await?;
        crate::minecraft::finish_modpack_install(&app, &instance_id, cancellation.clone()).await?;
        let ready_instance = super::set_instance_status(&app, &instance_id, InstanceStatus::Ready)?;
        crate::downloads::report_install_stage(
            &app,
            &instance_id,
            "Local Modrinth modpack import",
            "completed",
            "The instance is ready",
        );
        Ok(ready_instance)
    }
    .await;

    if let Err(error) = &result {
        let status = if cancellation.is_cancelled() {
            InstanceStatus::NotInstalled
        } else {
            InstanceStatus::Failed
        };
        let _ = super::set_instance_status(&app, &instance_id, status);
        crate::downloads::report_install_stage(
            &app,
            &instance_id,
            "Local Modrinth modpack import",
            if cancellation.is_cancelled() {
                "cancelled"
            } else {
                "failed"
            },
            error,
        );
    }
    crate::downloads::unregister_install(&instance_id);
    match result {
        Ok(instance) => Ok(instance),
        Err(error) => match super::delete_instance(app, instance_id).await {
            Ok(()) => Err(error),
            Err(cleanup_error) => {
                eprintln!("Unable to remove incomplete local modpack instance: {cleanup_error}");
                Err(format!(
                    "{error} The incomplete instance could not be removed: {cleanup_error}"
                ))
            }
        },
    }
}

async fn install_local_modpack_contents(
    app: &AppHandle,
    instance: &Instance,
    archive_path: &Path,
    index: &PackIndex,
    cancellation: CancellationToken,
) -> Result<(), String> {
    let game_root = canonical_game_root(instance)?;
    let staging = game_root.join(format!(".fable-content-staging-{}", Uuid::new_v4()));
    fs::create_dir(&staging)
        .map_err(|error| format!("Unable to prepare local modpack staging: {error}"))?;
    let result: Result<(), String> = async {
        let pack_files_root = staging.join("pack-files");
        fs::create_dir(&pack_files_root)
            .map_err(|error| format!("Unable to prepare modpack files: {error}"))?;
        let mut specs = Vec::new();
        let mut pending = Vec::new();
        let mut candidates = Vec::new();
        let mut destinations = HashSet::new();
        for (index_number, pack_file) in index.files.iter().enumerate() {
            if pack_file.env.client.as_deref() == Some("unsupported") {
                continue;
            }
            let sha1 = validate_pack_file(pack_file)?;
            let destination = modpack_file_destination(&pack_file.path)?;
            if !destinations.insert(destination.to_ascii_lowercase()) {
                return Err("Modrinth modpack contains duplicate install paths.".to_string());
            }
            let mut urls = download_urls_for_pack(pack_file)?;
            let url = urls.remove(0);
            if let Some(project_type) = modrinth_pack_content_type(&destination) {
                candidates.push(PackContentCandidate {
                    project_type,
                    sha1: sha1.clone(),
                    destination: destination.clone(),
                    download_url: url.clone(),
                });
            }
            let stage_path = pack_files_root.join(format!("{index_number}.bin"));
            specs.push(DownloadSpec {
                url,
                fallback_urls: urls,
                url_policy: DownloadUrlPolicy::Modrinth,
                target: stage_path.clone(),
                sha1: Some(sha1.clone()),
                size: pack_file.file_size,
                phase: "Local Modrinth modpack files".to_string(),
            });
            pending.push(PendingFile {
                staged: stage_path,
                destination,
                sha1,
                size: pack_file.file_size,
            });
        }
        crate::downloads::run_install_stage(
            app,
            &instance.id,
            "Downloading indexed modpack files",
            &format!("Downloading {} required files", pending.len()),
            download_files(
                app.clone(),
                instance.id.clone(),
                specs,
                cancellation.clone(),
            ),
        )
        .await?;

        let override_prefixes = [
            index.overrides.clone(),
            index.client_overrides.clone().unwrap_or_default(),
        ];
        let archive_path = archive_path.to_path_buf();
        let staging_root = staging.clone();
        let override_game_root = game_root.clone();
        let mut override_candidates = candidates;
        let override_files = crate::downloads::run_install_stage(
            app,
            &instance.id,
            "Applying modpack overrides",
            "Extracting client overrides into staging",
            async move {
                tokio::task::spawn_blocking(move || {
                    let extracted = extract_zip_entries(&archive_path, &staging_root, |entry| {
                        for (prefix_index, prefix) in override_prefixes
                            .iter()
                            .filter(|prefix| !prefix.is_empty())
                            .enumerate()
                        {
                            let prefix_path = format!("{}/", prefix.trim_end_matches('/'));
                            if let Some(relative) = entry.strip_prefix(&prefix_path) {
                                return Some(format!("pack-overrides-{prefix_index}/{relative}"));
                            }
                        }
                        None
                    })
                    .map_err(|error| {
                        format!("Modrinth override archive extraction failed: {error}")
                    })?;
                    let mut files = Vec::new();
                    for (staged, extraction_relative) in extracted {
                        let relative = extraction_relative
                            .split_once('/')
                            .map(|(_, relative)| relative)
                            .unwrap_or_default();
                        if relative.is_empty() {
                            continue;
                        }
                        let destination = safe_relative_path(relative)
                            .map_err(|error| format!("Invalid Modrinth override path: {error}"))?
                            .to_string_lossy()
                            .replace('\\', "/");
                        validate_destination(&override_game_root, &destination).map_err(|_| {
                            format!("Modrinth override targets a protected or invalid game path: {destination}")
                        })?;
                        let (sha1, size) = checksum_and_size(&staged).map_err(|error| {
                            format!(
                                "Unable to verify extracted Modrinth override {}: {error}",
                                staged.display()
                            )
                        })?;
                        if let Some(project_type) = modrinth_pack_content_type(&destination) {
                            override_candidates.push(PackContentCandidate {
                                project_type,
                                sha1: sha1.clone(),
                                destination: destination.clone(),
                                download_url: String::new(),
                            });
                        }
                        files.push(PendingFile {
                            staged,
                            destination,
                            sha1,
                            size,
                        });
                    }
                    Ok((files, override_candidates))
                })
                .await
                .map_err(|error| format!("Modrinth override extraction task failed: {error}"))?
            },
        )
        .await?;
        let (override_files, mut candidates) = override_files;

        for override_file in override_files {
            if let Some(existing) = pending.iter_mut().find(|file| {
                file.destination
                    .eq_ignore_ascii_case(&override_file.destination)
            }) {
                *existing = override_file;
            } else {
                pending.push(override_file);
            }
        }
        candidates.retain(|candidate| {
            pending.iter().any(|file| {
                file.destination == candidate.destination && file.sha1 == candidate.sha1
            })
        });

        let resolved_records = resolve_modpack_content_records(
            app,
            &modrinth_client()?,
            instance,
            candidates,
            &cancellation,
        )
        .await
        .unwrap_or_else(|error| {
            eprintln!("Unable to resolve local modpack content metadata: {error}");
            Vec::new()
        });
        if cancellation.is_cancelled() {
            return Err("Installation cancelled.".to_string());
        }
        let mut records = resolved_records;
        let tracked_files = records
            .iter()
            .flat_map(|record| {
                record
                    .installed_files
                    .iter()
                    .map(|path| path.to_ascii_lowercase())
            })
            .collect::<HashSet<_>>();
        for file in &pending {
            if tracked_files.contains(&file.destination.to_ascii_lowercase()) {
                continue;
            }
            let Some(project_type) = modrinth_pack_content_type(&file.destination) else {
                continue;
            };
            let filename = Path::new(&file.destination)
                .file_name()
                .map(|value| value.to_string_lossy().into_owned())
                .unwrap_or_else(|| file.destination.clone());
            records.push(InstalledContent {
                id: format!("local:{}:{}", project_type.as_str(), Uuid::new_v4()),
                content_type: project_type.as_str().to_string(),
                provider: "local".to_string(),
                project_id: String::new(),
                name: filename.clone(),
                version: "Imported".to_string(),
                version_name: "Imported from modpack".to_string(),
                version_id: String::new(),
                minecraft_version: instance.minecraft_version.clone(),
                loader: loader_coordinate(&instance.loader).to_string(),
                author: None,
                icon_url: None,
                icon_data: None,
                file_name: filename,
                installed_files: vec![file.destination.clone()],
                world_name: None,
                installed_at: SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map_or(0, |time| time.as_secs()),
                enabled: (project_type == ProjectType::Mod).then_some(true),
                update_available: false,
            });
        }

        crate::downloads::run_install_stage(
            app,
            &instance.id,
            "Installing modpack files and overrides",
            &format!("Installing {} verified files", pending.len()),
            async {
                for file in &pending {
                    verify_pending_file(file)?;
                }
                let mut seen = HashSet::new();
                let mut created_files = Vec::new();
                let commit_result = (|| {
                    for file in &pending {
                        if cancellation.is_cancelled() {
                            return Err("Installation cancelled.".to_string());
                        }
                        if !seen.insert(file.destination.to_ascii_lowercase()) {
                            return Err("Modrinth modpack contains duplicate install paths.".to_string());
                        }
                        let destination = validate_destination(&game_root, &file.destination)?;
                        if destination.exists() {
                            return Err(format!(
                                "Modpack installation would overwrite existing file {}.",
                                file.destination
                            ));
                        }
                        create_safe_parent(&game_root, &file.destination)?;
                        fs::rename(&file.staged, &destination).map_err(|error| {
                            format!("Unable to install {}: {error}", file.destination)
                        })?;
                        created_files.push(destination);
                    }
                    let mut current = storage::get_instance(app, &instance.id)?;
                    current.installed_content.extend(records);
                    let instances_root = storage::instances_directory(app)?;
                    let metadata_dir = storage::instance_directory(&instances_root, &instance.id)?;
                    storage::save_instance(&metadata_dir, &current)
                })();
                if let Err(error) = commit_result {
                    for file in created_files.iter().rev() {
                        let _ = fs::remove_file(file);
                    }
                    return Err(error);
                }
                Ok(())
            },
        )
        .await?;
        Ok(())
    }
    .await;
    let cleanup_result = fs::remove_dir_all(&staging)
        .map_err(|error| format!("Unable to clean up local modpack staging: {error}"));
    match (result, cleanup_result) {
        (Err(error), _) => Err(error),
        (Ok(()), Err(error)) => Err(error),
        (Ok(()), Ok(())) => Ok(()),
    }
}

async fn fetch_modpack_archive(file: &ModrinthFile) -> Result<Vec<u8>, String> {
    validate_modrinth_download_url(&file.url)?;
    if file.size == 0 || file.size as usize > MAX_MODPACK_ARCHIVE_BYTES {
        return Err(
            "The selected Modrinth modpack archive is too large to prepare safely.".to_string(),
        );
    }
    let response = get_modrinth_download(&file.url)
        .await?
        .error_for_status()
        .map_err(|_| "Unable to read the Modrinth modpack manifest.".to_string())?;
    if response
        .content_length()
        .is_some_and(|length| length as usize > MAX_MODPACK_ARCHIVE_BYTES)
    {
        return Err(
            "The selected Modrinth modpack archive is too large to prepare safely.".to_string(),
        );
    }
    let mut response = response;
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| format!("Unable to read the Modrinth modpack manifest: {error}"))?
    {
        if bytes.len().saturating_add(chunk.len()) > MAX_MODPACK_ARCHIVE_BYTES {
            return Err(
                "The selected Modrinth modpack archive is too large to prepare safely.".to_string(),
            );
        }
        bytes.extend_from_slice(&chunk);
    }
    if bytes.is_empty() || bytes.len() > MAX_MODPACK_ARCHIVE_BYTES {
        return Err("The selected Modrinth modpack archive has an invalid size.".to_string());
    }
    let expected_sha1 = file
        .hashes
        .get("sha1")
        .ok_or_else(|| "Modrinth file metadata is missing a SHA-1 checksum.".to_string())?;
    if !format!("{:x}", Sha1::digest(&bytes)).eq_ignore_ascii_case(expected_sha1) {
        return Err(
            "The downloaded Modrinth modpack manifest failed integrity validation.".to_string(),
        );
    }
    Ok(bytes.to_vec())
}

fn icon_cache_root(app: &AppHandle) -> Result<PathBuf, String> {
    let instances = storage::instances_directory(app)?;
    let app_data = instances
        .parent()
        .ok_or_else(|| "Unable to locate the local icon cache.".to_string())?;
    Ok(app_data.join("modrinth-icons"))
}

fn icon_mime_extension(content_type: &str) -> Option<&'static str> {
    match content_type {
        "image/png" => Some("png"),
        "image/jpeg" => Some("jpg"),
        "image/webp" => Some("webp"),
        "image/gif" => Some("gif"),
        _ => None,
    }
}

fn icon_extension_mime(extension: &str) -> Option<&'static str> {
    match extension {
        "png" => Some("image/png"),
        "jpg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        _ => None,
    }
}

async fn fetch_project_icon(
    app: &AppHandle,
    project_id: &str,
    icon_url: Option<&str>,
) -> Result<Option<String>, String> {
    validate_identifier(project_id)?;
    let cache_root = icon_cache_root(app)?;
    for extension in ["png", "jpg", "webp", "gif"] {
        let cached = cache_root.join(format!("{project_id}.{extension}"));
        if let Ok(bytes) = fs::read(&cached) {
            if !bytes.is_empty() && bytes.len() <= MAX_INSTANCE_ICON_BYTES {
                let mime = icon_extension_mime(extension).unwrap();
                return Ok(Some(format!(
                    "data:{mime};base64,{}",
                    STANDARD.encode(bytes)
                )));
            }
            let _ = fs::remove_file(cached);
        }
    }
    let Some(icon_url) = icon_url else {
        return Ok(None);
    };
    validate_modrinth_download_url(icon_url)
        .map_err(|_| "Modrinth returned an untrusted project icon URL.".to_string())?;
    let response = get_modrinth_download(icon_url)
        .await?
        .error_for_status()
        .map_err(|_| "Unable to download the Modrinth project icon.".to_string())?;
    if response
        .content_length()
        .is_some_and(|length| length as usize > MAX_INSTANCE_ICON_BYTES)
    {
        return Err(
            "The Modrinth project icon is too large to store with this instance.".to_string(),
        );
    }
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .filter(|value| {
            matches!(
                *value,
                "image/png" | "image/jpeg" | "image/webp" | "image/gif"
            )
        })
        .ok_or_else(|| "Modrinth returned an unsupported project icon format.".to_string())?
        .to_string();
    let extension = icon_mime_extension(&content_type)
        .ok_or_else(|| "Modrinth returned an unsupported project icon format.".to_string())?;
    let mut response = response;
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| format!("Unable to download the Modrinth project icon: {error}"))?
    {
        if bytes.len().saturating_add(chunk.len()) > MAX_INSTANCE_ICON_BYTES {
            return Err(
                "The Modrinth project icon is too large to store with this instance.".to_string(),
            );
        }
        bytes.extend_from_slice(&chunk);
    }
    if bytes.is_empty() || bytes.len() > MAX_INSTANCE_ICON_BYTES {
        return Err("The Modrinth project icon has an invalid size.".to_string());
    }
    fs::create_dir_all(&cache_root)
        .map_err(|error| format!("Unable to create the local Modrinth icon cache: {error}"))?;
    let cached = cache_root.join(format!("{project_id}.{extension}"));
    let temporary = cache_root.join(format!("{project_id}-{}.tmp", Uuid::new_v4()));
    fs::write(&temporary, &bytes)
        .map_err(|error| format!("Unable to cache the Modrinth project icon: {error}"))?;
    if let Err(error) = fs::rename(&temporary, &cached) {
        let _ = fs::remove_file(&temporary);
        if !cached.is_file() {
            return Err(format!(
                "Unable to cache the Modrinth project icon: {error}"
            ));
        }
    }
    Ok(Some(format!(
        "data:{content_type};base64,{}",
        STANDARD.encode(bytes)
    )))
}

fn modpack_loader(
    index: &PackIndex,
    minecraft_version: &str,
) -> Result<(MinecraftLoader, Option<String>), String> {
    let loaders = [
        ("fabric-loader", MinecraftLoader::Fabric),
        ("forge", MinecraftLoader::Forge),
        ("neoforge", MinecraftLoader::NeoForge),
        ("quilt-loader", MinecraftLoader::Quilt),
    ];
    let declared = loaders
        .iter()
        .filter_map(|(key, loader)| {
            index
                .dependencies
                .get(*key)
                .map(|version| (loader.clone(), version.clone()))
        })
        .collect::<Vec<_>>();
    match declared.as_slice() {
        [] => Ok((MinecraftLoader::Vanilla, None)),
        [(loader, version)] => {
            let version = if *loader == MinecraftLoader::Forge
                && !version.starts_with(&format!("{minecraft_version}-"))
            {
                format!("{minecraft_version}-{version}")
            } else {
                version.clone()
            };
            Ok((loader.clone(), Some(version)))
        }
        _ => Err("This Modrinth modpack declares more than one required loader.".to_string()),
    }
}

fn modpack_instance_requirements(
    index: &PackIndex,
) -> Result<(String, MinecraftLoader, Option<String>), String> {
    let minecraft_version = index
        .dependencies
        .get("minecraft")
        .filter(|version| !version.trim().is_empty())
        .ok_or_else(|| "Modrinth modpack manifest is missing its Minecraft version.".to_string())?
        .clone();
    let (loader, loader_version) = modpack_loader(index, &minecraft_version)?;
    Ok((minecraft_version, loader, loader_version))
}

#[tauri::command]
pub async fn create_modpack_instance(
    app: AppHandle,
    project_id: String,
    version_id: String,
    fallback_icon: Option<String>,
) -> Result<Instance, String> {
    validate_identifier(&project_id)?;
    validate_identifier(&version_id)?;
    let client = modrinth_client()?;
    let cancellation = CancellationToken::new();
    let project = fetch_project(&client, &project_id, &cancellation).await?;
    if project.project_type != "modpack" {
        return Err("The selected Modrinth project is not a modpack.".to_string());
    }
    let version = fetch_version(&client, &version_id, &cancellation).await?;
    if version
        .project_id
        .as_deref()
        .is_some_and(|id| id != project_id)
    {
        return Err("Selected Modrinth version belongs to a different project.".to_string());
    }
    let file = primary_modpack_file(&version)?;
    let index = parse_pack_index_bytes(&fetch_modpack_archive(&file).await?)?;
    if index.format_version != 1 || index.game != "minecraft" {
        return Err("Unsupported Modrinth modpack manifest format.".to_string());
    }
    let (minecraft_version, loader, loader_version) = modpack_instance_requirements(&index)?;
    if !version
        .game_versions
        .iter()
        .any(|value| value == &minecraft_version)
        || !version
            .loaders
            .iter()
            .any(|value| value.eq_ignore_ascii_case(loader_coordinate(&loader)))
    {
        return Err("The selected Modrinth version metadata does not match its required Minecraft version and loader.".to_string());
    }
    let fallback_icon = fallback_icon.filter(|icon| {
        icon.strip_prefix("builtin:").is_some_and(|filename| {
            filename.ends_with(".png")
                && filename
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.'))
        })
    });
    let icon = match fetch_project_icon(&app, &project.id, project.icon_url.as_deref()).await {
        Ok(Some(icon)) => Some(icon),
        Ok(None) => fallback_icon,
        Err(error) => {
            eprintln!(
                "Unable to use the Modrinth project icon for {}: {error}",
                project.id
            );
            fallback_icon
        }
    };
    let instance_name = storage::unique_instance_name(&app, &project.title)?;
    let mut instance = super::create_instance(
        app.clone(),
        instance_name,
        minecraft_version,
        Some(loader),
        loader_version,
        None,
        None,
        None,
        None,
        icon,
    )
    .await?;
    instance.modpack_install = Some(super::ModpackInstallInfo {
        project_id,
        version_id,
        project_title: Some(project.title),
    });
    let root = storage::instances_directory(&app)?;
    let directory = storage::instance_directory(&root, &instance.id)?;
    storage::save_instance(&directory, &instance)?;
    Ok(instance)
}

#[tauri::command]
pub async fn install_modpack_into_instance(
    app: AppHandle,
    instance_id: String,
    project_id: String,
    version_id: String,
) -> Result<ContentInstallResult, String> {
    let instance = storage::get_instance(&app, &instance_id)?;
    let install_info = instance.modpack_install.as_ref().ok_or_else(|| {
        "This instance has no Modrinth modpack installation to resume.".to_string()
    })?;
    if install_info.project_id != project_id || install_info.version_id != version_id {
        return Err(
            "The requested modpack does not match this instance's installation.".to_string(),
        );
    }
    let cancellation = crate::downloads::register_install(&instance_id)?;
    if let Err(error) = super::set_instance_status(&app, &instance_id, InstanceStatus::Installing) {
        crate::downloads::unregister_install(&instance_id);
        return Err(error);
    }
    crate::downloads::report_install_stage(
        &app,
        &instance_id,
        "Modrinth modpack installation",
        "started",
        &format!("Project {project_id}, version {version_id}"),
    );
    crate::downloads::emit_install_stage(&app, &instance_id, "Preparing modpack", &instance.name);
    let result: Result<ContentInstallResult, String> = async {
        let install_result = run_modpack_install_stages(
            || async {
                if instance.status != InstanceStatus::Ready {
                    crate::minecraft::install_minecraft_for_modpack(
                        &app,
                        &instance_id,
                        cancellation.clone(),
                    )
                    .await?;
                }
                Ok(())
            },
            || {
                install_inner(
                    app.clone(),
                    instance_id.clone(),
                    project_id,
                    version_id,
                    "modpack".to_string(),
                    None,
                    Vec::new(),
                    Vec::new(),
                    None,
                    cancellation.clone(),
                    true,
                )
            },
            || crate::minecraft::finish_modpack_install(&app, &instance_id, cancellation.clone()),
        )
        .await?;
        let ready_instance = crate::downloads::run_install_stage(
            &app,
            &instance_id,
            "Instance metadata finalization",
            "Persisting the complete modpack instance as Ready",
            async { super::set_instance_status(&app, &instance_id, InstanceStatus::Ready) },
        )
        .await?;
        crate::downloads::emit_install_stage(&app, &instance_id, "Complete", &ready_instance.name);
        crate::downloads::report_install_stage(
            &app,
            &instance_id,
            "Modrinth modpack installation",
            "completed",
            "All installation stages finished; the instance is Ready",
        );
        Ok(ContentInstallResult {
            instance: ready_instance,
            already_installed: install_result.already_installed,
        })
    }
    .await;
    if let Err(error) = &result {
        if cancellation.is_cancelled() {
            let _ = super::set_instance_status(&app, &instance_id, InstanceStatus::NotInstalled);
            crate::downloads::report_install_stage(
                &app,
                &instance_id,
                "Modrinth modpack installation",
                "cancelled",
                error,
            );
        } else {
            let _ = super::set_instance_status(&app, &instance_id, InstanceStatus::Failed);
            crate::downloads::report_install_stage(
                &app,
                &instance_id,
                "Modrinth modpack installation",
                "failed",
                error,
            );
        }
    }
    crate::downloads::unregister_install(&instance_id);
    result
}

async fn run_modpack_install_stages<
    Base,
    BaseFuture,
    Content,
    ContentFuture,
    Finish,
    FinishFuture,
    T,
>(
    prepare_base: Base,
    install_content: Content,
    finish_install: Finish,
) -> Result<T, String>
where
    Base: FnOnce() -> BaseFuture,
    BaseFuture: std::future::Future<Output = Result<(), String>>,
    Content: FnOnce() -> ContentFuture,
    ContentFuture: std::future::Future<Output = Result<T, String>>,
    Finish: FnOnce() -> FinishFuture,
    FinishFuture: std::future::Future<Output = Result<(), String>>,
{
    prepare_base().await?;
    let result = install_content().await?;
    finish_install().await?;
    Ok(result)
}

fn sanitize_world_name(value: &str) -> String {
    let name = value
        .chars()
        .map(|character| {
            if character.is_control() || "<>:\"/\\|?*".contains(character) {
                '_'
            } else {
                character
            }
        })
        .collect::<String>()
        .trim()
        .trim_end_matches('.')
        .to_string();
    if name.is_empty() {
        "Imported World".to_string()
    } else {
        name
    }
}

fn validate_world_name(saves: &Path, requested: &str) -> Result<String, String> {
    let base = sanitize_world_name(requested);
    if !saves.join(&base).exists() {
        return Ok(base);
    }
    Err(format!(
        "A world named {base} already exists. Choose another world name."
    ))
}

fn copy_world_archive(
    archive_path: &Path,
    staging_root: &Path,
    game_root: &Path,
    project_title: &str,
    requested_world_name: Option<&str>,
) -> Result<(String, Vec<PendingFile>), String> {
    let unpacked = staging_root.join("world-unpacked");
    fs::create_dir(&unpacked).map_err(|error| error.to_string())?;
    let entries = extract_zip_entries(archive_path, &unpacked, |entry| Some(entry.to_string()))?;
    let level_file = entries
        .iter()
        .map(|(path, _)| path)
        .find(|path| path.file_name().is_some_and(|name| name == "level.dat"))
        .ok_or_else(|| "World archive is missing level.dat.".to_string())?;
    let world_root = if level_file.parent() == Some(unpacked.as_path()) {
        unpacked.clone()
    } else {
        let root_name = level_file
            .strip_prefix(&unpacked)
            .ok()
            .and_then(|path| path.components().next())
            .and_then(|component| match component {
                Component::Normal(name) => Some(name),
                _ => None,
            })
            .ok_or_else(|| "World archive has an invalid save layout.".to_string())?;
        unpacked.join(root_name)
    };
    let saves = game_root.join("saves");
    let saves_meta = fs::symlink_metadata(&saves)
        .map_err(|_| "Unable to create the instance saves directory.".to_string());
    if let Ok(metadata) = saves_meta {
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            return Err("The instance saves path is not a safe directory.".to_string());
        }
    } else {
        fs::create_dir(&saves).map_err(|error| error.to_string())?;
    }
    let saves = saves.canonicalize().map_err(|error| error.to_string())?;
    if !saves.starts_with(game_root) {
        return Err("The instance saves path is outside this instance.".to_string());
    }
    let world_name = validate_world_name(&saves, requested_world_name.unwrap_or(project_title))?;
    let mut pending = Vec::new();
    for (staged, _) in entries {
        let Ok(relative) = staged.strip_prefix(&world_root) else {
            continue;
        };
        let relative = relative.to_string_lossy().replace('\\', "/");
        safe_relative_path(&relative)?;
        let (sha1, size) = checksum_and_size(&staged)?;
        pending.push(PendingFile {
            staged,
            destination: format!("saves/{world_name}/{relative}"),
            sha1,
            size,
        });
    }
    if !pending
        .iter()
        .any(|file| file.destination == format!("saves/{world_name}/level.dat"))
    {
        return Err("World archive has an invalid save structure.".to_string());
    }
    Ok((world_name, pending))
}

fn record_for_files(
    instance: &Instance,
    source: &ProjectInstall,
    files: Vec<String>,
    world_name: Option<String>,
) -> InstalledContent {
    install_record(
        instance,
        &source.project,
        &source.version,
        source.project_type,
        files,
        world_name,
    )
}

fn installed_record_paths(record: &InstalledContent) -> Vec<String> {
    if !record.installed_files.is_empty() {
        return record.installed_files.clone();
    }
    let Ok(project_type) = ProjectType::parse(&record.content_type) else {
        return Vec::new();
    };
    if project_type == ProjectType::DataPack {
        return record
            .world_name
            .as_ref()
            .map(|world| format!("saves/{world}/datapacks/{}", record.file_name))
            .into_iter()
            .collect();
    }
    vec![format!("{}/{}", project_type.directory(), record.file_name)]
}

fn stage_replaced_files(
    root: &Path,
    staging: &Path,
    paths: &[String],
) -> Result<Vec<(PathBuf, PathBuf)>, String> {
    let mut backups = Vec::new();
    for (index, relative) in paths.iter().enumerate() {
        let result = (|| {
            let old_file = validate_destination(root, relative)?;
            if !old_file.exists() {
                return Ok(None);
            }
            let metadata = fs::symlink_metadata(&old_file)
                .map_err(|error| format!("Unable to inspect replaced content: {error}"))?;
            if metadata.file_type().is_symlink() || !metadata.is_file() {
                return Err("Replaced content is not a regular file.".to_string());
            }
            let backup = staging.join(format!("replaced-{index}.bak"));
            fs::rename(&old_file, &backup)
                .map_err(|error| format!("Unable to stage replaced content: {error}"))?;
            Ok(Some((backup, old_file)))
        })();
        match result {
            Ok(Some(backup)) => backups.push(backup),
            Ok(None) => {}
            Err(error) => {
                restore_replaced_files(&backups);
                return Err(error);
            }
        }
    }
    Ok(backups)
}

fn restore_replaced_files(backups: &[(PathBuf, PathBuf)]) {
    for (backup, destination) in backups.iter().rev() {
        let _ = fs::rename(backup, destination);
    }
}

async fn resolve_mod_project(
    client: &reqwest::Client,
    project_id: &str,
    version_id: Option<&str>,
    instance: &Instance,
    cancellation: &CancellationToken,
) -> Result<ProjectInstall, String> {
    let project = fetch_project(client, project_id, cancellation).await?;
    let project_type = ProjectType::parse(&project.project_type)?;
    if project_type != ProjectType::Mod {
        return Err(format!(
            "Required dependency {} is not a mod.",
            project.title
        ));
    }
    let version = if let Some(version_id) = version_id {
        let version = fetch_version(client, version_id, cancellation).await?;
        if version
            .project_id
            .as_deref()
            .is_some_and(|id| id != project_id)
        {
            return Err("Modrinth dependency version belongs to a different project.".to_string());
        }
        version
    } else {
        let versions: Vec<ModrinthVersion> = request_json(
            client,
            modrinth_url(&["project", project_id, "version"])?,
            cancellation,
        )
        .await?;
        versions
            .into_iter()
            .find(|version| is_compatible(version, instance, ProjectType::Mod))
            .ok_or_else(|| {
                format!(
                    "No compatible version is available for required dependency {}.",
                    project.title
                )
            })?
    };
    if !is_compatible(&version, instance, ProjectType::Mod) {
        return Err(format!(
            "Required dependency {} has no compatible version.",
            project.title
        ));
    }
    let file = primary_file(&version)?;
    Ok(ProjectInstall {
        project,
        version,
        project_type,
        optional: false,
        files: vec![(file, String::new())],
    })
}

async fn resolve_required_mods(
    client: &reqwest::Client,
    root: &ProjectInstall,
    instance: &Instance,
    optional_project_ids: &[String],
    cancellation: &CancellationToken,
) -> Result<Vec<ProjectInstall>, String> {
    let mut resolved = vec![root.clone()];
    let mut seen = HashMap::from([(root.project.id.clone(), root.version.id.clone())]);
    let mut declared_optional = HashSet::new();
    for dependency in root
        .version
        .dependencies
        .iter()
        .filter(|dependency| dependency.dependency_type == "optional")
    {
        declared_optional.insert(dependency_project_id(client, dependency, cancellation).await?);
    }
    if optional_project_ids
        .iter()
        .any(|project_id| !declared_optional.contains(project_id))
    {
        return Err("Optional dependency selection does not match Modrinth metadata.".to_string());
    }
    let mut queue = Vec::new();
    for dependency in
        root.version.dependencies.iter().filter(|dependency| {
            matches!(dependency.dependency_type.as_str(), "required" | "optional")
        })
    {
        let project_id = dependency_project_id(client, dependency, cancellation)
            .await
            .map_err(|error| format!("Modrinth dependency failed: {error}"))?;
        if dependency.dependency_type == "required" || optional_project_ids.contains(&project_id) {
            queue.push((
                project_id,
                dependency.version_id.clone(),
                dependency.dependency_type == "optional",
            ));
        }
    }
    let mut cursor = 0usize;
    while cursor < queue.len() {
        if resolved.len() >= 32 {
            return Err("Modrinth dependency tree exceeds the accepted limit.".to_string());
        }
        let (project_id, version_id, optional) = queue[cursor].clone();
        cursor += 1;
        let mut dependency = resolve_mod_project(
            client,
            &project_id,
            version_id.as_deref(),
            instance,
            cancellation,
        )
        .await
        .map_err(|error| format!("Modrinth dependency {project_id} failed: {error}"))?;
        dependency.optional = optional;
        if let Some(existing_version) = seen.get(&dependency.project.id) {
            if existing_version != &dependency.version.id {
                return Err(format!(
                    "Modrinth dependency tree requires conflicting versions of {}.",
                    dependency.project.title
                ));
            }
            continue;
        }
        seen.insert(dependency.project.id.clone(), dependency.version.id.clone());
        for required in dependency
            .version
            .dependencies
            .iter()
            .filter(|item| item.dependency_type == "required")
        {
            let required_project_id = dependency_project_id(client, required, cancellation)
                .await
                .map_err(|error| {
                    format!(
                        "Required dependency of {} failed: {error}",
                        dependency.project.title
                    )
                })?;
            queue.push((required_project_id, required.version_id.clone(), false));
        }
        resolved.push(dependency);
    }
    Ok(resolved)
}

async fn validate_mod_update_dependencies(
    client: &reqwest::Client,
    instance: &Instance,
    content_id: &str,
    project_id: &str,
    version: &ModrinthVersion,
    cancellation: &CancellationToken,
) -> Result<(), String> {
    let project = fetch_project(client, project_id, cancellation).await?;
    if ProjectType::parse(&project.project_type)? != ProjectType::Mod {
        return Err("The selected project is no longer a Modrinth mod.".to_string());
    }
    let main_file = primary_file(version)?;
    let root = ProjectInstall {
        project,
        version: version.clone(),
        project_type: ProjectType::Mod,
        optional: false,
        files: vec![(main_file, String::new())],
    };
    let selected = resolve_required_mods(client, &root, instance, &[], cancellation).await?;
    for source in &selected {
        for installed in instance.installed_content.iter().filter(|item| {
            item.provider == "modrinth"
                && item.content_type == ProjectType::Mod.as_str()
                && item.id != content_id
        }) {
            if installed.project_id == source.project.id {
                if installed.version_id != source.version.id {
                    return Err(format!(
                        "Required dependency {} needs a different version; update it separately first.",
                        source.project.title
                    ));
                }
                continue;
            }
            if installed.version_id.is_empty() {
                return Err(format!(
                    "Unable to verify compatibility with installed mod {}.",
                    installed.name
                ));
            }
            let installed_version = fetch_version(client, &installed.version_id, cancellation)
                .await
                .map_err(|error| {
                    format!(
                        "Unable to verify compatibility with installed mod {}: {error}",
                        installed.name
                    )
                })?;
            if declares_incompatible_with(
                client,
                &source.version,
                &installed.project_id,
                &installed.version_id,
                cancellation,
            )
            .await?
                || declares_incompatible_with(
                    client,
                    &installed_version,
                    &source.project.id,
                    &source.version.id,
                    cancellation,
                )
                .await?
            {
                return Err(format!(
                    "{} conflicts with installed mod {}.",
                    source.project.title, installed.name
                ));
            }
        }
    }
    for source in &selected {
        for other in &selected {
            if source.project.id != other.project.id
                && declares_incompatible_with(
                    client,
                    &source.version,
                    &other.project.id,
                    &other.version.id,
                    cancellation,
                )
                .await?
            {
                return Err(format!(
                    "{} conflicts with required dependency {}.",
                    source.project.title, other.project.title
                ));
            }
        }
    }
    Ok(())
}

fn is_update_incompatibility(error: &str) -> bool {
    error.contains("incompatible")
        || error.contains("conflicts with")
        || error.contains("different version")
        || error.contains("conflicting versions")
        || error.contains("No compatible version")
}

fn add_download_spec(
    specs: &mut Vec<DownloadSpec>,
    pending: &mut Vec<PendingFile>,
    file: &ModrinthFile,
    stage_path: PathBuf,
    destination: String,
    phase: String,
) -> Result<(), String> {
    safe_file_name(&file.filename)?;
    validate_modrinth_download_url(&file.url)?;
    let sha1 = file
        .hashes
        .get("sha1")
        .filter(|hash| hash.len() == 40 && hash.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .cloned()
        .ok_or_else(|| "Modrinth file metadata is missing a valid SHA-1 checksum.".to_string())?;
    if file.size == 0 {
        return Err("Modrinth file metadata is missing its size.".to_string());
    }
    specs.push(DownloadSpec {
        url: file.url.clone(),
        fallback_urls: Vec::new(),
        url_policy: DownloadUrlPolicy::Modrinth,
        target: stage_path.clone(),
        sha1: Some(sha1.clone()),
        size: file.size,
        phase,
    });
    pending.push(PendingFile {
        staged: stage_path,
        destination,
        sha1,
        size: file.size,
    });
    Ok(())
}

fn choose_regular_destination(
    root: &Path,
    desired: &str,
    project_id: &str,
) -> Result<String, String> {
    let destination = validate_destination(root, desired)?;
    if !destination.exists() {
        return Ok(desired.to_string());
    }
    let path = Path::new(desired);
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    let stem = path
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("content");
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default();
    let short_id = project_id.chars().take(6).collect::<String>();
    for number in 1..=100 {
        let suffix = if number == 1 {
            short_id.clone()
        } else {
            format!("{short_id}-{number}")
        };
        let candidate_name = if extension.is_empty() {
            format!("{stem}-{suffix}")
        } else {
            format!("{stem}-{suffix}.{extension}")
        };
        let candidate = parent
            .join(candidate_name)
            .to_string_lossy()
            .replace('\\', "/");
        if !validate_destination(root, &candidate)?.exists() {
            return Ok(candidate);
        }
    }
    Err("Unable to choose a non-conflicting content filename.".to_string())
}

fn modpack_file_destination(path: &str) -> Result<String, String> {
    let normalized = safe_relative_path(path)?
        .to_string_lossy()
        .replace('\\', "/");
    validate_destination(Path::new("."), &normalized)
        .map_err(|_| "Modrinth modpack targets a protected or invalid game path.".to_string())?;
    Ok(normalized)
}

async fn install_inner(
    app: AppHandle,
    instance_id: String,
    project_id: String,
    version_id: String,
    expected_type: String,
    world_name: Option<String>,
    optional_dependency_ids: Vec<String>,
    replace_project_ids: Vec<String>,
    update_content_id: Option<String>,
    cancellation: CancellationToken,
    allow_installing_instance: bool,
) -> Result<ContentInstallResult, String> {
    validate_identifier(&project_id)?;
    validate_identifier(&version_id)?;
    let mut instance = storage::get_instance(&app, &instance_id)?;
    if instance.status != InstanceStatus::Ready
        && !(allow_installing_instance && instance.status == InstanceStatus::Installing)
    {
        return Err("Install this Minecraft instance before adding content.".to_string());
    }
    if crate::minecraft::get_running_instances()
        .iter()
        .any(|running| running.instance_id == instance_id)
    {
        return Err("Stop Minecraft before installing content into this instance.".to_string());
    }
    let client = modrinth_client()?;
    let requested_type = ProjectType::parse(&expected_type)?;
    let project = fetch_project(&client, &project_id, &cancellation).await?;
    let project_type = requested_type;
    let version = fetch_version(&client, &version_id, &cancellation).await?;
    if version
        .project_id
        .as_deref()
        .is_some_and(|id| id != project.id)
    {
        return Err("Selected Modrinth version belongs to a different project.".to_string());
    }
    if !is_compatible(&version, &instance, project_type) {
        return Err(format!(
            "{} {} is not compatible with Minecraft {} and {}.",
            project.title,
            version.version_number,
            instance.minecraft_version,
            instance.loader.display_name()
        ));
    }
    if project.project_type != project_type.as_str()
        && !project
            .all_project_types
            .iter()
            .any(|kind| kind == project_type.as_str())
        && project_type != ProjectType::DataPack
    {
        return Err("Selected content type does not match Modrinth project metadata.".to_string());
    }
    if project_type == ProjectType::DataPack {
        validate_world_target(
            &canonical_game_root(&instance)?,
            world_name
                .as_deref()
                .ok_or_else(|| "Select a world for this data pack.".to_string())?,
        )?;
    }
    let update_record = if let Some(content_id) = update_content_id.as_deref() {
        Some(
            instance
                .installed_content
                .iter()
                .find(|content| content.id == content_id)
                .cloned()
                .ok_or_else(|| "Installed content was not found.".to_string())?,
        )
    } else {
        None
    };
    if let Some(record) = update_record.as_ref() {
        if record.provider != "modrinth"
            || record.project_id != project.id
            || record.content_type != project_type.as_str()
            || (project_type == ProjectType::DataPack && record.world_name != world_name)
        {
            return Err(
                "The installed content metadata no longer matches this update.".to_string(),
            );
        }
        if version_matches_installed(&record, &version)
            && installed_record_files_exist(&instance, &record)
        {
            return Ok(ContentInstallResult {
                instance,
                already_installed: true,
            });
        }
    }
    if project_type != ProjectType::Mod
        && instance.installed_content.iter().any(|content| {
            content.provider == "modrinth"
                && content.project_id == project.id
                && content.content_type == project_type.as_str()
                && (project_type != ProjectType::DataPack || content.world_name == world_name)
                && update_content_id.as_deref() != Some(content.id.as_str())
        })
    {
        return Ok(ContentInstallResult {
            instance,
            already_installed: true,
        });
    }
    let game_root = canonical_game_root(&instance)?;
    let staging = game_root.join(format!(".fable-content-staging-{}", Uuid::new_v4()));
    fs::create_dir(&staging)
        .map_err(|error| format!("Unable to prepare content staging: {error}"))?;
    let result: Result<ContentInstallResult, String> = async {
        let mut planned_records = Vec::<InstalledContent>::new();
        let mut pending = Vec::<PendingFile>::new();
        let mut specs = Vec::<DownloadSpec>::new();
        let mut override_file_count = 0usize;
        let mut replacement_ids = HashSet::new();
        let mut modpack_icon_data = None;
        let mut modpack_content_candidates = Vec::new();
        if update_record.is_some() {
            replacement_ids.insert(project.id.clone());
        }
        let main_file = if project_type == ProjectType::Modpack {
            primary_modpack_file(&version)?
        } else {
            primary_file(&version)?
        };
        if !primary_extension_matches(project_type, &main_file.filename) {
            return Err(format!(
                "Modrinth file {} has an unexpected extension for {}.",
                main_file.filename,
                project_type.as_str()
            ));
        }
        let main_source = ProjectInstall {
            project: project.clone(),
            version: version,
            project_type,
            optional: false,
            files: vec![(main_file.clone(), String::new())],
        };
        if project_type == ProjectType::Modpack {
            match fetch_project_icon(&app, &project.id, project.icon_url.as_deref()).await {
                Ok(icon) => modpack_icon_data = icon,
                Err(error) => eprintln!(
                    "Unable to cache the Modrinth modpack icon for {} ({}): {error}",
                    project.title, project.id
                ),
            }
            let pack_stage = staging.join("modpack.mrpack");
            add_download_spec(
                &mut specs,
                &mut pending,
                &main_file,
                pack_stage.clone(),
                format!("modpacks/{}", main_file.filename),
                "Modrinth modpack".to_string(),
            )?;
            let archive_detail = format!(
                "{} from {}",
                main_file.filename, main_file.url
            );
            crate::downloads::run_install_stage(
                &app,
                &instance_id,
                "Modrinth .mrpack download",
                &archive_detail,
                download_files(
                    app.clone(),
                    instance_id.clone(),
                    specs,
                    cancellation.clone(),
                ),
            )
            .await?;
            specs = Vec::new();
            let index = crate::downloads::run_install_stage(
                &app,
                &instance_id,
                "Parsing modrinth.index.json",
                "Reading the archive index and validating Minecraft/loader dependencies",
                async {
                    let index = parse_pack_index(&pack_stage)?;
                    validate_pack_dependencies(&index, &instance)?;
                    if index.files.len() > MAX_ARCHIVE_ENTRIES {
                        return Err("Modrinth modpack contains too many files.".to_string());
                    }
                    Ok(index)
                },
            )
            .await?;
            crate::downloads::report_install_stage(
                &app,
                &instance_id,
                "Parsing modrinth.index.json",
                "completed",
                &format!(
                    "Parsed {} indexed files; Minecraft {} with {:?}",
                    index.files.len(),
                    index
                        .dependencies
                        .get("minecraft")
                        .map(String::as_str)
                        .unwrap_or("unknown"),
                    index.dependencies
                ),
            );
            let pack_files_root = staging.join("pack-files");
            fs::create_dir(&pack_files_root).map_err(|error| error.to_string())?;
            let mut pack_pending = Vec::new();
            let mut destinations = HashSet::new();
            for (index_number, pack_file) in index.files.iter().enumerate() {
                if pack_file.env.client.as_deref() == Some("unsupported") {
                    continue;
                }
                let sha1 = validate_pack_file(pack_file)?;
                let destination = modpack_file_destination(&pack_file.path)?;
                if !destinations.insert(destination.to_ascii_lowercase()) {
                    return Err("Modrinth modpack contains duplicate install paths.".to_string());
                }
                let mut file_urls = download_urls_for_pack(pack_file)?;
                let file_url = file_urls.remove(0);
                if let Some(content_type) = modrinth_pack_content_type(&destination) {
                    modpack_content_candidates.push(PackContentCandidate {
                        project_type: content_type,
                        sha1: sha1.clone(),
                        destination: destination.clone(),
                        download_url: file_url.clone(),
                    });
                }
                let stage_path = pack_files_root.join(format!("{index_number}.bin"));
                specs.push(DownloadSpec {
                    url: file_url,
                    fallback_urls: file_urls,
                    url_policy: DownloadUrlPolicy::Modrinth,
                    target: stage_path.clone(),
                    sha1: Some(sha1.clone()),
                    size: pack_file.file_size,
                    phase: "Modrinth modpack files".to_string(),
                });
                pack_pending.push(PendingFile {
                    staged: stage_path,
                    destination,
                    sha1,
                    size: pack_file.file_size,
                });
            }
            crate::downloads::run_install_stage(
                &app,
                &instance_id,
                "Downloading indexed modpack files",
                &format!("Downloading {} required files", pack_pending.len()),
                download_files(
                    app.clone(),
                    instance_id.clone(),
                    specs,
                    cancellation.clone(),
                ),
            )
            .await?;
            pending.extend(pack_pending);
            let override_prefixes = [
                index.overrides.as_str(),
                index.client_overrides.as_deref().unwrap_or(""),
            ];
            let override_files = crate::downloads::run_install_stage(
                &app,
                &instance_id,
                "Applying modpack overrides",
                "Extracting client and server override entries into staging",
                async {
                    let extracted = extract_zip_entries(&pack_stage, &staging, |entry| {
                        for prefix in
                            override_prefixes.iter().filter(|prefix| !prefix.is_empty())
                        {
                            let prefix_path = format!("{}/", prefix.trim_end_matches('/'));
                            if let Some(relative) = entry.strip_prefix(&prefix_path) {
                                return Some(format!(
                                    "pack-overrides-{}/{}",
                                    prefix.replace('/', "-"),
                                    relative
                                ));
                            }
                        }
                        None
                    })
                    .map_err(|error| format!("Modrinth override archive extraction failed: {error}"))?;
                    let mut files = Vec::new();
                    for (staged, extraction_relative) in extracted {
                        let prefix = extraction_relative
                            .split('/')
                            .next()
                            .ok_or_else(|| "Modrinth override has an invalid path.".to_string())?;
                        let relative = extraction_relative
                            .strip_prefix(prefix)
                            .unwrap_or_default()
                            .trim_start_matches('/');
                        if relative.is_empty() {
                            continue;
                        }
                        let destination = safe_relative_path(relative)
                            .map_err(|error| {
                                format!("Invalid Modrinth override path {relative}: {error}")
                            })?
                            .to_string_lossy()
                            .replace('\\', "/");
                        let (sha1, size) = checksum_and_size(&staged).map_err(|error| {
                            format!(
                                "Unable to verify extracted Modrinth override {}: {error}",
                                staged.display()
                            )
                        })?;
                        files.push(PendingFile {
                            staged: staged.clone(),
                            destination: destination.clone(),
                            sha1,
                            size,
                        });
                        if let Some(content_type) = modrinth_pack_content_type(&destination) {
                            modpack_content_candidates.push(PackContentCandidate {
                                project_type: content_type,
                                sha1: checksum_and_size(&staged)
                                    .map_err(|error| {
                                        format!("Unable to hash Modrinth override {}: {error}", staged.display())
                                    })?
                                    .0,
                                destination,
                                download_url: String::new(),
                            });
                        }
                    }
                    Ok(files)
                },
            )
            .await?;
            override_file_count = override_files.len();
            for override_file in override_files {
                if let Some(existing) = pending.iter_mut().find(|file| {
                    file.destination
                        .eq_ignore_ascii_case(&override_file.destination)
                }) {
                    *existing = override_file;
                } else {
                    pending.push(override_file);
                }
            }
            modpack_content_candidates.retain(|candidate| {
                pending.iter().any(|file| {
                    file.destination == candidate.destination && file.sha1 == candidate.sha1
                })
            });
            let content_records = crate::downloads::run_install_stage(
                &app,
                &instance_id,
                "Resolving modpack content metadata",
                &format!(
                    "Resolving project icons for {} installed files",
                    modpack_content_candidates.len()
                ),
                resolve_modpack_content_records(
                    &app,
                    &client,
                    &instance,
                    modpack_content_candidates,
                    &cancellation,
                ),
            )
            .await?;
            let mut modpack_record = record_for_files(&instance, &main_source, Vec::new(), None);
            modpack_record.file_name = main_file.filename.clone();
            modpack_record.icon_data = modpack_icon_data.clone();
            planned_records.push(modpack_record);
            planned_records.extend(content_records);
        } else if project_type == ProjectType::World {
            let stage_path = staging.join("world.zip");
            add_download_spec(
                &mut specs,
                &mut pending,
                &main_file,
                stage_path.clone(),
                String::new(),
                "World archive".to_string(),
            )?;
            download_files(
                app.clone(),
                instance_id.clone(),
                specs,
                cancellation.clone(),
            )
            .await?;
            pending.clear();
            let (world_name, world_files) = copy_world_archive(
                &stage_path,
                &staging,
                &game_root,
                &project.title,
                world_name.as_deref(),
            )?;
            planned_records.push(record_for_files(
                &instance,
                &main_source,
                world_files
                    .iter()
                    .map(|file| file.destination.clone())
                    .collect(),
                Some(world_name),
            ));
            pending.extend(world_files);
        } else {
            let selected = if project_type == ProjectType::Mod {
                resolve_required_mods(
                    &client,
                    &main_source,
                    &instance,
                    &optional_dependency_ids,
                    &cancellation,
                )
                .await?
            } else {
                vec![main_source.clone()]
            };
            if project_type != ProjectType::Mod && !optional_dependency_ids.is_empty() {
                return Err("This content type does not support mod dependencies.".to_string());
            }
            if project_type == ProjectType::Mod {
                let selected_ids = selected
                    .iter()
                    .map(|source| source.project.id.as_str())
                    .collect::<HashSet<_>>();
                for source in &selected {
                    for conflicting in instance.installed_content.iter().filter(|content| {
                        content.provider == "modrinth"
                            && content.content_type == ProjectType::Mod.as_str()
                            && !(replace_project_ids.contains(&content.project_id)
                                && selected_ids.contains(content.project_id.as_str()))
                    }) {
                        if declares_incompatible_with(
                            &client,
                            &source.version,
                            &conflicting.project_id,
                            &conflicting.version_id,
                            &cancellation,
                        )
                        .await?
                        {
                            return Err(format!(
                                "{} is incompatible with installed mod {}. Remove the conflicting mod before installing.",
                                source.project.title, conflicting.name
                            ));
                        }
                    }
                }
                for installed in instance.installed_content.iter().filter(|content| {
                    content.provider == "modrinth"
                        && content.content_type == ProjectType::Mod.as_str()
                        && !(replace_project_ids.contains(&content.project_id)
                            && selected_ids.contains(content.project_id.as_str()))
                }) {
                    if installed.version_id.is_empty() {
                        continue;
                    }
                    let installed_version = fetch_version(&client, &installed.version_id, &cancellation)
                        .await
                        .map_err(|error| format!("Unable to verify compatibility with installed mod {}: {error}", installed.name))?;
                    for source in &selected {
                        if declares_incompatible_with(
                            &client,
                            &installed_version,
                            &source.project.id,
                            &source.version.id,
                            &cancellation,
                        )
                        .await?
                            && !(replace_project_ids.contains(&installed.project_id)
                                && installed.project_id == source.project.id)
                        {
                            return Err(format!(
                                "Installed mod {} declares {} incompatible. Remove the conflicting mod before installing.",
                                installed.name, source.project.title
                            ));
                        }
                    }
                }
                for source in &selected {
                    for conflicting in &selected {
                        if source.project.id != conflicting.project.id
                            && declares_incompatible_with(
                                &client,
                                &source.version,
                                &conflicting.project.id,
                                &conflicting.version.id,
                                &cancellation,
                            )
                            .await?
                        {
                            return Err(format!(
                                "{} is incompatible with required or selected dependency {}.",
                                source.project.title, conflicting.project.title
                            ));
                        }
                    }
                }
            }
            let mut to_install = Vec::new();
            for source in selected {
                if project_type == ProjectType::Mod {
                    if let Some(installed) = instance.installed_content.iter().find(|content| {
                        content.provider == "modrinth"
                            && content.project_id == source.project.id
                            && content.content_type == source.project_type.as_str()
                    }) {
                        if installed.version_id == source.version.id
                            && installed_record_files_exist(&instance, installed)
                        {
                            continue;
                        }
                        if !replace_project_ids.contains(&source.project.id) {
                            return Err(format!(
                                "Another version of {} is already installed ({}). Confirm Replace before continuing.",
                                source.project.title, installed.version
                            ));
                        }
                        replacement_ids.insert(source.project.id.clone());
                    }
                }
                to_install.push(source);
            }
            if to_install.is_empty() {
                return Ok(ContentInstallResult {
                    instance,
                    already_installed: true,
                });
            }
            for (project_index, source) in to_install.iter().enumerate() {
                let file = source
                    .files
                    .first()
                    .map(|pair| pair.0.clone())
                    .unwrap_or(primary_file(&source.version)?);
                let enabled = if source.project.id == project.id {
                    update_record.as_ref().and_then(|record| record.enabled)
                } else {
                    None
                };
                let desired = content_update_target(
                    project_type,
                    &file.filename,
                    world_name.as_deref(),
                    enabled,
                )?;
                let destination_is_owned = instance.installed_content.iter().any(|content| {
                    (update_content_id.as_deref() == Some(content.id.as_str())
                        || (project_type == ProjectType::Mod
                            && content.content_type == ProjectType::Mod.as_str()
                            && replacement_ids.contains(&content.project_id)))
                        && installed_record_paths(content)
                            .iter()
                            .any(|path| path.eq_ignore_ascii_case(&desired))
                });
                let destination = if destination_is_owned
                    && validate_destination(&game_root, &desired)?.exists()
                {
                    desired.clone()
                } else {
                    choose_regular_destination(&game_root, &desired, &source.project.id)?
                };
                let stage_path = staging.join(format!("content-{project_index}.bin"));
                let mut source_specs = Vec::new();
                let mut source_pending = Vec::new();
                add_download_spec(
                    &mut source_specs,
                    &mut source_pending,
                    &file,
                    stage_path,
                    destination.clone(),
                    format!("{}: {}", source.project.title, file.filename),
                )?;
                if project_type == ProjectType::Mod {
                    crate::downloads::emit_install_stage(
                        &app,
                        &instance_id,
                        if source.project.id == project.id {
                            "Downloading main mod"
                        } else if source.optional {
                            "Downloading optional dependency"
                        } else {
                            "Downloading required dependency"
                        },
                        &source.project.title,
                    );
                    download_files(
                        app.clone(),
                        instance_id.clone(),
                        source_specs,
                        cancellation.clone(),
                    )
                    .await
                    .map_err(|error| {
                        if source.project.id == project.id {
                            format!("Main mod {} failed: {error}", source.project.title)
                        } else {
                            format!("Required dependency {} failed: {error}", source.project.title)
                        }
                    })?;
                    pending.extend(source_pending);
                } else {
                    specs.extend(source_specs);
                    pending.extend(source_pending);
                }
                let mut record = record_for_files(
                    &instance,
                    source,
                    vec![destination],
                    world_name.clone(),
                );
                match fetch_project_icon(
                    &app,
                    &source.project.id,
                    source.project.icon_url.as_deref(),
                )
                .await
                {
                    Ok(icon) => record.icon_data = icon,
                    Err(error) => eprintln!(
                        "Unable to cache the Modrinth icon for {} ({}): {error}",
                        source.project.title, source.project.id
                    ),
                }
                if source.project.id == project.id {
                    if let Some(previous) = update_record.as_ref() {
                        record.enabled = previous.enabled;
                    }
                }
                planned_records.push(record);
            }
            if project_type != ProjectType::Mod {
                download_files(
                    app.clone(),
                    instance_id.clone(),
                    specs,
                    cancellation.clone(),
                )
                .await?;
            }
        }
        if cancellation.is_cancelled() {
            return Err("Installation cancelled.".to_string());
        }
        crate::downloads::emit_install_stage(
            &app,
            &instance_id,
            "Verifying",
            &project.title,
        );
        let staged_file_count = pending.len();
        crate::downloads::report_install_stage(
            &app,
            &instance_id,
            "Installing modpack files and overrides",
            "started",
            &format!(
                "Installing {staged_file_count} verified files, including {override_file_count} overrides"
            ),
        );
        let mut created_files = Vec::<PathBuf>::new();
        let mut replacement_backups = Vec::<(PathBuf, PathBuf)>::new();
        let replacement_content_ids = instance
            .installed_content
            .iter()
            .filter(|content| {
                update_content_id.as_deref() == Some(content.id.as_str())
                    || (project_type == ProjectType::Mod
                        && content.content_type == ProjectType::Mod.as_str()
                        && replacement_ids.contains(&content.project_id))
            })
            .map(|content| content.id.clone())
            .collect::<HashSet<_>>();
        let mut replaced_file_paths = Vec::new();
        let mut seen_replaced_paths = HashSet::new();
        for content in instance
            .installed_content
            .iter()
            .filter(|content| replacement_content_ids.contains(&content.id))
        {
            for path in installed_record_paths(content) {
                if seen_replaced_paths.insert(path.to_ascii_lowercase()) {
                    replaced_file_paths.push(path);
                }
            }
        }
        let commit_result = (|| {
            crate::downloads::emit_install_stage(
                &app,
                &instance_id,
                "Installing",
                &project.title,
            );
            for file in pending.iter().filter(|file| !file.destination.is_empty()) {
                verify_pending_file(file)?;
            }
            replacement_backups.extend(stage_replaced_files(
                &game_root,
                &staging,
                &replaced_file_paths,
            )?);
            let mut destinations = HashSet::new();
            for file in &pending {
                if cancellation.is_cancelled() {
                    return Err("Installation cancelled.".to_string());
                }
                if file.destination.is_empty() {
                    continue;
                }
                if !destinations.insert(file.destination.to_ascii_lowercase()) {
                    return Err("Content plan contains duplicate destination files.".to_string());
                }
                let destination = validate_destination(&game_root, &file.destination)?;
                if destination.exists() {
                    return Err(format!(
                        "Content installation would overwrite existing file {}.",
                        file.destination
                    ));
                }
                let _parent = create_safe_parent(&game_root, &file.destination)?;
                if !destination
                    .parent()
                    .unwrap()
                    .canonicalize()
                    .is_ok_and(|path| path.starts_with(&game_root))
                {
                    return Err("Content destination resolves outside this instance.".to_string());
                }
                let staged_hash = checksum_and_size(&file.staged)?;
                if staged_hash.1 != file.size || !staged_hash.0.eq_ignore_ascii_case(&file.sha1) {
                    if project_type == ProjectType::Mod {
                        let project_name = planned_records
                            .iter()
                            .find(|record| record.installed_files.contains(&file.destination))
                            .map(|record| record.name.as_str())
                            .unwrap_or("Mod");
                        return Err(format!(
                            "Modrinth dependency or mod {project_name} failed staged integrity validation."
                        ));
                    }
                    return Err(format!(
                        "Staged content file {} failed integrity validation.",
                        file.destination
                    ));
                }
                fs::rename(&file.staged, &destination)
                    .map_err(|error| format!("Unable to install {}: {error}", file.destination))?;
                created_files.push(destination);
            }
            for record in &mut planned_records {
                if project_type == ProjectType::Modpack && record.project_id == project.id {
                    record.installed_files.extend(
                        pending
                            .iter()
                            .filter(|file| !file.destination.is_empty())
                            .map(|file| file.destination.clone()),
                    );
                }
            }
            instance
                .installed_content
                .retain(|content| !replacement_content_ids.contains(&content.id));
            instance.installed_content.extend(planned_records);
            let instances_root = storage::instances_directory(&app)?;
            let metadata_dir = storage::instance_directory(&instances_root, &instance_id)?;
            crate::downloads::report_install_stage(
                &app,
                &instance_id,
                "Installed content metadata",
                "started",
                "Persisting the installed modpack file records",
            );
            if let Err(error) = storage::save_instance(&metadata_dir, &instance) {
                crate::downloads::report_install_stage(
                    &app,
                    &instance_id,
                    "Installed content metadata",
                    "failed",
                    &error,
                );
                return Err(error);
            }
            crate::downloads::report_install_stage(
                &app,
                &instance_id,
                "Installed content metadata",
                "completed",
                &format!(
                    "Persisted {} installed content records",
                    instance.installed_content.len()
                ),
            );
            Ok(())
        })();
        if let Err(error) = commit_result {
            crate::downloads::report_install_stage(
                &app,
                &instance_id,
                "Installing modpack files and overrides",
                "failed",
                &error,
            );
            for file in created_files.iter().rev() {
                let _ = fs::remove_file(file);
            }
            restore_replaced_files(&replacement_backups);
            return Err(error);
        }
        crate::downloads::report_install_stage(
            &app,
            &instance_id,
            "Installing modpack files and overrides",
            "completed",
            &format!(
                "Installed {staged_file_count} verified files, including {override_file_count} overrides"
            ),
        );
        if project_type != ProjectType::Modpack {
            crate::downloads::emit_install_stage(&app, &instance_id, "Complete", &project.title);
        }
        Ok(ContentInstallResult {
            instance,
            already_installed: false,
        })
    }
    .await;
    let _ = fs::remove_dir_all(&staging);
    result
}

#[tauri::command]
pub async fn install_content(
    app: AppHandle,
    instance_id: String,
    project_id: String,
    version_id: String,
    content_type: String,
    world_name: Option<String>,
    optional_dependency_ids: Vec<String>,
    replace_project_ids: Vec<String>,
) -> Result<ContentInstallResult, String> {
    let cancellation = crate::downloads::register_install(&instance_id)?;
    let result = install_inner(
        app,
        instance_id.clone(),
        project_id,
        version_id,
        content_type,
        world_name,
        optional_dependency_ids,
        replace_project_ids,
        None,
        cancellation,
        false,
    )
    .await;
    crate::downloads::unregister_install(&instance_id);
    result
}

#[tauri::command]
pub async fn ensure_fabric_api(
    app: AppHandle,
    instance_id: String,
) -> Result<ContentInstallResult, String> {
    let instance = storage::get_instance(&app, &instance_id)?;
    if !supports_fabric_api(&instance) {
        return Err(
            "Automatic Fabric API setup is only available for Fabric instances.".to_string(),
        );
    }
    if instance.status != InstanceStatus::Ready {
        return Err("Install this Fabric instance before adding Fabric API.".to_string());
    }
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| format!("Unable to determine the current time: {error}"))?
        .as_secs();
    if fabric_api_check_is_fresh(&instance, now) {
        return Ok(ContentInstallResult {
            instance,
            already_installed: true,
        });
    }

    let _guard = FabricApiCheckGuard::acquire(&instance_id)?;
    let instance = storage::get_instance(&app, &instance_id)?;
    if !supports_fabric_api(&instance) {
        return Err(
            "Automatic Fabric API setup is only available for Fabric instances.".to_string(),
        );
    }
    if instance.status != InstanceStatus::Ready {
        return Err("Install this Fabric instance before adding Fabric API.".to_string());
    }
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| format!("Unable to determine the current time: {error}"))?
        .as_secs();
    if fabric_api_check_is_fresh(&instance, now) {
        return Ok(ContentInstallResult {
            instance,
            already_installed: true,
        });
    }

    let current_record = fabric_api_record(&instance).cloned();
    if current_record.is_none() && has_untracked_fabric_api_file(&instance)? {
        return Err("A Fabric API JAR exists in this instance without launcher metadata. It was left untouched to avoid installing a duplicate; manage or remove that file from Instance Content first.".to_string());
    }

    let cancellation = crate::downloads::register_install(&instance_id)?;
    crate::downloads::report_install_stage(
        &app,
        &instance_id,
        "Fabric API setup",
        "started",
        &format!(
            "Checking Fabric API for Minecraft {}",
            instance.minecraft_version
        ),
    );
    crate::downloads::emit_install_stage(&app, &instance_id, "Checking Fabric API", &instance.name);
    let result: Result<ContentInstallResult, String> = async {
        let client = modrinth_client()?;
        let versions: Vec<ModrinthVersion> = request_json(
            &client,
            modrinth_url(&["project", FABRIC_API_PROJECT_ID, "version"])?,
            &cancellation,
        )
        .await
        .map_err(|error| format!("Unable to check Fabric API releases: {error}"))?;
        let selected = latest_stable_fabric_api_version(&versions, &instance)?
            .ok_or_else(|| {
                format!(
                    "No stable Fabric API release is compatible with Minecraft {} and Fabric Loader.",
                    instance.minecraft_version
                )
            })?;

        if let Some(record) = current_record.as_ref() {
            if version_matches_installed(record, selected)
                && fabric_api_record_has_file(&instance, record)
            {
                let mut current = instance;
                current.fabric_api_checked_at = Some(now);
                let root = storage::instances_directory(&app)?;
                let directory = storage::instance_directory(&root, &instance_id)?;
                storage::save_instance(&directory, &current)?;
                crate::downloads::report_install_stage(
                    &app,
                    &instance_id,
                    "Fabric API setup",
                    "completed",
                    &format!("Fabric API {} is already current", selected.version_number),
                );
                return Ok(ContentInstallResult {
                    instance: current,
                    already_installed: true,
                });
            }
        }

        crate::downloads::emit_install_stage(
            &app,
            &instance_id,
            "Installing Fabric API",
            &selected.version_number,
        );
        let install_result = install_inner(
            app.clone(),
            instance_id.clone(),
            FABRIC_API_PROJECT_ID.to_string(),
            selected.id.clone(),
            ProjectType::Mod.as_str().to_string(),
            None,
            Vec::new(),
            vec![FABRIC_API_PROJECT_ID.to_string()],
            current_record.as_ref().map(|record| record.id.clone()),
            cancellation.clone(),
            false,
        )
        .await
        .map_err(|error| format!("Fabric API could not be installed: {error}"))?;

        let mut installed = install_result.instance;
        installed.fabric_api_checked_at = Some(now);
        let root = storage::instances_directory(&app)?;
        let directory = storage::instance_directory(&root, &instance_id)?;
        storage::save_instance(&directory, &installed)?;
        crate::downloads::report_install_stage(
            &app,
            &instance_id,
            "Fabric API setup",
            "completed",
            &format!("Installed Fabric API {}", selected.version_number),
        );
        Ok(ContentInstallResult {
            instance: installed,
            already_installed: install_result.already_installed,
        })
    }
    .await;
    if let Err(error) = &result {
        crate::downloads::report_install_stage(
            &app,
            &instance_id,
            "Fabric API setup",
            "failed",
            error,
        );
    }
    crate::downloads::unregister_install(&instance_id);
    result
}

#[tauri::command]
pub async fn update_instance_content(
    app: AppHandle,
    instance_id: String,
    content_id: String,
    version_id: Option<String>,
) -> Result<ContentInstallResult, String> {
    let cancellation = crate::downloads::register_install(&instance_id)?;
    let result = async {
        let instance = storage::get_instance(&app, &instance_id)?;
        let record = instance
            .installed_content
            .iter()
            .find(|content| content.id == content_id)
            .cloned()
            .ok_or_else(|| "Installed content was not found.".to_string())?;
        if record.provider != "modrinth" {
            return Err("Only Modrinth content can be updated currently.".to_string());
        }
        let project_type = ProjectType::parse(&record.content_type)?;
        if project_type == ProjectType::World {
            return Err("World updates are not supported.".to_string());
        }
        let client = modrinth_client()?;
        let versions: Vec<ModrinthVersion> = request_json(
            &client,
            modrinth_url(&["project", &record.project_id, "version"])?,
            &cancellation,
        )
        .await?;
        let selected = if let Some(version_id) = version_id.as_deref() {
            let selected = fetch_version(&client, version_id, &cancellation).await?;
            if selected
                .project_id
                .as_deref()
                .is_some_and(|project_id| project_id != record.project_id)
            {
                return Err("Selected Modrinth version belongs to a different project.".to_string());
            }
            if !is_compatible(&selected, &instance, project_type)
                || !primary_extension_matches(project_type, &primary_file(&selected)?.filename)
            {
                return Err(format!(
                    "Selected version {} is not compatible with this instance.",
                    selected.version_number
                ));
            }
            selected
        } else {
            latest_compatible_version(&versions, &instance, project_type)?
                .ok_or_else(|| {
                    "No compatible Modrinth version exists for this instance.".to_string()
                })?
                .clone()
        };
        if version_matches_installed(&record, &selected) {
            return Ok(ContentInstallResult {
                instance,
                already_installed: true,
            });
        }
        if project_type == ProjectType::Mod {
            validate_mod_update_dependencies(
                &client,
                &instance,
                &record.id,
                &record.project_id,
                &selected,
                &cancellation,
            )
            .await?;
        }
        install_inner(
            app.clone(),
            instance_id.clone(),
            record.project_id.clone(),
            selected.id.clone(),
            record.content_type.clone(),
            record.world_name.clone(),
            Vec::new(),
            if project_type == ProjectType::Mod {
                vec![record.project_id.clone()]
            } else {
                Vec::new()
            },
            Some(record.id),
            cancellation.clone(),
            false,
        )
        .await
    }
    .await;
    crate::downloads::unregister_install(&instance_id);
    result
}

#[tauri::command]
pub async fn get_compatible_content_versions(
    app: AppHandle,
    instance_id: String,
    content_id: String,
) -> Result<Vec<CompatibleContentVersion>, String> {
    let instance = storage::get_instance(&app, &instance_id)?;
    let record = instance
        .installed_content
        .iter()
        .find(|content| content.id == content_id)
        .ok_or_else(|| "Installed content was not found.".to_string())?;
    if record.provider != "modrinth" {
        return Err("Only Modrinth content has selectable versions currently.".to_string());
    }
    let project_type = ProjectType::parse(&record.content_type)?;
    if project_type == ProjectType::World {
        return Err("World versions are not supported.".to_string());
    }
    let client = modrinth_client()?;
    let cancellation = CancellationToken::new();
    let versions: Vec<ModrinthVersion> = request_json(
        &client,
        modrinth_url(&["project", &record.project_id, "version"])?,
        &cancellation,
    )
    .await?;
    compatible_content_versions(&versions, &instance, project_type)
}

#[tauri::command]
pub async fn sync_instance_content_icons(
    app: AppHandle,
    instance_id: String,
) -> Result<Option<Instance>, String> {
    let mut instance = storage::get_instance(&app, &instance_id)?;
    let client = match modrinth_client() {
        Ok(client) => client,
        Err(error) => {
            eprintln!("Unable to initialize Modrinth icon synchronization: {error}");
            return Ok(None);
        }
    };
    let cancellation = CancellationToken::new();
    let mut changed = false;
    let mut project_cache = HashMap::<String, Option<ModrinthProject>>::new();
    let mut icon_cache = HashMap::<String, Option<String>>::new();
    for record in instance
        .installed_content
        .iter_mut()
        .filter(|record| record.provider == "modrinth" && !record.project_id.is_empty())
    {
        if record.icon_data.is_some() {
            continue;
        }
        if !icon_cache.contains_key(&record.project_id) {
            match fetch_project_icon(&app, &record.project_id, record.icon_url.as_deref()).await {
                Ok(Some(icon)) => {
                    icon_cache.insert(record.project_id.clone(), Some(icon.clone()));
                    record.icon_data = Some(icon);
                    changed = true;
                    continue;
                }
                Ok(None) => {}
                Err(error) => eprintln!(
                    "Unable to load the cached Modrinth icon for {}: {error}",
                    record.project_id
                ),
            }
        }
        if let Some(Some(icon)) = icon_cache.get(&record.project_id) {
            record.icon_data = Some(icon.clone());
            changed = true;
            continue;
        }
        if !project_cache.contains_key(&record.project_id) {
            let project = fetch_project_metadata(&client, &record.project_id, &cancellation)
                .await
                .ok();
            project_cache.insert(record.project_id.clone(), project);
        }
        if let Some(Some(project)) = project_cache.get(&record.project_id) {
            if record.name != project.title {
                record.name.clone_from(&project.title);
                changed = true;
            }
            if project.author.is_some() && record.author != project.author {
                record.author.clone_from(&project.author);
                changed = true;
            }
            if record.icon_url != project.icon_url {
                record.icon_url.clone_from(&project.icon_url);
                changed = true;
            }
        }
        let icon_url = project_cache
            .get(&record.project_id)
            .and_then(Option::as_ref)
            .and_then(|project| project.icon_url.as_deref())
            .or(record.icon_url.as_deref());
        if !icon_cache.contains_key(&record.project_id) {
            match fetch_project_icon(&app, &record.project_id, icon_url).await {
                Ok(icon) => {
                    if let Some(icon) = &icon {
                        record.icon_data = Some(icon.clone());
                        changed = true;
                    }
                    icon_cache.insert(record.project_id.clone(), icon);
                }
                Err(error) => {
                    eprintln!(
                        "Unable to synchronize the Modrinth icon for {}: {error}",
                        record.project_id
                    );
                    icon_cache.insert(record.project_id.clone(), None);
                }
            }
        }
    }
    if let Some(modpack) = instance.modpack_install.as_ref() {
        if instance
            .icon
            .as_deref()
            .map_or(true, |icon| !icon.starts_with("data:image/"))
        {
            let project = if let Some(project) = project_cache.get(&modpack.project_id) {
                project.clone()
            } else {
                let project = fetch_project_metadata(&client, &modpack.project_id, &cancellation)
                    .await
                    .ok();
                project_cache.insert(modpack.project_id.clone(), project.clone());
                project
            };
            if let Some(project) = project {
                match fetch_project_icon(&app, &project.id, project.icon_url.as_deref()).await {
                    Ok(Some(icon)) => {
                        instance.icon = Some(icon);
                        changed = true;
                    }
                    Ok(None) => {}
                    Err(error) => eprintln!(
                        "Unable to synchronize the Modrinth modpack icon for {}: {error}",
                        project.id
                    ),
                }
            }
        }
    }
    if !changed {
        return Ok(None);
    }
    let root = storage::instances_directory(&app)?;
    let directory = storage::instance_directory(&root, &instance_id)?;
    storage::save_instance(&directory, &instance)?;
    Ok(Some(instance))
}

#[tauri::command]
pub async fn check_instance_content_updates(
    app: AppHandle,
    instance_id: String,
) -> Result<Vec<ContentUpdateCheck>, String> {
    let _check_guard = UpdateCheckGuard::acquire(&instance_id)?;
    if crate::downloads::is_install_active(&instance_id) {
        return Err(
            "Wait for content operations to finish before checking for updates.".to_string(),
        );
    }
    let instance = storage::get_instance(&app, &instance_id)?;
    let client = modrinth_client()?;
    let cancellation = CancellationToken::new();
    let mut versions_cache = HashMap::<String, Result<Vec<ModrinthVersion>, String>>::new();
    let mut results = Vec::new();
    for record in &instance.installed_content {
        if record.content_type == ProjectType::World.as_str() {
            continue;
        }
        let project_type = match ProjectType::parse(&record.content_type) {
            Ok(ProjectType::World) | Err(_) => continue,
            Ok(project_type) => project_type,
        };
        let mut result = ContentUpdateCheck {
            content_id: record.id.clone(),
            project_id: record.project_id.clone(),
            content_type: record.content_type.clone(),
            current_version: record.version.clone(),
            latest_version_id: None,
            latest_version: None,
            status: ContentUpdateStatus::UnableToCheck,
            error: None,
        };
        if record.provider != "modrinth" || record.project_id.is_empty() {
            result.error =
                Some("Installed content does not have checkable Modrinth metadata.".to_string());
            results.push(result);
            continue;
        }
        let versions = if let Some(cached) = versions_cache.get(&record.project_id) {
            cached.clone()
        } else {
            let fetched = request_json::<Vec<ModrinthVersion>>(
                &client,
                modrinth_url(&["project", &record.project_id, "version"])?,
                &cancellation,
            )
            .await;
            versions_cache.insert(record.project_id.clone(), fetched.clone());
            fetched
        };
        let versions = match versions {
            Ok(versions) => versions,
            Err(error) => {
                result.error = Some(error);
                results.push(result);
                continue;
            }
        };
        let latest = match latest_compatible_version(&versions, &instance, project_type) {
            Ok(Some(version)) => version,
            Ok(None) => {
                result.status = ContentUpdateStatus::Incompatible;
                result.error =
                    Some("No compatible Modrinth version exists for this instance.".to_string());
                results.push(result);
                continue;
            }
            Err(error) => {
                result.error = Some(error);
                results.push(result);
                continue;
            }
        };
        result.latest_version_id = Some(latest.id.clone());
        result.latest_version = Some(latest.version_number.clone());
        let same_version = version_matches_installed(record, latest);
        if same_version {
            result.status = ContentUpdateStatus::UpToDate;
            results.push(result);
            continue;
        }
        if project_type == ProjectType::Mod {
            match validate_mod_update_dependencies(
                &client,
                &instance,
                &record.id,
                &record.project_id,
                latest,
                &cancellation,
            )
            .await
            {
                Ok(()) => {}
                Err(error) => {
                    result.status = if is_update_incompatibility(&error) {
                        ContentUpdateStatus::Incompatible
                    } else {
                        ContentUpdateStatus::UnableToCheck
                    };
                    result.error = Some(error);
                    results.push(result);
                    continue;
                }
            }
        }
        result.status = ContentUpdateStatus::UpdateAvailable;
        results.push(result);
    }
    Ok(results)
}

#[tauri::command]
pub fn remove_instance_content(
    app: AppHandle,
    instance_id: String,
    content_id: String,
) -> Result<Instance, String> {
    let mut instance = storage::get_instance(&app, &instance_id)?;
    if crate::downloads::is_install_active(&instance_id) {
        return Err("Wait for content downloads to finish before removing content.".to_string());
    }
    let index = instance
        .installed_content
        .iter()
        .position(|content| content.id == content_id)
        .ok_or_else(|| "Installed content was not found.".to_string())?;
    let record = instance.installed_content[index].clone();
    if record.content_type == ProjectType::World.as_str() && record.world_name.is_none() {
        return Err("World removal metadata is incomplete; no files were removed.".to_string());
    }
    let root = canonical_game_root(&instance)?;
    let files = if record.content_type == ProjectType::World.as_str() {
        vec![format!(
            "saves/{}",
            record.world_name.as_deref().unwrap_or_default()
        )]
    } else if record.installed_files.is_empty() {
        match ProjectType::parse(&record.content_type)? {
            ProjectType::World => vec![format!(
                "saves/{}",
                record.world_name.as_deref().unwrap_or_default()
            )],
            ProjectType::DataPack => vec![format!(
                "saves/{}/datapacks/{}",
                record.world_name.as_deref().unwrap_or_default(),
                record.file_name
            )],
            project_type => vec![format!("{}/{}", project_type.directory(), record.file_name)],
        }
    } else {
        record.installed_files.clone()
    };
    let quarantine = root.join(format!(".fable-content-remove-{}", Uuid::new_v4()));
    fs::create_dir(&quarantine).map_err(|error| error.to_string())?;
    let mut moved = Vec::<(PathBuf, PathBuf)>::new();
    for (index, relative) in files.iter().enumerate() {
        let target = if record.content_type == ProjectType::World.as_str() {
            let relative = safe_relative_path(relative)?;
            let target = root.join(relative);
            let metadata = fs::symlink_metadata(&target)
                .map_err(|_| "The selected world no longer exists.".to_string())?;
            if metadata.file_type().is_symlink() || !metadata.is_dir() {
                return Err("Only a regular world directory can be removed.".to_string());
            }
            if !target
                .canonicalize()
                .is_ok_and(|path| path.starts_with(&root))
            {
                return Err("The selected world is outside this instance.".to_string());
            }
            target
        } else {
            validate_destination(&root, relative)?
        };
        if !target.exists() {
            continue;
        }
        let metadata = fs::symlink_metadata(&target).map_err(|error| error.to_string())?;
        if metadata.file_type().is_symlink()
            || (record.content_type != ProjectType::World.as_str() && !metadata.is_file())
            || (record.content_type == ProjectType::World.as_str() && !metadata.is_dir())
        {
            let _ = fs::remove_dir_all(&quarantine);
            return Err("Selected content contains an unsafe filesystem entry.".to_string());
        }
        if !target
            .canonicalize()
            .is_ok_and(|path| path.starts_with(&root))
        {
            let _ = fs::remove_dir_all(&quarantine);
            return Err("Selected content resolves outside this instance.".to_string());
        }
        let parked = quarantine.join(index.to_string());
        if let Err(error) = fs::rename(&target, &parked) {
            for (original, backup) in moved.iter().rev() {
                let _ = fs::rename(backup, original);
            }
            let _ = fs::remove_dir_all(&quarantine);
            return Err(format!("Unable to safely remove content: {error}"));
        }
        moved.push((target, parked));
    }
    instance.installed_content.remove(index);
    let instances_root = storage::instances_directory(&app)?;
    let metadata_dir = storage::instance_directory(&instances_root, &instance_id)?;
    if let Err(error) = storage::save_instance(&metadata_dir, &instance) {
        for (original, backup) in moved.iter().rev() {
            let _ = fs::rename(backup, original);
        }
        let _ = fs::remove_dir_all(&quarantine);
        return Err(error);
    }
    fs::remove_dir_all(quarantine)
        .map_err(|_| "Content was removed, but a temporary cleanup folder remains.".to_string())?;
    Ok(instance)
}

#[tauri::command]
pub fn set_instance_content_enabled(
    app: AppHandle,
    instance_id: String,
    content_id: String,
    enabled: bool,
) -> Result<Instance, String> {
    if crate::downloads::is_install_active(&instance_id) {
        return Err(
            "Wait for content downloads to finish before changing installed content.".to_string(),
        );
    }
    if crate::minecraft::get_running_instances()
        .iter()
        .any(|running| running.instance_id == instance_id)
    {
        return Err("Stop Minecraft before changing mod state.".to_string());
    }
    let mut instance = storage::get_instance(&app, &instance_id)?;
    let index = instance
        .installed_content
        .iter()
        .position(|content| content.id == content_id)
        .ok_or_else(|| "Installed content was not found.".to_string())?;
    let record = &mut instance.installed_content[index];
    if record.content_type != ProjectType::Mod.as_str() {
        return Err("Enable and disable is only supported for installed mods.".to_string());
    }
    if record.enabled.unwrap_or(true) == enabled {
        return Ok(instance);
    }
    let relative = record
        .installed_files
        .first()
        .cloned()
        .ok_or_else(|| "Installed mod metadata is missing its file path.".to_string())?;
    safe_relative_path(&relative)?;
    if !relative.starts_with("mods/") {
        return Err(
            "Installed mod metadata points outside this instance's mods directory.".to_string(),
        );
    }
    let destination_relative = if enabled {
        relative
            .strip_suffix(".disabled")
            .ok_or_else(|| "Disabled mod filename is invalid.".to_string())?
            .to_string()
    } else {
        if !relative.to_ascii_lowercase().ends_with(".jar") {
            return Err("Only JAR mods can be disabled.".to_string());
        }
        format!("{relative}.disabled")
    };
    let root = canonical_game_root(&instance)?;
    let source = validate_destination(&root, &relative)?;
    let destination = validate_destination(&root, &destination_relative)?;
    let source_metadata = fs::symlink_metadata(&source)
        .map_err(|_| "Installed mod file no longer exists.".to_string())?;
    if source_metadata.file_type().is_symlink() || !source_metadata.is_file() {
        return Err("Only regular mod files can be enabled or disabled.".to_string());
    }
    if destination.exists() {
        return Err("A file already exists at the mod state change destination.".to_string());
    }
    fs::rename(&source, &destination)
        .map_err(|error| format!("Unable to change mod state: {error}"))?;
    let record = &mut instance.installed_content[index];
    record.installed_files[0] = destination_relative.clone();
    record.file_name = Path::new(&destination_relative)
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned();
    record.enabled = Some(enabled);
    let instances_root = storage::instances_directory(&app)?;
    let metadata_dir = storage::instance_directory(&instances_root, &instance_id)?;
    if let Err(error) = storage::save_instance(&metadata_dir, &instance) {
        let _ = fs::rename(&destination, &source);
        return Err(error);
    }
    Ok(instance)
}

#[cfg(test)]
mod tests {
    use super::{
        checksum_and_size, compatible_content_versions, content_target, content_update_target,
        declares_incompatible, dependency_ids, download_urls_for_pack, extract_zip_entries,
        fabric_api_check_is_fresh, fabric_api_record_has_file, has_untracked_fabric_api_file,
        inspect_local_mrpack_path, is_compatible, is_update_incompatibility,
        latest_compatible_version, latest_stable_fabric_api_version, modpack_instance_requirements,
        modpack_loader, modrinth_ids_from_file_url, modrinth_pack_content_type, parse_pack_index,
        primary_modpack_file, restore_replaced_files, run_modpack_install_stages,
        safe_relative_path, stage_replaced_files, supports_fabric_api, validate_identifier,
        validate_modrinth_download_url, validate_pack_dependencies, validate_world_name,
        verify_pending_file, version_matches_installed, ModrinthVersion, PackFile, PackIndex,
        PendingFile, ProjectType, UpdateCheckGuard,
    };
    use crate::instances::model::InstalledContent;
    use crate::instances::{Instance, MinecraftLoader};
    use std::io::Write;
    use std::path::Path;
    use std::sync::{Arc, Mutex};
    use uuid::Uuid;
    use zip::write::SimpleFileOptions;

    #[tokio::test]
    async fn modpack_install_stays_active_until_final_stage_finishes() {
        let stages = Arc::new(Mutex::new(Vec::new()));
        let base_stages = Arc::clone(&stages);
        let content_stages = Arc::clone(&stages);
        let finish_stages = Arc::clone(&stages);
        let (finish_started_tx, finish_started_rx) = tokio::sync::oneshot::channel();
        let (release_finish_tx, release_finish_rx) = tokio::sync::oneshot::channel();

        let install = tokio::spawn(run_modpack_install_stages(
            move || async move {
                base_stages.lock().unwrap().push("base");
                Ok(())
            },
            move || async move {
                content_stages.lock().unwrap().push("content");
                Ok(true)
            },
            move || async move {
                finish_stages.lock().unwrap().push("finish");
                finish_started_tx.send(()).unwrap();
                release_finish_rx.await.map_err(|error| error.to_string())?;
                Ok(())
            },
        ));

        finish_started_rx.await.unwrap();
        assert!(!install.is_finished());
        assert_eq!(*stages.lock().unwrap(), ["base", "content", "finish"]);

        release_finish_tx.send(()).unwrap();
        assert!(install.await.unwrap().unwrap());
    }

    #[test]
    fn content_paths_reject_traversal_and_absolute_entries() {
        for path in [
            "../escape",
            "mods/../../escape.jar",
            "/absolute",
            "C:/outside",
        ] {
            assert!(safe_relative_path(path).is_err());
        }
        assert!(safe_relative_path("mods/example.jar").is_ok());
    }

    #[test]
    fn content_identifiers_and_urls_are_validated() {
        assert!(validate_identifier("validProject123").is_ok());
        assert!(validate_identifier("../outside").is_err());
        assert!(validate_modrinth_download_url("https://cdn.modrinth.com/data/file.jar").is_ok());
        assert!(validate_modrinth_download_url("http://cdn.modrinth.com/file.jar").is_err());
    }

    #[test]
    fn data_packs_require_a_world_scoped_destination() {
        let instance: Instance = serde_json::from_value(serde_json::json!({
            "id":"test", "name":"Test", "minecraftVersion":"1.21.8", "loader":"fabric",
            "loaderVersion":"0.17.0", "javaPath":null, "javaVersion":null, "memoryMin":1024,
            "memoryMax":2048, "gameDirectory":"C:/Games/Test", "createdAt":0, "lastPlayed":null,
            "icon":null, "status":"ready", "jvmArgs":[]
        }))
        .unwrap();
        assert!(content_target(ProjectType::DataPack, "pack.zip", None).is_err());
        assert_eq!(
            content_target(ProjectType::DataPack, "pack.zip", Some("World")).unwrap(),
            Path::new("saves/World/datapacks/pack.zip").to_string_lossy()
        );
        assert!(content_target(ProjectType::ResourcePack, "pack.zip", None).is_ok());
        assert_eq!(instance.loader, MinecraftLoader::Fabric);
    }

    fn instance(loader: MinecraftLoader, loader_version: Option<&str>) -> Instance {
        instance_for_minecraft_version("1.21.8", loader, loader_version)
    }

    fn instance_for_minecraft_version(
        minecraft_version: &str,
        loader: MinecraftLoader,
        loader_version: Option<&str>,
    ) -> Instance {
        serde_json::from_value(serde_json::json!({
            "id":"test", "name":"Test", "minecraftVersion":minecraft_version, "loader":loader,
            "loaderVersion":loader_version, "javaPath":null, "javaVersion":null,
            "memoryMin":1024, "memoryMax":2048, "gameDirectory":"C:/Games/Test",
            "createdAt":0, "lastPlayed":null, "icon":null, "status":"ready", "jvmArgs":[]
        }))
        .unwrap()
    }

    fn update_version(
        id: &str,
        number: &str,
        game: &str,
        loader: &str,
        published: &str,
        version_type: &str,
    ) -> ModrinthVersion {
        serde_json::from_value(serde_json::json!({
            "id":id, "project_id":"project", "name":number, "version_number":number,
            "game_versions":[game], "loaders":[loader], "version_type":version_type,
            "date_published":published,
            "files":[{"filename":"content.jar","url":"https://cdn.modrinth.com/content.jar","primary":true,"size":1,"hashes":{"sha1":"0000000000000000000000000000000000000000"}}]
        })).unwrap()
    }

    fn installed_mod(version_id: &str, version: &str) -> InstalledContent {
        serde_json::from_value(serde_json::json!({
            "id":"installed-record", "contentType":"mod", "provider":"modrinth",
            "projectId":"project", "name":"Mod", "version":version,
            "versionId":version_id, "minecraftVersion":"1.21.8", "loader":"fabric",
            "author":null, "iconUrl":null, "fileName":"content.jar",
            "installedFiles":["mods/content.jar"], "worldName":null, "installedAt":0,
            "enabled":true, "updateAvailable":false
        }))
        .unwrap()
    }

    #[test]
    fn legacy_installed_content_without_update_fields_still_loads() {
        let installed: InstalledContent = serde_json::from_value(serde_json::json!({
            "id":"legacy", "contentType":"mod", "provider":"modrinth",
            "projectId":"project", "name":"Mod", "version":"10.0",
            "minecraftVersion":"1.21.8", "loader":"fabric", "author":null,
            "iconUrl":null, "fileName":"content.jar", "installedAt":0,
            "updateAvailable":false
        }))
        .unwrap();
        assert!(installed.version_id.is_empty());
        assert!(installed.installed_files.is_empty());
        assert_eq!(installed.version, "10.0");
        assert!(installed.icon_data.is_none());
    }

    #[test]
    fn modrinth_pack_paths_and_urls_resolve_supported_content_metadata() {
        assert_eq!(
            modrinth_ids_from_file_url(
                "https://cdn.modrinth.com/data/abc123/versions/version456/mod.jar"
            ),
            Some(("abc123".to_string(), "version456".to_string()))
        );
        assert_eq!(
            modrinth_ids_from_file_url(
                "https://example.org/data/abc123/versions/version456/mod.jar"
            ),
            None
        );
        assert_eq!(
            modrinth_pack_content_type("mods/example.jar"),
            Some(ProjectType::Mod)
        );
        assert_eq!(
            modrinth_pack_content_type("resourcepacks/example.zip"),
            Some(ProjectType::ResourcePack)
        );
        assert_eq!(
            modrinth_pack_content_type("shaderpacks/example.zip"),
            Some(ProjectType::Shader)
        );
        assert_eq!(
            modrinth_pack_content_type("saves/world/datapacks/example.zip"),
            Some(ProjectType::DataPack)
        );
        assert_eq!(modrinth_pack_content_type("config/settings.json"), None);
    }

    #[test]
    fn compatibility_uses_minecraft_and_mod_loader_metadata() {
        let target = instance(MinecraftLoader::Fabric, Some("0.17.0"));
        let version: ModrinthVersion = serde_json::from_value(serde_json::json!({
            "id":"v1", "project_id":"p1", "name":"release", "version_number":"1.0",
            "game_versions":["1.21.8"], "loaders":["fabric"],
            "files":[{"filename":"mod.jar","url":"https://cdn.modrinth.com/mod.jar","primary":true,"size":1,"hashes":{"sha1":"0000000000000000000000000000000000000000"}}]
        })).unwrap();
        let project_type = ProjectType::Mod;
        let project = super::ModrinthProject {
            id: "p1".to_string(),
            project_type: "mod".to_string(),
            all_project_types: vec!["mod".to_string()],
            title: "Mod".to_string(),
            icon_url: None,
            team: None,
            author: None,
        };
        assert!(is_compatible(&version, &target, project_type));
        let mut wrong_version = version;
        wrong_version.game_versions = vec!["1.20.1".to_string()];
        assert!(!is_compatible(&wrong_version, &target, project_type));
        assert_eq!(project.id, "p1");
    }

    #[test]
    fn fabric_api_selection_requires_a_stable_exact_game_and_fabric_release() {
        let target = instance(MinecraftLoader::Fabric, Some("0.17.0"));
        let versions = vec![
            update_version(
                "old",
                "1.0",
                "1.21.8",
                "fabric",
                "2025-01-01T00:00:00Z",
                "release",
            ),
            update_version(
                "new",
                "2.0",
                "1.21.8",
                "fabric",
                "2026-01-01T00:00:00Z",
                "release",
            ),
            update_version(
                "beta",
                "3.0",
                "1.21.8",
                "fabric",
                "2027-01-01T00:00:00Z",
                "beta",
            ),
            update_version(
                "wrong-game",
                "4.0",
                "1.20.1",
                "fabric",
                "2028-01-01T00:00:00Z",
                "release",
            ),
            update_version(
                "wrong-loader",
                "5.0",
                "1.21.8",
                "quilt",
                "2029-01-01T00:00:00Z",
                "release",
            ),
        ];
        let latest = latest_stable_fabric_api_version(&versions, &target)
            .unwrap()
            .unwrap();
        assert_eq!(latest.id, "new");

        let incompatible = vec![
            versions[2].clone(),
            versions[3].clone(),
            versions[4].clone(),
        ];
        assert!(latest_stable_fabric_api_version(&incompatible, &target)
            .unwrap()
            .is_none());
    }

    #[test]
    fn fabric_api_automatic_flow_only_accepts_fabric_instances() {
        for loader in [
            MinecraftLoader::Fabric,
            MinecraftLoader::Vanilla,
            MinecraftLoader::Forge,
            MinecraftLoader::NeoForge,
            MinecraftLoader::Quilt,
        ] {
            assert_eq!(
                supports_fabric_api(&instance(loader.clone(), Some("0.17.0"))),
                loader == MinecraftLoader::Fabric
            );
        }
    }

    #[test]
    fn fabric_api_refresh_cache_requires_a_present_tracked_jar() {
        let root = std::env::temp_dir().join(format!("fable-fabric-api-{}", uuid::Uuid::new_v4()));
        let mods = root.join("mods");
        std::fs::create_dir_all(&mods).unwrap();
        let jar = mods.join("fabric-api.jar");
        std::fs::write(&jar, b"tracked API").unwrap();
        let mut target = instance(MinecraftLoader::Fabric, Some("0.17.0"));
        target.game_directory = root.to_string_lossy().into_owned();
        target.fabric_api_checked_at = Some(100);
        let mut record = installed_mod("api-v1", "1.0");
        record.project_id = super::FABRIC_API_PROJECT_ID.to_string();
        record.installed_files = vec!["mods/fabric-api.jar".to_string()];
        target.installed_content.push(record.clone());

        assert!(fabric_api_record_has_file(&target, &record));
        assert!(fabric_api_check_is_fresh(&target, 100 + 60 * 60));
        assert!(!fabric_api_check_is_fresh(&target, 100 + 25 * 60 * 60));
        std::fs::remove_file(jar).unwrap();
        assert!(!fabric_api_check_is_fresh(&target, 100 + 60 * 60));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn untracked_fabric_api_jars_are_detected_without_touching_files() {
        let root = std::env::temp_dir().join(format!(
            "fable-fabric-api-untracked-{}",
            uuid::Uuid::new_v4()
        ));
        let mods = root.join("mods");
        std::fs::create_dir_all(&mods).unwrap();
        let jar = mods.join("fabric-api-0.100.jar");
        std::fs::write(&jar, b"manual API").unwrap();
        let mut target = instance(MinecraftLoader::Fabric, Some("0.17.0"));
        target.game_directory = root.to_string_lossy().into_owned();

        assert!(has_untracked_fabric_api_file(&target).unwrap());
        assert_eq!(std::fs::read(&jar).unwrap(), b"manual API");
        std::fs::remove_file(jar).unwrap();
        assert!(!has_untracked_fabric_api_file(&target).unwrap());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn update_selection_uses_compatible_publication_order_not_version_strings() {
        let target = instance(MinecraftLoader::Fabric, Some("0.17.0"));
        let versions = vec![
            update_version(
                "old",
                "10.0",
                "1.21.8",
                "fabric",
                "2025-01-01T00:00:00Z",
                "release",
            ),
            update_version(
                "new",
                "2.0",
                "1.21.8",
                "fabric",
                "2026-01-01T00:00:00Z",
                "release",
            ),
            update_version(
                "wrong-game",
                "99.0",
                "1.20.1",
                "fabric",
                "2027-01-01T00:00:00Z",
                "release",
            ),
            update_version(
                "wrong-loader",
                "100.0",
                "1.21.8",
                "quilt",
                "2028-01-01T00:00:00Z",
                "release",
            ),
        ];
        let latest = latest_compatible_version(&versions, &target, ProjectType::Mod)
            .unwrap()
            .unwrap();
        assert_eq!(latest.id, "new");
        let choices = compatible_content_versions(&versions, &target, ProjectType::Mod).unwrap();
        assert_eq!(
            choices
                .iter()
                .map(|version| version.version_id.as_str())
                .collect::<Vec<_>>(),
            ["new", "old"]
        );
        assert!(!version_matches_installed(
            &installed_mod("old", "10.0"),
            latest
        ));
        assert!(version_matches_installed(
            &installed_mod("new", "2.0"),
            latest
        ));
        assert!(version_matches_installed(&installed_mod("", "2.0"), latest));
        assert!(!version_matches_installed(
            &installed_mod("", "10.0"),
            latest
        ));

        let incompatible = vec![versions[2].clone(), versions[3].clone()];
        assert!(
            latest_compatible_version(&incompatible, &target, ProjectType::Mod)
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn update_preserves_disabled_mod_file_state() {
        assert_eq!(
            content_update_target(ProjectType::Mod, "new.jar", None, Some(false)).unwrap(),
            Path::new("mods/new.jar.disabled").to_string_lossy()
        );
        assert_eq!(
            content_update_target(ProjectType::Mod, "new.jar", None, Some(true)).unwrap(),
            Path::new("mods/new.jar").to_string_lossy()
        );
        assert_eq!(
            content_update_target(ProjectType::ResourcePack, "pack.zip", None, Some(false))
                .unwrap(),
            Path::new("resourcepacks/pack.zip").to_string_lossy()
        );
    }

    #[test]
    fn failed_update_restores_only_the_recorded_instance_file() {
        let temporary_root =
            std::env::temp_dir().join(format!("fable-update-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(temporary_root.join("mods")).unwrap();
        let root = temporary_root.canonicalize().unwrap();
        let staging = root.join(".fable-content-staging-test");
        std::fs::create_dir_all(&staging).unwrap();
        let owned = root.join("mods/owned.jar");
        let other = root.join("mods/other.jar");
        std::fs::write(&owned, b"old-version").unwrap();
        std::fs::write(&other, b"other-instance-content").unwrap();
        let relative = vec!["mods/owned.jar".to_string()];
        let backups = stage_replaced_files(&root, &staging, &relative).unwrap();
        assert!(!owned.exists());
        std::fs::write(&owned, b"new-version").unwrap();
        std::fs::remove_file(&owned).unwrap();
        restore_replaced_files(&backups);
        assert_eq!(std::fs::read(&owned).unwrap(), b"old-version");
        assert_eq!(std::fs::read(&other).unwrap(), b"other-instance-content");
        assert!(stage_replaced_files(&root, &staging, &["../escape.jar".to_string()]).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn staged_hash_failure_preserves_the_installed_file() {
        let temporary_root =
            std::env::temp_dir().join(format!("fable-update-hash-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(temporary_root.join("mods")).unwrap();
        let root = temporary_root.canonicalize().unwrap();
        let old_file = root.join("mods/content.jar");
        let staged = root.join("staged-content.bin");
        std::fs::write(&old_file, b"working-version").unwrap();
        std::fs::write(&staged, b"bad-version").unwrap();
        let pending = PendingFile {
            staged,
            destination: "mods/content.jar".to_string(),
            sha1: "0000000000000000000000000000000000000000".to_string(),
            size: 11,
        };
        assert!(verify_pending_file(&pending).is_err());
        assert_eq!(std::fs::read(&old_file).unwrap(), b"working-version");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn verified_staged_file_replaces_only_its_instance_owned_target() {
        let temporary_root =
            std::env::temp_dir().join(format!("fable-update-success-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(temporary_root.join("mods")).unwrap();
        let root = temporary_root.canonicalize().unwrap();
        let staging = root.join(".fable-content-staging-test");
        std::fs::create_dir_all(&staging).unwrap();
        let destination = root.join("mods/content.jar");
        let staged = staging.join("new.jar");
        std::fs::write(&destination, b"old-version").unwrap();
        std::fs::write(&staged, b"verified-new-version").unwrap();
        let (hash, size) = checksum_and_size(&staged).unwrap();
        let pending = PendingFile {
            staged: staged.clone(),
            destination: "mods/content.jar".to_string(),
            sha1: hash,
            size,
        };
        verify_pending_file(&pending).unwrap();
        let backups =
            stage_replaced_files(&root, &staging, &["mods/content.jar".to_string()]).unwrap();
        std::fs::rename(&staged, &destination).unwrap();
        assert_eq!(
            std::fs::read(&destination).unwrap(),
            b"verified-new-version"
        );
        assert_eq!(backups.len(), 1);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn duplicate_update_checks_are_rejected_until_the_first_guard_drops() {
        let first = UpdateCheckGuard::acquire("instance-update-guard-test").unwrap();
        assert!(UpdateCheckGuard::acquire("instance-update-guard-test").is_err());
        drop(first);
        assert!(UpdateCheckGuard::acquire("instance-update-guard-test").is_ok());
    }

    #[test]
    fn dependency_conflicts_are_distinct_from_provider_failures() {
        assert!(is_update_incompatibility(
            "Required dependency tree requires conflicting versions of Library."
        ));
        assert!(is_update_incompatibility(
            "Mod A conflicts with installed mod Mod B."
        ));
        assert!(!is_update_incompatibility("Modrinth request failed (503)."));
    }

    #[test]
    fn dependency_metadata_preserves_types_and_version_specific_conflicts() {
        let version: ModrinthVersion = serde_json::from_value(serde_json::json!({
            "id":"root-v1", "project_id":"root", "name":"release", "version_number":"1.0",
            "game_versions":["1.21.8"], "loaders":["fabric"], "files":[],
            "dependencies":[
                {"project_id":"required-project", "dependency_type":"required"},
                {"project_id":"optional-project", "dependency_type":"optional"},
                {"project_id":"conflicting-project", "version_id":"conflicting-v2", "dependency_type":"incompatible"}
            ]
        }))
        .unwrap();

        assert!(dependency_ids(&version, "required").contains("required-project"));
        assert!(dependency_ids(&version, "optional").contains("optional-project"));
        assert!(declares_incompatible(
            &version,
            "conflicting-project",
            "conflicting-v2"
        ));
        assert!(!declares_incompatible(
            &version,
            "conflicting-project",
            "conflicting-v1"
        ));
    }

    #[test]
    fn modpack_loader_version_must_match_the_target_instance() {
        let index: PackIndex = serde_json::from_value(serde_json::json!({
            "formatVersion":1, "game":"minecraft",
            "dependencies":{"minecraft":"1.21.8","fabric-loader":"0.17.0"},
            "files":[], "overrides":"overrides"
        }))
        .unwrap();
        assert!(validate_pack_dependencies(
            &index,
            &instance(MinecraftLoader::Fabric, Some("0.17.0"))
        )
        .is_ok());
        assert!(validate_pack_dependencies(
            &index,
            &instance(MinecraftLoader::Fabric, Some("0.16.0"))
        )
        .is_err());
        assert!(validate_pack_dependencies(
            &index,
            &instance(MinecraftLoader::Quilt, Some("0.28.0"))
        )
        .is_err());
    }

    #[test]
    fn modpack_forge_versions_are_normalized_to_launcher_coordinates() {
        let index: PackIndex = serde_json::from_value(serde_json::json!({
            "formatVersion":1, "game":"minecraft",
            "dependencies":{"minecraft":"1.20.1","forge":"47.2.20"},
            "files":[]
        }))
        .unwrap();
        assert_eq!(
            modpack_loader(&index, "1.20.1").unwrap(),
            (MinecraftLoader::Forge, Some("1.20.1-47.2.20".to_string()))
        );

        let full_index: PackIndex = serde_json::from_value(serde_json::json!({
            "formatVersion":1, "game":"minecraft",
            "dependencies":{"minecraft":"1.20.1","forge":"1.20.1-47.2.20"},
            "files":[]
        }))
        .unwrap();
        assert_eq!(
            modpack_loader(&full_index, "1.20.1").unwrap(),
            (MinecraftLoader::Forge, Some("1.20.1-47.2.20".to_string()))
        );

        let forge_index: PackIndex = serde_json::from_value(serde_json::json!({
            "formatVersion":1, "game":"minecraft",
            "dependencies":{"minecraft":"1.20.1","forge":"47.4.10"},
            "files":[]
        }))
        .unwrap();
        assert!(validate_pack_dependencies(
            &forge_index,
            &instance_for_minecraft_version(
                "1.20.1",
                MinecraftLoader::Forge,
                Some("1.20.1-47.4.10")
            )
        )
        .is_ok());
        assert!(validate_pack_dependencies(
            &forge_index,
            &instance_for_minecraft_version(
                "1.20.1",
                MinecraftLoader::Forge,
                Some("1.20.1-47.4.9")
            )
        )
        .is_err());

        let fully_qualified_forge_index: PackIndex = serde_json::from_value(serde_json::json!({
            "formatVersion":1, "game":"minecraft",
            "dependencies":{"minecraft":"1.20.1","forge":"1.20.1-47.4.10"},
            "files":[]
        }))
        .unwrap();
        assert!(validate_pack_dependencies(
            &fully_qualified_forge_index,
            &instance_for_minecraft_version(
                "1.20.1",
                MinecraftLoader::Forge,
                Some("1.20.1-47.4.10")
            )
        )
        .is_ok());
    }

    #[test]
    fn modpack_instance_requirements_preserve_requested_game_and_loader_versions() {
        for (minecraft, loader_key, requested, loader, expected) in [
            (
                "1.19.2",
                "forge",
                "43.2.0",
                MinecraftLoader::Forge,
                "1.19.2-43.2.0",
            ),
            (
                "1.12.2",
                "forge",
                "14.23.5.2864",
                MinecraftLoader::Forge,
                "1.12.2-14.23.5.2864",
            ),
            (
                "1.20.1",
                "forge",
                "47.4.10",
                MinecraftLoader::Forge,
                "1.20.1-47.4.10",
            ),
            (
                "1.21.1",
                "fabric-loader",
                "0.16.14",
                MinecraftLoader::Fabric,
                "0.16.14",
            ),
            (
                "1.21.1",
                "neoforge",
                "21.1.172",
                MinecraftLoader::NeoForge,
                "21.1.172",
            ),
            (
                "1.21.1",
                "quilt-loader",
                "0.28.1",
                MinecraftLoader::Quilt,
                "0.28.1",
            ),
        ] {
            let index: PackIndex = serde_json::from_value(serde_json::json!({
                "formatVersion": 1,
                "game": "minecraft",
                "dependencies": {
                    "minecraft": minecraft,
                    (loader_key): requested
                },
                "files": []
            }))
            .unwrap();
            let (requested_minecraft, requested_loader, requested_loader_version) =
                modpack_instance_requirements(&index).unwrap();
            assert_eq!(requested_minecraft, minecraft);
            assert_eq!(requested_loader, loader);
            assert_eq!(requested_loader_version.as_deref(), Some(expected));
            let instance = instance_for_minecraft_version(
                &requested_minecraft,
                requested_loader,
                requested_loader_version.as_deref(),
            );
            let serialized_instance = serde_json::to_value(instance).unwrap();
            assert_eq!(serialized_instance["minecraftVersion"], minecraft);
            assert_eq!(serialized_instance["loaderVersion"], expected);
        }
    }

    #[test]
    fn modpack_file_selection_prefers_an_mrpack_over_other_primary_files() {
        let version: ModrinthVersion = serde_json::from_value(serde_json::json!({
            "id":"pack-v1", "project_id":"project", "name":"release", "version_number":"1.0",
            "game_versions":["1.20.1"], "loaders":["forge"],
            "files":[
                {"filename":"sources.zip","url":"https://cdn.modrinth.com/sources.zip","primary":true,"size":10,"hashes":{"sha1":"0000000000000000000000000000000000000000"}},
                {"filename":"pack.mrpack","url":"https://cdn.modrinth.com/pack.mrpack","primary":false,"size":10,"hashes":{"sha1":"0000000000000000000000000000000000000000"}}
            ]
        }))
        .unwrap();
        assert_eq!(
            primary_modpack_file(&version).unwrap().filename,
            "pack.mrpack"
        );
    }

    #[test]
    fn modpack_files_accept_modrinth_downloads_and_reject_unlisted_mirrors() {
        let file: PackFile = serde_json::from_value(serde_json::json!({
            "path":"config/empty.txt",
            "hashes":{"sha1":"da39a3ee5e6b4b0d3255bfef95601890afd80709"},
            "downloads":[
                "https://cdn.modrinth.com/file.txt",
                "https://mirror.example.org/file.txt"
            ],
            "fileSize":0,
            "env":{"client":"required"}
        }))
        .unwrap();
        assert!(download_urls_for_pack(&file).is_err());

        let file: PackFile = serde_json::from_value(serde_json::json!({
            "path":"config/empty.txt",
            "hashes":{"sha1":"da39a3ee5e6b4b0d3255bfef95601890afd80709"},
            "downloads":["https://cdn.modrinth.com/file.txt"],
            "fileSize":0,
            "env":{"client":"required"}
        }))
        .unwrap();
        assert_eq!(
            download_urls_for_pack(&file).unwrap(),
            vec!["https://cdn.modrinth.com/file.txt"]
        );
    }

    #[test]
    fn existing_world_names_are_never_overwritten_or_silently_renamed() {
        let root = std::env::temp_dir().join(format!("fable-world-name-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("Existing World")).unwrap();
        assert_eq!(
            validate_world_name(&root, "New World").unwrap(),
            "New World"
        );
        assert!(validate_world_name(&root, "Existing World").is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    fn write_local_mrpack(path: &Path, index: serde_json::Value, extra: Option<(&str, &[u8])>) {
        let file = std::fs::File::create(path).unwrap();
        let mut writer = zip::ZipWriter::new(file);
        writer
            .start_file("modrinth.index.json", SimpleFileOptions::default())
            .unwrap();
        writer
            .write_all(&serde_json::to_vec(&index).unwrap())
            .unwrap();
        if let Some((name, bytes)) = extra {
            writer
                .start_file(name, SimpleFileOptions::default())
                .unwrap();
            writer.write_all(bytes).unwrap();
        }
        writer.finish().unwrap();
    }

    fn local_pack_index() -> serde_json::Value {
        serde_json::json!({
            "formatVersion": 1,
            "game": "minecraft",
            "dependencies": {"minecraft": "1.21.8", "fabric-loader": "0.17.0"},
            "files": [],
            "overrides": "overrides"
        })
    }

    #[test]
    fn local_mrpack_inspection_rejects_invalid_archive_and_manifest_paths() {
        let root =
            std::env::temp_dir().join(format!("fable-local-mrpack-invalid-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();

        let invalid_archive = root.join("invalid.mrpack");
        std::fs::write(&invalid_archive, b"not a zip").unwrap();
        assert!(inspect_local_mrpack_path(&invalid_archive).is_err());

        let traversal = root.join("traversal.mrpack");
        let mut index = local_pack_index();
        index["overrides"] = serde_json::json!("../outside");
        write_local_mrpack(&traversal, index, None);
        assert!(inspect_local_mrpack_path(&traversal)
            .unwrap_err()
            .contains("unsafe overrides"));

        let malformed = root.join("metadata.mrpack");
        let mut index = local_pack_index();
        index["dependencies"] = serde_json::json!({"fabric-loader": "0.17.0"});
        write_local_mrpack(&malformed, index, None);
        assert!(inspect_local_mrpack_path(&malformed)
            .unwrap_err()
            .contains("missing its Minecraft version"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn local_mrpack_fixture_builds_a_valid_import_preview_and_override_stage() {
        let root =
            std::env::temp_dir().join(format!("fable-local-mrpack-valid-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let forge_archive = root.join("legacy-forge.mrpack");
        write_local_mrpack(
            &forge_archive,
            serde_json::json!({
                "formatVersion": 1,
                "game": "minecraft",
                "dependencies": {"minecraft": "1.12.2", "forge": "14.23.5.2864"},
                "files": [],
                "overrides": "overrides"
            }),
            None,
        );
        let forge_preview = inspect_local_mrpack_path(&forge_archive).unwrap();
        assert_eq!(forge_preview.minecraft_version, "1.12.2");
        assert_eq!(forge_preview.loader, "Forge");
        let forge_index = parse_pack_index(&forge_archive).unwrap();
        assert_eq!(
            modpack_instance_requirements(&forge_index).unwrap(),
            (
                "1.12.2".to_string(),
                MinecraftLoader::Forge,
                Some("1.12.2-14.23.5.2864".to_string())
            )
        );

        let archive = root.join("pack.mrpack");
        write_local_mrpack(
            &archive,
            local_pack_index(),
            Some(("overrides/config/example.txt", b"fixture config")),
        );
        let original = std::fs::read(&archive).unwrap();
        let preview = inspect_local_mrpack_path(&archive).unwrap();
        assert_eq!(preview.minecraft_version, "1.21.8");
        assert_eq!(preview.loader, "Fabric");
        assert_eq!(preview.files, 0);

        let index = parse_pack_index(&archive).unwrap();
        assert_eq!(
            modpack_loader(&index, "1.21.8").unwrap(),
            (MinecraftLoader::Fabric, Some("0.17.0".to_string()))
        );
        let stage = root.join("stage");
        std::fs::create_dir(&stage).unwrap();
        let stage = stage.canonicalize().unwrap();
        let extracted = extract_zip_entries(&archive, &stage, |entry| {
            entry
                .strip_prefix("overrides/")
                .map(|relative| format!("overrides-stage/{relative}"))
        })
        .unwrap();
        assert_eq!(extracted.len(), 1);
        assert_eq!(
            std::fs::read(stage.join("overrides-stage/config/example.txt")).unwrap(),
            b"fixture config"
        );
        assert_eq!(std::fs::read(&archive).unwrap(), original);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn local_mrpack_archive_entry_traversal_is_rejected_before_import() {
        let root =
            std::env::temp_dir().join(format!("fable-local-mrpack-entry-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let archive = root.join("entry-traversal.mrpack");
        write_local_mrpack(
            &archive,
            local_pack_index(),
            Some(("overrides/../../escape.txt", b"escape")),
        );
        assert!(inspect_local_mrpack_path(&archive).is_err());
        assert!(!root.join("escape.txt").exists());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn archive_extraction_rejects_parent_traversal() {
        let root = std::env::temp_dir().join(format!("fable-content-zip-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let archive_path = root.join("unsafe.zip");
        let mut writer = zip::ZipWriter::new(std::fs::File::create(&archive_path).unwrap());
        writer
            .start_file("../escape.txt", SimpleFileOptions::default())
            .unwrap();
        writer.write_all(b"unsafe").unwrap();
        writer.finish().unwrap();
        let destination = root.join("staging");
        std::fs::create_dir(&destination).unwrap();
        assert!(
            extract_zip_entries(&archive_path, &destination, |entry| Some(entry.to_string()))
                .is_err()
        );
        assert!(!root.join("escape.txt").exists());
        std::fs::remove_dir_all(root).unwrap();
    }
}
