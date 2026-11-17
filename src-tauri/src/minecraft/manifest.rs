// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::time::{Duration, SystemTime};
use tauri::{AppHandle, Manager};

const MANIFEST_URL: &str = "https://piston-meta.mojang.com/mc/game/version_manifest_v2.json";
const MANIFEST_CACHE_TTL: Duration = Duration::from_secs(60 * 60 * 6);
const MANIFEST_RETRY_INTERVAL: Duration = Duration::from_secs(60 * 5);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MinecraftVersion {
    pub id: String,
    pub version_type: String,
    pub url: String,
    pub time: String,
    pub release_time: String,
}

#[derive(Debug, Deserialize)]
struct VersionManifest {
    versions: Vec<ManifestVersion>,
    #[serde(default)]
    latest: Option<LatestVersions>,
}

#[derive(Debug, Deserialize)]
struct LatestVersions {
    release: String,
    snapshot: String,
}

#[derive(Debug, Deserialize)]
struct ManifestVersion {
    id: String,
    #[serde(rename = "type")]
    version_type: String,
    url: String,
    time: String,
    #[serde(rename = "releaseTime")]
    release_time: String,
}

fn cache_path(app: &AppHandle) -> Result<PathBuf, String> {
    let cache_directory = app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?
        .join("cache");
    fs::create_dir_all(&cache_directory).map_err(|error| error.to_string())?;
    Ok(cache_directory.join("minecraft-version-manifest.json"))
}

fn file_is_fresh(path: &PathBuf, ttl: Duration) -> bool {
    fs::metadata(path)
        .and_then(|metadata| metadata.modified())
        .ok()
        .and_then(|modified| SystemTime::now().duration_since(modified).ok())
        .is_some_and(|age| age < ttl)
}

fn check_path(cache: &PathBuf) -> PathBuf {
    cache.with_file_name("minecraft-version-manifest-check.json")
}

fn mark_manifest_checked(cache: &PathBuf) -> Result<(), String> {
    let path = check_path(cache);
    let temporary_path =
        path.with_file_name(format!("manifest-check-{}.tmp", uuid::Uuid::new_v4()));
    fs::write(&temporary_path, b"checked").map_err(|error| error.to_string())?;
    crate::system::atomic_replace(&temporary_path, &path).map_err(|error| error.to_string())
}

async fn manifest_bytes() -> Result<Vec<u8>, String> {
    eprintln!("Requesting official Minecraft version manifest");
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(12))
        .user_agent(concat!("Fable Launcher/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|error| error.to_string())?;
    let response = client
        .get(MANIFEST_URL)
        .send()
        .await
        .map_err(|error| error.to_string())?
        .error_for_status()
        .map_err(|error| error.to_string())?;
    response
        .bytes()
        .await
        .map(|bytes| bytes.to_vec())
        .map_err(|error| error.to_string())
}

pub async fn get_versions(
    app: &AppHandle,
    include_snapshots: bool,
) -> Result<Vec<MinecraftVersion>, String> {
    let (manifest, _) = load_manifest(app).await?;
    Ok(manifest
        .versions
        .into_iter()
        .filter(|version| {
            version.version_type == "release"
                || (include_snapshots && version.version_type == "snapshot")
        })
        .map(|version| MinecraftVersion {
            id: version.id,
            version_type: version.version_type,
            url: version.url,
            time: version.time,
            release_time: version.release_time,
        })
        .collect())
}

pub struct ManagedMinecraftVersions {
    pub release: MinecraftVersion,
    pub snapshot: MinecraftVersion,
    pub warning: Option<String>,
}

pub async fn get_latest_managed_versions(
    app: &AppHandle,
) -> Result<ManagedMinecraftVersions, String> {
    let (manifest, warning) = load_manifest(app).await?;
    let (release, snapshot) = select_latest_versions(&manifest)?;
    Ok(ManagedMinecraftVersions {
        release: to_public_version(release),
        snapshot: to_public_version(snapshot),
        warning,
    })
}

fn select_latest_versions(
    manifest: &VersionManifest,
) -> Result<(&ManifestVersion, &ManifestVersion), String> {
    let latest = manifest.latest.as_ref().ok_or_else(|| {
        "Minecraft version manifest does not identify the latest versions.".to_string()
    })?;
    let release = manifest
        .versions
        .iter()
        .find(|version| version.id == latest.release && version.version_type == "release")
        .filter(|version| valid_manifest_version(version))
        .ok_or_else(|| {
            "Minecraft version manifest has no valid latest stable release.".to_string()
        })?;
    let snapshot = manifest
        .versions
        .iter()
        .find(|version| version.id == latest.snapshot && version.version_type == "snapshot")
        .filter(|version| valid_manifest_version(version))
        .ok_or_else(|| "Minecraft version manifest has no valid latest snapshot.".to_string())?;
    Ok((release, snapshot))
}

async fn load_manifest(app: &AppHandle) -> Result<(VersionManifest, Option<String>), String> {
    let path = cache_path(app)?;
    if file_is_fresh(&path, MANIFEST_CACHE_TTL) {
        if let Ok(manifest) = read_manifest(&path) {
            return Ok((manifest, None));
        }
        eprintln!("Cached Minecraft version manifest is invalid; requesting a fresh copy.");
    }
    if file_is_fresh(&check_path(&path), MANIFEST_RETRY_INTERVAL) {
        return read_manifest(&path)
            .map(|manifest| {
                (
                    manifest,
                    Some(
                        "Unable to check for Minecraft version updates. Keeping the last verified version."
                            .to_string(),
                    ),
                )
            })
            .map_err(|_| {
                "Unable to retrieve Minecraft version information. Check your internet connection and try again."
                    .to_string()
            });
    }

    match manifest_bytes().await {
        Ok(bytes) => match parse_manifest(&bytes) {
            Ok(manifest) => {
                let temporary_path =
                    path.with_file_name(format!("manifest-{}.tmp", uuid::Uuid::new_v4()));
                fs::write(&temporary_path, &bytes).map_err(|error| error.to_string())?;
                crate::system::atomic_replace(&temporary_path, &path)
                    .map_err(|error| error.to_string())?;
                if let Err(error) = mark_manifest_checked(&path) {
                    eprintln!("Unable to store Minecraft manifest check time: {error}");
                }
                Ok((manifest, None))
            }
            Err(error) => {
                eprintln!("Invalid Minecraft version manifest: {error}");
                if let Err(error) = mark_manifest_checked(&path) {
                    eprintln!("Unable to store Minecraft manifest check time: {error}");
                }
                read_manifest(&path)
                    .map(|manifest| {
                        (
                            manifest,
                            Some(
                                "Unable to refresh Minecraft versions. Keeping the last verified version."
                                    .to_string(),
                            ),
                        )
                    })
                    .map_err(|_| "Minecraft version information is invalid.".to_string())
            }
        },
        Err(error) => {
            eprintln!("Unable to refresh Minecraft version manifest: {error}");
            if let Err(error) = mark_manifest_checked(&path) {
                eprintln!("Unable to store Minecraft manifest check time: {error}");
            }
            read_manifest(&path)
                .map(|manifest| {
                    (
                        manifest,
                        Some(
                            "Unable to check for Minecraft version updates. Keeping the last verified version."
                                .to_string(),
                        ),
                    )
                })
                .map_err(|_| {
                    "Unable to retrieve Minecraft version information. Check your internet connection and try again."
                        .to_string()
                })
        }
    }
}

fn read_manifest(path: &PathBuf) -> Result<VersionManifest, String> {
    let bytes = fs::read(path).map_err(|error| error.to_string())?;
    parse_manifest(&bytes)
}

fn parse_manifest(bytes: &[u8]) -> Result<VersionManifest, String> {
    let manifest: VersionManifest =
        serde_json::from_slice(bytes).map_err(|error| error.to_string())?;
    select_latest_versions(&manifest)?;
    Ok(manifest)
}

fn valid_manifest_version(version: &ManifestVersion) -> bool {
    !version.id.is_empty()
        && version.id.len() <= 64
        && version
            .id
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || ".-_".contains(character))
        && version.url.starts_with("https://piston-meta.mojang.com/")
        && !version.time.is_empty()
        && !version.release_time.is_empty()
}

