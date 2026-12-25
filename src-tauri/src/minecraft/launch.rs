// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use super::installer::{cache_directory, library_is_allowed, safe_relative_path};
use super::process;
use super::version::{safe_version_identifier, VersionMetadata};
use crate::auth::MinecraftLaunchProfile;
use crate::instances::Instance;
use crate::java::JavaRuntime;
use crate::settings::{read_launcher_config, LauncherConfig};
use serde::Deserialize;
use sha1::{Digest, Sha1};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use tauri::Emitter;

#[derive(Debug, Clone)]
pub struct LaunchCommand {
    pub java_executable: PathBuf,
    pub arguments: Vec<String>,
    pub game_directory: PathBuf,
    pub java_major: u32,
}

#[derive(Debug, Deserialize)]
struct AssetIndex {
    objects: HashMap<String, AssetObject>,
}

#[derive(Debug, Deserialize)]
struct AssetObject {
    hash: String,
}

fn user_error(message: &str, detail: impl std::fmt::Display) -> String {
    eprintln!("Minecraft launch preparation failed: {message}: {detail}");
    message.to_string()
}

fn file_sha1(path: &Path) -> Result<(String, u64), String> {
    let mut file = fs::File::open(path).map_err(|error| error.to_string())?;
    let mut hasher = Sha1::new();
    let mut buffer = [0; 64 * 1024];
    let mut size = 0u64;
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

fn validate_client_jar(path: &Path, download: &super::version::DownloadInfo) -> Result<(), String> {
    let (actual, size) = file_sha1(path)?;
    if download.size != 0 && size != download.size {
        return Err("Minecraft client file size does not match Mojang metadata.".to_string());
    }
    if let Some(expected) = download.sha1.as_deref() {
        if !actual.eq_ignore_ascii_case(expected) {
            return Err("Minecraft client file failed SHA-1 verification.".to_string());
        }
    }
    Ok(())
}

fn validate_runtime_libraries(
    libraries_root: &Path,
    runtime_libraries: &[super::version::RuntimeLibrary],
    loader_name: &str,
) -> Result<(), String> {
    for runtime_library in runtime_libraries {
        let relative = safe_relative_path(&runtime_library.path)?;
        let path = libraries_root.join(relative);
        let (actual_sha1, actual_size) = file_sha1(&path).map_err(|error| {
            format!(
                "{loader_name} installation is incomplete: required artifact {} is missing or unreadable ({error}). Repair this instance from Library.",
                runtime_library.path,
            )
        })?;
        if actual_size != runtime_library.size
            || !actual_sha1.eq_ignore_ascii_case(&runtime_library.sha1)
        {
            return Err(format!(
                "{loader_name} installation is incomplete: required artifact {} failed size/SHA-1 verification. Repair this instance from Library.",
                runtime_library.path,
            ));
        }
    }
    Ok(())
}

fn read_installed_metadata(instance: &Instance) -> Result<VersionMetadata, String> {
    safe_version_identifier(&instance.minecraft_version)?;
    let version_directory = PathBuf::from(&instance.game_directory)
        .join("versions")
        .join(&instance.minecraft_version);
    let metadata_path = version_directory.join(format!("{}.json", instance.minecraft_version));
    let bytes = fs::read(&metadata_path)
        .map_err(|error| user_error("Minecraft is not installed for this instance.", error))?;
    let metadata: VersionMetadata = serde_json::from_slice(&bytes)
        .map_err(|error| user_error("Minecraft client files are incomplete.", error))?;
    if metadata.id != instance.minecraft_version {
        return Err(user_error(
            "Minecraft client files are incomplete.",
            "installed metadata version did not match this instance",
        ));
    }
    Ok(metadata)
}

fn validate_installed_loader_compatibility(
    instance: &Instance,
    metadata: &VersionMetadata,
    client_jar: &Path,
) -> Result<(), String> {
    if instance.loader.is_vanilla() {
        return Ok(());
    }
    let asm_version = metadata.libraries.iter().find_map(|library| {
        let path = library
            .downloads
            .as_ref()?
            .artifact
            .as_ref()?
            .path
            .as_deref()?;
        let mut parts = path.split('/');
        (parts.next()? == "org"
            && parts.next()? == "ow2"
            && parts.next()? == "asm"
            && parts.next()? == "asm")
            .then(|| parts.next())
            .flatten()
    });
    let Some(asm_version) = asm_version else {
        return Ok(());
    };
    let base_main_class = metadata.base_main_class.as_deref().ok_or_else(|| {
        "Installed loader metadata is missing its Minecraft base main class.".to_string()
    })?;
    let class_major = crate::loaders::client_class_file_major(client_jar, base_main_class)?;
    crate::loaders::validate_asm_class_file_major(asm_version, class_major)
}

pub(super) fn verify_installation(
    app: &tauri::AppHandle,
    instance: &Instance,
) -> Result<(), String> {
    let metadata = read_installed_metadata(instance)?;
    let _ = check_installed_files(app, instance, &metadata)?;
    Ok(())
}

fn launch_version_name(instance: &Instance) -> String {
    let Some(loader_version) = instance.loader_version.as_deref() else {
        return instance.minecraft_version.clone();
    };
    match instance.loader {
        crate::instances::MinecraftLoader::Fabric => {
            format!(
                "fabric-loader-{loader_version}-{}",
                instance.minecraft_version
            )
        }
        crate::instances::MinecraftLoader::Quilt => {
            format!(
                "quilt-loader-{loader_version}-{}",
                instance.minecraft_version
            )
        }
        crate::instances::MinecraftLoader::NeoForge => format!("neoforge-{loader_version}"),
        crate::instances::MinecraftLoader::Forge => loader_version
            .strip_prefix(&format!("{}-", instance.minecraft_version))
            .map(|version| format!("{}-forge-{version}", instance.minecraft_version))
            .unwrap_or_else(|| loader_version.to_string()),
        crate::instances::MinecraftLoader::Vanilla => instance.minecraft_version.clone(),
    }
}

fn resolve_java(
    app: &tauri::AppHandle,
    instance: &Instance,
    config: &LauncherConfig,
    required_major: Option<u32>,
) -> Result<(JavaRuntime, u32), String> {
    let runtimes = crate::java::get_java_runtimes(app);
    let compatible =
        |runtime: &&JavaRuntime| required_major.is_none_or(|major| runtime.major_version == major);
    let runtime = if let Some(selected_path) = instance.java_path.as_deref() {
        let selected = runtimes
            .iter()
            .find(|runtime| runtime.path.eq_ignore_ascii_case(selected_path));
        if let Some(selected) = selected.filter(|runtime| compatible(runtime)) {
            selected.clone()
        } else if required_major.is_none() {
            return Err("The configured Java runtime could not be found.".to_string());
        } else {
            runtimes
                .iter()
                .find(compatible)
                .cloned()
                .ok_or_else(|| "No compatible Java runtime was found.".to_string())?
        }
    } else {
        let preferred = config.preferred_java_path.as_deref().and_then(|path| {
            runtimes
                .iter()
                .find(|runtime| runtime.path.eq_ignore_ascii_case(path) && compatible(runtime))
        });
        preferred
            .cloned()
            .or_else(|| runtimes.iter().find(|runtime| compatible(runtime)).cloned())
            .ok_or_else(|| "No compatible Java runtime was found.".to_string())?
    };
    let major = runtime.major_version;
    Ok((runtime, major))
}

fn check_installed_files(
    app: &tauri::AppHandle,
    instance: &Instance,
    metadata: &VersionMetadata,
) -> Result<(PathBuf, PathBuf, PathBuf, String), String> {
    let game_directory = PathBuf::from(&instance.game_directory);
    if !game_directory.is_dir() {
        return Err("Minecraft is not installed for this instance.".to_string());
    }
    let version_directory = game_directory
        .join("versions")
        .join(&instance.minecraft_version);
    let client_jar = version_directory.join(format!("{}.jar", instance.minecraft_version));
    if !client_jar.is_file() {
        return Err("Minecraft client files are incomplete.".to_string());
    }
    validate_client_jar(&client_jar, &metadata.downloads.client).map_err(|error| {
        user_error(
            "Minecraft client files failed installation verification.",
            error,
        )
    })?;

    let libraries_root = cache_directory(app)?.join("libraries");
    validate_runtime_libraries(
        &libraries_root,
        &metadata.runtime_libraries,
        instance.loader.display_name(),
    )?;
    if matches!(instance.loader, crate::instances::MinecraftLoader::Forge) {
        crate::loaders::verify_cached_forge_artifacts(app, instance, &libraries_root)?;
    }
    for library in &metadata.libraries {
        if !library_is_allowed(library.rules.as_deref()) {
            continue;
        }
        let Some(downloads) = &library.downloads else {
            continue;
        };
        if let Some(artifact) = &downloads.artifact {
            let Some(relative_path) = artifact.path.as_deref() else {
                return Err("Required Minecraft libraries are missing.".to_string());
            };
            let path =
                libraries_root.join(safe_relative_path(relative_path).map_err(|error| {
                    user_error("Required Minecraft libraries are missing.", error)
                })?);
            if !path.is_file() {
                if matches!(instance.loader, crate::instances::MinecraftLoader::NeoForge) {
                    return Err(format!(
                        "Required NeoForge library artifact {relative_path} is missing at {}.",
                        path.display()
                    ));
                }
                return Err(user_error(
                    "Required Minecraft libraries are missing.",
                    path.display(),
                ));
            }
        }
        if let Some(native_name) = library
            .natives
            .as_ref()
            .and_then(|natives| natives.get("windows"))
            .and_then(serde_json::Value::as_str)
        {
            let classifier = native_name.replace("${arch}", "64");
            if let Some(native) = downloads
                .classifiers
                .as_ref()
                .and_then(|classifiers| classifiers.get(&classifier))
            {
                let Some(relative_path) = native.path.as_deref() else {
                    return Err("Required Minecraft libraries are missing.".to_string());
                };
                let path =
                    libraries_root.join(safe_relative_path(relative_path).map_err(|error| {
                        user_error("Required Minecraft libraries are missing.", error)
                    })?);
                if !path.is_file() {
                    return Err(user_error(
                        "Required Minecraft libraries are missing.",
                        path.display(),
                    ));
                }
            }
        }
    }

    let needs_windows_natives = metadata.libraries.iter().any(|library| {
        library_is_allowed(library.rules.as_deref())
            && library
                .natives
                .as_ref()
                .and_then(|natives| natives.get("windows"))
                .and_then(serde_json::Value::as_str)
                .is_some_and(|native_name| {
                    let classifier = native_name.replace("${arch}", "64");
                    library
                        .downloads
                        .as_ref()
                        .and_then(|downloads| downloads.classifiers.as_ref())
                        .is_some_and(|classifiers| classifiers.contains_key(&classifier))
                })
    });
    let natives_directory = version_directory.join("natives");
    if needs_windows_natives && !natives_directory.is_dir() {
        return Err("Required Minecraft libraries are missing.".to_string());
    }
    let index_id = safe_relative_path(&metadata.asset_index.id)
        .map_err(|error| user_error("Required Minecraft assets are missing.", error))?;
    let index_path = game_directory
        .join("assets")
        .join("indexes")
        .join(format!("{}.json", index_id.to_string_lossy()));
    let index_bytes = fs::read(&index_path)
        .map_err(|error| user_error("Required Minecraft assets are missing.", error))?;
    let index: AssetIndex = serde_json::from_slice(&index_bytes)
        .map_err(|error| user_error("Required Minecraft assets are missing.", error))?;
    let objects_directory = cache_directory(app)?.join("assets").join("objects");
    let mut checked_objects = HashSet::new();
    for asset in index.objects.values() {
        if asset.hash.len() != 40 || !asset.hash.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(user_error(
                "Required Minecraft assets are missing.",
                "asset index contains an invalid object hash",
            ));
        }
        let object = objects_directory.join(&asset.hash[..2]).join(&asset.hash);
        if checked_objects.insert(object.clone()) && !object.is_file() {
            return Err(user_error(
                "Required Minecraft assets are missing.",
                object.display(),
            ));
        }
    }
    Ok((
        client_jar,
        libraries_root,
        natives_directory,
        metadata.asset_index.id.clone(),
    ))
}

