// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use super::LoaderService;
use crate::downloads::{download_files, DownloadSpec};
use crate::instances::{Instance, LoaderVersion, MinecraftLoader};
use serde_json::Value;
use sha1::{Digest, Sha1};
use std::collections::HashMap;
use std::io::{self, Read};
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tauri::Manager;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio_util::sync::CancellationToken;

pub trait LoaderProvider {
    fn loader(&self) -> MinecraftLoader;

    async fn get_versions(&self, minecraft_version: &str) -> Result<Vec<LoaderVersion>, String> {
        LoaderService::compatible_versions(minecraft_version, self.loader()).await
    }

    async fn get_metadata(
        &self,
        minecraft_version: &str,
        loader_version: &str,
        cancellation: &CancellationToken,
    ) -> Result<LoaderMetadata, String> {
        installer_metadata(
            self.loader(),
            minecraft_version,
            loader_version,
            Some(cancellation),
        )
        .await
    }

    async fn install(
        &self,
        app: &tauri::AppHandle,
        instance: &Instance,
        cancellation: CancellationToken,
        required_java_major: Option<u32>,
        base_main_class: Option<&str>,
    ) -> Result<Value, String> {
        install_with_provider(
            self,
            app,
            instance,
            cancellation,
            required_java_major,
            base_main_class,
        )
        .await
    }

    async fn validate(&self, instance: &Instance, profile: &Value) -> Result<String, String> {
        validate_profile(self.loader(), instance, profile)
    }
}

pub struct VanillaProvider;
pub struct FabricProvider;
pub struct ForgeProvider;
pub struct NeoForgeProvider;
pub struct QuiltProvider;

impl LoaderProvider for VanillaProvider {
    fn loader(&self) -> MinecraftLoader {
        MinecraftLoader::Vanilla
    }

    async fn get_versions(&self, _minecraft_version: &str) -> Result<Vec<LoaderVersion>, String> {
        Ok(Vec::new())
    }
}

impl LoaderProvider for FabricProvider {
    fn loader(&self) -> MinecraftLoader {
        MinecraftLoader::Fabric
    }
}

impl LoaderProvider for ForgeProvider {
    fn loader(&self) -> MinecraftLoader {
        MinecraftLoader::Forge
    }
}

impl LoaderProvider for NeoForgeProvider {
    fn loader(&self) -> MinecraftLoader {
        MinecraftLoader::NeoForge
    }
}

impl LoaderProvider for QuiltProvider {
    fn loader(&self) -> MinecraftLoader {
        MinecraftLoader::Quilt
    }
}

#[derive(Debug, Clone)]
pub struct InstallerArtifact {
    url: String,
    sha1: String,
    size: u64,
    version: String,
}

pub enum LoaderMetadata {
    Profile(Value),
    Installer(InstallerArtifact),
}

struct NeoForgeInstallerMetadata {
    runtime_coordinates: Vec<String>,
    libraries: Vec<Value>,
}

#[derive(Debug)]
struct ForgeInstallerMetadata {
    processor_libraries: Vec<Value>,
    runtime_libraries: Vec<ForgeRuntimeLibrary>,
    client_artifacts: Vec<ForgeClientArtifact>,
    launch_profile: Option<Value>,
}

#[derive(Debug, Clone)]
struct ForgeRuntimeLibrary {
    coordinate: String,
    path: String,
    sha1: Option<String>,
    size: Option<u64>,
    metadata: Value,
}

#[derive(Debug, Clone)]
struct ForgeClientArtifact {
    coordinate: String,
    path: String,
    sha1: Option<String>,
    sha1_source: String,
    processor: String,
}

fn retry_guidance(error: &str) -> &'static str {
    if error == "Installation cancelled." {
        ""
    } else {
        " Retry the installation from Library; no loader profile was applied."
    }
}

pub async fn install_selected_loader(
    app: &tauri::AppHandle,
    instance: &Instance,
    cancellation: CancellationToken,
    required_java_major: Option<u32>,
    base_main_class: Option<&str>,
) -> Result<Option<Value>, String> {
    if instance.loader.is_vanilla() {
        return Ok(None);
    }
    match instance.loader {
        MinecraftLoader::Fabric => {
            FabricProvider
                .install(
                    app,
                    instance,
                    cancellation,
                    required_java_major,
                    base_main_class,
                )
                .await
        }
        MinecraftLoader::Forge => {
            ForgeProvider
                .install(
                    app,
                    instance,
                    cancellation,
                    required_java_major,
                    base_main_class,
                )
                .await
        }
        MinecraftLoader::NeoForge => {
            NeoForgeProvider
                .install(
                    app,
                    instance,
                    cancellation,
                    required_java_major,
                    base_main_class,
                )
                .await
        }
        MinecraftLoader::Quilt => {
            QuiltProvider
                .install(
                    app,
                    instance,
                    cancellation,
                    required_java_major,
                    base_main_class,
                )
                .await
        }
        MinecraftLoader::Vanilla => Ok(Value::Null),
    }
    .map(Some)
}

async fn installer_metadata(
    loader: MinecraftLoader,
    minecraft_version: &str,
    loader_version: &str,
    cancellation: Option<&CancellationToken>,
) -> Result<LoaderMetadata, String> {
    match loader {
        MinecraftLoader::Vanilla => Err("Vanilla does not require a loader installer.".to_string()),
        MinecraftLoader::Fabric => super::json_with_cancellation(
            &format!(
                "{}/versions/loader/{minecraft_version}/{loader_version}/profile/json",
                super::FABRIC_META
            ),
            cancellation,
        )
        .await
        .map(LoaderMetadata::Profile),
        MinecraftLoader::Quilt => super::json_with_cancellation(
            &format!(
                "{}/versions/loader/{minecraft_version}/{loader_version}/profile/json",
                super::QUILT_META
            ),
            cancellation,
        )
        .await
        .map(LoaderMetadata::Profile),
        MinecraftLoader::Forge => {
            forge_installer_artifact(minecraft_version, loader_version, cancellation)
                .await
                .map(LoaderMetadata::Installer)
        }
        MinecraftLoader::NeoForge => remote_artifact(
            format!("https://maven.neoforged.net/releases/net/neoforged/neoforge/{loader_version}/neoforge-{loader_version}-installer.jar"),
            loader_version.to_string(),
            cancellation,
        )
        .await
        .map(LoaderMetadata::Installer),
    }
}

pub async fn validate_forge_version(
    minecraft_version: &str,
    loader_version: &str,
) -> Result<(), String> {
    validate_forge_version_with_cancellation(minecraft_version, loader_version, None).await
}

pub(crate) async fn validate_forge_version_with_cancellation(
    minecraft_version: &str,
    loader_version: &str,
    cancellation: Option<&CancellationToken>,
) -> Result<(), String> {
    if minecraft_version.is_empty()
        || minecraft_version.len() > 64
        || !minecraft_version
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b'_'))
    {
        return Err("Choose a valid Minecraft version before selecting Forge.".to_string());
    }
    forge_installer_artifact(minecraft_version, loader_version, cancellation)
        .await
        .map(|_| ())
}

fn forge_installer_urls(
    minecraft_version: &str,
    loader_version: &str,
) -> Result<Vec<String>, String> {
    let forge_build = loader_version
        .strip_prefix(&format!("{minecraft_version}-"))
        .filter(|version| {
            !version.is_empty()
                && version.split('.').all(|component| {
                    !component.is_empty() && component.bytes().all(|byte| byte.is_ascii_digit())
                })
        })
        .ok_or_else(|| {
            "Forge version must match the selected Minecraft version and use a numeric build identifier."
                .to_string()
        })?;
    let maven_versions = [
        format!("{minecraft_version}-{forge_build}"),
        format!("{minecraft_version}-{forge_build}-{minecraft_version}"),
    ];
    Ok(maven_versions
        .into_iter()
        .map(|maven_version| {
            format!(
                "https://maven.minecraftforge.net/net/minecraftforge/forge/{maven_version}/forge-{maven_version}-installer.jar"
            )
        })
        .collect())
}

async fn forge_installer_artifact(
    minecraft_version: &str,
    loader_version: &str,
    cancellation: Option<&CancellationToken>,
) -> Result<InstallerArtifact, String> {
    let mut errors = Vec::new();
    for url in forge_installer_urls(minecraft_version, loader_version)? {
        match remote_artifact(url, loader_version.to_string(), cancellation).await {
            Ok(artifact) => return Ok(artifact),
            Err(error) => errors.push(error),
        }
    }
    Err(format!(
        "The exact Forge version {loader_version} is unavailable at its supported official Maven coordinates: {}",
        errors.join("; ")
    ))
}

