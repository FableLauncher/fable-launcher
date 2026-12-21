// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use super::version::{
    load_metadata, metadata_cache_path, safe_version_identifier, VersionMetadata,
};
use crate::downloads::{download_files, missing_download_bytes, DownloadSpec};
use crate::instances::{self, Instance};
use serde::Deserialize;
use sha1::Digest;
use std::collections::HashMap;
use std::fs;
use std::io::{self, Read};
use std::path::{Component, Path, PathBuf};
use std::time::Duration;
use tauri::{Emitter, Manager};
use tokio_util::sync::CancellationToken;

const ASSET_INDEX_URL: &str = "https://piston-meta.mojang.com/";
const ASSET_OBJECT_URL: &str = "https://resources.download.minecraft.net/";
const EXTRA_DISK_SPACE: u64 = 64 * 1024 * 1024;

#[derive(Debug, Deserialize)]
struct AssetIndexData {
    objects: HashMap<String, AssetObject>,
}

#[derive(Debug, Deserialize)]
struct AssetObject {
    hash: String,
    size: u64,
}

pub(super) fn cache_directory(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?
        .join("runtime")
        .join("minecraft"))
}

pub(super) fn safe_relative_path(value: &str) -> Result<PathBuf, String> {
    let path = Path::new(value);
    if value.is_empty()
        || path
            .components()
            .any(|component| !matches!(component, Component::Normal(_)))
    {
        return Err("Minecraft metadata contained an unsafe library path.".to_string());
    }
    Ok(path.to_path_buf())
}

fn validate_sha1(hash: &str) -> Result<(), String> {
    if hash.len() != 40 || !hash.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("Minecraft asset metadata contained an invalid SHA-1 hash.".to_string());
    }
    Ok(())
}

pub(super) fn os_rule_matches(rule: &serde_json::Value) -> bool {
    let Some(os) = rule.get("os") else {
        return true;
    };
    if os
        .get("name")
        .and_then(serde_json::Value::as_str)
        .is_some_and(|name| name != "windows")
    {
        return false;
    }
    if let Some(architecture_pattern) = os.get("arch").and_then(serde_json::Value::as_str) {
        let architecture = match std::env::consts::ARCH {
            "x86_64" => "amd64",
            "x86" => "x86",
            other => other,
        };
        if !regex::Regex::new(architecture_pattern)
            .is_ok_and(|pattern| pattern.is_match(architecture))
        {
            return false;
        }
    }
    if let Some(version_pattern) = os.get("version").and_then(serde_json::Value::as_str) {
        let Some(version) = sysinfo::System::os_version() else {
            return false;
        };
        if !regex::Regex::new(version_pattern).is_ok_and(|pattern| pattern.is_match(&version)) {
            return false;
        }
    }
    if let Some(features) = rule.get("features").and_then(serde_json::Value::as_object) {
        if features
            .values()
            .any(|value| value.as_bool() != Some(false))
        {
            return false;
        }
    }
    true
}

pub(crate) fn library_is_allowed(rules: Option<&[serde_json::Value]>) -> bool {
    let Some(rules) = rules else {
        return true;
    };
    if rules.is_empty() {
        return true;
    }
    let mut allowed = false;
    for rule in rules {
        if os_rule_matches(rule) {
            match rule.get("action").and_then(serde_json::Value::as_str) {
                Some("allow") => allowed = true,
                Some("disallow") => allowed = false,
                _ => {}
            }
        }
    }
    allowed
}

fn download_info_spec(
    info: &super::version::DownloadInfo,
    target: PathBuf,
    phase: &str,
) -> Result<DownloadSpec, String> {
    if !info.url.starts_with("https://") {
        return Err("Minecraft metadata contained a non-secure download URL.".to_string());
    }
    Ok(DownloadSpec {
        url: info.url.clone(),
        fallback_urls: Vec::new(),
        url_policy: crate::downloads::DownloadUrlPolicy::Minecraft,
        target,
        sha1: info.sha1.clone(),
        size: info.size,
        phase: phase.to_string(),
    })
}

fn library_downloads(
    metadata: &VersionMetadata,
    root: &Path,
) -> Result<(Vec<DownloadSpec>, Vec<PathBuf>), String> {
    let mut specs = Vec::new();
    let mut native_archives = Vec::new();
    for library in &metadata.libraries {
        if !library_is_allowed(library.rules.as_deref()) {
            continue;
        }
        let Some(downloads) = &library.downloads else {
            continue;
        };
        if let Some(artifact) = &downloads.artifact {
            let relative_path = artifact
                .path
                .as_deref()
                .ok_or_else(|| "A Minecraft library is missing its official path.".to_string())?;
            specs.push(download_info_spec(
                artifact,
                root.join("libraries")
                    .join(safe_relative_path(relative_path)?),
                "libraries",
            )?);
        }
        if let Some(native_map) = library
            .natives
            .as_ref()
            .and_then(|natives| natives.get("windows"))
            .and_then(serde_json::Value::as_str)
        {
            let classifier = native_map.replace("${arch}", "64");
            if let Some(native) = downloads
                .classifiers
                .as_ref()
                .and_then(|classifiers| classifiers.get(&classifier))
            {
                let relative_path = native.path.as_deref().ok_or_else(|| {
                    "A Minecraft native library is missing its official path.".to_string()
                })?;
                let native_path = root
                    .join("libraries")
                    .join(safe_relative_path(relative_path)?);
                specs.push(download_info_spec(
                    native,
                    native_path.clone(),
                    "libraries",
                )?);
                native_archives.push(native_path);
            }
        }
    }
    Ok((specs, native_archives))
}

