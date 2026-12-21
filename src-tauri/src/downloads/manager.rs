// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use super::progress::ProgressReporter;
use futures_util::{stream, StreamExt, TryStreamExt};
use sha1::{Digest, Sha1};
use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use tauri::AppHandle;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const MAX_PARALLEL_DOWNLOADS: usize = 6;
const MAX_ATTEMPTS: usize = 3;
const MAX_DOWNLOAD_BYTES: u64 = 4 * 1024 * 1024 * 1024;
const MAX_JAVA_DOWNLOAD_BYTES: u64 = 1024 * 1024 * 1024;

static ACTIVE_INSTALLS: OnceLock<Mutex<HashMap<String, ActiveInstall>>> = OnceLock::new();
static ACTIVE_INSTANCE_OPERATIONS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();

struct ActiveInstall {
    cancellation: CancellationToken,
    _operation_guard: InstanceOperationGuard,
}

pub struct InstanceOperationGuard {
    instance_id: String,
}

impl Drop for InstanceOperationGuard {
    fn drop(&mut self) {
        if let Some(operations) = ACTIVE_INSTANCE_OPERATIONS.get() {
            if let Ok(mut operations) = operations.lock() {
                operations.remove(&self.instance_id);
            }
        }
    }
}

#[derive(Debug, Clone)]
pub struct DownloadSpec {
    pub url: String,
    pub fallback_urls: Vec<String>,
    pub url_policy: DownloadUrlPolicy,
    pub target: PathBuf,
    pub sha1: Option<String>,
    pub size: u64,
    pub phase: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DownloadUrlPolicy {
    Minecraft,
    Fabric,
    Forge,
    NeoForge,
    Quilt,
    Temurin,
    Zulu,
    Modrinth,
}

struct TempDownloadFile(PathBuf);

impl Drop for TempDownloadFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn max_download_bytes(policy: DownloadUrlPolicy) -> u64 {
    match policy {
        DownloadUrlPolicy::Temurin | DownloadUrlPolicy::Zulu => MAX_JAVA_DOWNLOAD_BYTES,
        _ => MAX_DOWNLOAD_BYTES,
    }
}

pub fn register_install(instance_id: &str) -> Result<CancellationToken, String> {
    let operation_guard = claim_instance_operation(instance_id)?;
    let installs = ACTIVE_INSTALLS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut installs = installs
        .lock()
        .map_err(|_| "Unable to start installation.".to_string())?;
    if installs.contains_key(instance_id) {
        return Err("This instance is already installing.".to_string());
    }
    let token = CancellationToken::new();
    installs.insert(
        instance_id.to_string(),
        ActiveInstall {
            cancellation: token.clone(),
            _operation_guard: operation_guard,
        },
    );
    Ok(token)
}

pub fn claim_instance_operation(instance_id: &str) -> Result<InstanceOperationGuard, String> {
    let operations = ACTIVE_INSTANCE_OPERATIONS.get_or_init(|| Mutex::new(HashSet::new()));
    let mut operations = operations
        .lock()
        .map_err(|_| "Unable to claim this Minecraft instance.".to_string())?;
    if !operations.insert(instance_id.to_string()) {
        return Err("This instance is already installing or launching.".to_string());
    }
    Ok(InstanceOperationGuard {
        instance_id: instance_id.to_string(),
    })
}

pub fn unregister_install(instance_id: &str) {
    let removed = ACTIVE_INSTALLS
        .get()
        .and_then(|installs| installs.lock().ok())
        .and_then(|mut installs| installs.remove(instance_id));
    drop(removed);
}

pub fn is_install_active(instance_id: &str) -> bool {
    ACTIVE_INSTALLS
        .get()
        .and_then(|installs| installs.lock().ok())
        .is_some_and(|installs| installs.contains_key(instance_id))
}

pub fn cancel_install(instance_id: &str) -> bool {
    let Some(installs) = ACTIVE_INSTALLS.get() else {
        return false;
    };
    let Ok(installs) = installs.lock() else {
        return false;
    };
    if let Some(install) = installs.get(instance_id) {
        install.cancellation.cancel();
        true
    } else {
        false
    }
}

fn validate_target(path: &Path) -> Result<(), String> {
    if path
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err("Minecraft metadata contained an unsafe file path.".to_string());
    }
    Ok(())
}

async fn file_sha1(path: &Path) -> Result<(String, u64), String> {
    let mut file = tokio::fs::File::open(path)
        .await
        .map_err(|error| error.to_string())?;
    let mut hasher = Sha1::new();
    let mut buffer = vec![0; 64 * 1024];
    let mut size = 0u64;
    loop {
        let read = file
            .read(&mut buffer)
            .await
            .map_err(|error| error.to_string())?;
        if read == 0 {
            break;
        }
        size += read as u64;
        hasher.update(&buffer[..read]);
    }
    Ok((format!("{:x}", hasher.finalize()), size))
}