fn quote_java_argfile_argument(argument: &str) -> String {
    format!(
        "\"{}\"",
        argument.replace('\\', "\\\\").replace('"', "\\\"")
    )
}

fn argument_rules_allow(rules: Option<&[serde_json::Value]>) -> bool {
    let Some(rules) = rules else {
        return true;
    };
    if rules.is_empty() {
        return true;
    }
    let features = [
        ("is_demo_user", false),
        ("has_custom_resolution", false),
        ("has_quick_plays_support", false),
        ("is_quick_play_singleplayer", false),
        ("is_quick_play_multiplayer", false),
        ("is_quick_play_realms", false),
    ]
    .into_iter()
    .collect::<HashMap<_, _>>();
    let mut allowed = false;
    for rule in rules {
        let os_matches = super::installer::os_rule_matches(rule);
        let feature_matches = rule
            .get("features")
            .and_then(serde_json::Value::as_object)
            .is_none_or(|conditions| {
                conditions.iter().all(|(name, expected)| {
                    features.get(name.as_str()).copied() == expected.as_bool()
                })
            });
        if os_matches && feature_matches {
            match rule.get("action").and_then(serde_json::Value::as_str) {
                Some("allow") => allowed = true,
                Some("disallow") => allowed = false,
                _ => {}
            }
        }
    }
    allowed
}