fn extract_native_archives(archives: &[PathBuf], destination: &Path) -> Result<(), String> {
    fs::create_dir_all(destination).map_err(|error| error.to_string())?;
    let mut total_extracted = 0u64;
    for archive_path in archives {
        let file = fs::File::open(archive_path).map_err(|error| error.to_string())?;
        let mut archive = zip::ZipArchive::new(file).map_err(|error| {
            eprintln!("Invalid Minecraft native archive: {error}");
            "A Minecraft native library archive is invalid.".to_string()
        })?;
        for index in 0..archive.len() {
            let mut entry = archive.by_index(index).map_err(|error| error.to_string())?;
            if entry.is_dir() || entry.name().starts_with("META-INF/") {
                continue;
            }
            let Some(relative_path) = entry.enclosed_name() else {
                return Err("A native library archive contains an unsafe file path.".to_string());
            };
            if entry
                .unix_mode()
                .is_some_and(|mode| mode & 0o170000 == 0o120000)
            {
                continue;
            }
            total_extracted = total_extracted.saturating_add(entry.size());
            if total_extracted > 512 * 1024 * 1024 {
                return Err("Native library archive exceeds the extraction size limit.".to_string());
            }
            let output_path = destination.join(relative_path);
            if let Some(parent) = output_path.parent() {
                fs::create_dir_all(parent).map_err(|error| error.to_string())?;
            }
            let mut output = fs::File::create(output_path).map_err(|error| error.to_string())?;
            io::copy(&mut entry, &mut output).map_err(|error| error.to_string())?;
        }
    }
    Ok(())
}

async fn prepare_asset_index(
    app: &tauri::AppHandle,
    metadata: &VersionMetadata,
    root: &Path,
) -> Result<(PathBuf, AssetIndexData), String> {
    let index = &metadata.asset_index;
    validate_sha1(&index.sha1)?;
    if !index.url.starts_with(ASSET_INDEX_URL) {
        return Err("Asset index URL is not an official Mojang URL.".to_string());
    }
    let index_id = safe_relative_path(&index.id)?;
    let path = root
        .join("assets")
        .join("indexes")
        .join(format!("{}.json", index_id.to_string_lossy()));
    let cached_is_valid = if path.is_file() {
        let bytes = tokio::fs::read(&path).await.unwrap_or_default();
        bytes.len() as u64 == index.size
            && sha1::Sha1::digest(&bytes)
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect::<String>()
                .eq_ignore_ascii_case(&index.sha1)
    } else {
        false
    };
    if !cached_is_valid {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(20))
            .user_agent(concat!("Fable Launcher/", env!("CARGO_PKG_VERSION")))
            .build()
            .map_err(|error| error.to_string())?;
        let bytes = client
            .get(&index.url)
            .send()
            .await
            .map_err(|error| {
                eprintln!("Asset index download failed: {error}");
                "Unable to download Minecraft asset metadata. Check your connection and try again."
                    .to_string()
            })?
            .error_for_status()
            .map_err(|error| {
                eprintln!("Asset index response failed: {error}");
                "Unable to download Minecraft asset metadata. Check your connection and try again."
                    .to_string()
            })?
            .bytes()
            .await
            .map_err(|error| {
                eprintln!("Asset index body failed: {error}");
                "Unable to download Minecraft asset metadata. Check your connection and try again."
                    .to_string()
            })?;
        if bytes.len() as u64 != index.size
            || !sha1::Sha1::digest(&bytes)
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect::<String>()
                .eq_ignore_ascii_case(&index.sha1)
        {
            return Err("Downloaded asset index failed integrity validation.".to_string());
        }
        if let Some(parent) = path.parent() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(|error| error.to_string())?;
        }
        let temporary_path =
            path.with_file_name(format!("asset-index-{}.tmp", uuid::Uuid::new_v4()));
        tokio::fs::write(&temporary_path, &bytes)
            .await
            .map_err(|error| error.to_string())?;
        crate::system::atomic_replace(&temporary_path, &path).map_err(|error| error.to_string())?;
    }
    let bytes = tokio::fs::read(&path)
        .await
        .map_err(|error| error.to_string())?;
    let data: AssetIndexData = serde_json::from_slice(&bytes).map_err(|error| {
        eprintln!("Invalid Minecraft asset index: {error}");
        "Minecraft asset index is invalid.".to_string()
    })?;
    let _ = app;
    Ok((path, data))
}

fn asset_downloads(index: AssetIndexData, root: &Path) -> Result<Vec<DownloadSpec>, String> {
    let objects_directory = root.join("assets").join("objects");
    index
        .objects
        .into_values()
        .map(|asset| {
            validate_sha1(&asset.hash)?;
            let prefix = &asset.hash[..2];
            let relative = safe_relative_path(&format!("{prefix}/{}", asset.hash))?;
            Ok(DownloadSpec {
                url: format!("{ASSET_OBJECT_URL}{prefix}/{}", asset.hash),
                fallback_urls: Vec::new(),
                url_policy: crate::downloads::DownloadUrlPolicy::Minecraft,
                target: objects_directory.join(relative),
                sha1: Some(asset.hash),
                size: asset.size,
                phase: "assets".to_string(),
            })
        })
        .collect()
}

fn deduplicate_specs(specs: Vec<DownloadSpec>) -> Vec<DownloadSpec> {
    let mut by_target = HashMap::new();
    for spec in specs {
        by_target.entry(spec.target.clone()).or_insert(spec);
    }
    by_target.into_values().collect()
}

fn library_maven_identity(library: &serde_json::Value) -> Option<String> {
    let name = library.get("name")?.as_str()?;
    let (coordinate, extension) = name.split_once('@').unwrap_or((name, "jar"));
    let parts = coordinate.split(':').collect::<Vec<_>>();
    if !(3..=4).contains(&parts.len()) || parts.iter().any(|part| part.is_empty()) {
        return None;
    }
    let classifier = parts.get(3).copied().unwrap_or("");
    Some(format!(
        "{}:{}:{}:{}",
        parts[0], parts[1], classifier, extension
    ))
}