async fn is_valid_cached_file(spec: &DownloadSpec) -> bool {
    if !spec.target.is_file() {
        return false;
    }
    if let Some(expected_hash) = &spec.sha1 {
        return file_sha1(&spec.target).await.is_ok_and(|(actual, size)| {
            actual.eq_ignore_ascii_case(expected_hash) && (spec.size == 0 || size == spec.size)
        });
    }
    tokio::fs::metadata(&spec.target)
        .await
        .is_ok_and(|metadata| spec.size == 0 || metadata.len() == spec.size)
}

async fn download_one(
    spec: DownloadSpec,
    reporter: std::sync::Arc<ProgressReporter>,
    cancellation: CancellationToken,
) -> Result<(), String> {
    validate_target(&spec.target)?;
    let max_download_bytes = max_download_bytes(spec.url_policy);
    if spec.size > max_download_bytes {
        return Err("Download metadata exceeds the accepted file size limit.".to_string());
    }
    let urls = std::iter::once(spec.url.as_str())
        .chain(spec.fallback_urls.iter().map(String::as_str))
        .collect::<Vec<_>>();
    if urls
        .iter()
        .any(|url| crate::downloads::validate_download_url(url, spec.url_policy).is_err())
    {
        return Err("Download metadata contained an unsupported or insecure URL.".to_string());
    }
    if is_valid_cached_file(&spec).await {
        reporter.advance(spec.size, &spec.phase, &spec.target.to_string_lossy());
        return Ok(());
    }
    if let Some(parent) = spec.target.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|error| error.to_string())?;
    }

    let mut last_error = "Download failed after retrying.".to_string();
    for url in urls {
        for attempt in 1..=MAX_ATTEMPTS {
            if cancellation.is_cancelled() {
                return Err("Installation cancelled.".to_string());
            }
            let temp_path = spec
                .target
                .with_extension(format!("{}.part", Uuid::new_v4()));
            let _temp_file = TempDownloadFile(temp_path.clone());
            let mut downloaded_this_attempt = 0u64;
            let result = async {
                let response = tokio::select! {
                    _ = cancellation.cancelled() => return Err("Installation cancelled.".to_string()),
                    response = crate::downloads::get_download_response(url, spec.url_policy) => response?,
                }
                .error_for_status()
                .map_err(|_| "Provider download returned an unsuccessful status.".to_string())?;
                if response
                    .content_length()
                    .is_some_and(|size| size > max_download_bytes)
                {
                    return Err("Provider response exceeds the accepted file size limit.".to_string());
                }
                let mut stream = response.bytes_stream();
                let mut file = tokio::fs::File::create(&temp_path).await.map_err(|error| {
                    format!(
                        "Unable to create staged download {}: {error}",
                        temp_path.display()
                    )
                })?;
                let mut hasher = Sha1::new();
                loop {
                    let next = tokio::select! {
                        _ = cancellation.cancelled() => return Err("Installation cancelled.".to_string()),
                        next = stream.next() => next,
                    };
                    let Some(chunk) = next else { break; };
                    let chunk = chunk.map_err(|_| "Reading the provider download failed.".to_string())?;
                    let next_size = downloaded_this_attempt.saturating_add(chunk.len() as u64);
                    if next_size > max_download_bytes {
                        return Err("Provider response exceeds the accepted file size limit.".to_string());
                    }
                    file.write_all(&chunk).await.map_err(|error| {
                        format!(
                            "Writing staged download {} failed: {error}",
                            temp_path.display()
                        )
                    })?;
                    hasher.update(&chunk);
                    downloaded_this_attempt = next_size;
                    reporter.advance(chunk.len() as u64, &spec.phase, &spec.target.to_string_lossy());
                }
                file.sync_all().await.map_err(|error| {
                    format!(
                        "Flushing staged download {} failed: {error}",
                        temp_path.display()
                    )
                })?;
                if spec.size > 0 && downloaded_this_attempt != spec.size {
                    return Err(format!(
                        "Downloaded file had size {downloaded_this_attempt}; expected {} bytes.",
                        spec.size
                    ));
                }
                if let Some(expected_hash) = &spec.sha1 {
                    let actual_hash = format!("{:x}", hasher.finalize());
                    if !actual_hash.eq_ignore_ascii_case(expected_hash) {
                        return Err(format!(
                            "Downloaded file failed SHA-1 verification: expected {expected_hash}, received {actual_hash}."
                        ));
                    }
                }
                Ok::<(), String>(())
            }
            .await;

            match result {
                Ok(()) => {
                    if let Err(error) = crate::system::atomic_replace(&temp_path, &spec.target) {
                        if is_valid_cached_file(&spec).await {
                            return Ok(());
                        }
                        return Err(error.to_string());
                    }
                    return Ok(());
                }
                Err(error) => {
                    reporter.rewind(downloaded_this_attempt);
                    if cancellation.is_cancelled() {
                        return Err("Installation cancelled.".to_string());
                    }
                    last_error = format!("{error} (target: {})", spec.target.display());
                    if attempt == MAX_ATTEMPTS {
                        eprintln!(
                            "Download failed after {MAX_ATTEMPTS} attempts for target {}: {last_error}",
                            spec.target.display()
                        );
                    }
                }
            }
        }
    }
    Err(format!(
        "Download failed after retrying all available URLs: {last_error}"
    ))
}