fn resolve_argument(
    value: &serde_json::Value,
    substitutions: &HashMap<String, String>,
) -> Result<Vec<String>, String> {
    let values = if let Some(value) = value.as_str() {
        vec![value.to_string()]
    } else if let Some(object) = value.as_object() {
        if !argument_rules_allow(
            object
                .get("rules")
                .and_then(serde_json::Value::as_array)
                .map(Vec::as_slice),
        ) {
            return Ok(Vec::new());
        }
        match object.get("value") {
            Some(value) if value.is_string() => vec![value.as_str().unwrap().to_string()],
            Some(value) if value.is_array() => value
                .as_array()
                .unwrap()
                .iter()
                .map(|value| {
                    value.as_str().map(str::to_string).ok_or_else(|| {
                        "Minecraft launch metadata contains an invalid argument.".to_string()
                    })
                })
                .collect::<Result<Vec<_>, _>>()?,
            _ => return Err("Minecraft launch metadata contains an invalid argument.".to_string()),
        }
    } else {
        return Err("Minecraft launch metadata contains an invalid argument.".to_string());
    };
    values
        .into_iter()
        .map(|mut value| {
            for (key, replacement) in substitutions {
                value = value.replace(&format!("${{{key}}}"), replacement);
            }
            if value.contains("${")
                || value.contains('\0')
                || value.contains('\n')
                || value.contains('\r')
            {
                return Err(
                    "Minecraft launch metadata contains an unsupported argument.".to_string(),
                );
            }
            Ok(value)
        })
        .collect()
}

fn expand_arguments(
    arguments: Option<&[serde_json::Value]>,
    substitutions: &HashMap<String, String>,
) -> Result<Vec<String>, String> {
    arguments
        .unwrap_or_default()
        .iter()
        .map(|argument| resolve_argument(argument, substitutions))
        .collect::<Result<Vec<_>, _>>()
        .map(|groups| groups.into_iter().flatten().collect())
}