fn merge_loader_profile(path: &Path, profile: &serde_json::Value) -> Result<(), String> {
    let bytes =
        fs::read(path).map_err(|error| format!("Unable to read Minecraft metadata: {error}"))?;
    let mut base: serde_json::Value = serde_json::from_slice(&bytes)
        .map_err(|error| format!("Minecraft metadata is invalid: {error}"))?;
    let profile_libraries = profile
        .get("libraries")
        .and_then(serde_json::Value::as_array)
        .ok_or_else(|| "Loader profile is missing its libraries.".to_string())?;
    let base_libraries = base
        .get_mut("libraries")
        .and_then(serde_json::Value::as_array_mut)
        .ok_or_else(|| "Minecraft metadata is missing its libraries.".to_string())?;
    let mut inherited_indices = HashMap::new();
    for (index, library) in base_libraries.iter().enumerate() {
        if let Some(identity) = library_maven_identity(library) {
            inherited_indices.insert(identity, index);
        }
    }
    for library in profile_libraries {
        if let Some(identity) = library_maven_identity(library) {
            if let Some(index) = inherited_indices.get(&identity).copied() {
                base_libraries[index] = library.clone();
                continue;
            }
            inherited_indices.insert(identity, base_libraries.len());
        }
        base_libraries.push(library.clone());
    }

    if let Some(main_class) = profile.get("mainClass") {
        if let Some(base_main_class) = base.get("mainClass").cloned() {
            base["fableBaseMainClass"] = base_main_class;
        }
        base["mainClass"] = main_class.clone();
    }
    if let Some(runtime_libraries) = profile.get("fableRuntimeLibraries") {
        base["fableRuntimeLibraries"] = runtime_libraries.clone();
    }
    if let Some(profile_arguments) = profile
        .get("arguments")
        .and_then(serde_json::Value::as_object)
    {
        if !base
            .get("arguments")
            .is_some_and(serde_json::Value::is_object)
        {
            let mut base_arguments = serde_json::Map::new();
            if let Some(legacy) = base
                .get("minecraftArguments")
                .and_then(serde_json::Value::as_str)
            {
                let legacy = shlex::split(legacy)
                    .ok_or_else(|| "Minecraft legacy launch arguments are invalid.".to_string())?;
                base_arguments.insert("game".to_string(), serde_json::json!(legacy));
            }
            base["arguments"] = serde_json::Value::Object(base_arguments);
        }
        for key in ["jvm", "game"] {
            let additions = profile_arguments
                .get(key)
                .and_then(serde_json::Value::as_array);
            if let Some(additions) = additions {
                let additions = additions
                    .iter()
                    .map(|argument| {
                        argument.as_str().map_or_else(
                            || argument.clone(),
                            |argument| {
                                serde_json::Value::String(
                                    argument.trim_end_matches(['\r', '\n']).to_string(),
                                )
                            },
                        )
                    })
                    .collect::<Vec<_>>();
                let current = base["arguments"][key]
                    .as_array_mut()
                    .map(std::mem::take)
                    .unwrap_or_default();
                base["arguments"][key] =
                    serde_json::Value::Array(current.into_iter().chain(additions).collect());
            }
        }
    } else if let Some(legacy_arguments) = profile.get("minecraftArguments") {
        base["minecraftArguments"] = legacy_arguments.clone();
    }

    let temporary_path =
        path.with_file_name(format!("loader-metadata-{}.tmp", uuid::Uuid::new_v4()));
    let merged = serde_json::to_vec_pretty(&base).map_err(|error| error.to_string())?;
    fs::write(&temporary_path, merged).map_err(|error| error.to_string())?;
    crate::system::atomic_replace(&temporary_path, path).map_err(|error| error.to_string())
}

async fn install_inner(
    app: &tauri::AppHandle,
    instance: &Instance,
    cancellation: CancellationToken,
    install_loader: bool,
) -> Result<(), String> {
    safe_version_identifier(&instance.minecraft_version)?;
    let metadata = load_metadata(app, &instance.minecraft_version).await?;
    let required_java = super::version::resolve_java_major(
        metadata
            .java_version
            .as_ref()
            .map(|java| java.major_version),
        &instance.minecraft_version,
    );
    crate::downloads::report_install_stage(
        app,
        &instance.id,
        "Preparing Java",
        "started",
        &format!("Checking for a compatible Java {required_java} runtime"),
    );
    let java_runtime = match crate::java::ensure_java_runtime(
        app,
        &instance.id,
        required_java,
        instance.java_path.as_deref(),
        cancellation.clone(),
    )
    .await
    {
        Ok(runtime) => runtime,
        Err(error) => {
            crate::downloads::report_install_stage(
                app,
                &instance.id,
                "Preparing Java",
                "failed",
                &error,
            );
            return Err(format!("Unable to prepare Java {required_java}: {error}"));
        }
    };
    crate::downloads::report_install_stage(
        app,
        &instance.id,
        "Preparing Java",
        "completed",
        &format!(
            "Java {} at {} ({})",
            java_runtime.major_version, java_runtime.path, java_runtime.provider
        ),
    );
    crate::downloads::emit_install_stage(
        app,
        &instance.id,
        "Preparing Java",
        &format!(
            "Using Java {} · {}",
            java_runtime.major_version, java_runtime.provider
        ),
    );
    let root = cache_directory(app)?;
    let client_path = root
        .join("clients")
        .join(format!("{}.jar", instance.minecraft_version));
    let mut specs = vec![download_info_spec(
        &metadata.downloads.client,
        client_path.clone(),
        "client",
    )?];
    let (library_specs, native_archives) = library_downloads(&metadata, &root)?;
    specs.extend(library_specs);
    let (asset_index_path, asset_index) = prepare_asset_index(app, &metadata, &root).await?;
    specs.extend(asset_downloads(asset_index, &root)?);
    let specs = deduplicate_specs(specs);

    let cache_needed = missing_download_bytes(&specs)
        .await
        .saturating_add(EXTRA_DISK_SPACE);
    let cache_space = crate::system::disk_space_for_path(&root)?;
    if cache_space.available_bytes < cache_needed {
        return Err(
            "Not enough disk space in the launcher cache to install this version.".to_string(),
        );
    }
    let game_space =
        crate::system::get_disk_space(app.clone(), Some(instance.game_directory.clone()))?;
    let instance_copy_size = metadata
        .downloads
        .client
        .size
        .saturating_add(metadata.asset_index.size)
        .saturating_add(EXTRA_DISK_SPACE);
    if game_space.available_bytes < instance_copy_size {
        return Err("Not enough disk space to install this Minecraft version.".to_string());
    }

    download_files(
        app.clone(),
        instance.id.clone(),
        specs,
        cancellation.clone(),
    )
    .await
    .map_err(|error| format!("Downloading Minecraft files failed: {error}"))?;
    if cancellation.is_cancelled() {
        return Err("Installation cancelled.".to_string());
    }

    let game_directory = PathBuf::from(&instance.game_directory);
    let version_directory = game_directory
        .join("versions")
        .join(&instance.minecraft_version);
    fs::create_dir_all(&version_directory).map_err(|error| error.to_string())?;
    let natives_directory = version_directory.join("natives");
    let extraction_result = tauri::async_runtime::spawn_blocking(move || {
        extract_native_archives(&native_archives, &natives_directory)
    })
    .await
    .map_err(|error| format!("Extracting Minecraft native libraries failed: {error}"))?;
    extraction_result
        .map_err(|error| format!("Extracting Minecraft native libraries failed: {error}"))?;
    fs::copy(
        &client_path,
        version_directory.join(format!("{}.jar", instance.minecraft_version)),
    )
    .map_err(|error| error.to_string())?;
    let cached_metadata = metadata_cache_path(app, &instance.minecraft_version)?;
    let instance_metadata_path =
        version_directory.join(format!("{}.json", instance.minecraft_version));
    fs::copy(cached_metadata, &instance_metadata_path).map_err(|error| error.to_string())?;
    let local_index_directory = game_directory.join("assets").join("indexes");
    fs::create_dir_all(&local_index_directory).map_err(|error| error.to_string())?;
    fs::copy(
        asset_index_path,
        local_index_directory.join(format!("{}.json", metadata.asset_index.id)),
    )
    .map_err(|error| error.to_string())?;

    if install_loader && !instance.loader.is_vanilla() {
        let profile = crate::loaders::install_selected_loader(
            app,
            instance,
            cancellation.clone(),
            metadata
                .java_version
                .as_ref()
                .map(|java| java.major_version)
                .or(Some(required_java)),
            metadata.main_class.as_deref(),
        )
        .await?
        .ok_or_else(|| {
            "The selected loader installer did not return a launch profile.".to_string()
        })?;
        merge_loader_profile(&instance_metadata_path, &profile)?;
    }

    crate::downloads::emit_install_stage(
        app,
        &instance.id,
        "Verifying installation",
        "Checking launch metadata, client, libraries, and assets",
    );
    super::launch::verify_installation(app, instance)?;
    Ok(())
}