async fn remote_artifact(
    url: String,
    version: String,
    cancellation: Option<&CancellationToken>,
) -> Result<InstallerArtifact, String> {
    if !(url.starts_with("https://maven.fabricmc.net/")
        || url.starts_with("https://maven.minecraftforge.net/")
        || url.starts_with("https://maven.neoforged.net/"))
    {
        return Err("Loader installer metadata contained an untrusted URL.".to_string());
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .user_agent(concat!("Fable Launcher/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|error| error.to_string())?;
    let checksum_request = client.get(format!("{url}.sha1")).send();
    let checksum_response = match cancellation {
        Some(token) => tokio::select! {
            _ = token.cancelled() => return Err("Installation cancelled.".to_string()),
            result = checksum_request => result,
        },
        None => checksum_request.await,
    }
    .map_err(|error| format!("Unable to retrieve loader installer checksum: {error}"))?
    .error_for_status()
    .map_err(|error| format!("Loader installer checksum request failed: {error}"))?;
    let checksum_body = checksum_response.text();
    let checksum = match cancellation {
        Some(token) => tokio::select! {
            _ = token.cancelled() => return Err("Installation cancelled.".to_string()),
            result = checksum_body => result,
        },
        None => checksum_body.await,
    }
    .map_err(|error| format!("Unable to read loader installer checksum: {error}"))?;
    let sha1 = checksum
        .split_whitespace()
        .next()
        .unwrap_or_default()
        .to_string();
    validate_sha1(&sha1)?;
    let head_request = client.head(&url).send();
    let response = match cancellation {
        Some(token) => tokio::select! {
            _ = token.cancelled() => return Err("Installation cancelled.".to_string()),
            result = head_request => result,
        },
        None => head_request.await,
    }
    .map_err(|error| format!("Unable to inspect loader installer: {error}"))?
    .error_for_status()
    .map_err(|error| format!("Loader installer is unavailable: {error}"))?;
    let size = response.content_length().unwrap_or(0);
    if size > 512 * 1024 * 1024 {
        return Err("Loader installer size is outside the accepted range.".to_string());
    }
    Ok(InstallerArtifact {
        url,
        sha1,
        size,
        version,
    })
}

fn validate_sha1(value: &str) -> Result<(), String> {
    if value.len() != 40 || !value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("Official loader metadata contained an invalid SHA-1 checksum.".to_string());
    }
    Ok(())
}

async fn install_with_provider<P: LoaderProvider + ?Sized>(
    provider: &P,
    app: &tauri::AppHandle,
    instance: &Instance,
    cancellation: CancellationToken,
    required_java_major: Option<u32>,
    base_main_class: Option<&str>,
) -> Result<Value, String> {
    let loader = provider.loader();
    let loader_version = instance
        .loader_version
        .as_deref()
        .ok_or_else(|| format!("{} loader version is missing.", loader.display_name()))?;
    if loader != MinecraftLoader::Forge {
        LoaderService::validate_version_cancellable(
            &instance.minecraft_version,
            loader.clone(),
            loader_version,
            &cancellation,
        )
        .await
        .map_err(|error| {
            format!(
                "{} compatibility check failed for Minecraft {} (requested loader {}): {error}{}",
                loader.display_name(),
                instance.minecraft_version,
                loader_version,
                retry_guidance(&error),
            )
        })?;
    }
    let metadata = provider
        .get_metadata(&instance.minecraft_version, loader_version, &cancellation)
        .await
        .map_err(|error| {
            format!(
                "{} installer metadata step failed for Minecraft {} (requested loader {}): {error}{}",
                loader.display_name(),
                instance.minecraft_version,
                loader_version,
                retry_guidance(&error),
            )
        })?;
    let data_dir = app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?;
    let game_directory = PathBuf::from(&instance.game_directory);
    std::fs::create_dir_all(&game_directory).map_err(|error| error.to_string())?;
    let mut neo_runtime_coordinates = None;
    let mut neo_installer_libraries = Vec::new();
    let mut forge_installer_metadata = None;
    let mut forge_processor_outputs = Vec::new();
    let mut profile = match metadata {
        LoaderMetadata::Profile(profile) => profile,
        LoaderMetadata::Installer(metadata) => {
            crate::minecraft::safe_version_identifier(&metadata.version).map_err(|_| {
                "Official loader metadata contained an invalid installer version.".to_string()
            })?;
            let installer_path = data_dir
                .join("runtime")
                .join("loader-installers")
                .join(format!("{}-{}.jar", loader_name(&loader), metadata.version));
            download_files(
                app.clone(),
                instance.id.clone(),
                vec![DownloadSpec {
                    url: metadata.url,
                    fallback_urls: Vec::new(),
                    url_policy: loader_download_policy(&loader),
                    target: installer_path.clone(),
                    sha1: Some(metadata.sha1),
                    size: metadata.size,
                    phase: format!("{} installer", loader.display_name()),
                }],
                cancellation.clone(),
            )
            .await
            .map_err(|error| {
                format!(
                    "Downloading the {} installer failed: {error}",
                    loader.display_name()
                )
            })?;

            if loader == MinecraftLoader::Forge {
                let installer_metadata = read_forge_installer_metadata(
                    &installer_path,
                    &instance.minecraft_version,
                    loader_version,
                )?;
                let client_jar = game_directory
                    .join("versions")
                    .join(&instance.minecraft_version)
                    .join(format!("{}.jar", instance.minecraft_version));
                validate_generated_jar(&client_jar, true).map_err(|error| {
                    format!(
                        "Forge processor input Minecraft client {} is missing or invalid: {error}",
                        client_jar.display()
                    )
                })?;
                if !installer_metadata.processor_libraries.is_empty() {
                    let mut processor_profile = serde_json::json!({
                        "libraries": installer_metadata.processor_libraries.clone()
                    });
                    let processor_specs = library_download_specs(
                        &mut processor_profile,
                        &game_directory,
                        loader.clone(),
                    )
                    .await
                    .map_err(|error| format!("Preparing Forge processor inputs failed: {error}"))?;
                    if processor_specs.is_empty() {
                        return Err(
                            "Forge installer declares processors but no downloadable processor inputs."
                                .to_string(),
                        );
                    }
                    seed_shared_libraries(
                        &processor_specs,
                        &game_directory,
                        &data_dir.join("runtime").join("minecraft"),
                    )
                    .await?;
                    download_files(
                        app.clone(),
                        instance.id.clone(),
                        processor_specs.clone(),
                        cancellation.clone(),
                    )
                    .await
                    .map_err(|error| {
                        format!("Downloading Forge processor inputs failed: {error}")
                    })?;
                    for spec in &processor_specs {
                        if !spec.target.is_file() {
                            return Err(format!(
                                "Forge processor input {} is missing after download.",
                                spec.target.display()
                            ));
                        }
                    }
                }
                forge_installer_metadata = Some(installer_metadata);
            }

            if loader == MinecraftLoader::NeoForge {
                let installer_metadata = read_neoforge_installer_metadata(
                    &installer_path,
                    &instance.minecraft_version,
                    loader_version,
                )?;
                neo_runtime_coordinates = Some(installer_metadata.runtime_coordinates);
                neo_installer_libraries = installer_metadata.libraries;
            }

            let java = select_java(app, instance, required_java_major).await?;
            let mut command = Command::new(&java.path);
            command.arg("-jar").arg(installer_path);
            match loader {
                MinecraftLoader::Forge | MinecraftLoader::NeoForge => {
                    ensure_installer_launcher_profile(&game_directory, instance)?;
                    command.arg("--installClient").arg(&game_directory);
                }
                _ => {
                    return Err(
                        "The selected loader requires an unsupported installer type.".to_string(),
                    )
                }
            }
            command
                .current_dir(&game_directory)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .kill_on_drop(true);

            crate::downloads::emit_install_stage(
                app,
                &instance.id,
                &format!("Installing {}", loader.display_name()),
                &format!(
                    "Running official {} client installer",
                    loader.display_name()
                ),
            );
            run_official_installer(app, instance, &loader, &java, command, cancellation.clone())
                .await?;
            match find_profile(&game_directory, loader.clone(), instance) {
                Ok((_, profile)) => profile,
                Err(error) if loader == MinecraftLoader::Forge => forge_installer_metadata
                    .as_ref()
                    .and_then(|metadata| metadata.launch_profile.clone())
                    .ok_or(error)?,
                Err(error) => return Err(error),
            }
        }
    };
    if !neo_installer_libraries.is_empty() {
        merge_neoforge_installer_libraries(&mut profile, neo_installer_libraries)?;
    }
    if let Some(installer_metadata) = forge_installer_metadata.as_ref() {
        forge_processor_outputs = stage_forge_client_artifacts(
            &installer_metadata.client_artifacts,
            &game_directory,
            &data_dir.join("runtime").join("minecraft"),
        )
        .await
        .map_err(|error| format!("Staging Forge processor outputs failed: {error}"))?;
    }
    let profile_id = provider
        .validate(instance, &profile)
        .await
        .map_err(|error| {
            format!(
                "{} installation verification failed: {error}",
                loader.display_name()
            )
        })?;
    if profile_id.is_empty() {
        return Err(format!(
            "{} installer did not produce a launch profile.",
            loader.display_name()
        ));
    }
    let libraries_root = data_dir.join("runtime").join("minecraft");
    let client_jar = libraries_root
        .join("clients")
        .join(format!("{}.jar", instance.minecraft_version));
    validate_loader_class_compatibility(&profile, &client_jar, base_main_class)?;
    let mut specs = library_download_specs(&mut profile, &libraries_root, loader.clone())
        .await
        .map_err(|error| {
            format!(
                "Preparing {} library downloads failed: {error}",
                loader.display_name()
            )
        })?;
    if let Some(installer_metadata) = forge_installer_metadata.as_ref() {
        let mut installer_runtime_profile = serde_json::json!({
            "libraries": installer_metadata
                .runtime_libraries
                .iter()
                .map(|library| library.metadata.clone())
                .collect::<Vec<_>>()
        });
        let installer_specs = library_download_specs(
            &mut installer_runtime_profile,
            &libraries_root,
            loader.clone(),
        )
        .await
        .map_err(|error| format!("Preparing Forge installer runtime libraries failed: {error}"))?;
        append_unique_download_specs(&mut specs, installer_specs)?;
    }
    if specs.is_empty() {
        return Err(format!(
            "{} launch profile contains no verifiable libraries.",
            loader.display_name()
        ));
    }
    if matches!(loader, MinecraftLoader::Forge | MinecraftLoader::NeoForge) {
        seed_installer_libraries(&specs, &game_directory, &libraries_root).await?;
    }
    download_files(
        app.clone(),
        instance.id.clone(),
        specs.clone(),
        cancellation,
    )
    .await
    .map_err(|error| {
        format!(
            "Downloading {} libraries failed: {error}",
            loader.display_name()
        )
    })?;
    if forge_installer_metadata.is_some() {
        let runtime_libraries =
            forge_runtime_library_records(&specs, &libraries_root.join("libraries"))?;
        profile["fableRuntimeLibraries"] = Value::Array(
            forge_processor_outputs
                .into_iter()
                .chain(runtime_libraries)
                .collect(),
        );
    }
    if let Some(coordinates) = neo_runtime_coordinates {
        let runtime_libraries =
            stage_neoforge_runtime_libraries(&coordinates, &game_directory, &libraries_root)
                .await
                .map_err(|error| {
                    format!("Staging NeoForge's official client artifacts failed: {error}")
                })?;
        profile["fableRuntimeLibraries"] = serde_json::Value::Array(runtime_libraries);
    }
    Ok(profile)
}

fn read_forge_installer_metadata(
    installer_path: &Path,
    expected_minecraft_version: &str,
    expected_loader_version: &str,
) -> Result<ForgeInstallerMetadata, String> {
    let file = std::fs::File::open(installer_path)
        .map_err(|error| format!("Unable to read verified Forge installer: {error}"))?;
    let mut archive = zip::ZipArchive::new(file)
        .map_err(|error| format!("Verified Forge installer is invalid: {error}"))?;
    let mut entry = archive
        .by_name("install_profile.json")
        .map_err(|_| "Forge installer profile is missing.".to_string())?;
    if entry.size() > 4 * 1024 * 1024 {
        return Err("Forge installer profile exceeds the accepted size.".to_string());
    }
    let mut bytes = Vec::with_capacity(entry.size() as usize);
    entry
        .read_to_end(&mut bytes)
        .map_err(|error| format!("Unable to read Forge installer profile: {error}"))?;
    drop(entry);
    let profile: Value = serde_json::from_slice(&bytes)
        .map_err(|error| format!("Forge installer profile is invalid: {error}"))?;
    let build = expected_loader_version
        .strip_prefix(&format!("{expected_minecraft_version}-"))
        .ok_or_else(|| {
            "Forge version does not match the selected Minecraft version.".to_string()
        })?;
    let expected_profile_version = format!("{expected_minecraft_version}-forge-{build}");
    let version_info = profile.get("versionInfo");
    let version_profile = read_optional_installer_json(&mut archive, "version.json")?;
    let install = profile.get("install");
    let declared_minecraft_versions = [
        profile.get("minecraft").and_then(Value::as_str),
        install
            .and_then(|install| install.get("minecraft"))
            .and_then(Value::as_str),
        version_info
            .and_then(|info| info.get("jar"))
            .and_then(Value::as_str),
        version_info
            .and_then(|info| info.get("inheritsFrom"))
            .and_then(Value::as_str),
        version_profile
            .as_ref()
            .and_then(|info| info.get("inheritsFrom"))
            .and_then(Value::as_str),
    ];
    if !declared_minecraft_versions
        .iter()
        .any(|version| version.is_some())
        || declared_minecraft_versions
            .iter()
            .flatten()
            .any(|version| *version != expected_minecraft_version)
    {
        return Err(
            "Forge installer profile does not match the selected Minecraft version.".to_string(),
        );
    }
    let legacy_profile_id = version_info
        .and_then(|info| info.get("id"))
        .and_then(Value::as_str);
    let expected_legacy_ids = [
        format!("{expected_minecraft_version}-Forge{build}"),
        format!("{expected_minecraft_version}-Forge{build}-{expected_minecraft_version}"),
        expected_profile_version.clone(),
    ];
    let version_matches = profile
        .get("version")
        .and_then(Value::as_str)
        .is_some_and(|version| version == expected_profile_version)
        || legacy_profile_id.is_some_and(|version| {
            expected_legacy_ids
                .iter()
                .any(|expected| version.eq_ignore_ascii_case(expected))
        });
    if !version_matches {
        return Err(
            "Forge installer profile does not match the selected Forge version.".to_string(),
        );
    }

    let legacy_libraries = version_info
        .and_then(|info| info.get("libraries"))
        .and_then(Value::as_array);
    let embedded_libraries = version_profile
        .as_ref()
        .and_then(|info| info.get("libraries"))
        .and_then(Value::as_array);
    let libraries = profile
        .get("libraries")
        .and_then(Value::as_array)
        .or(legacy_libraries)
        .or(embedded_libraries)
        .ok_or_else(|| "Forge installer profile is missing its library metadata.".to_string())?;
    let empty_processors = Vec::new();
    let processors = profile
        .get("processors")
        .and_then(Value::as_array)
        .unwrap_or(&empty_processors);
    let empty_data = serde_json::Map::new();
    let data = profile
        .get("data")
        .and_then(Value::as_object)
        .unwrap_or(&empty_data);
    if profile.get("versionInfo").is_some() {
        if !has_legacy_forge_library(libraries, expected_minecraft_version, build) {
            return Err(
                "Legacy Forge versionInfo is missing its matching Forge universal library."
                    .to_string(),
            );
        }
    }
    let launch_profile = if let Some(version_profile) = version_profile.as_ref() {
        Some(version_profile.clone())
    } else if let Some(version_info) = version_info {
        let mut version_profile = version_info.clone();
        version_profile["id"] = Value::String(expected_profile_version.clone());
        version_profile["inheritsFrom"] = Value::String(expected_minecraft_version.to_string());
        Some(version_profile)
    } else {
        None
    };
    for (name, entry) in data {
        let Some(path) = entry.get("client").and_then(Value::as_str) else {
            continue;
        };
        let Some(path) = path.strip_prefix('/') else {
            continue;
        };
        if path.is_empty()
            || Path::new(path)
                .components()
                .any(|component| !matches!(component, Component::Normal(_)))
        {
            return Err(format!(
                "Forge installer profile contains an unsafe internal processor input for {name}."
            ));
        }
        let input = archive.by_name(path).map_err(|error| {
            format!("Forge installer is missing required processor input {path}: {error}")
        })?;
        if input.size() == 0 {
            return Err(format!("Forge installer processor input {path} is empty."));
        }
    }
    let mut processor_library_names = std::collections::HashSet::new();
    let mut all_processor_library_names = std::collections::HashSet::new();
    let mut output_data_names = std::collections::HashSet::new();
    let mut output_processors = HashMap::new();
    let mut declared_data_outputs = HashMap::new();
    let mut direct_client_artifacts = Vec::new();
    for processor in processors {
        let processor_id = processor
            .get("jar")
            .and_then(Value::as_str)
            .unwrap_or("unknown Forge processor")
            .to_string();
        if let Some(jar) = processor.get("jar").and_then(Value::as_str) {
            all_processor_library_names.insert(jar.to_string());
        }
        if let Some(classpath) = processor.get("classpath").and_then(Value::as_array) {
            all_processor_library_names.extend(
                classpath
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string),
            );
        }
        if let Some(args) = processor.get("args").and_then(Value::as_array) {
            for coordinate in args
                .iter()
                .filter_map(Value::as_str)
                .filter_map(|argument| {
                    argument
                        .strip_prefix('[')
                        .and_then(|value| value.strip_suffix(']'))
                })
            {
                all_processor_library_names.insert(coordinate.to_string());
            }
        }
        if processor
            .get("sides")
            .and_then(Value::as_array)
            .is_some_and(|sides| !sides.iter().any(|side| side.as_str() == Some("client")))
        {
            continue;
        }
        let jar = processor
            .get("jar")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                "Forge client processor is missing its executable library.".to_string()
            })?;
        processor_library_names.insert(jar.to_string());
        if let Some(classpath) = processor.get("classpath").and_then(Value::as_array) {
            for coordinate in classpath.iter().filter_map(Value::as_str) {
                processor_library_names.insert(coordinate.to_string());
            }
        }
        if let Some(outputs) = processor.get("outputs").and_then(Value::as_object) {
            for (output_key, checksum) in outputs {
                let checksum = checksum.as_str().ok_or_else(|| {
                    format!(
                        "Forge processor {processor_id} output {output_key} has a non-string checksum declaration."
                    )
                })?;
                if let Some(name) = output_key
                    .strip_prefix('{')
                    .and_then(|value| value.strip_suffix('}'))
                {
                    output_data_names.insert(name.to_string());
                    output_processors.insert(name.to_string(), processor_id.clone());
                    if declared_data_outputs
                        .insert(
                            name.to_string(),
                            (
                                checksum.to_string(),
                                output_key.clone(),
                                processor_id.clone(),
                            ),
                        )
                        .is_some()
                    {
                        return Err(format!(
                            "Forge installer declares processor output {name} more than once."
                        ));
                    }
                } else if output_key.starts_with('[') && output_key.ends_with(']') {
                    let (resolved_checksum, checksum_source) =
                        resolve_forge_data_value(checksum, data)?;
                    let sha1 = parse_forge_sha1(&resolved_checksum).map_err(|error| {
                        format!(
                            "Forge processor {processor_id} output {output_key} has invalid checksum from {checksum_source}: {error}"
                        )
                    })?;
                    let coordinate = output_key[1..output_key.len() - 1].to_string();
                    direct_client_artifacts.push(make_forge_client_artifact(
                        &coordinate,
                        Some(sha1),
                        checksum_source,
                        processor_id.clone(),
                    )?);
                } else {
                    return Err(format!(
                        "Forge processor {processor_id} output key {output_key} is neither a data reference nor a Maven artifact coordinate."
                    ));
                }
            }
        }
        let args = processor
            .get("args")
            .and_then(Value::as_array)
            .ok_or_else(|| "Forge client processor is missing its arguments.".to_string())?;
        for argument in args.iter().filter_map(Value::as_str) {
            if let Some(coordinate) = argument
                .strip_prefix('[')
                .and_then(|value| value.strip_suffix(']'))
            {
                processor_library_names.insert(coordinate.to_string());
            }
        }
        for pair in args.windows(2) {
            if matches!(pair[0].as_str(), Some("--output") | Some("--out-jar")) {
                if let Some(name) = pair[1]
                    .as_str()
                    .and_then(|value| value.strip_prefix('{'))
                    .and_then(|value| value.strip_suffix('}'))
                {
                    output_data_names.insert(name.to_string());
                    output_processors.insert(name.to_string(), processor_id.clone());
                }
            }
        }
    }
    let mut processor_libraries = Vec::with_capacity(processor_library_names.len());
    for name in &processor_library_names {
        let library = libraries
            .iter()
            .find(|library| library.get("name").and_then(Value::as_str) == Some(name.as_str()))
            .ok_or_else(|| {
                format!("Forge processor input {name} is not declared in install_profile.json.")
            })?;
        processor_libraries.push(library.clone());
    }
    let mut runtime_libraries = Vec::new();
    for library in libraries {
        let Some(coordinate) = library.get("name").and_then(Value::as_str) else {
            continue;
        };
        if all_processor_library_names.contains(coordinate) {
            continue;
        }
        let artifact = library
            .get("downloads")
            .and_then(|downloads| downloads.get("artifact"));
        let path = artifact
            .and_then(|artifact| artifact.get("path"))
            .and_then(Value::as_str)
            .map(str::to_string)
            .map(Ok)
            .unwrap_or_else(|| maven_path(coordinate))?;
        let path = safe_relative_library_path(&path)?;
        let metadata = artifact.unwrap_or(library);
        let sha1 = metadata
            .get("sha1")
            .and_then(Value::as_str)
            .or_else(|| library.get("sha1").and_then(Value::as_str))
            .map(str::to_string);
        if let Some(sha1) = &sha1 {
            validate_sha1(sha1)?;
        }
        let size = metadata
            .get("size")
            .and_then(Value::as_u64)
            .or_else(|| library.get("size").and_then(Value::as_u64));
        runtime_libraries.push(ForgeRuntimeLibrary {
            coordinate: coordinate.to_string(),
            path: path.to_string_lossy().into_owned(),
            sha1,
            size,
            metadata: library.clone(),
        });
    }

    let mut client_artifacts = direct_client_artifacts;
    for name in output_data_names {
        let Some(value) = data
            .get(&name)
            .and_then(|entry| entry.get("client"))
            .and_then(Value::as_str)
        else {
            return Err(format!(
                "Forge processor output {name} is not declared in installer data."
            ));
        };
        let (resolved_coordinate, _) = resolve_forge_data_value(value, data)?;
        let coordinate = resolved_coordinate
            .strip_prefix('[')
            .and_then(|value| value.strip_suffix(']'))
            .ok_or_else(|| {
                format!("Forge processor output {name} does not resolve to a Maven coordinate.")
            })?;
        let processor_id = output_processors
            .get(&name)
            .cloned()
            .unwrap_or_else(|| "Forge processor output argument".to_string());
        let (sha1, sha1_source) = if let Some((checksum, output_key, output_processor)) =
            declared_data_outputs.get(&name)
        {
            let (resolved, source) = resolve_forge_data_value(checksum, data)?;
            let sha1 = parse_forge_sha1(&resolved).map_err(|error| {
                format!(
                    "Forge processor {output_processor} output {output_key} has invalid checksum from {source}: {error}"
                )
            })?;
            (Some(sha1), source)
        } else {
            let checksum_key = format!("{name}_SHA");
            match data
                .get(&checksum_key)
                .and_then(|checksum| checksum.get("client"))
                .and_then(Value::as_str)
            {
                Some(checksum) => {
                    let (resolved, source) = resolve_forge_data_value(checksum, data)?;
                    let sha1 = parse_forge_sha1(&resolved).map_err(|error| {
                        format!(
                            "Forge processor {processor_id} output {name} has invalid checksum from {source}: {error}"
                        )
                    })?;
                    (Some(sha1), source)
                }
                None => (None, format!("no checksum declared for data.{name}")),
            }
        };
        client_artifacts.push(make_forge_client_artifact(
            coordinate,
            sha1,
            sha1_source,
            processor_id,
        )?);
    }
    Ok(ForgeInstallerMetadata {
        processor_libraries,
        runtime_libraries,
        client_artifacts,
        launch_profile,
    })
}

fn read_optional_installer_json(
    archive: &mut zip::ZipArchive<std::fs::File>,
    name: &str,
) -> Result<Option<Value>, String> {
    if !archive.file_names().any(|entry| entry == name) {
        return Ok(None);
    }
    let mut entry = archive
        .by_name(name)
        .map_err(|error| format!("Unable to read Forge installer {name}: {error}"))?;
    if entry.size() > 4 * 1024 * 1024 {
        return Err(format!("Forge installer {name} exceeds the accepted size."));
    }
    let mut bytes = Vec::with_capacity(entry.size() as usize);
    entry
        .read_to_end(&mut bytes)
        .map_err(|error| format!("Unable to read Forge installer {name}: {error}"))?;
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|error| format!("Forge installer {name} is invalid: {error}"))
}