fn build_launch_arguments(
    metadata: &VersionMetadata,
    instance: &Instance,
    profile: &MinecraftLaunchProfile,
    client_jar: &Path,
    libraries_root: &Path,
    natives_directory: &Path,
    assets_root: &Path,
) -> Result<Vec<String>, String> {
    let mut classpath_entries = Vec::new();
    let mut classpath_paths = HashSet::new();
    for library in &metadata.libraries {
        if !library_is_allowed(library.rules.as_deref()) {
            continue;
        }
        if let Some(artifact) = library
            .downloads
            .as_ref()
            .and_then(|downloads| downloads.artifact.as_ref())
        {
            let relative = artifact
                .path
                .as_deref()
                .ok_or_else(|| "Required Minecraft libraries are missing.".to_string())?;
            if matches!(instance.loader, crate::instances::MinecraftLoader::NeoForge)
                && relative.starts_with("net/neoforged/neoforge/")
                && relative.ends_with("-universal.jar")
            {
                continue;
            }
            let path = libraries_root.join(safe_relative_path(relative)?);
            if classpath_paths.insert(path.clone()) {
                classpath_entries.push(path.to_string_lossy().into_owned());
            }
        }
    }
    if classpath_paths.insert(client_jar.to_path_buf()) {
        classpath_entries.push(client_jar.to_string_lossy().into_owned());
    }
    let classpath_separator = if cfg!(windows) { ";" } else { ":" };
    let classpath = classpath_entries.join(classpath_separator);
    let game_directory = PathBuf::from(&instance.game_directory);
    let mut substitutions = HashMap::new();
    for (key, value) in [
        ("auth_player_name", profile.username.clone()),
        ("auth_uuid", profile.uuid.replace('-', "")),
        ("auth_access_token", profile.access_token.clone()),
        ("user_type", profile.user_type.to_string()),
        ("user_properties", "{}".to_string()),
        ("version_name", launch_version_name(instance)),
        (
            "game_directory",
            game_directory.to_string_lossy().into_owned(),
        ),
        ("assets_root", assets_root.to_string_lossy().into_owned()),
        ("assets_index_name", metadata.asset_index.id.clone()),
        ("version_type", metadata.version_type.clone()),
        ("clientid", String::new()),
        ("auth_xuid", String::new()),
        ("classpath_separator", classpath_separator.to_string()),
        (
            "natives_directory",
            natives_directory.to_string_lossy().into_owned(),
        ),
        ("classpath", classpath.clone()),
        ("launcher_name", "Fable Launcher".to_string()),
        ("launcher_version", env!("CARGO_PKG_VERSION").to_string()),
        (
            "library_directory",
            libraries_root.to_string_lossy().into_owned(),
        ),
    ] {
        substitutions.insert(key.to_string(), value);
    }

    let mut arguments = Vec::new();
    arguments.push(format!("-Xms{}M", instance.memory_min));
    arguments.push(format!("-Xmx{}M", instance.memory_max));
    let jvm_arguments = metadata
        .arguments
        .as_ref()
        .and_then(|arguments| arguments.jvm.as_deref());
    let mut jvm_substitutions = substitutions.clone();
    if matches!(
        instance.loader,
        crate::instances::MinecraftLoader::Forge | crate::instances::MinecraftLoader::NeoForge
    ) {
        jvm_substitutions.insert(
            "version_name".to_string(),
            instance.minecraft_version.clone(),
        );
    }
    let mut metadata_jvm = expand_arguments(jvm_arguments, &jvm_substitutions)?;
    metadata_jvm.retain(|argument| !argument.starts_with("-Xms") && !argument.starts_with("-Xmx"));
    if metadata_jvm.is_empty() {
        metadata_jvm.push(format!(
            "-Djava.library.path={}",
            natives_directory.display()
        ));
        metadata_jvm.push("-cp".to_string());
        metadata_jvm.push(classpath.clone());
    } else if !metadata_jvm
        .iter()
        .any(|argument| argument == "-cp" || argument == "-classpath")
    {
        metadata_jvm.push("-cp".to_string());
        metadata_jvm.push(classpath);
    }
    arguments.extend(metadata_jvm);
    for argument in &instance.jvm_args {
        if argument.contains('\0') || argument.contains('\n') || argument.contains('\r') {
            return Err("JVM arguments contain an invalid character.".to_string());
        }
        if argument.starts_with("-Xms") || argument.starts_with("-Xmx") {
            continue;
        }
        arguments.push(argument.clone());
    }
    let main_class = metadata
        .main_class
        .as_deref()
        .ok_or_else(|| "Minecraft launch metadata is missing its main class.".to_string())?;
    arguments.push(main_class.to_string());

    let game_arguments = if let Some(game) = metadata
        .arguments
        .as_ref()
        .and_then(|arguments| arguments.game.as_deref())
    {
        expand_arguments(Some(game), &substitutions)?
    } else if let Some(legacy) = metadata.legacy_arguments.as_deref() {
        let parsed = shlex::split(legacy)
            .ok_or_else(|| "Minecraft launch arguments are invalid.".to_string())?;
        parsed
            .into_iter()
            .map(|argument| {
                let mut resolved = argument;
                for (key, replacement) in &substitutions {
                    resolved = resolved.replace(&format!("${{{key}}}"), replacement);
                }
                if resolved.contains("${") {
                    return Err(
                        "Minecraft launch metadata contains an unsupported argument.".to_string(),
                    );
                }
                Ok(resolved)
            })
            .collect::<Result<Vec<_>, String>>()?
    } else {
        return Err("Minecraft launch metadata is missing game arguments.".to_string());
    };
    arguments.extend(game_arguments);
    Ok(arguments)
}

fn insert_appearance_agent(
    arguments: &mut Vec<String>,
    main_class: &str,
    profile: &MinecraftLaunchProfile,
    agent_argument: Option<&str>,
) -> Result<(), String> {
    let Some(agent_argument) = agent_argument else {
        return Ok(());
    };
    if profile.account_type != crate::auth::MinecraftLaunchAccountType::Offline {
        return Err(
            "The local appearance agent must not be used for Microsoft accounts.".to_string(),
        );
    }
    if agent_argument.contains('\0')
        || agent_argument.contains('\n')
        || agent_argument.contains('\r')
    {
        return Err("The local appearance agent argument is invalid.".to_string());
    }
    let main_index = arguments
        .iter()
        .position(|argument| argument == main_class)
        .ok_or_else(|| "Minecraft launch metadata is missing its main class.".to_string())?;
    let no_agent_log = "-Dauthlibinjector.noLogFile";
    arguments.retain(|argument| argument != agent_argument && argument != no_agent_log);
    let main_index = arguments
        .iter()
        .position(|argument| argument == main_class)
        .unwrap_or(main_index);
    arguments.insert(main_index, no_agent_log.to_string());
    arguments.insert(main_index + 1, agent_argument.to_string());
    Ok(())
}

pub fn prepare_launch(
    app: &tauri::AppHandle,
    instance: &Instance,
    profile: &MinecraftLaunchProfile,
    appearance_agent: Option<&str>,
) -> Result<LaunchCommand, String> {
    let metadata = read_installed_metadata(instance)?;
    let main_class = metadata
        .main_class
        .as_deref()
        .ok_or_else(|| "Minecraft launch metadata is missing its main class.".to_string())?;
    if main_class.is_empty() {
        return Err("Minecraft launch metadata is missing its main class.".to_string());
    }
    let (client_jar, libraries_root, natives_directory, _) =
        check_installed_files(app, instance, &metadata)?;
    validate_installed_loader_compatibility(instance, &metadata, &client_jar)?;
    let config = read_launcher_config(app)?;
    let required_java = Some(super::version::resolve_java_major(
        metadata
            .java_version
            .as_ref()
            .map(|java| java.major_version),
        &instance.minecraft_version,
    ));
    let (runtime, java_major) = resolve_java(app, instance, &config, required_java)?;
    let assets_root = cache_directory(app)?.join("assets");
    let mut arguments = build_launch_arguments(
        &metadata,
        instance,
        profile,
        &client_jar,
        &libraries_root,
        &natives_directory,
        &assets_root,
    )?;
    insert_appearance_agent(&mut arguments, main_class, profile, appearance_agent)?;
    let command_length = arguments
        .iter()
        .map(|argument| argument.encode_utf16().count() + 1)
        .sum::<usize>();
    if cfg!(windows) && command_length > 24_000 {
        if java_major < 9 {
            return Err("Minecraft launch arguments exceed the Windows command-line limit for this Java version.".to_string());
        }
        let argument_directory = PathBuf::from(&instance.game_directory).join(".fable-launcher");
        fs::create_dir_all(&argument_directory)
            .map_err(|error| user_error("Unable to prepare Minecraft launch arguments.", error))?;
        let argument_file =
            argument_directory.join(format!("launch-{}.args", uuid::Uuid::new_v4()));
        let content = arguments
            .iter()
            .map(|argument| quote_java_argfile_argument(argument))
            .collect::<Vec<_>>()
            .join("\n");
        fs::write(&argument_file, content)
            .map_err(|error| user_error("Unable to prepare Minecraft launch arguments.", error))?;
        arguments = vec![format!("@{}", argument_file.display())];
    }
    eprintln!(
        "Launch requested: instance={} version={} java={} RAM={}MB/{}MB",
        instance.id,
        instance.minecraft_version,
        runtime.path,
        instance.memory_min,
        instance.memory_max
    );
    Ok(LaunchCommand {
        java_executable: PathBuf::from(runtime.path),
        arguments,
        game_directory: PathBuf::from(&instance.game_directory),
        java_major,
    })
}

