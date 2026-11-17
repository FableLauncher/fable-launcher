// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use super::manifest::{get_versions, MinecraftVersion};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::time::Duration;
use tauri::Manager;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MinecraftVersionDetails {
    pub id: String,
    pub version_type: String,
    pub required_java_major: Option<u32>,
}

#[derive(Debug, Deserialize)]
pub(super) struct VersionMetadata {
    pub id: String,
    #[serde(rename = "mainClass")]
    pub main_class: Option<String>,
    #[serde(default, rename = "fableBaseMainClass")]
    pub base_main_class: Option<String>,
    #[serde(rename = "type")]
    pub version_type: String,
    #[serde(rename = "assetIndex")]
    pub asset_index: AssetIndex,
    pub downloads: VersionDownloads,
    pub libraries: Vec<Library>,
    #[serde(default, rename = "fableRuntimeLibraries")]
    pub runtime_libraries: Vec<RuntimeLibrary>,
    pub arguments: Option<MinecraftArguments>,
    #[serde(rename = "minecraftArguments")]
    pub legacy_arguments: Option<String>,
    #[serde(rename = "javaVersion")]
    pub java_version: Option<JavaVersion>,
}

#[derive(Debug, Deserialize)]
pub(super) struct MinecraftArguments {
    pub jvm: Option<Vec<serde_json::Value>>,
    pub game: Option<Vec<serde_json::Value>>,
}

#[derive(Debug, Deserialize)]
pub(super) struct AssetIndex {
    pub id: String,
    pub sha1: String,
    pub size: u64,
    pub url: String,
}

#[derive(Debug, Deserialize)]
pub(super) struct VersionDownloads {
    pub client: DownloadInfo,
}

#[derive(Debug, Clone, Deserialize)]
pub(super) struct DownloadInfo {
    pub path: Option<String>,
    pub sha1: Option<String>,
    pub size: u64,
    pub url: String,
}

#[derive(Debug, Deserialize)]
pub(super) struct JavaVersion {
    #[serde(rename = "majorVersion")]
    pub major_version: u32,
}

#[derive(Debug, Deserialize)]
pub(super) struct Library {
    pub downloads: Option<LibraryDownloads>,
    pub rules: Option<Vec<serde_json::Value>>,
    pub natives: Option<serde_json::Value>,
}

#[derive(Debug, Deserialize)]
pub(super) struct LibraryDownloads {
    pub artifact: Option<DownloadInfo>,
    pub classifiers: Option<std::collections::HashMap<String, DownloadInfo>>,
}

#[derive(Debug, Deserialize)]
pub(super) struct RuntimeLibrary {
    pub path: String,
    pub sha1: String,
    pub size: u64,
}

fn safe_version_id(version_id: &str) -> Result<(), String> {
    if version_id.is_empty()
        || version_id.len() > 64
        || version_id == "."
        || version_id == ".."
        || !version_id
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || ".-_".contains(character))
    {
        return Err("Invalid Minecraft version identifier.".to_string());
    }
    Ok(())
}

pub(super) fn metadata_cache_path(
    app: &tauri::AppHandle,
    version_id: &str,
) -> Result<PathBuf, String> {
    safe_version_id(version_id)?;
    let directory = app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?
        .join("cache")
        .join("minecraft-versions");
    fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
    Ok(directory.join(format!("{version_id}.json")))
}

async fn find_version(
    app: &tauri::AppHandle,
    version_id: &str,
) -> Result<MinecraftVersion, String> {
    get_versions(app, true)
        .await?
        .into_iter()
        .find(|version| version.id == version_id)
        .ok_or_else(|| {
            "The selected Minecraft version is not in the official manifest.".to_string()
        })
}