fn has_legacy_forge_library(libraries: &[Value], minecraft_version: &str, build: &str) -> bool {
    let expected_versions = [
        format!("{minecraft_version}-{build}"),
        format!("{minecraft_version}-{build}-{minecraft_version}"),
    ];
    libraries.iter().any(|library| {
        let Some(name) = library.get("name").and_then(Value::as_str) else {
            return false;
        };
        let parts = name.split(':').collect::<Vec<_>>();
        parts.len() >= 3
            && parts[0] == "net.minecraftforge"
            && parts[1] == "forge"
            && expected_versions.contains(&parts[2].to_string())
            && parts
                .get(3)
                .is_none_or(|classifier| *classifier == "universal")
    })
}

fn resolve_forge_data_value(
    value: &str,
    data: &serde_json::Map<String, Value>,
) -> Result<(String, String), String> {
    let mut current = value.trim().to_string();
    let mut references = Vec::new();
    let mut visited = std::collections::HashSet::new();
    for _ in 0..16 {
        let unquoted = if current.len() >= 2
            && ((current.starts_with('\'') && current.ends_with('\''))
                || (current.starts_with('"') && current.ends_with('"')))
        {
            &current[1..current.len() - 1]
        } else {
            current.as_str()
        };
        let Some(name) = unquoted
            .strip_prefix('{')
            .and_then(|value| value.strip_suffix('}'))
        else {
            let source = if references.is_empty() {
                "processor output literal".to_string()
            } else {
                references.join(" -> ")
            };
            return Ok((current, source));
        };
        if !visited.insert(name.to_string()) {
            return Err(format!(
                "Forge installer data references contain a cycle at {name}."
            ));
        }
        let entry = data
            .get(name)
            .and_then(|entry| entry.get("client"))
            .and_then(Value::as_str)
            .ok_or_else(|| format!("Forge installer data reference {name} has no client value."))?;
        references.push(format!("data.{name}.client"));
        current = entry.trim().to_string();
    }
    Err("Forge installer data references exceed the resolution limit.".to_string())
}

fn parse_forge_sha1(value: &str) -> Result<String, String> {
    let value = value.trim();
    let value = if value.len() >= 2
        && ((value.starts_with('\'') && value.ends_with('\''))
            || (value.starts_with('"') && value.ends_with('"')))
    {
        &value[1..value.len() - 1]
    } else {
        value
    };
    validate_sha1(value)?;
    Ok(value.to_ascii_lowercase())
}

fn make_forge_client_artifact(
    coordinate: &str,
    sha1: Option<String>,
    sha1_source: String,
    processor: String,
) -> Result<ForgeClientArtifact, String> {
    if let Some(sha1) = &sha1 {
        validate_sha1(sha1)?;
    }
    let path = safe_relative_library_path(&maven_path(coordinate)?)?;
    Ok(ForgeClientArtifact {
        coordinate: coordinate.to_string(),
        path: path.to_string_lossy().into_owned(),
        sha1,
        sha1_source,
        processor,
    })
}

async fn stage_forge_client_artifacts(
    artifacts: &[ForgeClientArtifact],
    game_directory: &Path,
    libraries_root: &Path,
) -> Result<Vec<Value>, String> {
    let mut runtime_libraries = Vec::with_capacity(artifacts.len());
    for artifact in artifacts {
        let relative_path = safe_relative_library_path(&artifact.path)?;
        let source = game_directory.join("libraries").join(&relative_path);
        let destination = libraries_root.join("libraries").join(&relative_path);
        if let Ok((sha1, size)) = generated_file_sha1(&destination) {
            let checksum_matches = artifact
                .sha1
                .as_deref()
                .is_none_or(|expected| sha1.eq_ignore_ascii_case(expected));
            let archive_is_valid = relative_path
                .extension()
                .is_none_or(|extension| extension != "jar")
                || validate_generated_jar(&destination, false).is_ok();
            if size > 0 && checksum_matches && archive_is_valid {
                runtime_libraries.push(serde_json::json!({
                    "path": relative_path.to_string_lossy(),
                    "sha1": sha1,
                    "size": size
                }));
                continue;
            }
        }
        let (sha1, size) = generated_file_sha1(&source).map_err(|error| {
                format!(
                    "Forge installer did not produce or resolve declared client artifact {} at {}: {error}",
                    artifact.coordinate,
                    source.display()
                )
            })?;
        if size == 0 {
            return Err(format!(
                "Forge client artifact {} is empty.",
                artifact.coordinate
            ));
        }
        if let Some(expected) = &artifact.sha1 {
            if !sha1.eq_ignore_ascii_case(expected) {
                return Err(format!(
                    "Forge processor {} artifact {} mismatched expected SHA-1 from {}: expected {}, actual {}.",
                    artifact.processor,
                    artifact.coordinate,
                    artifact.sha1_source,
                    expected,
                    sha1
                ));
            }
        }
        if relative_path
            .extension()
            .is_some_and(|extension| extension == "jar")
        {
            validate_generated_jar(&source, false).map_err(|error| {
                format!(
                    "Forge client artifact {} is not a valid JAR: {error}",
                    artifact.coordinate
                )
            })?;
        }
        validate_forge_installer_cache_output(&source, &sha1, artifact).map_err(|error| {
            format!(
                "Forge processor {} artifact {} failed installer output verification (expected source {}, expected {:?}, actual {}): {error}",
                artifact.processor,
                artifact.coordinate,
                artifact.sha1_source,
                artifact.sha1,
                sha1
            )
        })?;
        if let Some(parent) = destination.parent() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(|error| error.to_string())?;
        }
        let temporary_path =
            destination.with_file_name(format!("forge-runtime-{}.tmp", uuid::Uuid::new_v4()));
        tokio::fs::copy(&source, &temporary_path)
            .await
            .map_err(|error| {
                format!(
                    "Unable to stage Forge client artifact {}: {error}",
                    artifact.coordinate
                )
            })?;
        let (copied_sha1, copied_size) = generated_file_sha1(&temporary_path)?;
        if copied_size != size || !copied_sha1.eq_ignore_ascii_case(&sha1) {
            let _ = tokio::fs::remove_file(&temporary_path).await;
            return Err(format!(
                "Staged Forge client artifact {} failed copy integrity validation.",
                artifact.coordinate
            ));
        }
        crate::system::atomic_replace(&temporary_path, &destination).map_err(|error| {
            format!(
                "Unable to install Forge client artifact {}: {error}",
                artifact.coordinate
            )
        })?;
        runtime_libraries.push(serde_json::json!({
            "path": relative_path.to_string_lossy(),
            "sha1": sha1,
            "size": size
        }));
    }
    Ok(runtime_libraries)
}

pub(crate) fn verify_cached_forge_artifacts(
    app: &tauri::AppHandle,
    instance: &Instance,
    libraries_root: &Path,
) -> Result<(), String> {
    let loader_version = instance
        .loader_version
        .as_deref()
        .ok_or_else(|| "Forge version is missing; repair this installation.".to_string())?;
    crate::minecraft::safe_version_identifier(loader_version)?;
    let installer_path = app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?
        .join("runtime")
        .join("loader-installers")
        .join(format!("forge-{loader_version}.jar"));
    if !installer_path.is_file() {
        return Err(format!(
                "Forge installation is incomplete: its installer metadata is unavailable, so required runtime libraries and processor outputs cannot be verified. Repair or reinstall Forge {}.",
                loader_version
            ));
    }
    let installer_metadata =
            read_forge_installer_metadata(&installer_path, &instance.minecraft_version, loader_version)
                .map_err(|error| {
                    format!(
                        "Forge installation is incomplete: unable to inspect required runtime libraries and processor outputs ({error}). Repair or reinstall Forge {}.",
                        loader_version
                    )
                })?;
    verify_forge_client_artifacts(&installer_metadata.client_artifacts, libraries_root)?;
    verify_forge_runtime_libraries(&installer_metadata.runtime_libraries, libraries_root)
}

fn verify_forge_client_artifacts(
    artifacts: &[ForgeClientArtifact],
    libraries_root: &Path,
) -> Result<(), String> {
    for artifact in artifacts {
        let relative_path = safe_relative_library_path(&artifact.path)?;
        let path = libraries_root.join(&relative_path);
        let (actual_sha1, size) = generated_file_sha1(&path).map_err(|error| {
            format!(
                "Forge installation is incomplete: required artifact {} is missing or unreadable at {} ({error}). Repair this instance from Library.",
                artifact.coordinate,
                path.display()
            )
        })?;
        if size == 0
            || artifact
                .sha1
                .as_deref()
                .is_some_and(|expected| !actual_sha1.eq_ignore_ascii_case(expected))
        {
            return Err(format!(
                "Forge installation is incomplete: required artifact {} failed integrity validation. Repair this instance from Library.",
                artifact.coordinate
            ));
        }
        if relative_path
            .extension()
            .is_some_and(|extension| extension == "jar")
        {
            validate_generated_jar(&path, false).map_err(|error| {
                format!(
                    "Forge installation is incomplete: required artifact {} is invalid ({error}). Repair this instance from Library.",
                    artifact.coordinate
                )
            })?;
        }
    }
    Ok(())
}

fn verify_forge_runtime_libraries(
    libraries: &[ForgeRuntimeLibrary],
    libraries_root: &Path,
) -> Result<(), String> {
    for library in libraries {
        let relative_path = safe_relative_library_path(&library.path)?;
        let path = libraries_root.join(&relative_path);
        let (actual_sha1, size) = generated_file_sha1(&path).map_err(|error| {
            format!(
                "Forge installation is incomplete: required runtime library {} is missing or unreadable at {} ({error}). Repair this instance from Library.",
                library.coordinate,
                path.display()
            )
        })?;
        if size == 0
            || library.size.is_some_and(|expected| expected != size)
            || library
                .sha1
                .as_deref()
                .is_some_and(|expected| !actual_sha1.eq_ignore_ascii_case(expected))
        {
            return Err(format!(
                "Forge installation is incomplete: required runtime library {} failed integrity validation. Repair this instance from Library.",
                library.coordinate
            ));
        }
        if relative_path
            .extension()
            .is_some_and(|extension| extension == "jar")
        {
            validate_generated_jar(&path, false).map_err(|error| {
                format!(
                    "Forge installation is incomplete: required runtime library {} is not a valid JAR ({error}). Repair this instance from Library.",
                    library.coordinate
                )
            })?;
        }
    }
    Ok(())
}

fn append_unique_download_specs(
    specs: &mut Vec<DownloadSpec>,
    additional: Vec<DownloadSpec>,
) -> Result<(), String> {
    for candidate in additional {
        if let Some(existing) = specs
            .iter_mut()
            .find(|spec| spec.target == candidate.target)
        {
            if existing
                .sha1
                .as_deref()
                .zip(candidate.sha1.as_deref())
                .is_some_and(|(left, right)| !left.eq_ignore_ascii_case(right))
                || (existing.size != 0 && candidate.size != 0 && existing.size != candidate.size)
            {
                return Err(format!(
                    "Forge installer and generated version metadata disagree about library integrity for {}.",
                    candidate.target.display()
                ));
            }
            if existing.sha1.is_none() {
                existing.sha1 = candidate.sha1;
            }
            if existing.size == 0 {
                existing.size = candidate.size;
            }
            continue;
        }
        specs.push(candidate);
    }
    Ok(())
}

fn forge_runtime_library_records(
    specs: &[DownloadSpec],
    libraries_directory: &Path,
) -> Result<Vec<Value>, String> {
    let mut records = Vec::with_capacity(specs.len());
    for spec in specs {
        let relative_path = spec.target.strip_prefix(libraries_directory).map_err(|_| {
            "Forge runtime library escaped the shared library directory.".to_string()
        })?;
        let relative_path = safe_relative_library_path(&relative_path.to_string_lossy())?;
        let (sha1, size) = generated_file_sha1(&spec.target).map_err(|error| {
            format!(
                "Forge runtime library {} is missing or unreadable after download: {error}",
                relative_path.display()
            )
        })?;
        if size == 0
            || (spec.size != 0 && spec.size != size)
            || spec
                .sha1
                .as_deref()
                .is_some_and(|expected| !sha1.eq_ignore_ascii_case(expected))
        {
            return Err(format!(
                "Forge runtime library {} failed integrity verification after download.",
                relative_path.display()
            ));
        }
        if relative_path
            .extension()
            .is_some_and(|extension| extension == "jar")
        {
            validate_generated_jar(&spec.target, false).map_err(|error| {
                format!(
                    "Forge runtime library {} is not a valid JAR: {error}",
                    relative_path.display()
                )
            })?;
        }
        records.push(serde_json::json!({
            "path": relative_path.to_string_lossy(),
            "sha1": sha1,
            "size": size
        }));
    }
    Ok(records)
}
fn ensure_installer_launcher_profile(
    game_directory: &Path,
    instance: &Instance,
) -> Result<(), String> {
    let profile_path = game_directory.join("launcher_profiles.json");
    if profile_path.exists() {
        return Ok(());
    }
    let profile_id = format!("fable-{}", instance.id);
    let mut entries = serde_json::Map::new();
    entries.insert(
        profile_id.clone(),
        serde_json::json!({
            "name": instance.name,
            "type": "custom",
            "lastVersionId": instance.minecraft_version,
            "gameDir": instance.game_directory
        }),
    );
    let profiles = serde_json::json!({
        "profiles": entries,
        "selectedProfile": profile_id,
        "settings": {},
        "version": 3
    });
    let temporary_path =
        profile_path.with_file_name(format!("launcher-profiles-{}.tmp", uuid::Uuid::new_v4()));
    let bytes = serde_json::to_vec_pretty(&profiles).map_err(|error| error.to_string())?;
    std::fs::write(&temporary_path, bytes).map_err(|error| error.to_string())?;
    crate::system::atomic_replace(&temporary_path, &profile_path).map_err(|error| {
        format!("Unable to prepare Forge's instance-local launcher profile: {error}")
    })
}

fn validate_loader_class_compatibility(
    profile: &Value,
    client_jar: &Path,
    base_main_class: Option<&str>,
) -> Result<(), String> {
    let asm_version = profile
        .get("libraries")
        .and_then(Value::as_array)
        .and_then(|libraries| {
            libraries.iter().find_map(|library| {
                let coordinate = library.get("name")?.as_str()?;
                let parts = coordinate.split(':').collect::<Vec<_>>();
                (parts.len() >= 3 && parts[0] == "org.ow2.asm" && parts[1] == "asm")
                    .then(|| parts[2])
            })
        });
    let Some(asm_version) = asm_version else {
        return Ok(());
    };
    if asm_max_class_file_major(asm_version).is_none() {
        return Ok(());
    }
    let main_class = base_main_class.ok_or_else(|| {
        "Unable to verify loader bytecode compatibility because Minecraft metadata has no main class.".to_string()
    })?;
    let class_major = client_class_file_major(client_jar, main_class)?;
    validate_asm_class_file_major(asm_version, class_major)
}

pub(crate) fn validate_asm_class_file_major(
    asm_version: &str,
    class_major: u16,
) -> Result<(), String> {
    let Some(max_supported_major) = asm_max_class_file_major(asm_version) else {
        return Ok(());
    };
    if class_major > max_supported_major {
        return Err(format!(
            "Loader profile bundles ASM {asm_version}, which supports class-file major version {max_supported_major}; Minecraft uses major version {class_major}. Select a newer compatible loader version."
        ));
    }
    Ok(())
}

fn asm_max_class_file_major(version: &str) -> Option<u16> {
    let mut components = version.split('.');
    let major = components.next()?.parse::<u16>().ok()?;
    let minor = components.next()?.parse::<u16>().ok()?;
    (major == 9).then_some(60 + minor)
}

pub(crate) fn client_class_file_major(client_jar: &Path, main_class: &str) -> Result<u16, String> {
    let class_path = format!("{}.class", main_class.replace('.', "/"));
    let file = std::fs::File::open(client_jar)
        .map_err(|error| format!("Unable to inspect Minecraft client bytecode: {error}"))?;
    let mut archive = zip::ZipArchive::new(file)
        .map_err(|error| format!("Minecraft client archive is invalid: {error}"))?;
    let mut entry = archive
        .by_name(&class_path)
        .map_err(|error| format!("Unable to inspect Minecraft main class {class_path}: {error}"))?;
    let mut header = [0u8; 8];
    std::io::Read::read_exact(&mut entry, &mut header)
        .map_err(|error| format!("Unable to read Minecraft class header: {error}"))?;
    if header[..4] != [0xca, 0xfe, 0xba, 0xbe] {
        return Err("Minecraft main class has an invalid class-file header.".to_string());
    }
    Ok(u16::from_be_bytes([header[6], header[7]]))
}