pub async fn install_minecraft_for_modpack(
    app: &tauri::AppHandle,
    instance_id: &str,
    cancellation: CancellationToken,
) -> Result<(), String> {
    let instance = instances::get_instances(app.clone())?
        .into_iter()
        .find(|instance| instance.id == instance_id)
        .ok_or_else(|| "Minecraft instance was not found.".to_string())?;
    let mut base_instance = instance;
    base_instance.loader = instances::MinecraftLoader::Vanilla;
    base_instance.loader_version = None;
    crate::downloads::run_install_stage(
        app,
        instance_id,
        "Minecraft base files/assets",
        &format!(
            "Installing Minecraft {} files and assets",
            base_instance.minecraft_version
        ),
        install_inner(app, &base_instance, cancellation.clone(), true),
    )
    .await?;
    if cancellation.is_cancelled() {
        return Err("Installation cancelled.".to_string());
    }
    Ok(())
}

pub async fn finish_modpack_install(
    app: &tauri::AppHandle,
    instance_id: &str,
    cancellation: CancellationToken,
) -> Result<(), String> {
    let instance = instances::get_instances(app.clone())?
        .into_iter()
        .find(|instance| instance.id == instance_id)
        .ok_or_else(|| "Minecraft instance was not found.".to_string())?;
    let metadata = load_metadata(app, &instance.minecraft_version).await?;
    let version_directory = PathBuf::from(&instance.game_directory)
        .join("versions")
        .join(&instance.minecraft_version);
    let metadata_path = version_directory.join(format!("{}.json", instance.minecraft_version));
    if !instance.loader.is_vanilla() {
        crate::downloads::emit_install_stage(
            app,
            instance_id,
            "Installing loader",
            &format!(
                "Installing {} after modpack files",
                instance.loader.display_name()
            ),
        );
        let required_java = metadata
            .java_version
            .as_ref()
            .map(|java| java.major_version)
            .or(Some(super::version::resolve_java_major(
                metadata
                    .java_version
                    .as_ref()
                    .map(|java| java.major_version),
                &instance.minecraft_version,
            )));
        let profile = crate::downloads::run_install_stage(
            app,
            instance_id,
            &format!("{} installation", instance.loader.display_name()),
            &format!(
                "{} {} for Minecraft {}",
                instance.loader.display_name(),
                instance
                    .loader_version
                    .as_deref()
                    .unwrap_or("unknown version"),
                instance.minecraft_version
            ),
            async {
                crate::loaders::install_selected_loader(
                    app,
                    &instance,
                    cancellation.clone(),
                    required_java,
                    metadata.main_class.as_deref(),
                )
                .await?
                .ok_or_else(|| {
                    "The selected loader installer did not return a launch profile.".to_string()
                })
            },
        )
        .await?;
        merge_loader_profile(&metadata_path, &profile)?;
    }
    if cancellation.is_cancelled() {
        return Err("Installation cancelled.".to_string());
    }
    crate::downloads::run_install_stage(
        app,
        instance_id,
        "Final instance validation",
        "Checking Minecraft, modpack files, loader, and launch metadata",
        async { super::launch::verify_installation(app, &instance) },
    )
    .await?;
    if cancellation.is_cancelled() {
        return Err("Installation cancelled.".to_string());
    }
    Ok(())
}