pub async fn download_files(
    app: AppHandle,
    instance_id: String,
    specs: Vec<DownloadSpec>,
    cancellation: CancellationToken,
) -> Result<(), String> {
    let total = specs.iter().map(|spec| spec.size).sum();
    let max_parallel_downloads = crate::settings::download_concurrency(&app);
    let reporter = ProgressReporter::new(app, instance_id, total);
    stream::iter(specs)
        .map(|spec| {
            let reporter = reporter.clone();
            let cancellation = cancellation.clone();
            async move { download_one(spec, reporter, cancellation).await }
        })
        .buffer_unordered(max_parallel_downloads)
        .try_collect::<Vec<_>>()
        .await?;
    Ok(())
}

pub async fn missing_download_bytes(specs: &[DownloadSpec]) -> u64 {
    stream::iter(specs.iter().cloned())
        .map(|spec| async move {
            if is_valid_cached_file(&spec).await {
                0
            } else {
                spec.size
            }
        })
        .buffer_unordered(MAX_PARALLEL_DOWNLOADS)
        .collect::<Vec<_>>()
        .await
        .into_iter()
        .fold(0u64, u64::saturating_add)
}

#[cfg(test)]
mod tests {
    use super::{
        claim_instance_operation, is_valid_cached_file, max_download_bytes, register_install,
        unregister_install, DownloadSpec, DownloadUrlPolicy, TempDownloadFile, MAX_DOWNLOAD_BYTES,
        MAX_JAVA_DOWNLOAD_BYTES,
    };
    use sha1::{Digest, Sha1};
    use uuid::Uuid;

    #[tokio::test]
    async fn reuses_only_existing_artifacts_that_match_metadata() {
        let root = std::env::temp_dir().join(format!("fable-download-cache-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let target = root.join("artifact.jar");
        let bytes = b"verified artifact";
        std::fs::write(&target, bytes).unwrap();
        let valid_spec = DownloadSpec {
            url: "https://example.invalid/artifact.jar".to_string(),
            fallback_urls: Vec::new(),
            url_policy: DownloadUrlPolicy::Minecraft,
            target: target.clone(),
            sha1: Some(format!("{:x}", Sha1::digest(bytes))),
            size: bytes.len() as u64,
            phase: "test".to_string(),
        };
        assert!(is_valid_cached_file(&valid_spec).await);

        let mut wrong_hash = valid_spec.clone();
        wrong_hash.sha1 = Some("0000000000000000000000000000000000000000".to_string());
        assert!(!is_valid_cached_file(&wrong_hash).await);
        let mut wrong_size = valid_spec.clone();
        wrong_size.size = bytes.len() as u64 + 1;
        assert!(!is_valid_cached_file(&wrong_size).await);

        std::fs::remove_file(&target).unwrap();
        assert!(!is_valid_cached_file(&valid_spec).await);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn download_limits_preserve_large_content_while_bounding_java_archives() {
        assert_eq!(
            max_download_bytes(DownloadUrlPolicy::Modrinth),
            MAX_DOWNLOAD_BYTES
        );
        assert_eq!(
            max_download_bytes(DownloadUrlPolicy::Minecraft),
            MAX_DOWNLOAD_BYTES
        );
        assert_eq!(
            max_download_bytes(DownloadUrlPolicy::Temurin),
            MAX_JAVA_DOWNLOAD_BYTES
        );
        assert_eq!(
            max_download_bytes(DownloadUrlPolicy::Zulu),
            MAX_JAVA_DOWNLOAD_BYTES
        );
    }

    #[test]
    fn temporary_download_guard_removes_partial_files_on_drop() {
        let root = std::env::temp_dir().join(format!("fable-download-part-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join("artifact.part");
        std::fs::write(&path, b"partial").unwrap();
        {
            let _guard = TempDownloadFile(path.clone());
        }
        assert!(!path.exists());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn launch_and_install_claims_are_mutually_exclusive_per_instance() {
        let instance_id = Uuid::new_v4().to_string();

        let launch_guard = claim_instance_operation(&instance_id).unwrap();
        assert!(register_install(&instance_id).is_err());
        drop(launch_guard);

        register_install(&instance_id).unwrap();
        assert!(claim_instance_operation(&instance_id).is_err());
        unregister_install(&instance_id);
    }
}