async fn run_official_installer(
    app: &tauri::AppHandle,
    instance: &Instance,
    loader: &MinecraftLoader,
    java: &crate::java::JavaRuntime,
    mut command: Command,
    cancellation: CancellationToken,
) -> Result<(), String> {
    let program = command
        .as_std()
        .get_program()
        .to_string_lossy()
        .into_owned();
    let arguments = command
        .as_std()
        .get_args()
        .map(|argument| argument.to_string_lossy())
        .collect::<Vec<_>>()
        .join(" ");
    let command_line = format!("{program} {arguments}");
    crate::system::configure_background_command(command.as_std_mut());
    let working_directory = command
        .as_std()
        .get_current_dir()
        .map(|path| path.to_string_lossy().into_owned())
        .unwrap_or_else(|| "<inherited>".to_string());
    let timeout_duration = Duration::from_secs(15 * 60);
    eprintln!(
        "Process start: operation=official-loader-installer executable={program:?} arguments=[{arguments}] cwd={working_directory:?} source=loaders::providers::run_official_installer instance={} timeout={}s retry=0",
        instance.id,
        timeout_duration.as_secs()
    );
    let mut child = command.spawn().map_err(|error| {
        eprintln!(
            "Process final failure: operation=official-loader-installer executable={program:?} source=loaders::providers::run_official_installer instance={} retry=0 error={error}",
            instance.id
        );
        format!(
            "Unable to start the official {} installer. Java {} ({}) at {}; command: {command_line}; error: {error}",
            loader.display_name(),
            java.major_version,
            java.runtime_version,
            java.path
        )
    })?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Unable to read installer progress output.".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "Unable to read installer error output.".to_string())?;
    let mut stdout = BufReader::new(stdout).lines();
    let mut stderr = BufReader::new(stderr).lines();
    let mut stdout_open = true;
    let mut stderr_open = true;
    let mut stdout_tail = String::new();
    let mut stderr_tail = String::new();
    let mut status = None;
    let deadline = tokio::time::sleep(timeout_duration);
    tokio::pin!(deadline);
    loop {
        if status.is_some() && !stdout_open && !stderr_open {
            break;
        }
        tokio::select! {
            _ = cancellation.cancelled() => {
                let _ = child.kill().await;
                eprintln!("Process final failure: operation=official-loader-installer executable={program:?} source=loaders::providers::run_official_installer instance={} retry=0 reason=cancelled", instance.id);
                return Err("Installation cancelled.".to_string());
            }
            _ = &mut deadline => {
                let _ = child.kill().await;
                eprintln!(
                    "Process final failure: operation=official-loader-installer executable={program:?} source=loaders::providers::run_official_installer instance={} retry=0 timeout={}s stdout={:?} stderr={:?}",
                    instance.id,
                    timeout_duration.as_secs(),
                    stdout_tail,
                    stderr_tail
                );
                return Err(format!(
                    "The official {} installer exceeded its {} minute timeout.",
                    loader.display_name(),
                    timeout_duration.as_secs() / 60
                ));
            }
            result = child.wait(), if status.is_none() => {
                status = Some(result.map_err(|error| format!("Unable to finish the official {} installer: {error}", loader.display_name()))?);
            }
            line = stdout.next_line(), if stdout_open => match line {
                Ok(Some(line)) => {
                    append_output_tail(&mut stdout_tail, &line);
                    emit_installer_output(app, instance, loader, &line);
                }
                Ok(None) => stdout_open = false,
                Err(error) => {
                    append_output_tail(&mut stdout_tail, &format!("Unable to read stdout: {error}"));
                    stdout_open = false;
                }
            },
            line = stderr.next_line(), if stderr_open => match line {
                Ok(Some(line)) => {
                    append_output_tail(&mut stderr_tail, &line);
                    emit_installer_output(app, instance, loader, &line);
                }
                Ok(None) => stderr_open = false,
                Err(error) => {
                    append_output_tail(&mut stderr_tail, &format!("Unable to read stderr: {error}"));
                    stderr_open = false;
                }
            },
        }
    }
    let status =
        status.ok_or_else(|| "Official loader installer exited without a result.".to_string())?;
    eprintln!(
        "Process exit: operation=official-loader-installer executable={program:?} source=loaders::providers::run_official_installer instance={} retry=0 exit_code={:?} success={} stdout={:?} stderr={:?}",
        instance.id,
        status.code(),
        status.success(),
        stdout_tail,
        stderr_tail
    );
    if !status.success() {
        eprintln!(
            "Process final failure: operation=official-loader-installer executable={program:?} source=loaders::providers::run_official_installer instance={} retry=0",
            instance.id
        );
        return Err(format!(
            "{} installer failed. Java {} ({}) at {}; command: {command_line}; exit code: {:?}\nstdout:\n{}\nstderr:\n{}",
            loader.display_name(),
            java.major_version,
            java.runtime_version,
            java.path,
            status.code(),
            if stdout_tail.trim().is_empty() {
                "(empty)"
            } else {
                stdout_tail.trim()
            },
            if stderr_tail.trim().is_empty() {
                "(empty)"
            } else {
                stderr_tail.trim()
            },
        ));
    }
    eprintln!(
        "Process final success: operation=official-loader-installer executable={program:?} source=loaders::providers::run_official_installer instance={} retry=0",
        instance.id
    );
    Ok(())
}

fn append_output_tail(output: &mut String, line: &str) {
    output.push_str(line);
    output.push('\n');
    if output.len() > 4096 {
        let split_at = output
            .char_indices()
            .find(|(index, _)| *index >= output.len() - 2400)
            .map(|(index, _)| index)
            .unwrap_or(0);
        output.drain(..split_at);
    }
}

fn emit_installer_output(
    app: &tauri::AppHandle,
    instance: &Instance,
    loader: &MinecraftLoader,
    line: &str,
) {
    let line = line
        .chars()
        .filter(|character| !character.is_control())
        .take(180)
        .collect::<String>();
    if !line.is_empty() {
        crate::downloads::emit_install_stage(
            app,
            &instance.id,
            &format!("Installing {}", loader.display_name()),
            &line,
        );
    }
}

async fn select_java(
    app: &tauri::AppHandle,
    instance: &Instance,
    required_major: Option<u32>,
) -> Result<crate::java::JavaRuntime, String> {
    let app = app.clone();
    let runtimes =
        tauri::async_runtime::spawn_blocking(move || crate::java::get_java_runtimes(&app))
            .await
            .map_err(|error| format!("Java discovery task failed: {error}"))?;
    select_compatible_java(&runtimes, instance.java_path.as_deref(), required_major)
}

fn select_compatible_java(
    runtimes: &[crate::java::JavaRuntime],
    selected_path: Option<&str>,
    required_major: Option<u32>,
) -> Result<crate::java::JavaRuntime, String> {
    let compatible = |runtime: &&crate::java::JavaRuntime| {
        required_major.is_none_or(|major| runtime.major_version == major)
    };
    if let Some(path) = selected_path {
        if let Some(selected) = runtimes
            .iter()
            .find(|runtime| runtime.path.eq_ignore_ascii_case(path) && compatible(runtime))
        {
            return Ok(selected.clone());
        }
        if required_major.is_none() {
            return Err("The configured Java runtime is unavailable.".to_string());
        }
        return runtimes
            .into_iter()
            .find(|runtime| compatible(&runtime))
            .cloned()
            .ok_or_else(|| {
                "No compatible Java runtime is available to run the loader installer.".to_string()
            });
    }
    runtimes.iter().find(compatible).cloned().ok_or_else(|| {
        "No compatible Java runtime is available to run the loader installer.".to_string()
    })
}

fn loader_name(loader: &MinecraftLoader) -> &'static str {
    match loader {
        MinecraftLoader::Vanilla => "vanilla",
        MinecraftLoader::Fabric => "fabric",
        MinecraftLoader::Forge => "forge",
        MinecraftLoader::NeoForge => "neoforge",
        MinecraftLoader::Quilt => "quilt",
    }
}

fn validate_profile(
    loader: MinecraftLoader,
    instance: &Instance,
    profile: &Value,
) -> Result<String, String> {
    let profile_id = profile
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| "Loader installer output is missing a profile id.".to_string())?;
    let inherited = profile
        .get("inheritsFrom")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            "Loader installer output does not identify its Minecraft base version.".to_string()
        })?;
    if inherited != instance.minecraft_version {
        return Err("Loader profile does not match the selected Minecraft version.".to_string());
    }
    if profile
        .get("mainClass")
        .and_then(Value::as_str)
        .is_none_or(str::is_empty)
    {
        return Err("Loader profile is missing its launch main class.".to_string());
    }
    let libraries = profile
        .get("libraries")
        .and_then(Value::as_array)
        .ok_or_else(|| "Loader profile is missing its libraries.".to_string())?;
    if libraries.is_empty() {
        return Err("Loader profile contains no loader libraries.".to_string());
    }
    let loader_version = instance.loader_version.as_deref().unwrap_or_default();
    let expected_profile_id = match loader {
        MinecraftLoader::Fabric => Some(format!(
            "fabric-loader-{loader_version}-{}",
            instance.minecraft_version
        )),
        MinecraftLoader::Quilt => Some(format!(
            "quilt-loader-{loader_version}-{}",
            instance.minecraft_version
        )),
        MinecraftLoader::Forge => {
            let Some(forge_version) =
                loader_version.strip_prefix(&format!("{}-", instance.minecraft_version))
            else {
                return Err(
                    "Selected Forge version does not match its Minecraft version.".to_string(),
                );
            };
            Some(format!(
                "{}-forge-{forge_version}",
                instance.minecraft_version
            ))
        }
        MinecraftLoader::NeoForge => Some(format!("neoforge-{loader_version}")),
        MinecraftLoader::Vanilla => None,
    };
    if expected_profile_id.as_deref() != Some(profile_id) {
        return Err(
            "Loader installer output does not match the selected loader and version.".to_string(),
        );
    }
    crate::minecraft::safe_version_identifier(profile_id)?;
    Ok(profile_id.to_string())
}

pub(crate) fn find_profile(
    game_directory: &Path,
    loader: MinecraftLoader,
    instance: &Instance,
) -> Result<(String, Value), String> {
    let versions_directory = game_directory.join("versions");
    let entries = std::fs::read_dir(&versions_directory)
        .map_err(|error| format!("Unable to inspect installed loader profiles: {error}"))?;
    let provider = match loader {
        MinecraftLoader::Fabric => "fabric",
        MinecraftLoader::Forge => "forge",
        MinecraftLoader::NeoForge => "neoforge",
        MinecraftLoader::Quilt => "quilt",
        MinecraftLoader::Vanilla => {
            return Err("Vanilla does not have a loader profile.".to_string())
        }
    };
    for entry in entries.flatten() {
        if !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        let directory_name = entry.file_name().to_string_lossy().into_owned();
        let metadata_path = entry.path().join(format!("{directory_name}.json"));
        let Ok(bytes) = std::fs::read(metadata_path) else {
            continue;
        };
        let Ok(profile) = serde_json::from_slice::<Value>(&bytes) else {
            continue;
        };
        let Ok(profile_id) = validate_profile(loader.clone(), instance, &profile) else {
            continue;
        };
        if directory_name == profile_id && profile_id.to_ascii_lowercase().contains(provider) {
            return Ok((profile_id, profile));
        }
    }
    Err(format!(
        "The {} installer completed but did not create a compatible launch profile.",
        loader.display_name()
    ))
}

async fn library_download_specs(
    profile: &mut Value,
    libraries_root: &Path,
    loader: MinecraftLoader,
) -> Result<Vec<DownloadSpec>, String> {
    let libraries = profile
        .get_mut("libraries")
        .and_then(Value::as_array_mut)
        .ok_or_else(|| "Loader profile is missing its libraries.".to_string())?;
    let mut specs = Vec::new();
    for library in libraries {
        if let Some(rules) = library.get("rules").and_then(Value::as_array) {
            if !crate::minecraft::library_is_allowed(Some(rules)) {
                continue;
            }
        }
        let Some(name) = library.get("name").and_then(Value::as_str) else {
            continue;
        };
        let downloads = library.get("downloads").and_then(Value::as_object);
        let artifact = downloads.and_then(|value| value.get("artifact"));
        let path = artifact
            .and_then(|value| value.get("path"))
            .and_then(Value::as_str)
            .map(str::to_string)
            .map(Ok)
            .unwrap_or_else(|| maven_path(name))?;
        let artifact_url = library_artifact_url(
            artifact.and_then(|value| value.get("url")),
            library.get("url"),
        );
        let url = match artifact_url {
            Some(url) if url.ends_with('/') => format!("{url}{path}"),
            Some(url) if url.starts_with("https://") => url.to_string(),
            Some(_) => return Err("Loader profile contained an insecure library URL.".to_string()),
            None => format!("{}{path}", default_maven(&loader)),
        };
        if !trusted_maven_url(&url) {
            return Err(
                "Loader profile contained a library URL outside trusted Maven repositories."
                    .to_string(),
            );
        }
        let metadata = artifact.unwrap_or(library);
        let mut sha1 = metadata
            .get("sha1")
            .and_then(Value::as_str)
            .or_else(|| library.get("sha1").and_then(Value::as_str))
            .or_else(|| {
                metadata
                    .get("checksums")
                    .and_then(Value::as_array)
                    .and_then(|values| values.iter().find_map(Value::as_str))
            })
            .map(str::to_string);
        let download_policy = loader_download_policy(&loader);
        if sha1.is_none() {
            sha1 = Some(fetch_sha1(&url, download_policy).await?);
        }
        let sha1 = sha1.unwrap();
        validate_sha1(&sha1)?;
        let size = metadata
            .get("size")
            .and_then(Value::as_u64)
            .or_else(|| library.get("size").and_then(Value::as_u64))
            .unwrap_or(0);
        let size = if size == 0 {
            head_size(&url, download_policy).await.unwrap_or(0)
        } else {
            size
        };
        let relative_path = safe_relative_library_path(&path)?;
        library["downloads"]["artifact"] = serde_json::json!({
            "path": path,
            "url": url,
            "sha1": sha1,
            "size": size
        });
        specs.push(DownloadSpec {
            url,
            fallback_urls: Vec::new(),
            url_policy: download_policy,
            target: libraries_root.join("libraries").join(relative_path),
            sha1: Some(sha1),
            size,
            phase: format!("{} libraries", loader.display_name()),
        });
    }
    Ok(specs)
}

async fn seed_installer_libraries(
    specs: &[DownloadSpec],
    game_directory: &Path,
    libraries_root: &Path,
) -> Result<(), String> {
    let cache_libraries = libraries_root.join("libraries");
    for spec in specs {
        let relative_path = spec
            .target
            .strip_prefix(&cache_libraries)
            .map_err(|_| "Loader library target escaped the shared cache.".to_string())?;
        let source = game_directory.join("libraries").join(relative_path);
        if !source.is_file() {
            continue;
        }
        if let Some(parent) = spec.target.parent() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(|error| error.to_string())?;
        }
        let temporary_path = spec
            .target
            .with_file_name(format!("loader-library-{}.tmp", uuid::Uuid::new_v4()));
        tokio::fs::copy(&source, &temporary_path)
            .await
            .map_err(|error| format!("Unable to stage installer-generated library: {error}"))?;
        crate::system::atomic_replace(&temporary_path, &spec.target)
            .map_err(|error| format!("Unable to stage installer-generated library: {error}"))?;
    }
    Ok(())
}

async fn seed_shared_libraries(
    specs: &[DownloadSpec],
    game_directory: &Path,
    libraries_root: &Path,
) -> Result<(), String> {
    let game_libraries = game_directory.join("libraries");
    let cached_libraries = libraries_root.join("libraries");
    for spec in specs {
        let relative_path = spec.target.strip_prefix(&game_libraries).map_err(|_| {
            "Forge processor input escaped the instance library directory.".to_string()
        })?;
        let relative_path = safe_relative_library_path(&relative_path.to_string_lossy())?;
        let cached = cached_libraries.join(&relative_path);
        let Some(expected_sha1) = spec.sha1.as_deref() else {
            continue;
        };
        let Ok((actual_sha1, size)) = generated_file_sha1(&cached) else {
            continue;
        };
        if !actual_sha1.eq_ignore_ascii_case(expected_sha1) || (spec.size != 0 && size != spec.size)
        {
            continue;
        }
        let destination = game_libraries.join(&relative_path);
        if let Ok((actual_sha1, size)) = generated_file_sha1(&destination) {
            if actual_sha1.eq_ignore_ascii_case(expected_sha1)
                && (spec.size == 0 || size == spec.size)
            {
                continue;
            }
        }
        if let Some(parent) = destination.parent() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(|error| error.to_string())?;
        }
        let temporary_path =
            destination.with_file_name(format!("shared-processor-{}.tmp", uuid::Uuid::new_v4()));
        tokio::fs::copy(&cached, &temporary_path)
            .await
            .map_err(|error| format!("Unable to reuse cached Forge processor input: {error}"))?;
        let (copied_sha1, copied_size) = generated_file_sha1(&temporary_path)?;
        if !copied_sha1.eq_ignore_ascii_case(expected_sha1)
            || (spec.size != 0 && copied_size != spec.size)
        {
            let _ = tokio::fs::remove_file(&temporary_path).await;
            return Err(format!(
                "Cached Forge processor input {} failed integrity validation.",
                spec.target.display()
            ));
        }
        crate::system::atomic_replace(&temporary_path, &destination)
            .map_err(|error| format!("Unable to reuse cached Forge processor input: {error}"))?;
    }
    Ok(())
}