pub async fn install_minecraft(
    app: tauri::AppHandle,
    instance_id: String,
    cancellation: CancellationToken,
) -> Result<(), String> {
    let instance = instances::get_instances(app.clone())?
        .into_iter()
        .find(|instance| instance.id == instance_id)
        .ok_or_else(|| "Minecraft instance was not found.".to_string())?;
    let version_details = if instance.version_policy == instances::MinecraftVersionPolicy::Pinned
        || !instance.version_resolved
    {
        None
    } else {
        match crate::minecraft::get_version_details(&app, &instance.minecraft_version).await {
            Ok(details) => Some(details),
            Err(error) => {
                crate::downloads::report_install_stage(
                    &app,
                    &instance.id,
                    "Version metadata preflight",
                    "failed",
                    &format!("version={} reason={error}", instance.minecraft_version),
                );
                return Err(error);
            }
        }
    };
    validate_managed_version_for_install(&instance, version_details)?;
    instances::set_instance_status(&app, &instance_id, instances::InstanceStatus::Installing)?;
    match instances::get_instances(app.clone()) {
        Ok(updated_instances) => {
            if let Err(error) = app.emit("managed-minecraft-versions-updated", updated_instances) {
                eprintln!("Unable to publish Minecraft installation state: {error}");
            }
        }
        Err(error) => {
            let _ = instances::set_instance_status(&app, &instance_id, instance.status.clone());
            return Err(error);
        }
    }
    let result = install_inner(&app, &instance, cancellation.clone(), true).await;
    match &result {
        Ok(()) => {
            if let Err(error) = instances::mark_instance_install_verified(&app, &instance_id) {
                let _ = instances::set_instance_status(
                    &app,
                    &instance_id,
                    instances::InstanceStatus::Failed,
                );
                return Err(error);
            }
        }
        Err(error) => {
            let status = if cancellation.is_cancelled() {
                instances::InstanceStatus::NotInstalled
            } else {
                instances::InstanceStatus::Failed
            };
            let _ = instances::set_instance_status(&app, &instance_id, status);
            if !cancellation.is_cancelled() {
                eprintln!("Minecraft installation failed for {instance_id}: {error}");
            }
        }
    }
    result
}

pub(crate) async fn verify_managed_installation(
    app: &tauri::AppHandle,
    instance: &Instance,
) -> Result<(), String> {
    let expected_type = managed_version_type(instance)?;
    let metadata = load_metadata(app, &instance.minecraft_version).await?;
    if metadata.id != instance.minecraft_version || metadata.version_type != expected_type {
        return Err(
            "Official Minecraft metadata does not match the installed managed version.".to_string(),
        );
    }
    let expected_hash =
        metadata.downloads.client.sha1.ok_or_else(|| {
            "Official Minecraft metadata has no client integrity hash.".to_string()
        })?;
    validate_sha1(&expected_hash)?;
    let expected_size = metadata.downloads.client.size;
    let game_directory = PathBuf::from(&instance.game_directory);
    let version = instance.minecraft_version.clone();
    let expected_type = expected_type.to_string();
    tauri::async_runtime::spawn_blocking(move || {
        verify_installed_managed_version(
            &game_directory,
            &version,
            &expected_type,
            Some((&expected_hash, expected_size)),
        )
    })
    .await
    .map_err(|error| format!("Managed installation verification task failed: {error}"))?
}

pub(crate) fn verify_managed_installation_sync(instance: &Instance) -> Result<(), String> {
    let expected_type = managed_version_type(instance)?;
    verify_installed_managed_version(
        Path::new(&instance.game_directory),
        &instance.minecraft_version,
        expected_type,
        None,
    )
}

fn managed_version_type(instance: &Instance) -> Result<&'static str, String> {
    let expected_type = match instance.version_policy {
        instances::MinecraftVersionPolicy::LatestRelease => "release",
        instances::MinecraftVersionPolicy::LatestSnapshot => "snapshot",
        instances::MinecraftVersionPolicy::Pinned => {
            return Err("Pinned instances are not eligible for automatic updates.".to_string())
        }
    };
    if instance.managed_instance.map(|kind| kind.version_policy()) != Some(instance.version_policy)
        || !instance.loader.is_vanilla()
    {
        return Err("Only managed Vanilla instances can be automatically updated.".to_string());
    }
    Ok(expected_type)
}

fn verify_installed_managed_version(
    game_directory: &Path,
    version: &str,
    expected_type: &str,
    official_client: Option<(&str, u64)>,
) -> Result<(), String> {
    safe_version_identifier(version)?;
    let game_directory = game_directory
        .canonicalize()
        .map_err(|error| format!("Managed game directory is unavailable: {error}"))?;
    let version_directory = game_directory.join("versions").join(version);
    let directory_metadata = fs::symlink_metadata(&version_directory).map_err(|error| {
        format!("Installed Minecraft version directory is unavailable: {error}")
    })?;
    if directory_metadata.file_type().is_symlink() || !directory_metadata.is_dir() {
        return Err("Installed Minecraft version directory is not a safe directory.".to_string());
    }

    let metadata_path = version_directory.join(format!("{version}.json"));
    let metadata_file = fs::symlink_metadata(&metadata_path)
        .map_err(|error| format!("Installed Minecraft metadata is unavailable: {error}"))?;
    if metadata_file.file_type().is_symlink() || !metadata_file.is_file() {
        return Err("Installed Minecraft metadata is not a safe file.".to_string());
    }
    let metadata: VersionMetadata =
        serde_json::from_slice(&fs::read(metadata_path).map_err(|error| error.to_string())?)
            .map_err(|error| format!("Installed Minecraft metadata is invalid: {error}"))?;
    if metadata.id != version || metadata.version_type != expected_type {
        return Err("Installed Minecraft metadata does not match the managed version.".to_string());
    }

    let client_path = version_directory.join(format!("{version}.jar"));
    let client_file = fs::symlink_metadata(&client_path)
        .map_err(|error| format!("Installed Minecraft client is unavailable: {error}"))?;
    if client_file.file_type().is_symlink() || !client_file.is_file() {
        return Err("Installed Minecraft client is not a safe file.".to_string());
    }
    let local_hash =
        metadata.downloads.client.sha1.as_deref().ok_or_else(|| {
            "Installed Minecraft metadata has no client integrity hash.".to_string()
        })?;
    validate_sha1(local_hash)?;
    let (expected_hash, expected_size) =
        official_client.unwrap_or((local_hash, metadata.downloads.client.size));
    if let Some((official_hash, official_size)) = official_client {
        if !local_hash.eq_ignore_ascii_case(official_hash)
            || metadata.downloads.client.size != official_size
        {
            return Err(
                "Installed metadata does not match official Minecraft integrity data.".to_string(),
            );
        }
    }
    if client_file.len() != expected_size {
        return Err("Installed Minecraft client failed integrity verification.".to_string());
    }
    let mut client = fs::File::open(client_path).map_err(|error| error.to_string())?;
    let mut hasher = sha1::Sha1::new();
    let mut buffer = [0; 64 * 1024];
    loop {
        let bytes_read = client
            .read(&mut buffer)
            .map_err(|error| error.to_string())?;
        if bytes_read == 0 {
            break;
        }
        hasher.update(&buffer[..bytes_read]);
    }
    if !format!("{:x}", hasher.finalize()).eq_ignore_ascii_case(expected_hash) {
        return Err("Installed Minecraft client failed integrity verification.".to_string());
    }
    Ok(())
}