fn to_public_version(version: &ManifestVersion) -> MinecraftVersion {
    MinecraftVersion {
        id: version.id.clone(),
        version_type: version.version_type.clone(),
        url: version.url.clone(),
        time: version.time.clone(),
        release_time: version.release_time.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::{parse_manifest, select_latest_versions};

    fn manifest(release: &str, snapshot: &str, entries: &[(&str, &str)]) -> String {
        let versions = entries
            .iter()
            .map(|(id, version_type)| {
                serde_json::json!({
                    "id": id,
                    "type": version_type,
                    "url": format!("https://piston-meta.mojang.com/v1/packages/{id}.json"),
                    "time": "2025-01-01T00:00:00+00:00",
                    "releaseTime": "2025-01-01T00:00:00+00:00"
                })
            })
            .collect::<Vec<_>>();
        serde_json::json!({
            "latest": { "release": release, "snapshot": snapshot },
            "versions": versions
        })
        .to_string()
    }

    #[test]
    fn selects_manifest_latest_ids_only_when_their_types_match() {
        let response = manifest(
            "1.22",
            "26w01a",
            &[
                ("1.22-rc1", "pre-release"),
                ("26w01a", "snapshot"),
                ("1.22", "release"),
                ("25w52a", "snapshot"),
            ],
        );
        let parsed = parse_manifest(response.as_bytes()).unwrap();
        let (release, snapshot) = select_latest_versions(&parsed).unwrap();
        assert_eq!(release.id, "1.22");
        assert_eq!(release.version_type, "release");
        assert_eq!(snapshot.id, "26w01a");
        assert_eq!(snapshot.version_type, "snapshot");
    }

    #[test]
    fn rejects_latest_release_ids_marked_as_snapshots_or_prereleases() {
        let response = manifest(
            "1.22-rc1",
            "26w01a",
            &[("1.22-rc1", "pre-release"), ("26w01a", "snapshot")],
        );
        assert!(parse_manifest(response.as_bytes())
            .unwrap_err()
            .contains("stable release"));
    }

    #[test]
    fn rejects_invalid_mojang_version_metadata_urls() {
        let response = serde_json::json!({
            "latest": { "release": "1.22", "snapshot": "26w01a" },
            "versions": [
                { "id":"1.22", "type":"release", "url":"https://example.com/version.json", "time":"t", "releaseTime":"t" },
                { "id":"26w01a", "type":"snapshot", "url":"https://piston-meta.mojang.com/version.json", "time":"t", "releaseTime":"t" }
            ]
        })
        .to_string();
        assert!(parse_manifest(response.as_bytes())
            .unwrap_err()
            .contains("stable release"));
    }
}