fn library_artifact_url<'a>(
    artifact_url: Option<&'a Value>,
    library_url: Option<&'a Value>,
) -> Option<&'a str> {
    artifact_url
        .and_then(Value::as_str)
        .filter(|url| !url.trim().is_empty())
        .or_else(|| {
            library_url
                .and_then(Value::as_str)
                .filter(|url| !url.trim().is_empty())
        })
}

fn read_neoforge_installer_metadata(
    installer_path: &Path,
    expected_minecraft_version: &str,
    expected_loader_version: &str,
) -> Result<NeoForgeInstallerMetadata, String> {
    let file = std::fs::File::open(installer_path)
        .map_err(|error| format!("Unable to read verified NeoForge installer: {error}"))?;
    let mut archive = zip::ZipArchive::new(file)
        .map_err(|error| format!("Verified NeoForge installer is invalid: {error}"))?;
    let mut entry = archive
        .by_name("install_profile.json")
        .map_err(|error| format!("NeoForge installer profile is missing: {error}"))?;
    if entry.size() > 4 * 1024 * 1024 {
        return Err("NeoForge installer profile exceeds the accepted size.".to_string());
    }
    let mut bytes = Vec::with_capacity(entry.size() as usize);
    entry
        .read_to_end(&mut bytes)
        .map_err(|error| format!("Unable to read NeoForge installer profile: {error}"))?;
    let profile: Value = serde_json::from_slice(&bytes)
        .map_err(|error| format!("NeoForge installer profile is invalid: {error}"))?;
    if profile.get("minecraft").and_then(Value::as_str) != Some(expected_minecraft_version) {
        return Err(
            "NeoForge installer profile does not match the selected Minecraft version.".to_string(),
        );
    }
    let data = profile
        .get("data")
        .and_then(Value::as_object)
        .ok_or_else(|| "NeoForge installer profile is missing artifact metadata.".to_string())?;
    let libraries = profile
        .get("libraries")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mcp_version = data
        .get("MCP_VERSION")
        .and_then(|value| value.get("client"))
        .and_then(Value::as_str)
        .map(|version| version.trim_matches('\''))
        .ok_or_else(|| {
            "NeoForge installer profile is missing its client mapping version.".to_string()
        })?;
    crate::minecraft::safe_version_identifier(mcp_version).map_err(|_| {
        "NeoForge installer profile contains an invalid client mapping version.".to_string()
    })?;
    if !mcp_version.starts_with(&format!("{expected_minecraft_version}-")) {
        return Err(
            "NeoForge client mapping version does not match the selected Minecraft version."
                .to_string(),
        );
    }

    let mut coordinates = Vec::new();
    for (key, classifier) in [("MC_SRG", "srg"), ("MC_EXTRA", "extra")] {
        let Some(value) = data
            .get(key)
            .and_then(|artifact| artifact.get("client"))
            .and_then(Value::as_str)
        else {
            continue;
        };
        let coordinate = parse_neoforge_coordinate(value)?;
        let parts = coordinate.split(':').collect::<Vec<_>>();
        if parts.as_slice() != ["net.minecraft", "client", mcp_version, classifier] {
            return Err(format!(
                "NeoForge installer declared an invalid {key} client coordinate."
            ));
        }
        maven_path(coordinate)?;
        coordinates.push(coordinate.to_string());
    }

    let patched = data
        .get("PATCHED")
        .and_then(|artifact| artifact.get("client"))
        .and_then(Value::as_str)
        .ok_or_else(|| {
            "NeoForge installer profile does not declare its patched client artifact.".to_string()
        })?;
    let patched = parse_neoforge_coordinate(patched)?;
    let parts = patched.split(':').collect::<Vec<_>>();
    let valid_patched = match parts.as_slice() {
        ["net.neoforged", "minecraft-client-patched", version] => {
            *version == expected_loader_version
        }
        ["net.neoforged", "neoforge", version, "client"] => *version == expected_loader_version,
        _ => false,
    };
    if !valid_patched {
        return Err(
            "NeoForge installer patched-client coordinate does not match the selected loader version."
                .to_string(),
        );
    }
    maven_path(patched)?;
    coordinates.push(patched.to_string());
    Ok(NeoForgeInstallerMetadata {
        runtime_coordinates: coordinates,
        libraries,
    })
}

fn merge_neoforge_installer_libraries(
    profile: &mut Value,
    libraries: Vec<Value>,
) -> Result<(), String> {
    let profile_libraries = profile
        .get_mut("libraries")
        .and_then(Value::as_array_mut)
        .ok_or_else(|| "NeoForge launch profile is missing its library list.".to_string())?;
    for library in libraries {
        let name = library.get("name").and_then(Value::as_str).ok_or_else(|| {
            "NeoForge installer declared a library without a coordinate.".to_string()
        })?;
        if !profile_libraries
            .iter()
            .any(|existing| existing.get("name").and_then(Value::as_str) == Some(name))
        {
            profile_libraries.push(library);
        }
    }
    Ok(())
}

fn parse_neoforge_coordinate(value: &str) -> Result<&str, String> {
    value
        .strip_prefix('[')
        .and_then(|coordinate| coordinate.strip_suffix(']'))
        .ok_or_else(|| "NeoForge installer contains an invalid Maven coordinate.".to_string())
}

async fn stage_neoforge_runtime_libraries(
    coordinates: &[String],
    game_directory: &Path,
    libraries_root: &Path,
) -> Result<Vec<serde_json::Value>, String> {
    let mut runtime_libraries = Vec::with_capacity(coordinates.len());
    for coordinate in coordinates {
        let relative_path = safe_relative_library_path(&maven_path(coordinate)?)?;
        let source = game_directory.join("libraries").join(&relative_path);
        let destination = libraries_root.join("libraries").join(&relative_path);
        let requires_class = !coordinate.ends_with(":extra");
        validate_generated_jar(&source, requires_class)?;
        let (sha1, size) = generated_file_sha1(&source)?;
        validate_installer_cache_output(&source, &sha1)?;
        if let Some(parent) = destination.parent() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(|error| error.to_string())?;
        }
        let temporary_path =
            destination.with_file_name(format!("neoforge-runtime-{}.tmp", uuid::Uuid::new_v4()));
        tokio::fs::copy(&source, &temporary_path)
            .await
            .map_err(|error| {
                format!("Unable to stage NeoForge runtime artifact {coordinate}: {error}")
            })?;
        let (copied_sha1, copied_size) = generated_file_sha1(&temporary_path)?;
        if copied_size != size || !copied_sha1.eq_ignore_ascii_case(&sha1) {
            let _ = tokio::fs::remove_file(&temporary_path).await;
            return Err(format!(
                "Staged NeoForge runtime artifact {coordinate} failed copy integrity validation."
            ));
        }
        crate::system::atomic_replace(&temporary_path, &destination).map_err(|error| {
            format!("Unable to install NeoForge runtime artifact {coordinate}: {error}")
        })?;
        runtime_libraries.push(serde_json::json!({
            "path": relative_path.to_string_lossy(),
            "sha1": sha1,
            "size": size
        }));
    }
    Ok(runtime_libraries)
}

fn validate_generated_jar(path: &Path, requires_class: bool) -> Result<(), String> {
    let file = std::fs::File::open(path).map_err(|error| {
        format!("Installer did not generate its declared client artifact: {error}")
    })?;
    let mut archive = zip::ZipArchive::new(file)
        .map_err(|error| format!("Client artifact is not a valid archive: {error}"))?;
    if archive.is_empty() {
        return Err("Client artifact archive is empty.".to_string());
    }
    let mut found_class = false;
    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .map_err(|error| format!("Client artifact archive is corrupt: {error}"))?;
        if entry.name().ends_with(".class") {
            found_class = true;
        }
        io::copy(&mut entry, &mut io::sink())
            .map_err(|error| format!("Client artifact archive is corrupt: {error}"))?;
    }
    if requires_class && !found_class {
        return Err("Client artifact archive contains no classes.".to_string());
    }
    Ok(())
}

fn generated_file_sha1(path: &Path) -> Result<(String, u64), String> {
    let mut file = std::fs::File::open(path).map_err(|error| error.to_string())?;
    let mut hasher = Sha1::new();
    let mut size = 0u64;
    let mut buffer = [0; 64 * 1024];
    loop {
        let read = file.read(&mut buffer).map_err(|error| error.to_string())?;
        if read == 0 {
            break;
        }
        size = size.saturating_add(read as u64);
        hasher.update(&buffer[..read]);
    }
    Ok((format!("{:x}", hasher.finalize()), size))
}

fn validate_installer_cache_output(jar_path: &Path, actual_sha1: &str) -> Result<(), String> {
    let Some(file_name) = jar_path.file_name().and_then(|name| name.to_str()) else {
        return Err("NeoForge installer generated an invalid artifact filename.".to_string());
    };
    let cache_path = jar_path.with_file_name(format!("{file_name}.cache"));
    if !cache_path.is_file() {
        return Ok(());
    }
    let contents = std::fs::read_to_string(&cache_path)
        .map_err(|error| format!("Unable to read NeoForge installer checksum sidecar: {error}"))?;
    let expected_sha1 = contents
        .lines()
        .find_map(|line| line.strip_prefix("Output:"))
        .map(str::trim);
    let Some(expected_sha1) = expected_sha1 else {
        return Ok(());
    };
    validate_sha1(expected_sha1)?;
    if !expected_sha1.eq_ignore_ascii_case(actual_sha1) {
        return Err(format!(
            "Installer-generated artifact {} failed its output SHA-1 sidecar.",
            file_name
        ));
    }
    Ok(())
}

fn validate_forge_installer_cache_output(
    jar_path: &Path,
    actual_sha1: &str,
    artifact: &ForgeClientArtifact,
) -> Result<(), String> {
    let Some(file_name) = jar_path.file_name().and_then(|name| name.to_str()) else {
        return Err("Forge installer generated an invalid artifact filename.".to_string());
    };
    let cache_path = jar_path.with_file_name(format!("{file_name}.cache"));
    if !cache_path.is_file() {
        return Ok(());
    }
    let contents = std::fs::read_to_string(&cache_path)
        .map_err(|error| format!("Unable to read Forge processor checksum sidecar: {error}"))?;
    let raw_output = contents
        .lines()
        .find_map(|line| line.strip_prefix("Output:"))
        .map(str::trim);
    let Some(raw_output) = raw_output else {
        return Ok(());
    };
    let normalized_output = match parse_forge_sha1(raw_output) {
        Ok(hash) => hash,
        Err(error) => {
            let expected = artifact.sha1.as_deref();
            let output = raw_output.trim();
            let is_forge_leading_zero_omission = expected.is_some_and(|expected| {
                expected.len() == 40
                    && expected.starts_with('0')
                    && expected[1..].eq_ignore_ascii_case(output)
                    && actual_sha1.eq_ignore_ascii_case(expected)
                    && output.len() == 39
                    && output.bytes().all(|byte| byte.is_ascii_hexdigit())
            });
            if is_forge_leading_zero_omission {
                expected.unwrap().to_ascii_lowercase()
            } else {
                return Err(format!(
                    "Processor sidecar {} declares malformed Output checksum {raw_output:?} ({error}).",
                    cache_path.display()
                ));
            }
        }
    };
    if !normalized_output.eq_ignore_ascii_case(actual_sha1) {
        return Err(format!(
            "Processor sidecar {} Output checksum mismatch: sidecar {}, actual {}.",
            cache_path.display(),
            normalized_output,
            actual_sha1
        ));
    }
    if artifact
        .sha1
        .as_deref()
        .is_some_and(|expected| !normalized_output.eq_ignore_ascii_case(expected))
    {
        return Err(format!(
            "Processor sidecar {} disagrees with {} checksum {}: sidecar {}, actual {}.",
            cache_path.display(),
            artifact.sha1_source,
            artifact.sha1.as_deref().unwrap_or_default(),
            normalized_output,
            actual_sha1
        ));
    }
    Ok(())
}

fn maven_path(coordinate: &str) -> Result<String, String> {
    let (coordinate, extension) = coordinate
        .split_once('@')
        .map(|(coordinate, extension)| (coordinate, extension))
        .unwrap_or((coordinate, "jar"));
    let parts = coordinate.split(':').collect::<Vec<_>>();
    if !(3..=4).contains(&parts.len())
        || parts.iter().any(|part| {
            part.is_empty()
                || part == &".."
                || !part.chars().all(|character| {
                    character.is_ascii_alphanumeric() || ".-_+".contains(character)
                })
        })
        || !extension
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || ".-_+".contains(character))
    {
        return Err("Loader profile contained an invalid Maven coordinate.".to_string());
    }
    let group = parts[0].replace('.', "/");
    let artifact = parts[1];
    let version = parts[2];
    let classifier = parts
        .get(3)
        .map(|part| format!("-{part}"))
        .unwrap_or_default();
    Ok(format!(
        "{group}/{artifact}/{version}/{artifact}-{version}{classifier}.{extension}"
    ))
}

fn safe_relative_library_path(value: &str) -> Result<PathBuf, String> {
    let path = Path::new(value);
    if value.is_empty()
        || path
            .components()
            .any(|component| !matches!(component, Component::Normal(_)))
    {
        return Err("Loader profile contained an unsafe library path.".to_string());
    }
    Ok(path.to_path_buf())
}

fn loader_download_policy(loader: &MinecraftLoader) -> crate::downloads::DownloadUrlPolicy {
    match loader {
        MinecraftLoader::Vanilla => crate::downloads::DownloadUrlPolicy::Minecraft,
        MinecraftLoader::Fabric => crate::downloads::DownloadUrlPolicy::Fabric,
        MinecraftLoader::Forge => crate::downloads::DownloadUrlPolicy::Forge,
        MinecraftLoader::NeoForge => crate::downloads::DownloadUrlPolicy::NeoForge,
        MinecraftLoader::Quilt => crate::downloads::DownloadUrlPolicy::Quilt,
    }
}

fn default_maven(loader: &MinecraftLoader) -> &'static str {
    match loader {
        MinecraftLoader::Fabric => "https://maven.fabricmc.net/",
        MinecraftLoader::Quilt => "https://maven.quiltmc.org/repository/release/",
        MinecraftLoader::Forge => "https://maven.minecraftforge.net/",
        MinecraftLoader::NeoForge => "https://maven.neoforged.net/releases/",
        MinecraftLoader::Vanilla => "https://libraries.minecraft.net/",
    }
}

fn trusted_maven_url(url: &str) -> bool {
    [
        "https://maven.fabricmc.net/",
        "https://maven.quiltmc.org/",
        "https://maven.minecraftforge.net/",
        "https://maven.neoforged.net/",
        "https://libraries.minecraft.net/",
        "https://repo.maven.apache.org/",
        "https://repo1.maven.org/",
    ]
    .iter()
    .any(|prefix| url.starts_with(prefix))
}

async fn fetch_sha1(
    url: &str,
    policy: crate::downloads::DownloadUrlPolicy,
) -> Result<String, String> {
    let response = crate::downloads::get_download_response(&format!("{url}.sha1"), policy)
        .await?
        .error_for_status()
        .map_err(|_| "Library checksum request failed.".to_string())?;
    if response.content_length().is_some_and(|size| size > 4096) {
        return Err("Library checksum response is too large.".to_string());
    }
    let bytes = response
        .bytes()
        .await
        .map_err(|_| "Unable to read library checksum.".to_string())?;
    if bytes.len() > 4096 {
        return Err("Library checksum response is too large.".to_string());
    }
    let text = String::from_utf8_lossy(&bytes);
    let hash = text
        .split_whitespace()
        .next()
        .unwrap_or_default()
        .to_string();
    validate_sha1(&hash)?;
    Ok(hash)
}

async fn head_size(url: &str, policy: crate::downloads::DownloadUrlPolicy) -> Result<u64, String> {
    crate::downloads::head_download_response(url, policy)
        .await?
        .error_for_status()
        .map_err(|_| "Library size request failed.".to_string())?
        .content_length()
        .ok_or_else(|| "Library metadata did not provide a file size.".to_string())
}