pub(crate) async fn install_managed_version_update(
    app: tauri::AppHandle,
    instance_id: String,
    target_version: String,
) -> Result<(), String> {
    let cancellation = crate::downloads::register_install(&instance_id)?;
    let result = install_managed_version_update_inner(
        app,
        instance_id.clone(),
        target_version,
        cancellation,
    )
    .await;
    crate::downloads::unregister_install(&instance_id);
    result
}

async fn install_managed_version_update_inner(
    app: tauri::AppHandle,
    instance_id: String,
    target_version: String,
    cancellation: CancellationToken,
) -> Result<(), String> {
    let instance = instances::get_instances(app.clone())?
        .into_iter()
        .find(|instance| instance.id == instance_id)
        .ok_or_else(|| "Minecraft instance was not found.".to_string())?;
    if instance.managed_instance.map(|kind| kind.version_policy()) != Some(instance.version_policy)
        || !instance.loader.is_vanilla()
        || instance.version_policy == instances::MinecraftVersionPolicy::Pinned
        || instance.status != instances::InstanceStatus::Ready
        || instance.managed_target_version.as_deref() != Some(target_version.as_str())
        || instance.minecraft_version == target_version
    {
        return Err("Managed Minecraft update is no longer eligible.".to_string());
    }
    if super::process::get_running_instances()
        .iter()
        .any(|running| running.instance_id == instance_id)
    {
        return Err("Minecraft is running for this instance.".to_string());
    }
    verify_managed_installation(&app, &instance).await?;

    let mut staged_instance = instance.clone();
    staged_instance.minecraft_version = target_version.clone();
    staged_instance.version_resolved = true;
    let details = match crate::minecraft::get_version_details(&app, &target_version).await {
        Ok(details) => details,
        Err(error) => {
            crate::downloads::report_install_stage(
                &app,
                &instance.id,
                "Managed update metadata preflight",
                "failed",
                &format!("version={target_version} reason={error}"),
            );
            return Err(error);
        }
    };
    validate_managed_version_for_install(&staged_instance, Some(details))?;

    instances::set_instance_status(&app, &instance_id, instances::InstanceStatus::Installing)?;
    match instances::get_instances(app.clone()) {
        Ok(updated_instances) => {
            if let Err(error) = app.emit("managed-minecraft-versions-updated", updated_instances) {
                eprintln!("Unable to publish managed Minecraft update state: {error}");
            }
        }
        Err(error) => {
            let _ = instances::set_instance_status(
                &app,
                &instance_id,
                instances::InstanceStatus::Ready,
            );
            return Err(error);
        }
    }
    let result = install_inner(&app, &staged_instance, cancellation, false).await;
    match result {
        Ok(()) => {
            if let Err(error) = instances::finish_managed_update(
                &app,
                &instance_id,
                instance.version_policy,
                &target_version,
                Ok(()),
            ) {
                let _ = instances::set_instance_status(
                    &app,
                    &instance_id,
                    instances::InstanceStatus::Ready,
                );
                return Err(error);
            }
            Ok(())
        }
        Err(error) => {
            if let Err(finalize_error) = instances::finish_managed_update(
                &app,
                &instance_id,
                instance.version_policy,
                &target_version,
                Err("Automatic Minecraft update failed. The previous installation remains available."),
            ) {
                let _ = instances::set_instance_status(
                    &app,
                    &instance_id,
                    instances::InstanceStatus::Ready,
                );
                return Err(format!(
                    "Minecraft update failed ({error}) and its recovery state could not be saved ({finalize_error})."
                ));
            }
            eprintln!("Managed Minecraft update failed for {instance_id}: {error}");
            Err(error)
        }
    }
}