#[cfg(test)]
mod tests {
    use super::{
        argument_rules_allow, build_launch_arguments, insert_appearance_agent, launch_version_name,
        quote_java_argfile_argument, validate_runtime_libraries, VersionMetadata,
    };
    use crate::auth::{MinecraftLaunchAccountType, MinecraftLaunchProfile};
    use crate::instances::Instance;
    use crate::offline::create_profile;
    use serde_json::json;
    use sha1::{Digest, Sha1};
    use std::io::Write;
    use std::path::Path;

    #[test]
    fn offline_launch_disables_authenticated_and_optional_features() {
        assert!(!argument_rules_allow(Some(&[
            json!({"action":"allow", "features":{"is_demo_user":true}})
        ])));
        assert!(argument_rules_allow(Some(&[
            json!({"action":"allow", "os":{"name":"windows"}})
        ])));
    }

    #[test]
    fn java_argument_files_quote_paths_and_spaces() {
        assert_eq!(
            quote_java_argfile_argument(r#"-Djava.library.path=C:\Games\Fable Launcher"#),
            r#""-Djava.library.path=C:\\Games\\Fable Launcher""#
        );
    }

    #[test]
    fn offline_appearance_agent_is_a_single_jvm_argument_before_main_class() {
        let offline = create_profile("Rehan").unwrap();
        let profile = MinecraftLaunchProfile {
            account_id: offline.id,
            username: offline.username,
            uuid: offline.uuid,
            access_token: "0".to_string(),
            user_type: "legacy",
            account_type: MinecraftLaunchAccountType::Offline,
            minecraft_profile_id: None,
        };
        let agent = "-javaagent:C:\\Fable\\authlib-injector.jar=http://127.0.0.1:39211/";
        let mut arguments = vec![
            "-Xmx4G".to_string(),
            agent.to_string(),
            "example.Main".to_string(),
            "--uuid".to_string(),
        ];

        insert_appearance_agent(&mut arguments, "example.Main", &profile, Some(agent)).unwrap();

        assert_eq!(
            arguments
                .iter()
                .filter(|argument| *argument == agent)
                .count(),
            1
        );
        assert_eq!(
            arguments
                .iter()
                .filter(|argument| *argument == "-Dauthlibinjector.noLogFile")
                .count(),
            1
        );
        assert!(
            arguments
                .iter()
                .position(|argument| argument == "-Dauthlibinjector.noLogFile")
                .unwrap()
                < arguments
                    .iter()
                    .position(|argument| argument == agent)
                    .unwrap()
        );
        assert!(
            arguments
                .iter()
                .position(|argument| argument == agent)
                .unwrap()
                < arguments
                    .iter()
                    .position(|argument| argument == "example.Main")
                    .unwrap()
        );
    }

    #[test]
    fn microsoft_profiles_reject_the_offline_appearance_agent() {
        let profile = MinecraftLaunchProfile {
            account_id: "microsoft-account".to_string(),
            username: "Player".to_string(),
            uuid: "0123456789abcdef0123456789abcdef".to_string(),
            access_token: "secret".to_string(),
            user_type: "msa",
            account_type: MinecraftLaunchAccountType::Microsoft,
            minecraft_profile_id: Some("0123456789abcdef0123456789abcdef".to_string()),
        };
        let mut arguments = vec!["example.Main".to_string()];
        assert!(insert_appearance_agent(
            &mut arguments,
            "example.Main",
            &profile,
            Some("-javaagent:agent.jar=http://127.0.0.1/")
        )
        .is_err());
    }

    #[test]
    fn validates_client_jar_size_and_sha1_before_readiness() {
        let path = std::env::temp_dir().join(format!("fable-client-{}.jar", uuid::Uuid::new_v4()));
        let mut file = std::fs::File::create(&path).unwrap();
        file.write_all(b"verified-client").unwrap();
        drop(file);
        let hash = format!("{:x}", Sha1::digest(b"verified-client"));
        let valid: super::super::version::DownloadInfo = serde_json::from_value(json!({
            "url": "https://example.invalid/client.jar",
            "size": 15,
            "sha1": hash
        }))
        .unwrap();
        assert!(super::validate_client_jar(&path, &valid).is_ok());
        let invalid: super::super::version::DownloadInfo = serde_json::from_value(json!({
            "url": "https://example.invalid/client.jar",
            "size": 16,
            "sha1": "0000000000000000000000000000000000000000"
        }))
        .unwrap();
        assert!(super::validate_client_jar(&path, &invalid).is_err());
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn verifies_runtime_only_neo_forge_libraries() {
        let root =
            std::env::temp_dir().join(format!("fable-runtime-library-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let relative = "net/neoforged/minecraft-client-patched/26.2.0.88/minecraft-client-patched-26.2.0.88.jar";
        let bytes = b"verified patched client";
        std::fs::create_dir_all(root.join(relative).parent().unwrap()).unwrap();
        std::fs::write(root.join(relative), bytes).unwrap();
        let hash = format!("{:x}", Sha1::digest(bytes));
        let library: super::super::version::RuntimeLibrary = serde_json::from_value(json!({
            "path": relative,
            "sha1": hash,
            "size": bytes.len()
        }))
        .unwrap();
        assert!(validate_runtime_libraries(&root, &[library], "NeoForge").is_ok());
        let invalid: super::super::version::RuntimeLibrary = serde_json::from_value(json!({
            "path": relative,
            "sha1": "0000000000000000000000000000000000000000",
            "size": bytes.len()
        }))
        .unwrap();
        let error = validate_runtime_libraries(&root, &[invalid], "Forge").unwrap_err();
        assert!(error.contains("Forge installation is incomplete"));
        assert!(error.contains("Repair this instance from Library"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn resolves_loader_profile_ids_for_game_version_arguments() {
        let instance: Instance = serde_json::from_value(json!({
            "id":"test", "name":"Test", "minecraftVersion":"1.21.1",
            "loader":"fabric", "loaderVersion":"0.16.14", "javaPath":null,
            "javaVersion":null, "memoryMin":2048, "memoryMax":4096,
            "gameDirectory":"C:/Games/Test", "createdAt":0, "lastPlayed":null,
            "icon":null, "status":"ready", "jvmArgs":[]
        }))
        .unwrap();
        assert_eq!(
            launch_version_name(&instance),
            "fabric-loader-0.16.14-1.21.1"
        );
    }

    #[test]
    fn forge_1201_keeps_profile_identity_and_ignores_parent_client_jar_for_module_discovery() {
        let metadata: VersionMetadata = serde_json::from_value(json!({
            "id":"1.20.1",
            "mainClass":"cpw.mods.bootstraplauncher.BootstrapLauncher",
            "type":"release",
            "assetIndex":{"id":"1.20","sha1":"0000000000000000000000000000000000000000","size":0,"url":"https://example.invalid/index"},
            "downloads":{"client":{"url":"https://example.invalid/client.jar","sha1":"0000000000000000000000000000000000000000","size":0}},
            "libraries":[
                {"name":"cpw.mods:bootstraplauncher:1.1.2","downloads":{"artifact":{"path":"cpw/mods/bootstraplauncher/1.1.2/bootstraplauncher-1.1.2.jar","url":"https://example.invalid/bootstraplauncher.jar","size":0}}},
                {"name":"cpw.mods:securejarhandler:2.1.10","downloads":{"artifact":{"path":"cpw/mods/securejarhandler/2.1.10/securejarhandler-2.1.10.jar","url":"https://example.invalid/securejarhandler.jar","size":0}}},
                {"name":"cpw.mods:bootstraplauncher:1.1.2","downloads":{"artifact":{"path":"cpw/mods/bootstraplauncher/1.1.2/bootstraplauncher-1.1.2.jar","url":"https://example.invalid/bootstraplauncher.jar","size":0}}}
            ],
            "fableRuntimeLibraries":[
                {"path":"net/minecraft/client/1.20.1-20230612.114412/client-1.20.1-20230612.114412-srg.jar","sha1":"0000000000000000000000000000000000000000","size":1}
            ],
            "arguments":{
                "jvm":[
                    "-cp","${classpath}",
                    "-DignoreList=bootstraplauncher,securejarhandler,client-extra,${version_name}.jar",
                    "-DmergeModules=jna-5.10.0.jar,jna-platform-5.10.0.jar",
                    "-DlibraryDirectory=${library_directory}",
                    "-p","${library_directory}/cpw/mods/bootstraplauncher/1.1.2/bootstraplauncher-1.1.2.jar${classpath_separator}${library_directory}/cpw/mods/securejarhandler/2.1.10/securejarhandler-2.1.10.jar",
                    "--add-modules","ALL-MODULE-PATH",
                    "--add-opens","java.base/java.util.jar=cpw.mods.securejarhandler",
                    "--add-exports","java.base/sun.security.util=cpw.mods.securejarhandler"
                ],
                "game":["--launchTarget","forgeclient","--version","${version_name}"]
            },
            "javaVersion":{"majorVersion":17}
        })).unwrap();
        let game_directory = std::env::temp_dir().join("fable-forge-1201-launch");
        let instance: Instance = serde_json::from_value(json!({
            "id":"test-forge-1201",
            "name":"Forge 1.20.1",
            "minecraftVersion":"1.20.1",
            "loader":"forge",
            "loaderVersion":"1.20.1-47.4.28",
            "javaPath":null,
            "javaVersion":null,
            "memoryMin":2048,
            "memoryMax":6144,
            "gameDirectory":game_directory.to_string_lossy(),
            "createdAt":0,
            "lastPlayed":null,
            "icon":null,
            "status":"ready",
            "jvmArgs":[]
        }))
        .unwrap();
        let profile_data = create_profile("Rehan").unwrap();
        let profile = MinecraftLaunchProfile {
            account_id: profile_data.id,
            username: profile_data.username,
            uuid: profile_data.uuid,
            access_token: "0".to_string(),
            user_type: "legacy",
            account_type: MinecraftLaunchAccountType::Offline,
            minecraft_profile_id: None,
        };
        let client_jar = game_directory.join("versions/1.20.1/1.20.1.jar");
        let libraries = game_directory.join("libraries");
        let arguments = build_launch_arguments(
            &metadata,
            &instance,
            &profile,
            &client_jar,
            &libraries,
            &game_directory.join("natives"),
            &game_directory.join("assets"),
        )
        .unwrap();

        let classpath_index = arguments
            .iter()
            .position(|argument| argument == "-cp")
            .unwrap();
        let classpath = &arguments[classpath_index + 1];
        assert!(classpath.contains(&client_jar.to_string_lossy().to_string()));
        assert_eq!(
            classpath.matches("bootstraplauncher-1.1.2.jar").count(),
            1,
            "metadata merges must not duplicate a library on the classpath"
        );
        assert!(!classpath.contains("client-1.20.1-20230612.114412-srg.jar"));
        let module_path_index = arguments
            .iter()
            .position(|argument| argument == "-p")
            .unwrap();
        let module_path = &arguments[module_path_index + 1];
        assert!(module_path.contains("bootstraplauncher-1.1.2.jar"));
        assert!(module_path.contains("securejarhandler-2.1.10.jar"));
        assert!(!module_path.contains("1.20.1.jar"));
        assert!(!module_path.contains("client-1.20.1-20230612.114412-srg.jar"));
        assert!(arguments.contains(
            &"-DignoreList=bootstraplauncher,securejarhandler,client-extra,1.20.1.jar".to_string()
        ));
        assert!(arguments.contains(&"--add-modules".to_string()));
        assert!(arguments.contains(&"ALL-MODULE-PATH".to_string()));
        let version_index = arguments
            .iter()
            .position(|argument| argument == "--version")
            .unwrap();
        assert_eq!(arguments[version_index + 1], "1.20.1-forge-47.4.28");
        assert!(arguments.contains(&"--launchTarget".to_string()));
        assert!(arguments.contains(&"forgeclient".to_string()));
    }

    #[test]
    fn builds_launch_arguments_from_metadata_and_instance_ram() {
        let metadata: VersionMetadata = serde_json::from_value(json!({
            "id":"test-version",
            "mainClass":"example.minecraft.Main",
            "type":"release",
            "assetIndex":{"id":"test-index","sha1":"0000000000000000000000000000000000000000","size":0,"url":"https://example.invalid/index"},
            "downloads":{"client":{"url":"https://example.invalid/client.jar","size":0}},
            "libraries":[
                {"name":"com.google.code.gson:gson:2.10.1","downloads":{"artifact":{"path":"com/google/code/gson/gson/2.10.1/gson-2.10.1.jar","sha1":"b3add478d4382b78ea20b1671390a858002feb6c","size":283367,"url":"https://libraries.minecraft.net/com/google/code/gson/gson/2.10.1/gson-2.10.1.jar"}}},
                {"name":"com.google.code.gson:gson:2.10.1","downloads":{"artifact":{"path":"com/google/code/gson/gson/2.10.1/gson-2.10.1.jar","sha1":"b3add478d4382b78ea20b1671390a858002feb6c","size":283367,"url":"https://libraries.minecraft.net/com/google/code/gson/gson/2.10.1/gson-2.10.1.jar"}}},
                {"name":"net.neoforged:neoforge:test-loader:universal","downloads":{"artifact":{"path":"net/neoforged/neoforge/test-loader/neoforge-test-loader-universal.jar","sha1":"b3add478d4382b78ea20b1671390a858002feb6c","size":283367,"url":"https://maven.neoforged.net/releases/net/neoforged/neoforge/test-loader/neoforge-test-loader-universal.jar"}}}
            ],
            "fableRuntimeLibraries":[{"path":"net/neoforged/minecraft-client-patched/test-loader/minecraft-client-patched-test-loader.jar","sha1":"b3add478d4382b78ea20b1671390a858002feb6c","size":283367}],
            "arguments":{
                    "jvm":["-Djava.library.path=${natives_directory}", "-DignoreList=client-extra,${version_name}.jar", "-cp", "${classpath}", "-DlibraryDirectory=${library_directory}", "-Dneo.classpath=${library_directory}/bootstrap.jar${classpath_separator}${library_directory}/loader.jar"],
                    "game":["--username", "${auth_player_name}", "--uuid", "${auth_uuid}", "--accessToken", "${auth_access_token}", "--userType", "${user_type}", "--gameDir", "${game_directory}", "--version", "${version_name}"]
            },
            "javaVersion":{"majorVersion":21}
        })).unwrap();
        let game_directory = std::env::temp_dir().join("fable-game");
        let instance: Instance = serde_json::from_value(json!({
            "id":uuid::Uuid::new_v4().to_string(),
            "name":"Test Instance",
            "minecraftVersion":"test-version",
            "loader":"neoforge",
            "loaderVersion":"test-loader",
            "javaPath":null,
            "javaVersion":null,
            "memoryMin":2048,
            "memoryMax":6144,
            "gameDirectory":game_directory.to_string_lossy().into_owned(),
            "createdAt":0,
            "lastPlayed":null,
            "icon":null,
            "status":"ready",
            "jvmArgs":["-Xms1G", "-Xmx8G"]
        }))
        .unwrap();
        let offline = create_profile("Rehan").unwrap();
        let profile = MinecraftLaunchProfile {
            account_id: offline.id,
            username: offline.username,
            uuid: offline.uuid,
            access_token: "0".to_string(),
            user_type: "legacy",
            account_type: MinecraftLaunchAccountType::Offline,
            minecraft_profile_id: None,
        };
        let client = game_directory.join("versions/test-version/test-version.jar");
        let libraries = game_directory.join("libraries");
        let natives = game_directory.join("versions/test-version/natives");
        let assets = game_directory.join("assets");

        let arguments = build_launch_arguments(
            &metadata, &instance, &profile, &client, &libraries, &natives, &assets,
        )
        .unwrap();

        assert!(arguments.contains(&"-Xms2048M".to_string()));
        assert!(arguments.contains(&"-Xmx6144M".to_string()));
        assert!(!arguments.contains(&"-Xms1G".to_string()));
        assert!(!arguments.contains(&"-Xmx8G".to_string()));
        assert!(arguments.contains(&"example.minecraft.Main".to_string()));
        assert!(arguments.contains(&"Rehan".to_string()));
        assert!(arguments.contains(&"0".to_string()));
        assert!(arguments.contains(&"legacy".to_string()));
        assert!(arguments.contains(&"-DignoreList=client-extra,test-version.jar".to_string()));
        let version_index = arguments
            .iter()
            .position(|argument| argument == "--version")
            .unwrap();
        assert_eq!(arguments[version_index + 1], "neoforge-test-loader");

        let microsoft_profile = MinecraftLaunchProfile {
            account_id: "xbox-account".to_string(),
            username: "MinecraftUser".to_string(),
            uuid: "12345678-1234-1234-1234-123456789abc".to_string(),
            access_token: "real-minecraft-session-token".to_string(),
            user_type: "msa",
            account_type: MinecraftLaunchAccountType::Microsoft,
            minecraft_profile_id: Some("12345678123412341234123456789abc".to_string()),
        };
        let microsoft_arguments = build_launch_arguments(
            &metadata,
            &instance,
            &microsoft_profile,
            &client,
            &libraries,
            &natives,
            &assets,
        )
        .unwrap();
        for (argument, expected) in [
            ("--username", "MinecraftUser"),
            ("--uuid", "12345678123412341234123456789abc"),
            ("--accessToken", "real-minecraft-session-token"),
        ] {
            let index = microsoft_arguments
                .iter()
                .position(|value| value == argument)
                .unwrap();
            assert_eq!(microsoft_arguments[index + 1], expected);
        }
        assert!(microsoft_arguments.contains(&"msa".to_string()));
        let classpath_index = arguments
            .iter()
            .position(|argument| argument == "-cp")
            .unwrap();
        let gson_path = libraries.join("com/google/code/gson/gson/2.10.1/gson-2.10.1.jar");
        assert_eq!(
            arguments[classpath_index + 1]
                .matches(&gson_path.to_string_lossy().into_owned())
                .count(),
            1
        );
        let universal_path =
            libraries.join("net/neoforged/neoforge/test-loader/neoforge-test-loader-universal.jar");
        assert!(!arguments[classpath_index + 1]
            .contains(&universal_path.to_string_lossy().into_owned()));
        assert!(!arguments[classpath_index + 1].contains("minecraft-client-patched"));
        assert!(arguments.contains(&format!("-DlibraryDirectory={}", libraries.display())));
        let classpath_separator = if cfg!(windows) { ";" } else { ":" };
        assert!(arguments.contains(&format!(
            "-Dneo.classpath={}/bootstrap.jar{}{}{}",
            libraries.display(),
            classpath_separator,
            libraries.display(),
            "/loader.jar"
        )));
        assert!(arguments.contains(&profile.uuid.replace('-', "")));
        assert!(arguments.contains(&"0".to_string()));
        assert!(arguments
            .iter()
            .any(|argument| argument == &format!("-Djava.library.path={}", natives.display())));
        assert!(!arguments.iter().any(|argument| argument.contains("${")));
        assert!(Path::new(&instance.game_directory).is_absolute());
    }
}

pub fn launch_instance(
    app: tauri::AppHandle,
    instance_id: String,
    profile: MinecraftLaunchProfile,
) -> Result<(), String> {
    let _operation_guard = crate::downloads::claim_instance_operation(&instance_id)?;
    if crate::downloads::is_install_active(&instance_id) {
        return Err(
            "Wait for content downloads or installation to finish before launching this instance."
                .to_string(),
        );
    }
    if process::get_running_instances()
        .iter()
        .any(|running| running.instance_id == instance_id)
    {
        return Err("This instance is already running.".to_string());
    }
    crate::discord_presence::set_preparing_instance_from_app(&app, instance_id.clone());
    let mut launch_session_id = None;
    let result = (|| {
        let instance = crate::instances::get_instances(app.clone())?
            .into_iter()
            .find(|instance| instance.id == instance_id)
            .ok_or_else(|| "Minecraft instance was not found.".to_string())?;
        if instance.version_policy != crate::instances::MinecraftVersionPolicy::Pinned
            && !instance.version_resolved
        {
            return Err(
                "This managed Minecraft version has not been verified. Check for Minecraft version updates before launching."
                    .to_string(),
            );
        }
        if instance.status != crate::instances::InstanceStatus::Ready {
            return Err("Minecraft is not installed for this instance.".to_string());
        }
        crate::instances::worlds::backup_snapshot_worlds_before_launch(
            &app,
            &instance.id,
            &instance.minecraft_version,
        )?;
        let session_id = process::create_console_session(
            &app,
            &instance.id,
            &instance.name,
            &instance.minecraft_version,
            instance.loader.display_name(),
            instance.loader_version.as_deref(),
        )?;
        launch_session_id = Some(session_id.clone());
        let _ = app.emit(
            "minecraft-launching",
            process::RunningInstance {
                instance_id: instance_id.clone(),
                session_id: Some(session_id.clone()),
                state: "launching".to_string(),
            },
        );
        let prepared_appearance = match super::appearance::prepare_instance_appearance(
            &app, &instance, &profile,
        ) {
            Ok(prepared) => prepared,
            Err(error) => {
                let message = format!(
                        "Fable could not prepare the offline skin or cape provider ({error}). Minecraft will still launch without this local appearance."
                    );
                eprintln!("Minecraft appearance not applied for {instance_id}: {message}");
                let _ = app.emit(
                    "minecraft-appearance-warning",
                    serde_json::json!({"instanceId": instance_id, "message": message}),
                );
                None
            }
        };
        let appearance_agent = prepared_appearance
            .as_ref()
            .map(|prepared| prepared.agent_argument.as_str());
        let command = match prepare_launch(&app, &instance, &profile, appearance_agent) {
            Ok(command) => command,
            Err(error) => {
                let _ = crate::instances::set_instance_status(
                    &app,
                    &instance.id,
                    crate::instances::InstanceStatus::Failed,
                );
                return Err(error);
            }
        };
        if let Err(error) = process::start_process(
            app.clone(),
            instance.id.clone(),
            session_id,
            instance.name.clone(),
            instance.minecraft_version.clone(),
            instance.loader.display_name().to_string(),
            instance.loader_version.clone(),
            command.java_executable,
            command.java_major,
            instance.memory_min,
            instance.memory_max,
            command.arguments,
            command.game_directory,
            prepared_appearance.map(super::appearance::PreparedOfflineAppearance::into_server),
        ) {
            let _ = crate::instances::set_instance_status(
                &app,
                &instance.id,
                crate::instances::InstanceStatus::Failed,
            );
            return Err(error);
        }
        if let Err(error) = crate::instances::mark_instance_played(&app, &instance.id) {
            eprintln!("Minecraft started, but last-played time could not be saved: {error}");
        }
        Ok(())
    })();
    if let Err(message) = &result {
        crate::discord_presence::launch_failed_from_app(&app, instance_id.clone());
        process::record_launch_failure(&app, &instance_id, launch_session_id.as_deref(), message);
        eprintln!("Minecraft launch failed for {instance_id}: {message}");
        let _ = app.emit(
            "minecraft-error",
            serde_json::json!({"instanceId": instance_id, "message": message}),
        );
    }
    result
}