#[cfg(test)]
mod tests {
    use super::{
        append_unique_download_specs, asm_max_class_file_major, ensure_installer_launcher_profile,
        forge_installer_urls, forge_runtime_library_records, generated_file_sha1,
        library_artifact_url, library_download_specs, maven_path,
        merge_neoforge_installer_libraries, parse_forge_sha1, read_forge_installer_metadata,
        read_neoforge_installer_metadata, safe_relative_library_path, seed_installer_libraries,
        seed_shared_libraries, select_compatible_java, stage_forge_client_artifacts,
        stage_neoforge_runtime_libraries, trusted_maven_url, validate_forge_installer_cache_output,
        validate_installer_cache_output, validate_loader_class_compatibility, validate_profile,
        verify_forge_client_artifacts, verify_forge_runtime_libraries, ForgeClientArtifact,
        ForgeRuntimeLibrary, LoaderProvider, VanillaProvider,
    };
    use crate::downloads::DownloadSpec;
    use crate::instances::{Instance, MinecraftLoader};
    use crate::java::JavaRuntime;
    use serde_json::{json, Value};
    use sha1::{Digest, Sha1};
    use std::io::Write;
    use std::path::Path;

    fn write_installer_profile(path: &Path, profile: &Value) {
        write_installer_profile_with_version(path, profile, None);
    }

    fn write_installer_profile_with_version(
        path: &Path,
        profile: &Value,
        version_profile: Option<&Value>,
    ) {
        let file = std::fs::File::create(path).unwrap();
        let mut archive = zip::ZipWriter::new(file);
        archive
            .start_file(
                "install_profile.json",
                zip::write::SimpleFileOptions::default(),
            )
            .unwrap();
        archive
            .write_all(&serde_json::to_vec(profile).unwrap())
            .unwrap();
        if let Some(version_profile) = version_profile {
            archive
                .start_file("version.json", zip::write::SimpleFileOptions::default())
                .unwrap();
            archive
                .write_all(&serde_json::to_vec(version_profile).unwrap())
                .unwrap();
        }
        archive.finish().unwrap();
    }