fn validate_managed_version_for_install(
    instance: &instances::Instance,
    details: Option<crate::minecraft::MinecraftVersionDetails>,
) -> Result<(), String> {
    let expected_type = match instance.version_policy {
        instances::MinecraftVersionPolicy::LatestRelease => Some("release"),
        instances::MinecraftVersionPolicy::LatestSnapshot => Some("snapshot"),
        instances::MinecraftVersionPolicy::Pinned => None,
    };
    let Some(expected_type) = expected_type else {
        return Ok(());
    };
    if !instance.version_resolved {
        return Err(
            "This managed Minecraft version has not been verified. Connect to the internet and check again before installing."
                .to_string(),
        );
    }
    let details = details.ok_or_else(|| {
        "Unable to verify the managed Minecraft version before installing.".to_string()
    })?;
    if details.id != instance.minecraft_version || details.version_type != expected_type {
        return Err(format!(
            "The configured version does not match this instance's {expected_type} tracking policy."
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        extract_native_archives, library_is_allowed, managed_version_type, merge_loader_profile,
        safe_relative_path, validate_managed_version_for_install, validate_sha1,
        verify_installed_managed_version,
    };
    use crate::instances::{Instance, MinecraftVersionPolicy};
    use crate::minecraft::MinecraftVersionDetails;
    use serde_json::json;
    use sha1::Digest;
    use std::io::Write;

    fn managed_test_instance(policy: MinecraftVersionPolicy, resolved: bool) -> Instance {
        serde_json::from_value(json!({
            "id":"test-instance",
            "name":"Managed",
            "minecraftVersion":"1.21.4",
            "versionPolicy":policy,
            "versionResolved":resolved,
            "versionUpdateError":null,
            "loader":"vanilla",
            "loaderVersion":null,
            "javaPath":null,
            "javaVersion":null,
            "memoryMin":1024,
            "memoryMax":4096,
            "gameDirectory":"C:/Instances/Managed/.minecraft",
            "createdAt":1,
            "lastPlayed":null,
            "icon":null,
            "status":"not_installed",
            "jvmArgs":[],
            "installedContent":[],
            "modpackInstall":null,
            "settings":{}
        }))
        .unwrap()
    }

    #[test]
    fn managed_install_requires_a_verified_version_of_the_selected_type() {
        let snapshot = managed_test_instance(MinecraftVersionPolicy::LatestSnapshot, false);
        assert!(validate_managed_version_for_install(&snapshot, None)
            .unwrap_err()
            .contains("has not been verified"));

        let snapshot = managed_test_instance(MinecraftVersionPolicy::LatestSnapshot, true);
        assert!(validate_managed_version_for_install(
            &snapshot,
            Some(MinecraftVersionDetails {
                id: "1.21.4".to_string(),
                version_type: "release".to_string(),
                required_java_major: Some(21),
            })
        )
        .unwrap_err()
        .contains("snapshot tracking policy"));

        assert!(validate_managed_version_for_install(
            &snapshot,
            Some(MinecraftVersionDetails {
                id: "1.21.4".to_string(),
                version_type: "snapshot".to_string(),
                required_java_major: Some(21),
            })
        )
        .is_ok());
    }

    #[test]
    fn managed_version_type_rejects_identity_policy_mismatch() {
        let mut instance = serde_json::to_value(managed_test_instance(
            MinecraftVersionPolicy::LatestSnapshot,
            true,
        ))
        .unwrap();
        instance["managedInstance"] = json!("latest_release");
        let instance: Instance = serde_json::from_value(instance).unwrap();

        assert!(managed_version_type(&instance)
            .unwrap_err()
            .contains("Only managed Vanilla instances"));
    }

    #[test]
    fn rejects_library_paths_that_escape_the_cache() {
        for path in [
            "../outside.jar",
            "a/../../outside.jar",
            "C:\\Windows\\evil.dll",
        ] {
            assert!(safe_relative_path(path).is_err());
        }
    }

    #[test]
    fn accepts_only_well_formed_sha1_hashes() {
        assert!(validate_sha1(&"a".repeat(40)).is_ok());
        assert!(validate_sha1("bad-hash").is_err());
    }

    #[test]
    fn managed_install_verification_checks_client_hash_and_version_type() {
        let root = std::env::temp_dir().join(format!("fable-managed-{}", uuid::Uuid::new_v4()));
        let version = "1.21.4";
        let version_directory = root.join("versions").join(version);
        std::fs::create_dir_all(&version_directory).unwrap();
        let client = b"verified Minecraft client";
        let hash = format!("{:x}", sha1::Sha1::digest(client));
        std::fs::write(version_directory.join(format!("{version}.jar")), client).unwrap();
        std::fs::write(
            version_directory.join(format!("{version}.json")),
            serde_json::to_vec(&json!({
                "id":version,
                "type":"release",
                "assetIndex":{
                    "id":"test-assets",
                    "sha1":hash,
                    "size":1,
                    "url":"https://piston-meta.mojang.com/assets.json"
                },
                "downloads":{"client":{
                    "sha1":hash,
                    "size":client.len(),
                    "url":"https://launcher.mojang.com/client.jar"
                }},
                "libraries":[]
            }))
            .unwrap(),
        )
        .unwrap();

        assert!(verify_installed_managed_version(&root, version, "release", None).is_ok());
        assert!(verify_installed_managed_version(&root, version, "snapshot", None).is_err());
        std::fs::write(
            version_directory.join(format!("{version}.jar")),
            b"modified client",
        )
        .unwrap();
        assert!(verify_installed_managed_version(&root, version, "release", None).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn library_rules_follow_windows_allow_and_disallow_entries() {
        assert!(library_is_allowed(Some(&[
            json!({"action":"allow", "os":{"name":"windows"}})
        ])));
        assert!(!library_is_allowed(Some(&[
            json!({"action":"allow", "os":{"name":"osx"}})
        ])));
        assert!(!library_is_allowed(Some(&[
            json!({"action":"allow", "os":{"name":"windows", "arch":"^x86$"}})
        ])));
        assert!(library_is_allowed(Some(&[
            json!({"action":"allow", "os":{"name":"windows", "arch":".*64.*"}})
        ])));
    }

    #[test]
    fn extracts_native_files_and_skips_archive_metadata() {
        let root = std::env::temp_dir().join(format!("fable-natives-{}", uuid::Uuid::new_v4()));
        let archive_path = root.join("native.jar");
        let output_path = root.join("natives");
        std::fs::create_dir_all(&root).unwrap();
        let archive_file = std::fs::File::create(&archive_path).unwrap();
        let mut archive = zip::ZipWriter::new(archive_file);
        let options = zip::write::SimpleFileOptions::default();
        archive.start_file("native/codec.dll", options).unwrap();
        archive.write_all(b"native binary").unwrap();
        archive.start_file("META-INF/MANIFEST.MF", options).unwrap();
        archive.write_all(b"signature metadata").unwrap();
        archive.finish().unwrap();

        extract_native_archives(&[archive_path], &output_path).unwrap();

        assert_eq!(
            std::fs::read(output_path.join("native/codec.dll")).unwrap(),
            b"native binary"
        );
        assert!(!output_path.join("META-INF/MANIFEST.MF").exists());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn loader_metadata_inherits_vanilla_arguments_and_libraries() {
        let root = std::env::temp_dir().join(format!("fable-profile-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let metadata_path = root.join("1.21.1.json");
        std::fs::write(
            &metadata_path,
            serde_json::to_vec(&json!({
                "id": "1.21.1",
                "mainClass": "net.minecraft.client.main.Main",
                "libraries": [{"name": "vanilla:library"}],
                "arguments": {
                    "jvm": ["-Dvanilla=true"],
                    "game": ["--username", "${auth_player_name}"]
                }
            }))
            .unwrap(),
        )
        .unwrap();

        merge_loader_profile(
            &metadata_path,
            &json!({
                "id": "fabric-loader-0.16.14-1.21.1",
                "inheritsFrom": "1.21.1",
                "mainClass": "net.fabricmc.loader.impl.launch.knot.KnotClient",
                "libraries": [{"name": "fabric:loader"}],
                "fableRuntimeLibraries": [{"path":"net/example/patch.jar","sha1":"0000000000000000000000000000000000000000","size":123}],
                "arguments": {"jvm": ["-Dfabric=true\n"], "game": ["--fabric"]}
            }),
        )
        .unwrap();

        let metadata: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&metadata_path).unwrap()).unwrap();
        assert_eq!(metadata["id"], "1.21.1");
        assert_eq!(
            metadata["mainClass"],
            "net.fabricmc.loader.impl.launch.knot.KnotClient"
        );
        assert_eq!(metadata["libraries"].as_array().unwrap().len(), 2);
        assert_eq!(
            metadata["fableRuntimeLibraries"][0]["path"],
            "net/example/patch.jar"
        );
        assert_eq!(metadata["arguments"]["jvm"].as_array().unwrap().len(), 2);
        assert_eq!(metadata["arguments"]["jvm"][1], "-Dfabric=true");
        assert_eq!(metadata["arguments"]["game"].as_array().unwrap().len(), 3);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn legacy_forge_profile_keeps_fml_tweaker_and_universal_library() {
        let root =
            std::env::temp_dir().join(format!("fable-forge-v1-merge-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let metadata_path = root.join("1.7.10.json");
        std::fs::write(
            &metadata_path,
            serde_json::to_vec(&json!({
                "id": "1.7.10",
                "mainClass": "net.minecraft.client.main.Main",
                "minecraftArguments": "--version ${version_name}",
                "libraries": [{"name": "net.minecraft:launchwrapper:1.12"}]
            }))
            .unwrap(),
        )
        .unwrap();

        merge_loader_profile(
            &metadata_path,
            &json!({
                "id": "1.7.10-forge-10.13.4.1614",
                "inheritsFrom": "1.7.10",
                "mainClass": "net.minecraft.launchwrapper.Launch",
                "minecraftArguments": "--version ${version_name} --tweakClass cpw.mods.fml.common.launcher.FMLTweaker",
                "libraries": [{
                    "name": "net.minecraftforge:forge:1.7.10-10.13.4.1614-1.7.10"
                }]
            }),
        )
        .unwrap();

        let metadata: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&metadata_path).unwrap()).unwrap();
        assert_eq!(metadata["mainClass"], "net.minecraft.launchwrapper.Launch");
        assert!(metadata["minecraftArguments"]
            .as_str()
            .unwrap()
            .contains("FMLTweaker"));
        assert!(metadata["libraries"]
            .as_array()
            .unwrap()
            .iter()
            .any(|library| {
                library["name"] == "net.minecraftforge:forge:1.7.10-10.13.4.1614-1.7.10"
            }));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn loader_profile_replaces_inherited_maven_identity_but_preserves_classifiers() {
        let root =
            std::env::temp_dir().join(format!("fable-profile-conflicts-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let metadata_path = root.join("1.15.2.json");
        std::fs::write(
            &metadata_path,
            serde_json::to_vec(&json!({
                "id": "1.15.2",
                "libraries": [
                    {"name": "org.apache.logging.log4j:log4j-core:2.8.1", "downloads": {"artifact": {"url": "https://libraries.minecraft.net/old-core.jar"}}},
                    {"name": "org.example:native:1.0:windows@zip", "rules": [{"action": "allow", "os": {"name": "windows"}}]}
                ]
            }))
            .unwrap(),
        )
        .unwrap();

        merge_loader_profile(
            &metadata_path,
            &json!({
                "id": "1.15.2-forge-31.2.57",
                "inheritsFrom": "1.15.2",
                "libraries": [
                    {"name": "org.apache.logging.log4j:log4j-core:2.15.0", "downloads": {"artifact": {"url": "https://maven.minecraftforge.net/new-core.jar"}}},
                    {"name": "org.example:native:1.0:linux@zip"}
                ]
            }),
        )
        .unwrap();

        let metadata: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&metadata_path).unwrap()).unwrap();
        let libraries = metadata["libraries"].as_array().unwrap();
        assert_eq!(libraries.len(), 3);
        assert_eq!(
            libraries
                .iter()
                .filter_map(|library| library["name"].as_str())
                .filter(|name| name.starts_with("org.apache.logging.log4j:log4j-core:"))
                .count(),
            1
        );
        assert_eq!(
            libraries[0]["name"],
            "org.apache.logging.log4j:log4j-core:2.15.0"
        );
        assert_eq!(
            libraries[0]["downloads"]["artifact"]["url"],
            "https://maven.minecraftforge.net/new-core.jar"
        );
        assert!(libraries.iter().any(|library| {
            library["name"] == "org.example:native:1.0:windows@zip" && library["rules"].is_array()
        }));
        assert!(libraries
            .iter()
            .any(|library| library["name"] == "org.example:native:1.0:linux@zip"));
        std::fs::remove_dir_all(root).unwrap();
    }
}