pub(super) async fn load_metadata(
    app: &tauri::AppHandle,
    version_id: &str,
) -> Result<VersionMetadata, String> {
    let path = metadata_cache_path(app, version_id)?;
    let version = find_version(app, version_id).await?;
    if path.exists() {
        let bytes = fs::read(&path).map_err(|error| error.to_string())?;
        if let Ok(metadata) = serde_json::from_slice::<VersionMetadata>(&bytes) {
            if metadata.id == version_id {
                return Ok(metadata);
            }
        }
    }

    if !version.url.starts_with("https://piston-meta.mojang.com/") {
        return Err("Minecraft version metadata URL is not an official Mojang URL.".to_string());
    }
    eprintln!("Requesting official Minecraft metadata for {version_id}");
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(12))
        .user_agent(concat!("Fable Launcher/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|error| error.to_string())?;
    let response = client
        .get(&version.url)
        .send()
        .await
        .map_err(|error| {
            eprintln!("Minecraft metadata request failed for {version_id}: {error}");
            "Unable to retrieve Minecraft version metadata. Check your connection and try again."
                .to_string()
        })?
        .error_for_status()
        .map_err(|error| {
            eprintln!("Minecraft metadata response failed for {version_id}: {error}");
            "Unable to retrieve Minecraft version metadata. Check your connection and try again."
                .to_string()
        })?;
    let bytes = response.bytes().await.map_err(|error| {
        eprintln!("Minecraft metadata body failed for {version_id}: {error}");
        "Unable to retrieve Minecraft version metadata. Check your connection and try again."
            .to_string()
    })?;
    let metadata: VersionMetadata = serde_json::from_slice(&bytes).map_err(|error| {
        eprintln!("Invalid Minecraft version metadata for {version_id}: {error}");
        "Minecraft version metadata is invalid.".to_string()
    })?;
    if metadata.id != version_id {
        return Err("Minecraft version metadata did not match the selected version.".to_string());
    }
    let temporary_path = path.with_file_name(format!("version-{}.tmp", uuid::Uuid::new_v4()));
    fs::write(&temporary_path, &bytes).map_err(|error| error.to_string())?;
    crate::system::atomic_replace(&temporary_path, &path).map_err(|error| error.to_string())?;
    Ok(metadata)
}

pub async fn get_version_details(
    app: &tauri::AppHandle,
    version_id: &str,
) -> Result<MinecraftVersionDetails, String> {
    let metadata = load_metadata(app, version_id).await?;
    let required_java_major = resolve_java_major(
        metadata
            .java_version
            .as_ref()
            .map(|java| java.major_version),
        version_id,
    );
    Ok(MinecraftVersionDetails {
        id: metadata.id,
        version_type: metadata.version_type,
        required_java_major: Some(required_java_major),
    })
}

pub(crate) fn resolve_java_major(required_java: Option<u32>, version_id: &str) -> u32 {
    if let Some(major) = required_java {
        return major;
    }
    let mut parts = version_id
        .split('.')
        .filter_map(|part| part.parse::<u32>().ok());
    let (Some(major), Some(minor)) = (parts.next(), parts.next()) else {
        return 17;
    };
    let patch = parts.next().unwrap_or(0);
    if major >= 26 {
        25
    } else if major == 1 && minor <= 16 {
        8
    } else if major == 1 && minor == 17 {
        16
    } else if major == 1 && minor == 20 && patch >= 5 {
        21
    } else if major == 1 && minor >= 21 {
        21
    } else {
        17
    }
}

#[cfg(test)]
mod tests {
    use super::{resolve_java_major, safe_version_id};

    #[test]
    fn rejects_version_ids_that_could_escape_cache_directory() {
        for value in ["../latest", "1.20/../../other", "", ".."] {
            assert!(safe_version_id(value).is_err());
        }
    }

    #[test]
    fn resolves_java_requirements_for_minecraft_releases_and_metadata() {
        for (version, expected) in [
            ("1.16.5", 8),
            ("1.17.1", 16),
            ("1.20.1", 17),
            ("1.20.5", 21),
            ("1.21.1", 21),
            ("26.1", 25),
        ] {
            assert_eq!(resolve_java_major(None, version), expected, "{version}");
        }
        assert_eq!(resolve_java_major(Some(25), "1.20.1"), 25);
    }
}

pub(crate) fn safe_version_identifier(version_id: &str) -> Result<(), String> {
    safe_version_id(version_id)
}