    fn make_test_jar(path: &Path) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let file = std::fs::File::create(path).unwrap();
        let mut archive = zip::ZipWriter::new(file);
        archive
            .start_file(
                "example/Client.class",
                zip::write::SimpleFileOptions::default(),
            )
            .unwrap();
        archive
            .write_all(&[0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 61])
            .unwrap();
        archive.finish().unwrap();
    }

    fn make_test_jar_with_leading_zero_sha1(path: &Path) -> String {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        for attempt in 0u32..1024 {
            let file = std::fs::File::create(path).unwrap();
            let mut archive = zip::ZipWriter::new(file);
            let options = zip::write::SimpleFileOptions::default();
            archive.start_file("example/Client.class", options).unwrap();
            archive
                .write_all(&[0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 61])
                .unwrap();
            archive.start_file("fixture.bin", options).unwrap();
            archive.write_all(&attempt.to_le_bytes()).unwrap();
            archive.finish().unwrap();
            let hash = generated_file_sha1(path).unwrap().0;
            if hash.starts_with('0') {
                return hash;
            }
        }
        panic!("failed to make a test JAR with a leading-zero SHA-1");
    }

    fn forge_installer_profile(mappings_sha1: &str) -> Value {
        json!({
            "minecraft": "1.20.1",
            "version": "1.20.1-forge-47.4.28",
            "data": {
                "MAPPINGS": {"client": "[de.oceanlabs.mcp:mcp_config:1.20.1-20230612.114412:mappings@txt]"},
                "MC_SLIM": {"client": "[net.minecraft:client:1.20.1-20230612.114412:slim]"},
                "MC_SLIM_SHA": {"client": "'0000000000000000000000000000000000000000'"},
                "MC_SRG": {"client": "[net.minecraft:client:1.20.1-20230612.114412:srg]"},
                "MC_EXTRA": {"client": "[net.minecraft:client:1.20.1-20230612.114412:extra]"},
                "MC_EXTRA_SHA": {"client": "'0000000000000000000000000000000000000000'"},
                "PATCHED": {"client": "[net.minecraftforge:forge:1.20.1-47.4.28:client]"},
                "PATCHED_SHA": {"client": "'0000000000000000000000000000000000000000'"},
                "MCP_VERSION": {"client": "'20230612.114412'"}
            },
            "processors": [
                {
                    "jar": "org.example:processor:1",
                    "args": [
                        "--task", "MCP_DATA",
                        "--input", "[de.oceanlabs.mcp:mcp_config:1.20.1-20230612.114412@zip]",
                        "--output", "{MAPPINGS}"
                    ]
                },
                {
                    "sides": ["client"],
                    "jar": "org.example:processor:1",
                    "classpath": ["org.example:processor-dependency:1"],
                    "args": ["--input", "{MINECRAFT_JAR}", "--slim", "{MC_SLIM}", "--extra", "{MC_EXTRA}"],
                    "outputs": {"{MC_SLIM}": "{MC_SLIM_SHA}", "{MC_EXTRA}": "{MC_EXTRA_SHA}"}
                },
                {
                    "sides": ["client"],
                    "jar": "org.example:processor:1",
                    "args": ["--input", "{MC_SLIM}", "--out-jar", "{MC_SRG}"]
                },
                {
                    "sides": ["client"],
                    "jar": "org.example:processor:1",
                    "args": ["--input", "{MC_SRG}", "--output", "{PATCHED}"]
                },
                {
                    "sides": ["server"],
                    "jar": "org.example:server-processor:1"
                }
            ],
            "libraries": [
                {"name": "org.example:processor:1", "downloads": {"artifact": {
                    "path": "org/example/processor/1/processor-1.jar",
                    "url": "https://maven.minecraftforge.net/org/example/processor/1/processor-1.jar",
                    "sha1": mappings_sha1,
                    "size": 10
                }}},
                {"name": "org.example:processor-dependency:1", "downloads": {"artifact": {
                    "path": "org/example/processor-dependency/1/processor-dependency-1.jar",
                    "url": "https://maven.minecraftforge.net/org/example/processor-dependency/1/processor-dependency-1.jar",
                    "sha1": mappings_sha1,
                    "size": 10
                }}},
                {"name": "de.oceanlabs.mcp:mcp_config:1.20.1-20230612.114412@zip", "downloads": {"artifact": {
                    "path": "de/oceanlabs/mcp/mcp_config/1.20.1-20230612.114412/mcp_config-1.20.1-20230612.114412.zip",
                    "url": "https://maven.minecraftforge.net/de/oceanlabs/mcp/mcp_config/1.20.1-20230612.114412/mcp_config-1.20.1-20230612.114412.zip",
                    "sha1": mappings_sha1,
                    "size": 10
                }}},
                {"name": "net.minecraftforge:fmlcore:1.20.1-47.4.28", "downloads": {"artifact": {
                    "path": "net/minecraftforge/fmlcore/1.20.1-47.4.28/fmlcore-1.20.1-47.4.28.jar",
                    "url": "https://maven.minecraftforge.net/net/minecraftforge/fmlcore/1.20.1-47.4.28/fmlcore-1.20.1-47.4.28.jar",
                    "sha1": "99808794b6f9f27ca527ad9db1203409fb8552f8",
                    "size": 118908
                }}},
                {"name": "org.example:server-processor:1"}
            ]
        })
    }

    #[test]
    fn loader_installer_selects_the_exact_required_java_runtime() {
        let runtimes = [17, 21, 25].map(|major| JavaRuntime {
            path: format!("C:/Fable/java-{major}/bin/java.exe"),
            major_version: major,
            runtime_version: format!("{major}.0.1"),
            architecture: "x86_64".to_string(),
            vendor: "Eclipse Adoptium".to_string(),
            provider: "Eclipse Temurin".to_string(),
            managed: true,
        });
        for major in [17, 21, 25] {
            let runtime = select_compatible_java(&runtimes, None, Some(major)).unwrap();
            assert_eq!(runtime.major_version, major);
            assert!(runtime.path.contains(&format!("java-{major}")));
        }
        let fallback =
            select_compatible_java(&runtimes, Some("C:/system/java.exe"), Some(17)).unwrap();
        assert_eq!(fallback.path, "C:/Fable/java-17/bin/java.exe");
    }

    #[test]
    fn resolves_maven_coordinates_without_accepting_path_traversal() {
        assert_eq!(
            maven_path("org.example:library:1.2.3").unwrap(),
            "org/example/library/1.2.3/library-1.2.3.jar"
        );
        assert_eq!(
            maven_path("org.example:library:1.2.3:natives-windows@zip").unwrap(),
            "org/example/library/1.2.3/library-1.2.3-natives-windows.zip"
        );
        assert_eq!(
            maven_path("net.fabricmc:sponge-mixin:0.17.4+mixin.0.8.7").unwrap(),
            "net/fabricmc/sponge-mixin/0.17.4+mixin.0.8.7/sponge-mixin-0.17.4+mixin.0.8.7.jar"
        );
        assert!(maven_path("org.example:library:../escape").is_err());
        assert!(safe_relative_library_path("../escape.jar").is_err());
    }

    #[test]
    fn permits_only_known_secure_loader_maven_repositories() {
        assert!(trusted_maven_url(
            "https://maven.fabricmc.net/path/file.jar"
        ));
        assert!(!trusted_maven_url(
            "http://maven.fabricmc.net/path/file.jar"
        ));
        assert!(!trusted_maven_url("https://attacker.example/path/file.jar"));
    }

    #[test]
    fn falls_back_from_empty_forge_artifact_url_to_its_repository() {
        let artifact_url = json!("");
        let library_url = json!("https://maven.minecraftforge.net/");
        assert_eq!(
            library_artifact_url(Some(&artifact_url), Some(&library_url)),
            Some("https://maven.minecraftforge.net/")
        );
    }

    #[test]
    fn stages_installer_generated_libraries_in_the_shared_cache() {
        let root =
            std::env::temp_dir().join(format!("fable-forge-libraries-{}", uuid::Uuid::new_v4()));
        let game_directory = root.join("instance");
        let libraries_root = root.join("runtime");
        let relative = Path::new("net/minecraftforge/forge/26.2-65.1.0/client.jar");
        let source = game_directory.join("libraries").join(relative);
        std::fs::create_dir_all(source.parent().unwrap()).unwrap();
        std::fs::write(&source, b"installer-built-client-library").unwrap();
        let sha1 = format!("{:x}", Sha1::digest(b"installer-built-client-library"));
        let specs = vec![DownloadSpec {
            url: "https://maven.minecraftforge.net/missing-client.jar".to_string(),
            fallback_urls: Vec::new(),
            url_policy: crate::downloads::DownloadUrlPolicy::Forge,
            target: libraries_root.join("libraries").join(relative),
            sha1: Some(sha1),
            size: b"installer-built-client-library".len() as u64,
            phase: "Forge libraries".to_string(),
        }];
        tauri::async_runtime::block_on(seed_installer_libraries(
            &specs,
            &game_directory,
            &libraries_root,
        ))
        .unwrap();
        assert_eq!(
            std::fs::read(&specs[0].target).unwrap(),
            b"installer-built-client-library"
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn reuses_only_verified_shared_processor_inputs() {
        let root = std::env::temp_dir().join(format!(
            "fable-forge-processor-cache-{}",
            uuid::Uuid::new_v4()
        ));
        let game_directory = root.join("instance");
        let libraries_root = root.join("runtime");
        let valid_relative =
            Path::new("net/minecraftforge/installertools/1.4.1/installertools-1.4.1.jar");
        let invalid_relative = Path::new("org/example/processor/1/processor-1.jar");
        let valid_bytes = b"verified processor input";
        let valid_cached = libraries_root.join("libraries").join(valid_relative);
        std::fs::create_dir_all(valid_cached.parent().unwrap()).unwrap();
        std::fs::write(&valid_cached, valid_bytes).unwrap();
        let invalid_cached = libraries_root.join("libraries").join(invalid_relative);
        std::fs::create_dir_all(invalid_cached.parent().unwrap()).unwrap();
        std::fs::write(&invalid_cached, b"bad cached input").unwrap();
        let specs = vec![
            DownloadSpec {
                url: "https://maven.minecraftforge.net/installertools.jar".to_string(),
                fallback_urls: Vec::new(),
                url_policy: crate::downloads::DownloadUrlPolicy::Forge,
                target: game_directory.join("libraries").join(valid_relative),
                sha1: Some(format!("{:x}", Sha1::digest(valid_bytes))),
                size: valid_bytes.len() as u64,
                phase: "Forge processor inputs".to_string(),
            },
            DownloadSpec {
                url: "https://maven.minecraftforge.net/processor.jar".to_string(),
                fallback_urls: Vec::new(),
                url_policy: crate::downloads::DownloadUrlPolicy::Forge,
                target: game_directory.join("libraries").join(invalid_relative),
                sha1: Some("0000000000000000000000000000000000000000".to_string()),
                size: 0,
                phase: "Forge processor inputs".to_string(),
            },
        ];

        tauri::async_runtime::block_on(seed_shared_libraries(
            &specs,
            &game_directory,
            &libraries_root,
        ))
        .unwrap();
        assert_eq!(
            std::fs::read(&specs[0].target).unwrap(),
            valid_bytes,
            "verified shared processor inputs should be reused"
        );
        assert!(
            !specs[1].target.exists(),
            "invalid cached input must not be reused"
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn forge_installer_metadata_resolves_processor_inputs_and_client_artifact_paths() {
        let root =
            std::env::temp_dir().join(format!("fable-forge-profile-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let installer_path = root.join("forge-installer.jar");
        write_installer_profile(
            &installer_path,
            &forge_installer_profile("0000000000000000000000000000000000000000"),
        );
        let metadata =
            read_forge_installer_metadata(&installer_path, "1.20.1", "1.20.1-47.4.28").unwrap();
        let names = metadata
            .processor_libraries
            .iter()
            .filter_map(|library| library.get("name").and_then(Value::as_str))
            .collect::<std::collections::HashSet<_>>();
        assert_eq!(names.len(), 3);
        assert!(names.contains("org.example:processor:1"));
        assert!(names.contains("org.example:processor-dependency:1"));
        assert!(names.contains("de.oceanlabs.mcp:mcp_config:1.20.1-20230612.114412@zip"));
        assert_eq!(metadata.runtime_libraries.len(), 1);
        assert_eq!(
            metadata.runtime_libraries[0].coordinate,
            "net.minecraftforge:fmlcore:1.20.1-47.4.28"
        );
        assert_eq!(
            metadata.runtime_libraries[0].path,
            "net/minecraftforge/fmlcore/1.20.1-47.4.28/fmlcore-1.20.1-47.4.28.jar"
        );
        let paths = metadata
            .client_artifacts
            .iter()
            .map(|artifact| artifact.path.as_str())
            .collect::<std::collections::HashSet<_>>();
        assert!(paths.contains(
            "net/minecraft/client/1.20.1-20230612.114412/client-1.20.1-20230612.114412-srg.jar"
        ));
        assert!(paths.contains(
            "net/minecraft/client/1.20.1-20230612.114412/client-1.20.1-20230612.114412-slim.jar"
        ));
        assert!(paths.contains(
            "net/minecraft/client/1.20.1-20230612.114412/client-1.20.1-20230612.114412-extra.jar"
        ));
        assert!(paths
            .contains("net/minecraftforge/forge/1.20.1-47.4.28/forge-1.20.1-47.4.28-client.jar"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn forge_v2_empty_processor_profile_uses_its_separate_legacy_version_json() {
        let root =
            std::env::temp_dir().join(format!("fable-forge-v2-legacy-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let installer_path = root.join("forge-installer.jar");
        let profile = json!({
            "minecraft": "1.12.2",
            "version": "1.12.2-forge-14.23.5.2864",
            "libraries": [
                {"name": "net.minecraftforge:forge:1.12.2-14.23.5.2864"},
                {"name": "net.minecraft:launchwrapper:1.12"}
            ],
            "data": {},
            "processors": []
        });
        let version_profile = json!({
            "id": "1.12.2-forge-14.23.5.2864",
            "inheritsFrom": "1.12.2",
            "mainClass": "net.minecraft.launchwrapper.Launch",
            "minecraftArguments": "--version ${version_name} --tweakClass net.minecraftforge.fml.common.launcher.FMLTweaker",
            "libraries": [
                {"name": "net.minecraftforge:forge:1.12.2-14.23.5.2864"},
                {"name": "net.minecraft:launchwrapper:1.12"}
            ]
        });
        write_installer_profile_with_version(&installer_path, &profile, Some(&version_profile));

        let metadata =
            read_forge_installer_metadata(&installer_path, "1.12.2", "1.12.2-14.23.5.2864")
                .unwrap();
        assert!(metadata.processor_libraries.is_empty());
        assert!(metadata.client_artifacts.is_empty());
        let launch_profile = metadata.launch_profile.unwrap();
        assert_eq!(launch_profile["inheritsFrom"], "1.12.2");
        assert_eq!(
            launch_profile["mainClass"],
            "net.minecraft.launchwrapper.Launch"
        );
        assert!(launch_profile["minecraftArguments"]
            .as_str()
            .unwrap()
            .contains("FMLTweaker"));
        assert!(metadata
            .runtime_libraries
            .iter()
            .any(|library| library.coordinate == "net.minecraftforge:forge:1.12.2-14.23.5.2864"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn forge_v1_profile_uses_embedded_version_info_and_requires_universal_library() {
        let root =
            std::env::temp_dir().join(format!("fable-forge-v1-legacy-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let installer_path = root.join("forge-installer.jar");
        let forge_library = json!({
            "name": "net.minecraftforge:forge:1.7.10-10.13.4.1614-1.7.10",
            "url": "https://maven.minecraftforge.net/"
        });
        let profile = json!({
            "install": {
                "target": "1.7.10-Forge10.13.4.1614-1.7.10",
                "version": "Forge 10.13.4.1614-1.7.10",
                "minecraft": "1.7.10"
            },
            "versionInfo": {
                "id": "1.7.10-Forge10.13.4.1614-1.7.10",
                "jar": "1.7.10",
                "mainClass": "net.minecraft.launchwrapper.Launch",
                "minecraftArguments": "--tweakClass cpw.mods.fml.common.launcher.FMLTweaker",
                "libraries": [forge_library.clone()]
            }
        });
        write_installer_profile(&installer_path, &profile);

        let metadata =
            read_forge_installer_metadata(&installer_path, "1.7.10", "1.7.10-10.13.4.1614")
                .unwrap();
        let launch_profile = metadata.launch_profile.unwrap();
        assert_eq!(launch_profile["id"], "1.7.10-forge-10.13.4.1614");
        assert_eq!(launch_profile["inheritsFrom"], "1.7.10");
        assert_eq!(
            launch_profile["mainClass"],
            "net.minecraft.launchwrapper.Launch"
        );
        assert!(launch_profile["minecraftArguments"]
            .as_str()
            .unwrap()
            .contains("FMLTweaker"));
        assert!(metadata.client_artifacts.is_empty());
        assert_eq!(
            metadata.runtime_libraries[0].coordinate,
            forge_library["name"]
        );

        let missing_library_path = root.join("missing-universal.jar");
        let mut missing_library = profile;
        missing_library["versionInfo"]["libraries"] = json!([]);
        write_installer_profile(&missing_library_path, &missing_library);
        let error =
            read_forge_installer_metadata(&missing_library_path, "1.7.10", "1.7.10-10.13.4.1614")
                .unwrap_err();
        assert!(error.contains("matching Forge universal library"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn forge_processor_output_references_and_quoted_sha_literals_are_resolved() {
        let root = std::env::temp_dir().join(format!(
            "fable-forge-output-metadata-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let installer_path = root.join("forge-installer.jar");
        let mut profile = forge_installer_profile("0000000000000000000000000000000000000000");
        profile["data"]["MC_SLIM"]["client"] = json!("{SLIM_COORDINATE}");
        profile["data"]["SLIM_COORDINATE"]["client"] =
            json!("[net.minecraft:client:1.20.1-20230612.114412:slim]");
        profile["processors"][1]["outputs"]["[org.example:literal-output:1.0]"] =
            json!("'0123456789abcdef0123456789abcdef01234567'");
        write_installer_profile(&installer_path, &profile);

        let metadata =
            read_forge_installer_metadata(&installer_path, "1.20.1", "1.20.1-47.4.28").unwrap();
        let slim = metadata
            .client_artifacts
            .iter()
            .find(|artifact| {
                artifact.coordinate == "net.minecraft:client:1.20.1-20230612.114412:slim"
            })
            .unwrap();
        assert_eq!(
            slim.sha1.as_deref(),
            Some("0000000000000000000000000000000000000000")
        );
        assert!(slim.sha1_source.contains("data.MC_SLIM_SHA.client"));
        let literal = metadata
            .client_artifacts
            .iter()
            .find(|artifact| artifact.coordinate == "org.example:literal-output:1.0")
            .unwrap();
        assert_eq!(
            literal.sha1.as_deref(),
            Some("0123456789abcdef0123456789abcdef01234567")
        );
        assert!(parse_forge_sha1("'0123456789abcdef0123456789abcdef01234567'").is_ok());
        assert!(parse_forge_sha1("0123456789abcdef0123456789abcdef0123456").is_err());
        assert!(parse_forge_sha1("0123456789abcdef0123456789abcdef0123456g").is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn forge_1192_installer_fixture_resolves_the_official_slim_client_output() {
        let root =
            std::env::temp_dir().join(format!("fable-forge-1192-profile-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let installer_path = root.join("forge-1.19.2-43.2.0-installer.jar");
        let profile = json!({
            "minecraft": "1.19.2",
            "version": "1.19.2-forge-43.2.0",
            "libraries": [{"name": "net.minecraftforge:jarsplitter:1.1.4"}],
            "data": {
                "MC_SLIM": {"client": "[net.minecraft:client:1.19.2-20220805.130853:slim]"},
                "MC_SLIM_SHA": {"client": "'0dd501541eb617a551187ad7d6130623989584dd'"}
            },
            "processors": [{
                "sides": ["client"],
                "jar": "net.minecraftforge:jarsplitter:1.1.4",
                "args": ["--slim", "{MC_SLIM}"],
                "outputs": {"{MC_SLIM}": "{MC_SLIM_SHA}"}
            }]
        });
        write_installer_profile(&installer_path, &profile);

        let metadata =
            read_forge_installer_metadata(&installer_path, "1.19.2", "1.19.2-43.2.0").unwrap();
        assert_eq!(metadata.client_artifacts.len(), 1);
        let artifact = &metadata.client_artifacts[0];
        assert_eq!(
            artifact.coordinate,
            "net.minecraft:client:1.19.2-20220805.130853:slim"
        );
        assert_eq!(
            artifact.path,
            "net/minecraft/client/1.19.2-20220805.130853/client-1.19.2-20220805.130853-slim.jar"
        );
        assert_eq!(
            artifact.sha1.as_deref(),
            Some("0dd501541eb617a551187ad7d6130623989584dd")
        );
        assert_eq!(artifact.processor, "net.minecraftforge:jarsplitter:1.1.4");
        assert!(artifact.sha1_source.contains("data.MC_SLIM_SHA.client"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn forge_1192_slim_sidecar_leading_zero_is_accepted_only_when_profile_and_file_match() {
        let root =
            std::env::temp_dir().join(format!("fable-forge-1192-sidecar-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let source = root.join("client-slim.jar");
        let expected = "0dd501541eb617a551187ad7d6130623989584dd";
        let sidecar = source.with_file_name("client-slim.jar.cache");
        std::fs::write(&source, b"fixture placeholder").unwrap();
        std::fs::write(
            &sidecar,
            format!("Input: fixture\nOutput: {}\n", &expected[1..]),
        )
        .unwrap();
        let artifact = ForgeClientArtifact {
            coordinate: "net.minecraft:client:1.19.2-20220805.130853:slim".to_string(),
            path:
                "net/minecraft/client/1.19.2-20220805.130853/client-1.19.2-20220805.130853-slim.jar"
                    .to_string(),
            sha1: Some(expected.to_string()),
            sha1_source: "data.MC_SLIM_SHA.client".to_string(),
            processor: "net.minecraftforge:jarsplitter:1.1.4".to_string(),
        };
        assert!(validate_forge_installer_cache_output(&source, expected, &artifact).is_ok());

        std::fs::write(&sidecar, format!("Output: {}\n", "f".repeat(40))).unwrap();
        let error =
            validate_forge_installer_cache_output(&source, expected, &artifact).unwrap_err();
        assert!(error.contains("Output checksum mismatch"));

        std::fs::write(&sidecar, "Output: abc\n").unwrap();
        let error =
            validate_forge_installer_cache_output(&source, expected, &artifact).unwrap_err();
        assert!(error.contains("malformed Output checksum"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn stages_1192_slim_output_when_forge_sidecar_omits_only_the_profile_leading_zero() {
        let root =
            std::env::temp_dir().join(format!("fable-forge-1192-stage-{}", uuid::Uuid::new_v4()));
        let game_directory = root.join("instance");
        let libraries_root = root.join("runtime");
        let relative =
            "net/minecraft/client/1.19.2-20220805.130853/client-1.19.2-20220805.130853-slim.jar";
        let source = game_directory.join("libraries").join(relative);
        let expected = make_test_jar_with_leading_zero_sha1(&source);
        let sidecar = source.with_file_name(format!(
            "{}.cache",
            source.file_name().unwrap().to_string_lossy()
        ));
        std::fs::write(&sidecar, format!("Output: {}\n", &expected[1..])).unwrap();
        let artifact = ForgeClientArtifact {
            coordinate: "net.minecraft:client:1.19.2-20220805.130853:slim".to_string(),
            path: relative.to_string(),
            sha1: Some(expected.clone()),
            sha1_source: "data.MC_SLIM_SHA.client".to_string(),
            processor: "net.minecraftforge:jarsplitter:1.1.4".to_string(),
        };

        let runtime = tauri::async_runtime::block_on(stage_forge_client_artifacts(
            &[artifact.clone()],
            &game_directory,
            &libraries_root,
        ))
        .unwrap();
        assert_eq!(runtime.len(), 1);
        assert_eq!(runtime[0]["sha1"], expected);

        std::fs::remove_file(libraries_root.join("libraries").join(relative)).unwrap();
        std::fs::write(&sidecar, format!("Output: {}\n", "f".repeat(40))).unwrap();
        let error = tauri::async_runtime::block_on(stage_forge_client_artifacts(
            &[artifact],
            &game_directory,
            &libraries_root,
        ))
        .unwrap_err();
        assert!(error.contains("Output checksum mismatch"));
        assert!(error.contains("net.minecraftforge:jarsplitter:1.1.4"));
        assert!(error.contains("data.MC_SLIM_SHA.client"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn stages_and_verifies_fmlcore_from_official_installer_runtime_metadata() {
        let root =
            std::env::temp_dir().join(format!("fable-forge-fmlcore-{}", uuid::Uuid::new_v4()));
        let game_directory = root.join("instance");
        let shared_root = root.join("runtime");
        let relative_path = "net/minecraftforge/fmlcore/1.20.1-47.4.28/fmlcore-1.20.1-47.4.28.jar";
        let source = game_directory.join("libraries").join(relative_path);
        make_test_jar(&source);
        let bytes = std::fs::read(&source).unwrap();
        let sha1 = format!("{:x}", Sha1::digest(&bytes));
        let size = bytes.len() as u64;
        let metadata = ForgeRuntimeLibrary {
            coordinate: "net.minecraftforge:fmlcore:1.20.1-47.4.28".to_string(),
            path: relative_path.to_string(),
            sha1: Some(sha1.clone()),
            size: Some(size),
            metadata: json!({
                "name": "net.minecraftforge:fmlcore:1.20.1-47.4.28",
                "downloads": {"artifact": {
                    "path": relative_path,
                    "url": format!("https://maven.minecraftforge.net/{relative_path}"),
                    "sha1": sha1,
                    "size": size
                }}
            }),
        };
        let sentinel = game_directory.join("saves").join("keep-world.dat");
        std::fs::create_dir_all(sentinel.parent().unwrap()).unwrap();
        std::fs::write(&sentinel, b"preserve world data").unwrap();

        let mut runtime_profile = json!({"libraries": [metadata.metadata.clone()]});
        let mut specs = tauri::async_runtime::block_on(library_download_specs(
            &mut runtime_profile,
            &shared_root,
            MinecraftLoader::Forge,
        ))
        .unwrap();
        assert_eq!(specs.len(), 1);
        let duplicate_specs = specs.clone();
        append_unique_download_specs(&mut specs, duplicate_specs).unwrap();
        assert_eq!(specs.len(), 1, "duplicate official paths should stage once");
        tauri::async_runtime::block_on(seed_installer_libraries(
            &specs,
            &game_directory,
            &shared_root,
        ))
        .unwrap();

        let records =
            forge_runtime_library_records(&specs, &shared_root.join("libraries")).unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0]["path"], relative_path);
        verify_forge_runtime_libraries(&[metadata.clone()], &shared_root.join("libraries"))
            .unwrap();
        assert_eq!(std::fs::read(&sentinel).unwrap(), b"preserve world data");

        let staged = shared_root.join("libraries").join(relative_path);
        std::fs::write(&staged, b"corrupt").unwrap();
        let error =
            verify_forge_runtime_libraries(&[metadata.clone()], &shared_root.join("libraries"))
                .unwrap_err();
        assert!(error.contains("fmlcore"));
        tauri::async_runtime::block_on(seed_installer_libraries(
            &specs,
            &game_directory,
            &shared_root,
        ))
        .unwrap();
        std::fs::remove_file(&staged).unwrap();
        let error = verify_forge_runtime_libraries(&[metadata], &shared_root.join("libraries"))
            .unwrap_err();
        assert!(error.contains("fmlcore"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn missing_forge_processor_input_is_a_clear_metadata_failure() {
        let root = std::env::temp_dir().join(format!("fable-forge-input-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let installer_path = root.join("forge-installer.jar");
        let mut profile = forge_installer_profile("0000000000000000000000000000000000000000");
        profile["libraries"]
            .as_array_mut()
            .unwrap()
            .retain(|library| {
                library.get("name").and_then(Value::as_str)
                    != Some("org.example:processor-dependency:1")
            });
        write_installer_profile(&installer_path, &profile);
        let error =
            read_forge_installer_metadata(&installer_path, "1.20.1", "1.20.1-47.4.28").unwrap_err();
        assert!(error.contains("org.example:processor-dependency:1"));
        assert!(error.contains("install_profile.json"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn forge_processor_outputs_are_staged_verified_and_preserve_instance_data() {
        let root =
            std::env::temp_dir().join(format!("fable-forge-output-{}", uuid::Uuid::new_v4()));
        let game_directory = root.join("instance");
        let libraries_root = root.join("runtime");
        std::fs::create_dir_all(&game_directory).unwrap();
        let sentinel_files = [
            game_directory.join("saves/world/level.dat"),
            game_directory.join("mods/user-mod.jar"),
            game_directory.join("config/user.toml"),
        ];
        for path in &sentinel_files {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, b"user data").unwrap();
        }

        let mappings = b"official mapping input";
        let mappings_sha1 = format!("{:x}", Sha1::digest(mappings));
        let mut profile = forge_installer_profile(&mappings_sha1);
        let relative_paths = [
            "net/minecraft/client/1.20.1-20230612.114412/client-1.20.1-20230612.114412-slim.jar",
            "net/minecraft/client/1.20.1-20230612.114412/client-1.20.1-20230612.114412-srg.jar",
            "net/minecraft/client/1.20.1-20230612.114412/client-1.20.1-20230612.114412-extra.jar",
            "net/minecraftforge/forge/1.20.1-47.4.28/forge-1.20.1-47.4.28-client.jar",
        ];
        for relative in relative_paths {
            make_test_jar(&game_directory.join("libraries").join(relative));
        }
        for (key, index) in [("MC_SLIM_SHA", 0), ("MC_EXTRA_SHA", 2), ("PATCHED_SHA", 3)] {
            let output = game_directory.join("libraries").join(relative_paths[index]);
            let hash = format!("{:x}", Sha1::digest(std::fs::read(output).unwrap()));
            profile["data"][key]["client"] = json!(format!("'{hash}'"));
        }
        let mappings_path = game_directory.join("libraries").join(
            maven_path("de.oceanlabs.mcp:mcp_config:1.20.1-20230612.114412:mappings@txt").unwrap(),
        );
        std::fs::create_dir_all(mappings_path.parent().unwrap()).unwrap();
        std::fs::write(&mappings_path, mappings).unwrap();

        let installer_path = root.join("forge-installer.jar");
        write_installer_profile(&installer_path, &profile);
        let metadata =
            read_forge_installer_metadata(&installer_path, "1.20.1", "1.20.1-47.4.28").unwrap();
        let runtime = tauri::async_runtime::block_on(stage_forge_client_artifacts(
            &metadata.client_artifacts,
            &game_directory,
            &libraries_root,
        ))
        .unwrap();
        assert_eq!(runtime.len(), 5);
        for relative in relative_paths {
            let staged = libraries_root.join("libraries").join(relative);
            assert!(staged.is_file(), "missing staged artifact {relative}");
            assert!(zip::ZipArchive::new(std::fs::File::open(staged).unwrap()).is_ok());
        }
        assert!(runtime
            .iter()
            .any(|library| library["path"] == relative_paths[0]));
        for path in sentinel_files {
            assert_eq!(std::fs::read(path).unwrap(), b"user data");
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn reuses_a_valid_existing_forge_artifact_when_the_processor_output_is_missing() {
        let root = std::env::temp_dir().join(format!("fable-forge-reuse-{}", uuid::Uuid::new_v4()));
        let game_directory = root.join("instance");
        let libraries_root = root.join("runtime");
        let relative =
            "net/minecraft/client/1.20.1-20230612.114412/client-1.20.1-20230612.114412-srg.jar";
        let destination = libraries_root.join("libraries").join(relative);
        make_test_jar(&destination);
        let bytes = std::fs::read(&destination).unwrap();
        let artifact = ForgeClientArtifact {
            coordinate: "net.minecraft:client:1.20.1-20230612.114412:srg".to_string(),
            path: relative.to_string(),
            sha1: Some(format!("{:x}", Sha1::digest(&bytes))),
            sha1_source: "test fixture".to_string(),
            processor: "org.example:processor:1".to_string(),
        };

        let runtime = tauri::async_runtime::block_on(stage_forge_client_artifacts(
            &[artifact.clone()],
            &game_directory,
            &libraries_root,
        ))
        .unwrap();
        assert_eq!(runtime.len(), 1);
        assert!(!game_directory.join("libraries").join(relative).exists());
        assert_eq!(
            std::fs::read(&destination).unwrap(),
            bytes,
            "a verified cached Forge artifact should be reused without a download"
        );
        std::fs::write(&destination, b"stale processor artifact").unwrap();
        let error = tauri::async_runtime::block_on(stage_forge_client_artifacts(
            &[artifact],
            &game_directory,
            &libraries_root,
        ))
        .unwrap_err();
        assert!(error.contains("did not produce or resolve declared client artifact"));
        std::fs::remove_file(libraries_root.join("libraries").join(relative)).unwrap();
        let error = tauri::async_runtime::block_on(stage_forge_client_artifacts(
            &[ForgeClientArtifact {
                coordinate: "net.minecraft:client:1.20.1-20230612.114412:srg".to_string(),
                path: relative.to_string(),
                sha1: None,
                sha1_source: "no checksum declared".to_string(),
                processor: "org.example:processor:1".to_string(),
            }],
            &game_directory,
            &libraries_root,
        ))
        .unwrap_err();
        assert!(error.contains("did not produce or resolve declared client artifact"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn incomplete_forge_launch_artifacts_report_repair_instead_of_starting_java() {
        let root =
            std::env::temp_dir().join(format!("fable-forge-launch-check-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let artifact = ForgeClientArtifact {
            coordinate: "net.minecraftforge:forge:1.20.1-47.4.28:client".to_string(),
            path: "net/minecraftforge/forge/1.20.1-47.4.28/forge-1.20.1-47.4.28-client.jar"
                .to_string(),
            sha1: None,
            sha1_source: "no checksum declared".to_string(),
            processor: "org.example:processor:1".to_string(),
        };
        let error = verify_forge_client_artifacts(&[artifact], &root).unwrap_err();
        assert!(error.contains("Forge installation is incomplete"));
        assert!(error.contains("forge-1.20.1-47.4.28-client.jar"));
        assert!(error.contains("Repair this instance from Library"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn vanilla_provider_does_not_offer_loader_versions() {
        let result = tauri::async_runtime::block_on(VanillaProvider.get_versions("1.21.1"));
        assert!(result.unwrap().is_empty());
    }

    #[test]
    fn validates_official_profile_identity_for_each_modded_loader() {
        for (loader, loader_version, profile_id) in [
            (
                MinecraftLoader::Fabric,
                "0.16.14",
                "fabric-loader-0.16.14-1.21.1",
            ),
            (
                MinecraftLoader::Quilt,
                "0.28.1",
                "quilt-loader-0.28.1-1.21.1",
            ),
            (
                MinecraftLoader::Forge,
                "1.21.1-52.0.16",
                "1.21.1-forge-52.0.16",
            ),
            (MinecraftLoader::NeoForge, "21.1.172", "neoforge-21.1.172"),
        ] {
            let instance: Instance = serde_json::from_value(json!({
                "id": "test",
                "name": "Test",
                "minecraftVersion": "1.21.1",
                "loader": loader,
                "loaderVersion": loader_version,
                "javaPath": null,
                "javaVersion": null,
                "memoryMin": 2048,
                "memoryMax": 4096,
                "gameDirectory": "C:/Games/Test",
                "createdAt": 0,
                "lastPlayed": null,
                "icon": null,
                "status": "not_installed",
                "jvmArgs": []
            }))
            .unwrap();
            let profile = json!({
                "id": profile_id,
                "inheritsFrom": "1.21.1",
                "mainClass": "loader.Main",
                "libraries": [{"name": "loader:library"}]
            });
            assert_eq!(
                validate_profile(loader, &instance, &profile).unwrap(),
                profile_id
            );
        }
    }

    #[test]
    fn forge_validation_uses_the_exact_minecraft_and_build_artifact_coordinate() {
        for (minecraft, version, expected_build) in [
            ("1.12.2", "1.12.2-14.23.5.2864", "14.23.5.2864"),
            ("1.19.2", "1.19.2-43.2.0", "43.2.0"),
            ("1.20.1", "1.20.1-47.4.10", "47.4.10"),
            ("1.21.1", "1.21.1-52.1.20", "52.1.20"),
        ] {
            assert_eq!(
                forge_installer_urls(minecraft, version).unwrap()[0],
                format!(
                    "https://maven.minecraftforge.net/net/minecraftforge/forge/{minecraft}-{expected_build}/forge-{minecraft}-{expected_build}-installer.jar"
                )
            );
        }
        assert!(forge_installer_urls("1.20.1", "1.20.2-47.4.10").is_err());
        assert!(forge_installer_urls("1.20.1", "1.20.1-../47.4.10").is_err());
        assert!(forge_installer_urls("1.20.1", "1.20.1-not-a-version").is_err());
        assert!(forge_installer_urls("1.20.1", "1.20.1-47..10").is_err());
        assert_eq!(
            forge_installer_urls("1.7.10", "1.7.10-10.13.4.1614").unwrap()[1],
            "https://maven.minecraftforge.net/net/minecraftforge/forge/1.7.10-10.13.4.1614-1.7.10/forge-1.7.10-10.13.4.1614-1.7.10-installer.jar"
        );
    }

    #[test]
    fn installed_loader_profiles_must_match_exact_versions() {
        let cases = [
            (
                MinecraftLoader::Fabric,
                "1.21.1",
                "0.16.14",
                "fabric-loader-0.16.140-1.21.1",
            ),
            (
                MinecraftLoader::Quilt,
                "1.21.1",
                "0.28.1",
                "quilt-loader-0.28.10-1.21.1",
            ),
            (
                MinecraftLoader::Forge,
                "1.20.1",
                "1.20.1-47.4.10",
                "1.20.1-forge-47.4.100",
            ),
            (
                MinecraftLoader::NeoForge,
                "1.21.1",
                "21.1.172",
                "neoforge-21.1.172.1",
            ),
        ];
        for (loader, minecraft_version, requested, profile_id) in cases {
            let instance: Instance = serde_json::from_value(json!({
                "id": "test",
                "name": "Test",
                "minecraftVersion": minecraft_version,
                "loader": loader,
                "loaderVersion": requested,
                "javaPath": null,
                "javaVersion": null,
                "memoryMin": 2048,
                "memoryMax": 4096,
                "gameDirectory": "C:/Games/Test",
                "createdAt": 0,
                "lastPlayed": null,
                "icon": null,
                "status": "not_installed",
                "jvmArgs": []
            }))
            .unwrap();
            let profile = json!({
                "id": profile_id,
                "inheritsFrom": minecraft_version,
                "mainClass": "loader.Main",
                "libraries": [{"name": "loader:library"}]
            });
            assert!(validate_profile(loader, &instance, &profile).is_err());
        }
    }

    #[test]
    fn normalizes_loader_library_coordinates_for_the_existing_classpath_builder() {
        let mut profile = json!({
            "libraries": [{
                "name": "org.example:loader:1.2.3",
                "url": "https://maven.fabricmc.net/",
                "sha1": "0123456789012345678901234567890123456789",
                "size": 123
            }]
        });
        let root = std::env::temp_dir().join("fable-loader-library-test");
        let specs = tauri::async_runtime::block_on(library_download_specs(
            &mut profile,
            &root,
            MinecraftLoader::Fabric,
        ))
        .unwrap();
        assert_eq!(specs.len(), 1);
        assert_eq!(
            profile["libraries"][0]["downloads"]["artifact"]["path"],
            "org/example/loader/1.2.3/loader-1.2.3.jar"
        );
        assert_eq!(
            specs[0].target,
            root.join("libraries/org/example/loader/1.2.3/loader-1.2.3.jar")
        );
    }

    #[test]
    fn rejects_quilt_asm_that_cannot_read_the_selected_minecraft_bytecode() {
        let mut profile = json!({
            "libraries": [{"name": "org.ow2.asm:asm:9.5"}]
        });
        assert_eq!(asm_max_class_file_major("9.5"), Some(65));
        let root = std::env::temp_dir().join(format!("fable-class-major-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let client_jar = root.join("client.jar");
        let file = std::fs::File::create(&client_jar).unwrap();
        let mut archive = zip::ZipWriter::new(file);
        archive
            .start_file(
                "net/minecraft/client/main/Main.class",
                zip::write::SimpleFileOptions::default(),
            )
            .unwrap();
        archive
            .write_all(&[0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 69])
            .unwrap();
        archive.finish().unwrap();
        assert!(validate_loader_class_compatibility(
            &profile,
            &client_jar,
            Some("net.minecraft.client.main.Main")
        )
        .is_err());
        profile["libraries"][0]["name"] = json!("org.ow2.asm:asm:9.10.1");
        assert!(validate_loader_class_compatibility(
            &profile,
            &client_jar,
            Some("net.minecraft.client.main.Main")
        )
        .is_ok());
        assert_eq!(asm_max_class_file_major("9.10.1"), Some(70));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn reads_client_artifacts_from_both_official_neoforge_installer_profiles() {
        let root =
            std::env::temp_dir().join(format!("fable-neoforge-installer-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let installer_path = root.join("installer.jar");
        let file = std::fs::File::create(&installer_path).unwrap();
        let mut archive = zip::ZipWriter::new(file);
        archive
            .start_file(
                "install_profile.json",
                zip::write::SimpleFileOptions::default(),
            )
            .unwrap();
        archive
            .write_all(
                &serde_json::to_vec(&json!({
                    "minecraft": "26.2",
                    "data": {
                        "MCP_VERSION": {"client": "'26.2-2'"},
                        "PATCHED": {
                            "client": "[net.neoforged:minecraft-client-patched:26.2.0.88]"
                        }
                    }
                }))
                .unwrap(),
            )
            .unwrap();
        archive.finish().unwrap();

        assert_eq!(
            read_neoforge_installer_metadata(&installer_path, "26.2", "26.2.0.88")
                .unwrap()
                .runtime_coordinates,
            ["net.neoforged:minecraft-client-patched:26.2.0.88"]
        );

        let legacy_installer_path = root.join("legacy-installer.jar");
        let file = std::fs::File::create(&legacy_installer_path).unwrap();
        let mut archive = zip::ZipWriter::new(file);
        archive
            .start_file(
                "install_profile.json",
                zip::write::SimpleFileOptions::default(),
            )
            .unwrap();
        archive
            .write_all(
                &serde_json::to_vec(&json!({
                    "minecraft": "1.21.1",
                    "data": {
                        "MCP_VERSION": {"client": "'1.21.1-20240808.144430'"},
                        "MC_SRG": {"client": "[net.minecraft:client:1.21.1-20240808.144430:srg]"},
                        "MC_EXTRA": {"client": "[net.minecraft:client:1.21.1-20240808.144430:extra]"},
                        "PATCHED": {
                            "client": "[net.neoforged:neoforge:21.1.252:client]"
                        }
                    },
                    "libraries": [{
                        "name": "net.neoforged:neoforge:21.1.252:universal",
                        "downloads": {"artifact": {
                            "sha1": "46e02e17d558bad6b67a5a2985f6b3aaf5870bf0",
                            "size": 3551386,
                            "url": "https://maven.neoforged.net/releases/net/neoforged/neoforge/21.1.252/neoforge-21.1.252-universal.jar",
                            "path": "net/neoforged/neoforge/21.1.252/neoforge-21.1.252-universal.jar"
                        }}
                    }]
                }))
                .unwrap(),
            )
            .unwrap();
        archive.finish().unwrap();
        let legacy_metadata =
            read_neoforge_installer_metadata(&legacy_installer_path, "1.21.1", "21.1.252").unwrap();
        assert_eq!(
            legacy_metadata.runtime_coordinates,
            [
                "net.minecraft:client:1.21.1-20240808.144430:srg",
                "net.minecraft:client:1.21.1-20240808.144430:extra",
                "net.neoforged:neoforge:21.1.252:client"
            ]
        );
        let mut launch_profile = json!({"libraries": []});
        merge_neoforge_installer_libraries(&mut launch_profile, legacy_metadata.libraries).unwrap();
        assert_eq!(
            launch_profile["libraries"][0]["name"],
            "net.neoforged:neoforge:21.1.252:universal"
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn stages_every_official_neoforge_client_artifact_in_shared_library_directory() {
        let root = std::env::temp_dir().join(format!(
            "fable-neoforge-patched-client-{}",
            uuid::Uuid::new_v4()
        ));
        let game_directory = root.join("instance");
        let libraries_root = root.join("runtime");
        let coordinates = [
            "net.minecraft:client:1.21.1-20240808.144430:srg",
            "net.minecraft:client:1.21.1-20240808.144430:extra",
            "net.neoforged:neoforge:21.1.252:client",
        ];
        for coordinate in coordinates {
            let relative = maven_path(coordinate).unwrap();
            let source = game_directory.join("libraries").join(&relative);
            std::fs::create_dir_all(source.parent().unwrap()).unwrap();
            let file = std::fs::File::create(&source).unwrap();
            let mut archive = zip::ZipWriter::new(file);
            archive
                .start_file(
                    if coordinate.ends_with(":extra") {
                        "assets/example.txt"
                    } else {
                        "net/minecraft/client/Main.class"
                    },
                    zip::write::SimpleFileOptions::default(),
                )
                .unwrap();
            archive
                .write_all(if coordinate.ends_with(":extra") {
                    b"client resources"
                } else {
                    &[0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 69]
                })
                .unwrap();
            archive.finish().unwrap();
        }

        let runtime_libraries = tauri::async_runtime::block_on(stage_neoforge_runtime_libraries(
            &coordinates.map(str::to_string),
            &game_directory,
            &libraries_root,
        ))
        .unwrap();
        assert_eq!(runtime_libraries.len(), 3);
        for (coordinate, runtime_library) in coordinates.iter().zip(&runtime_libraries) {
            let relative = maven_path(coordinate).unwrap();
            let staged = libraries_root.join("libraries").join(relative);
            assert!(staged.is_file());
            assert_eq!(runtime_library["sha1"].as_str().unwrap().len(), 40);
            assert_eq!(
                runtime_library["size"].as_u64(),
                Some(std::fs::metadata(staged).unwrap().len())
            );
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn validates_neoforge_installer_output_sidecar_when_present() {
        let root = std::env::temp_dir().join(format!(
            "fable-neoforge-cache-sidecar-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let jar_path = root.join("client-extra.jar");
        std::fs::write(&jar_path, b"generated-extra").unwrap();
        let hash = format!("{:x}", Sha1::digest(b"generated-extra"));
        let sidecar_path = root.join("client-extra.jar.cache");
        std::fs::write(&sidecar_path, format!("Input: source\nOutput: {hash}\n")).unwrap();
        assert!(validate_installer_cache_output(&jar_path, &hash).is_ok());
        assert!(validate_installer_cache_output(&jar_path, &"0".repeat(40)).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn keeps_a_forge_launcher_profile_inside_the_instance_game_directory() {
        let root = std::env::temp_dir().join(format!("fable-forge-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let instance: Instance = serde_json::from_value(json!({
            "id": "12345678-1234-4234-8234-123456789abc",
            "name": "Forge Test",
            "minecraftVersion": "26.2",
            "loader": "forge",
            "loaderVersion": "26.2-65.1.0",
            "javaPath": null,
            "javaVersion": null,
            "memoryMin": 2048,
            "memoryMax": 4096,
            "gameDirectory": root.to_string_lossy(),
            "createdAt": 0,
            "lastPlayed": null,
            "icon": null,
            "status": "not_installed",
            "jvmArgs": []
        }))
        .unwrap();
        ensure_installer_launcher_profile(&root, &instance).unwrap();
        let profiles: Value =
            serde_json::from_slice(&std::fs::read(root.join("launcher_profiles.json")).unwrap())
                .unwrap();
        assert_eq!(
            profiles["selectedProfile"],
            format!("fable-{}", instance.id)
        );
        assert_eq!(
            profiles["profiles"][format!("fable-{}", instance.id)]["lastVersionId"],
            "26.2"
        );
        std::fs::remove_dir_all(root).unwrap();
    }
}
