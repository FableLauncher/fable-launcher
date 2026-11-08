use crate::instances::{LoaderVersion, MinecraftLoader};
use crate::minecraft::MinecraftVersion;
use reqwest::StatusCode;
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use std::time::Instant;
use tokio_util::sync::CancellationToken;

mod providers;
pub use providers::install_selected_loader;
use providers::LoaderProvider;
pub(crate) use providers::{
    client_class_file_major, validate_asm_class_file_major, verify_cached_forge_artifacts,
};

const FABRIC_META: &str = "https://meta.fabricmc.net/v2";
const QUILT_META: &str = "https://meta.quiltmc.org/v3";
const FORGE_PROMOTIONS: &str =
    "https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json";
const NEOFORGE_VERSIONS: &str =
    "https://maven.neoforged.net/api/maven/versions/releases/net/neoforged/neoforge";
const FABRIC_GAME_VERSIONS: &str = "https://meta.fabricmc.net/v2/versions/game";
const QUILT_GAME_VERSIONS: &str = "https://meta.quiltmc.org/v3/versions/game";
const MAX_METADATA_BODY_BYTES: usize = 8 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES: usize = 512;
const METADATA_REQUEST_ATTEMPTS: usize = 3;
const METADATA_CACHE_TTL: Duration = Duration::from_secs(6 * 60 * 60);

static METADATA_CACHE: OnceLock<Mutex<HashMap<String, (Instant, serde_json::Value)>>> =
    OnceLock::new();

#[derive(Debug, Deserialize, Serialize)]
struct LoaderInfo {
    version: String,
    #[serde(default)]
    stable: bool,
}

#[derive(Debug, Deserialize, Serialize)]
struct LoaderResponse {
    loader: LoaderInfo,
}

#[derive(Debug, Deserialize, Serialize)]
struct GameVersionInfo {
    version: String,
}

#[derive(Debug, Deserialize, Serialize)]
struct QuiltLoaderInfo {
    loader: QuiltLoaderDetails,
}

#[derive(Debug, Deserialize, Serialize)]
struct QuiltLoaderDetails {
    version: String,
}

#[derive(Debug, Deserialize, Serialize)]
struct ForgePromotions {
    promos: HashMap<String, String>,
}

#[derive(Debug, Deserialize, Serialize)]
struct NeoForgeVersions {
    versions: Vec<String>,
}

fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(60))
        .user_agent(concat!("Fable Launcher/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|error| error.to_string())
}

async fn json<T: DeserializeOwned>(url: &str) -> Result<T, String> {
    json_with_cancellation(url, None).await
}

async fn cached_json<T: DeserializeOwned + Serialize>(
    cache_key: &str,
    url: &str,
    refresh: bool,
    cancellation: Option<&CancellationToken>,
) -> Result<T, String> {
    let cache = METADATA_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if !refresh {
        if let Some((created, value)) = cache
            .lock()
            .map_err(|_| "Metadata cache is unavailable.".to_string())?
            .get(cache_key)
        {
            if created.elapsed() < METADATA_CACHE_TTL {
                return serde_json::from_value(value.clone())
                    .map_err(|error| format!("Cached loader metadata is invalid: {error}"));
            }
        }
    }
    let value: T = json_with_cancellation(url, cancellation).await?;
    let serialized = serde_json::to_value(&value)
        .map_err(|error| format!("Loader metadata could not be cached: {error}"))?;
    cache
        .lock()
        .map_err(|_| "Metadata cache is unavailable.".to_string())?
        .insert(cache_key.to_string(), (Instant::now(), serialized));
    Ok(value)
}

async fn json_with_cancellation<T: DeserializeOwned>(
    url: &str,
    cancellation: Option<&CancellationToken>,
) -> Result<T, String> {
    let http = client()?;
    let endpoint = reqwest::Url::parse(url)
        .map(|url| format!("{}{}", url.host_str().unwrap_or("unknown host"), url.path()))
        .unwrap_or_else(|_| "invalid metadata URL".to_string());
    let mut last_transient_error = None;

    for attempt in 1..=METADATA_REQUEST_ATTEMPTS {
        if cancellation.is_some_and(CancellationToken::is_cancelled) {
            return Err("Installation cancelled.".to_string());
        }
        let request = http
            .get(url)
            .header(reqwest::header::ACCEPT, "application/json")
            .send();
        let response = match cancellation {
            Some(token) => tokio::select! {
                _ = token.cancelled() => return Err("Installation cancelled.".to_string()),
                result = request => result,
            },
            None => request.await,
        };
        let response = match response {
            Ok(response) => response,
            Err(error) => {
                let message = format!(
                    "request transport failed ({})",
                    safe_reqwest_category(&error)
                );
                log_metadata_diagnostic(&endpoint, attempt, None, None, &message);
                last_transient_error = Some(message);
                if attempt < METADATA_REQUEST_ATTEMPTS {
                    metadata_retry_delay(attempt, cancellation, None).await?;
                    continue;
                }
                break;
            }
        };

        let status = response.status();
        let content_type = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .map(str::to_string);
        let retry_after = response
            .headers()
            .get(reqwest::header::RETRY_AFTER)
            .and_then(|value| value.to_str().ok())
            .map(str::to_string);
        let is_json = content_type.as_deref().is_some_and(is_json_content_type);
        let max_body = if status.is_success() {
            MAX_METADATA_BODY_BYTES
        } else {
            MAX_ERROR_BODY_BYTES
        };
        let body_result = read_response_body(response, max_body, cancellation).await;
        let body = match body_result {
            Ok(body) => body,
            Err(error) => {
                if cancellation.is_some_and(CancellationToken::is_cancelled) {
                    return Err("Installation cancelled.".to_string());
                }
                if !status.is_success() {
                    let category = if content_type
                        .as_deref()
                        .and_then(|value| value.split(';').next())
                        .is_some_and(|value| value.trim().eq_ignore_ascii_case("text/html"))
                    {
                        "HTML/error page".to_string()
                    } else {
                        http_failure_category(status, content_type.as_deref(), &[])
                    };
                    log_metadata_diagnostic(
                        &endpoint,
                        attempt,
                        Some(status),
                        content_type.as_deref(),
                        &format!("{category}; error body omitted or truncated"),
                    );
                    if (status.is_server_error()
                        || status == StatusCode::TOO_MANY_REQUESTS
                        || status == StatusCode::REQUEST_TIMEOUT)
                        && attempt < METADATA_REQUEST_ATTEMPTS
                    {
                        last_transient_error =
                            Some(format!("HTTP {} ({category})", status.as_u16()));
                        metadata_retry_delay(attempt, cancellation, retry_after.as_deref()).await?;
                        continue;
                    }
                    return Err(format!(
                        "Loader metadata API returned HTTP {} ({category}).",
                        status.as_u16()
                    ));
                }
                if error.starts_with("response exceeded") {
                    return Err(format!("Loader metadata API {error}."));
                }
                log_metadata_diagnostic(
                    &endpoint,
                    attempt,
                    Some(status),
                    content_type.as_deref(),
                    &error,
                );
                if attempt < METADATA_REQUEST_ATTEMPTS {
                    last_transient_error = Some(format!("response body transfer failed: {error}"));
                    metadata_retry_delay(attempt, cancellation, retry_after.as_deref()).await?;
                    continue;
                }
                return Err(format!(
                    "Loader metadata response body could not be read after {attempt} attempts ({error})."
                ));
            }
        };

        if status.is_server_error()
            || status == StatusCode::TOO_MANY_REQUESTS
            || status == StatusCode::REQUEST_TIMEOUT
        {
            let category = http_failure_category(status, content_type.as_deref(), &body);
            let message = format!("HTTP {} ({category})", status.as_u16());
            log_metadata_diagnostic(
                &endpoint,
                attempt,
                Some(status),
                content_type.as_deref(),
                &message,
            );
            if attempt < METADATA_REQUEST_ATTEMPTS {
                last_transient_error = Some(message);
                metadata_retry_delay(attempt, cancellation, retry_after.as_deref()).await?;
                continue;
            }
            return Err(format!(
                "Loader metadata API returned HTTP {} ({category}) after {attempt} attempts.",
                status.as_u16()
            ));
        }
        if !status.is_success() {
            let category = http_failure_category(status, content_type.as_deref(), &body);
            log_metadata_diagnostic(
                &endpoint,
                attempt,
                Some(status),
                content_type.as_deref(),
                &category,
            );
            return Err(format!(
                "Loader metadata API returned HTTP {} ({category}).",
                status.as_u16()
            ));
        }
        if body.is_empty() {
            let message = "successful response had an empty body";
            log_metadata_diagnostic(
                &endpoint,
                attempt,
                Some(status),
                content_type.as_deref(),
                message,
            );
            return Err("Loader metadata API returned an empty response.".to_string());
        }
        if !is_json {
            let category = if body.trim_ascii_start().starts_with(b"<") {
                "HTML or proxy error page"
            } else {
                "unexpected non-JSON response"
            };
            log_metadata_diagnostic(
                &endpoint,
                attempt,
                Some(status),
                content_type.as_deref(),
                category,
            );
            return Err(format!(
                "Loader metadata API returned {category} (content-type: {}).",
                content_type.as_deref().unwrap_or("missing")
            ));
        }

        let json_value = match serde_json::from_slice::<serde_json::Value>(&body) {
            Ok(value) => value,
            Err(error) => {
                let message = format!(
                    "malformed JSON at line {}, column {}",
                    error.line(),
                    error.column()
                );
                log_metadata_diagnostic(
                    &endpoint,
                    attempt,
                    Some(status),
                    content_type.as_deref(),
                    &message,
                );
                return Err(format!("Loader metadata API returned {message}."));
            }
        };

        match serde_json::from_value::<T>(json_value) {
            Ok(value) => {
                log_metadata_diagnostic(
                    &endpoint,
                    attempt,
                    Some(status),
                    content_type.as_deref(),
                    &format!("JSON response validated ({} bytes)", body.len()),
                );
                return Ok(value);
            }
            Err(error) => {
                let message = format!("schema mismatch: {error}");
                log_metadata_diagnostic(
                    &endpoint,
                    attempt,
                    Some(status),
                    content_type.as_deref(),
                    &message,
                );
                return Err(format!(
                    "Loader metadata API returned {message} for {endpoint}."
                ));
            }
        }
    }

    Err(format!(
        "Loader metadata request failed after {METADATA_REQUEST_ATTEMPTS} attempts: {}.",
        last_transient_error.unwrap_or_else(|| "unknown transient failure".to_string())
    ))
}

fn is_json_content_type(content_type: &str) -> bool {
    let media_type = content_type
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    media_type == "application/json" || media_type.ends_with("+json")
}

fn http_failure_category(status: StatusCode, content_type: Option<&str>, body: &[u8]) -> String {
    if body.is_empty() {
        return "empty error response".to_string();
    }
    if body.trim_ascii_start().starts_with(b"<") {
        return "HTML/error page".to_string();
    }
    if content_type.is_some_and(is_json_content_type) {
        return format!(
            "JSON API error; content-type {}",
            content_type.unwrap_or_default()
        );
    }
    format!(
        "non-JSON API error; content-type {}",
        content_type.unwrap_or(if status.is_server_error() {
            "missing"
        } else {
            "unspecified"
        })
    )
}

fn safe_reqwest_category(error: &reqwest::Error) -> &'static str {
    if error.is_timeout() {
        "timeout"
    } else if error.is_connect() {
        "connection failure"
    } else if error.is_request() {
        "request failure"
    } else {
        "response transfer failure"
    }
}

fn log_metadata_diagnostic(
    endpoint: &str,
    attempt: usize,
    status: Option<StatusCode>,
    content_type: Option<&str>,
    detail: &str,
) {
    #[cfg(debug_assertions)]
    eprintln!(
        "Loader metadata: endpoint={endpoint}, attempt={attempt}, status={}, content_type={}, detail={detail}",
        status.map_or_else(|| "unavailable".to_string(), |status| status.as_u16().to_string()),
        content_type.unwrap_or("missing"),
    );
    #[cfg(not(debug_assertions))]
    let _ = (endpoint, attempt, status, content_type, detail);
}

async fn metadata_retry_delay(
    attempt: usize,
    cancellation: Option<&CancellationToken>,
    retry_after: Option<&str>,
) -> Result<(), String> {
    let delay = retry_after
        .and_then(|value| value.parse::<u64>().ok())
        .map(|seconds| Duration::from_secs(seconds.min(30)))
        .unwrap_or_else(|| Duration::from_millis(250 * 2_u64.pow((attempt - 1) as u32)));
    match cancellation {
        Some(token) => tokio::select! {
            _ = token.cancelled() => Err("Installation cancelled.".to_string()),
            _ = tokio::time::sleep(delay) => Ok(()),
        },
        None => {
            tokio::time::sleep(delay).await;
            Ok(())
        }
    }
}

async fn read_response_body(
    mut response: reqwest::Response,
    max_bytes: usize,
    cancellation: Option<&CancellationToken>,
) -> Result<Vec<u8>, String> {
    let mut body = Vec::new();
    loop {
        let chunk = match cancellation {
            Some(token) => tokio::select! {
                _ = token.cancelled() => return Err("Installation cancelled.".to_string()),
                result = response.chunk() => result,
            },
            None => response.chunk().await,
        }
        .map_err(|error| {
            format!(
                "response body transfer failed ({})",
                safe_reqwest_category(&error)
            )
        })?;
        let Some(chunk) = chunk else {
            return Ok(body);
        };
        if body.len().saturating_add(chunk.len()) > max_bytes {
            return Err(format!(
                "response exceeded the {max_bytes}-byte metadata limit"
            ));
        }
        body.extend_from_slice(&chunk);
    }
}

pub struct LoaderService;

impl LoaderService {
    pub async fn compatible_minecraft_versions(
        minecraft_versions: &[MinecraftVersion],
        loader: MinecraftLoader,
        refresh: bool,
    ) -> Result<Vec<MinecraftVersion>, String> {
        if loader.is_vanilla() {
            return Ok(minecraft_versions.to_vec());
        }
        let supported = match loader {
            MinecraftLoader::Fabric => {
                let metadata: Vec<GameVersionInfo> =
                    cached_json("fabric-game-versions", FABRIC_GAME_VERSIONS, refresh, None)
                        .await?;
                metadata
                    .into_iter()
                    .map(|entry| entry.version)
                    .collect::<HashSet<_>>()
            }
            MinecraftLoader::Quilt => {
                let metadata: Vec<GameVersionInfo> =
                    cached_json("quilt-game-versions", QUILT_GAME_VERSIONS, refresh, None)
                        .await
                        .map_err(|error| format!("Quilt game metadata request failed: {error}"))?;
                metadata
                    .into_iter()
                    .map(|entry| entry.version)
                    .collect::<HashSet<_>>()
            }
            MinecraftLoader::Forge => {
                let metadata: ForgePromotions =
                    cached_json("forge-promotions", FORGE_PROMOTIONS, refresh, None).await?;
                forge_minecraft_version_ids(&metadata.promos)
            }
            MinecraftLoader::NeoForge => {
                let metadata: NeoForgeVersions =
                    cached_json("neoforge-versions", NEOFORGE_VERSIONS, refresh, None).await?;
                return Ok(
                    neoforge_minecraft_version_ids(minecraft_versions, &metadata.versions)
                        .into_iter()
                        .filter_map(|id| {
                            minecraft_versions
                                .iter()
                                .find(|version| version.id == id)
                                .cloned()
                        })
                        .collect(),
                );
            }
            MinecraftLoader::Vanilla => unreachable!(),
        };
        Ok(filter_minecraft_versions_by_ids(
            minecraft_versions,
            &supported,
        ))
    }

    pub async fn compatible_minecraft_version_ids(
        minecraft_versions: &[MinecraftVersion],
    ) -> Result<Vec<String>, String> {
        let metadata: NeoForgeVersions = json(NEOFORGE_VERSIONS).await?;
        Ok(neoforge_minecraft_version_ids(
            minecraft_versions,
            &metadata.versions,
        ))
    }

    pub async fn validate_version(
        minecraft_version: &str,
        loader: MinecraftLoader,
        loader_version: &str,
    ) -> Result<(), String> {
        Self::validate_version_with_cancellation(minecraft_version, loader, loader_version, None)
            .await
    }

    pub(crate) async fn validate_version_cancellable(
        minecraft_version: &str,
        loader: MinecraftLoader,
        loader_version: &str,
        cancellation: &CancellationToken,
    ) -> Result<(), String> {
        Self::validate_version_with_cancellation(
            minecraft_version,
            loader,
            loader_version,
            Some(cancellation),
        )
        .await
    }

    async fn validate_version_with_cancellation(
        minecraft_version: &str,
        loader: MinecraftLoader,
        loader_version: &str,
        cancellation: Option<&CancellationToken>,
    ) -> Result<(), String> {
        if loader == MinecraftLoader::Forge {
            let compatible = Self::forge(minecraft_version, false).await?;
            if !metadata_contains_requested_version(
                &compatible,
                minecraft_version,
                &MinecraftLoader::Forge,
                loader_version,
            ) {
                return Err(format!(
                    "The selected Forge version is not published for Minecraft {minecraft_version}."
                ));
            }
            return match cancellation {
                Some(cancellation) => {
                    providers::validate_forge_version_with_cancellation(
                        minecraft_version,
                        loader_version,
                        Some(cancellation),
                    )
                    .await
                }
                None => providers::validate_forge_version(minecraft_version, loader_version).await,
            };
        }
        let compatible = Self::compatible_versions_with_cancellation(
            minecraft_version,
            loader.clone(),
            cancellation,
        )
        .await?;
        if metadata_contains_requested_version(
            &compatible,
            minecraft_version,
            &loader,
            loader_version,
        ) {
            Ok(())
        } else {
            Err(format!(
                "The selected {} version is not compatible with Minecraft {}.",
                loader.display_name(),
                minecraft_version
            ))
        }
    }

    pub async fn compatible_versions_with_refresh(
        minecraft_version: &str,
        loader: MinecraftLoader,
        refresh: bool,
    ) -> Result<Vec<LoaderVersion>, String> {
        Self::compatible_versions_with_cancellation_and_refresh(
            minecraft_version,
            loader,
            None,
            refresh,
        )
        .await
    }

    pub async fn compatible_versions(
        minecraft_version: &str,
        loader: MinecraftLoader,
    ) -> Result<Vec<LoaderVersion>, String> {
        Self::compatible_versions_with_refresh(minecraft_version, loader, false).await
    }

    pub(crate) async fn compatible_versions_cancellable(
        minecraft_version: &str,
        loader: MinecraftLoader,
        cancellation: &CancellationToken,
    ) -> Result<Vec<LoaderVersion>, String> {
        Self::compatible_versions_with_cancellation(minecraft_version, loader, Some(cancellation))
            .await
    }

    async fn compatible_versions_with_cancellation(
        minecraft_version: &str,
        loader: MinecraftLoader,
        cancellation: Option<&CancellationToken>,
    ) -> Result<Vec<LoaderVersion>, String> {
        Self::compatible_versions_with_cancellation_and_refresh(
            minecraft_version,
            loader,
            cancellation,
            false,
        )
        .await
    }

    async fn compatible_versions_with_cancellation_and_refresh(
        minecraft_version: &str,
        loader: MinecraftLoader,
        cancellation: Option<&CancellationToken>,
        refresh: bool,
    ) -> Result<Vec<LoaderVersion>, String> {
        if minecraft_version.is_empty()
            || minecraft_version.len() > 64
            || !minecraft_version
                .chars()
                .all(|character| character.is_ascii_alphanumeric() || ".-_".contains(character))
        {
            return Err("Choose a valid Minecraft version before selecting a loader.".to_string());
        }
        match loader {
            MinecraftLoader::Vanilla => {
                providers::VanillaProvider
                    .get_versions(minecraft_version)
                    .await
            }
            MinecraftLoader::Fabric => Self::fabric(minecraft_version, cancellation, refresh).await,
            MinecraftLoader::Forge => Self::forge(minecraft_version, refresh).await,
            MinecraftLoader::NeoForge => Self::neo_forge(minecraft_version, refresh).await,
            MinecraftLoader::Quilt => Self::quilt(minecraft_version, cancellation, refresh).await,
        }
    }

    async fn fabric(
        minecraft_version: &str,
        cancellation: Option<&CancellationToken>,
        refresh: bool,
    ) -> Result<Vec<LoaderVersion>, String> {
        let url = Self::fabric_versions_url(minecraft_version);
        let metadata: Vec<LoaderResponse> = cached_json(&url, &url, refresh, cancellation).await?;
        let mut versions = metadata
            .into_iter()
            .map(|entry| LoaderVersion {
                loader: MinecraftLoader::Fabric,
                minecraft_version: minecraft_version.to_string(),
                version: entry.loader.version,
                stable: entry.loader.stable,
            })
            .collect::<Vec<_>>();
        versions.sort_by(|left, right| compare_loader_versions(&right.version, &left.version));
        Ok(versions)
    }

    fn fabric_versions_url(minecraft_version: &str) -> String {
        format!("{FABRIC_META}/versions/loader/{minecraft_version}")
    }

    async fn quilt(
        minecraft_version: &str,
        cancellation: Option<&CancellationToken>,
        refresh: bool,
    ) -> Result<Vec<LoaderVersion>, String> {
        let url = format!("{QUILT_META}/versions/loader/{minecraft_version}");
        let metadata: Vec<QuiltLoaderInfo> =
            cached_json(&url, &url, refresh, cancellation)
                .await
                .map_err(|error| format!("Quilt loader metadata request failed: {error}"))?;
        let mut versions = metadata
            .into_iter()
            .map(|entry| LoaderVersion {
                loader: MinecraftLoader::Quilt,
                minecraft_version: minecraft_version.to_string(),
                stable: !entry.loader.version.contains('-'),
                version: entry.loader.version,
            })
            .collect::<Vec<_>>();
        versions.sort_by(|left, right| compare_loader_versions(&right.version, &left.version));
        Ok(versions)
    }

    async fn forge(minecraft_version: &str, refresh: bool) -> Result<Vec<LoaderVersion>, String> {
        let metadata: ForgePromotions =
            cached_json("forge-promotions", FORGE_PROMOTIONS, refresh, None).await?;
        let latest_key = format!("{minecraft_version}-latest");
        let recommended_key = format!("{minecraft_version}-recommended");
        let latest = metadata.promos.get(&latest_key);
        let recommended = metadata.promos.get(&recommended_key);
        let mut result = Vec::new();
        if let Some(version) = recommended {
            result.push(LoaderVersion {
                loader: MinecraftLoader::Forge,
                minecraft_version: minecraft_version.to_string(),
                version: format!("{minecraft_version}-{version}"),
                stable: true,
            });
        }
        if let Some(version) = latest {
            let full_version = format!("{minecraft_version}-{version}");
            if !result.iter().any(|entry| entry.version == full_version) {
                result.push(LoaderVersion {
                    loader: MinecraftLoader::Forge,
                    minecraft_version: minecraft_version.to_string(),
                    version: full_version,
                    stable: false,
                });
            }
        }
        Ok(result)
    }

    async fn neo_forge(
        minecraft_version: &str,
        refresh: bool,
    ) -> Result<Vec<LoaderVersion>, String> {
        let metadata: NeoForgeVersions =
            cached_json("neoforge-versions", NEOFORGE_VERSIONS, refresh, None).await?;
        neoforge_versions_from_metadata(minecraft_version, metadata.versions)
    }
}

fn neoforge_versions_from_metadata(
    minecraft_version: &str,
    metadata_versions: Vec<String>,
) -> Result<Vec<LoaderVersion>, String> {
    let prefix = neoforge_prefix(minecraft_version)?;
    let mut versions = metadata_versions
        .into_iter()
        .filter(|version| version.starts_with(&prefix))
        .map(|version| LoaderVersion {
            loader: MinecraftLoader::NeoForge,
            minecraft_version: minecraft_version.to_string(),
            stable: !version.contains('-'),
            version,
        })
        .collect::<Vec<_>>();
    versions.sort_by(|left, right| compare_loader_versions(&right.version, &left.version));
    if versions.is_empty() {
        return Err(format!(
            "Minecraft {minecraft_version} is not supported by NeoForge."
        ));
    }
    Ok(versions)
}

fn forge_minecraft_version_ids(promotions: &HashMap<String, String>) -> HashSet<String> {
    promotions
        .iter()
        .filter(|(_, build)| !build.trim().is_empty())
        .filter_map(|(key, _)| {
            key.strip_suffix("-latest")
                .or_else(|| key.strip_suffix("-recommended"))
                .filter(|version| !version.is_empty())
                .map(str::to_string)
        })
        .collect()
}

fn neoforge_minecraft_version_ids(
    minecraft_versions: &[MinecraftVersion],
    metadata_versions: &[String],
) -> Vec<String> {
    let supported_families = metadata_versions
        .iter()
        .filter_map(|version| {
            let mut parts = version.split('.');
            Some((
                parts.next()?.parse::<u32>().ok()?,
                parts.next()?.parse::<u32>().ok()?,
            ))
        })
        .collect::<std::collections::HashSet<_>>();

    minecraft_versions
        .iter()
        .filter_map(|version| {
            let prefix = neoforge_prefix(&version.id).ok()?;
            let family = prefix
                .trim_end_matches('.')
                .split('.')
                .take(2)
                .collect::<Vec<_>>();
            let family = (
                family.first()?.parse::<u32>().ok()?,
                family.get(1)?.parse::<u32>().ok()?,
            );
            if !supported_families.contains(&family) {
                return None;
            }
            Some(version.id.clone())
        })
        .collect()
}

fn compare_loader_versions(left: &str, right: &str) -> std::cmp::Ordering {
    let (left_core, left_prerelease) = left.split_once('-').unwrap_or((left, ""));
    let (right_core, right_prerelease) = right.split_once('-').unwrap_or((right, ""));
    let left_parts = left_core.split('.').collect::<Vec<_>>();
    let right_parts = right_core.split('.').collect::<Vec<_>>();
    for (left_part, right_part) in left_parts.iter().zip(&right_parts) {
        let ordering = match (left_part.parse::<u64>(), right_part.parse::<u64>()) {
            (Ok(left), Ok(right)) => left.cmp(&right),
            _ => left_part.cmp(right_part),
        };
        if !ordering.is_eq() {
            return ordering;
        }
    }
    let core_order = left_parts.len().cmp(&right_parts.len());
    if !core_order.is_eq() {
        return core_order;
    }
    match (left_prerelease.is_empty(), right_prerelease.is_empty()) {
        (true, false) => std::cmp::Ordering::Greater,
        (false, true) => std::cmp::Ordering::Less,
        _ => compare_numeric_version_components(left_prerelease, right_prerelease),
    }
}

fn compare_numeric_version_components(left: &str, right: &str) -> std::cmp::Ordering {
    let left_parts = left.split(['.', '-']).collect::<Vec<_>>();
    let right_parts = right.split(['.', '-']).collect::<Vec<_>>();
    for (left_part, right_part) in left_parts.iter().zip(&right_parts) {
        let ordering = match (left_part.parse::<u64>(), right_part.parse::<u64>()) {
            (Ok(left), Ok(right)) => left.cmp(&right),
            _ => left_part.cmp(right_part),
        };
        if !ordering.is_eq() {
            return ordering;
        }
    }
    left_parts.len().cmp(&right_parts.len())
}

fn neoforge_prefix(minecraft_version: &str) -> Result<String, String> {
    let parts = minecraft_version.split('.').collect::<Vec<_>>();
    if parts.len() < 2 {
        return Err(
            "NeoForge does not provide metadata for this Minecraft version format.".to_string(),
        );
    }
    let prefix = if parts[0] == "1" {
        format!("{}.{}.", parts[1], parts.get(2).unwrap_or(&"0"))
    } else {
        format!("{}.{}.", parts[0], parts[1])
    };
    Ok(prefix)
}

fn metadata_contains_requested_version(
    versions: &[LoaderVersion],
    minecraft_version: &str,
    loader: &MinecraftLoader,
    loader_version: &str,
) -> bool {
    versions.iter().any(|candidate| {
        &candidate.loader == loader
            && candidate.minecraft_version == minecraft_version
            && candidate.version == loader_version
    })
}

fn filter_minecraft_versions_by_ids(
    minecraft_versions: &[MinecraftVersion],
    supported_ids: &HashSet<String>,
) -> Vec<MinecraftVersion> {
    minecraft_versions
        .iter()
        .filter(|version| supported_ids.contains(&version.id))
        .cloned()
        .collect()
}

#[cfg(test)]
mod tests {
    use super::{
        compare_loader_versions, filter_minecraft_versions_by_ids, forge_minecraft_version_ids,
        http_failure_category, is_json_content_type, json_with_cancellation,
        metadata_contains_requested_version, neoforge_minecraft_version_ids, neoforge_prefix,
        neoforge_versions_from_metadata, LoaderResponse, LoaderService, QuiltLoaderInfo,
    };
    use crate::instances::{LoaderVersion, MinecraftLoader};
    use crate::minecraft::MinecraftVersion;
    use std::collections::{HashMap, HashSet};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn metadata_test_server(responses: Vec<String>) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            for response in responses {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                let mut buffer = [0u8; 1024];
                loop {
                    let length = stream.read(&mut buffer).await.unwrap();
                    if length == 0 {
                        break;
                    }
                    request.extend_from_slice(&buffer[..length]);
                    if request.windows(4).any(|window| window == b"\r\n\r\n") {
                        break;
                    }
                }
                stream.write_all(response.as_bytes()).await.unwrap();
            }
        });
        format!("http://{address}/versions/loader/1.21.1")
    }

    fn metadata_response(
        status: &str,
        content_type: &str,
        body: &str,
        declared_length: usize,
    ) -> String {
        format!(
            "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {declared_length}\r\nConnection: close\r\n\r\n{body}"
        )
    }

    #[test]
    fn fabric_metadata_url_uses_only_the_selected_minecraft_version() {
        for minecraft_version in ["1.21.1", "1.20.1", "26.3"] {
            assert_eq!(
                LoaderService::fabric_versions_url(minecraft_version),
                format!("https://meta.fabricmc.net/v2/versions/loader/{minecraft_version}")
            );
        }
    }

    #[test]
    fn metadata_validation_recognizes_json_and_safe_http_categories() {
        assert!(is_json_content_type("application/json; charset=utf-8"));
        assert!(is_json_content_type("application/problem+json"));
        assert!(!is_json_content_type("text/html"));
        assert_eq!(
            http_failure_category(
                reqwest::StatusCode::BAD_GATEWAY,
                Some("text/html"),
                b"<!doctype html><html>..."
            ),
            "HTML/error page"
        );
        assert_eq!(
            http_failure_category(
                reqwest::StatusCode::SERVICE_UNAVAILABLE,
                Some("application/json"),
                b"{\"error\":\"temporarily unavailable\"}"
            ),
            "JSON API error; content-type application/json"
        );
    }

    #[tokio::test]
    async fn cancelled_metadata_lookup_does_not_issue_a_request() {
        let cancellation = tokio_util::sync::CancellationToken::new();
        cancellation.cancel();
        let result = LoaderService::compatible_versions_cancellable(
            "1.21.1",
            MinecraftLoader::Fabric,
            &cancellation,
        )
        .await;
        assert_eq!(result.unwrap_err(), "Installation cancelled.");
    }

    #[tokio::test]
    async fn metadata_request_retries_a_truncated_body_and_parses_json() {
        let body = r#"[{"loader":{"version":"0.16.14","stable":true}}]"#;
        let url = metadata_test_server(vec![
            metadata_response("200 OK", "application/json", body, body.len() + 12),
            metadata_response(
                "200 OK",
                "application/json; charset=utf-8",
                body,
                body.len(),
            ),
        ])
        .await;

        let response: Vec<LoaderResponse> = json_with_cancellation(&url, None).await.unwrap();
        assert_eq!(response.len(), 1);
        assert_eq!(response[0].loader.version, "0.16.14");
    }

    #[tokio::test]
    async fn quilt_loader_metadata_parses_the_official_nested_loader_shape() {
        let body = r#"[{"loader":{"maven":"org.quiltmc:quilt-loader:0.30.2","version":"0.30.2","build":2}}]"#;
        let url = metadata_test_server(vec![metadata_response(
            "200 OK",
            "application/json",
            body,
            body.len(),
        )])
        .await;
        let response: Vec<QuiltLoaderInfo> = json_with_cancellation(&url, None).await.unwrap();
        assert_eq!(response[0].loader.version, "0.30.2");
    }

    #[tokio::test]
    async fn metadata_schema_errors_are_distinguished_from_malformed_json() {
        let url = metadata_test_server(vec![metadata_response(
            "200 OK",
            "application/json",
            r#"[{"version":"0.30.2"}]"#,
            r#"[{"version":"0.30.2"}]"#.len(),
        )])
        .await;
        let error = json_with_cancellation::<Vec<QuiltLoaderInfo>>(&url, None)
            .await
            .unwrap_err();
        assert!(error.contains("schema mismatch"), "{error}");
        assert!(!error.contains("malformed JSON"), "{error}");
    }

    #[tokio::test]
    async fn metadata_request_retries_transient_http_failures() {
        let body = r#"[{"loader":{"version":"0.16.14","stable":true}}]"#;
        let url = metadata_test_server(vec![
            metadata_response("503 Service Unavailable", "application/json", "", 0),
            metadata_response("200 OK", "application/json", body, body.len()),
        ])
        .await;

        let response: Vec<LoaderResponse> = json_with_cancellation(&url, None).await.unwrap();
        assert_eq!(response[0].loader.version, "0.16.14");
    }

    #[tokio::test]
    async fn metadata_request_rejects_html_without_exposing_its_body() {
        let url = metadata_test_server(vec![metadata_response(
            "200 OK",
            "text/html",
            "<html>private proxy detail</html>",
            "<html>private proxy detail</html>".len(),
        )])
        .await;
        let error = json_with_cancellation::<serde_json::Value>(&url, None)
            .await
            .unwrap_err();
        assert!(error.contains("HTML or proxy error page"));
        assert!(!error.contains("private proxy detail"));
    }

    #[tokio::test]
    async fn metadata_request_reports_empty_and_malformed_json_responses() {
        for (body, expected) in [("", "empty response"), ("{not-json", "malformed JSON")] {
            let url = metadata_test_server(vec![metadata_response(
                "200 OK",
                "application/json",
                body,
                body.len(),
            )])
            .await;
            let error = json_with_cancellation::<serde_json::Value>(&url, None)
                .await
                .unwrap_err();
            assert!(error.contains(expected), "{error}");
        }
    }

    #[test]
    fn maps_minecraft_versions_to_neoforge_version_families() {
        assert_eq!(neoforge_prefix("1.21.8").unwrap(), "21.8.");
        assert_eq!(neoforge_prefix("1.20.4").unwrap(), "20.4.");
        assert_eq!(neoforge_prefix("26.1").unwrap(), "26.1.");
        assert!(neoforge_prefix("invalid").is_err());
    }

    #[test]
    fn neoforge_choices_are_intersected_with_actual_metadata_and_keep_manifest_order() {
        let minecraft_versions = [
            "1.19.4", "1.20.1", "1.20.2", "1.20.3", "1.21.1", "1.21.2", "1.21.3", "26.2", "26.3",
        ]
        .into_iter()
        .map(|id| MinecraftVersion {
            id: id.to_string(),
            version_type: "release".to_string(),
            url: String::new(),
            time: String::new(),
            release_time: String::new(),
        })
        .collect::<Vec<_>>();
        let neoforge_metadata = ["20.2.1", "20.3.0", "21.1.172", "21.3.0", "26.3.0.1"]
            .into_iter()
            .map(str::to_string)
            .collect::<Vec<_>>();

        assert_eq!(
            neoforge_minecraft_version_ids(&minecraft_versions, &neoforge_metadata),
            ["1.20.2", "1.20.3", "1.21.1", "1.21.3", "26.3"]
        );
        assert!(
            neoforge_minecraft_version_ids(&minecraft_versions, &["20.3.0".to_string()])
                .contains(&"1.20.3".to_string())
        );
        assert!(
            !neoforge_minecraft_version_ids(&minecraft_versions, &["20.3.0".to_string()])
                .contains(&"1.20.2".to_string())
        );
    }

    #[test]
    fn neoforge_loader_versions_use_only_the_selected_minecraft_family() {
        let versions = neoforge_versions_from_metadata(
            "1.20.2",
            vec![
                "20.2.1".to_string(),
                "20.3.0".to_string(),
                "21.1.172".to_string(),
            ],
        )
        .unwrap();
        assert_eq!(versions.len(), 1);
        assert_eq!(versions[0].minecraft_version, "1.20.2");
        assert_eq!(versions[0].version, "20.2.1");
        let older = neoforge_versions_from_metadata("1.20.1", vec!["20.1.9".to_string()]).unwrap();
        assert_eq!(older[0].version, "20.1.9");
        assert!(neoforge_versions_from_metadata("1.19.4", vec!["20.1.9".to_string()]).is_err());
    }

    #[test]
    fn loader_game_metadata_filters_manifest_without_ranges_or_fallbacks() {
        let manifest = ["1.19.4", "1.20.1", "1.21.1"]
            .into_iter()
            .map(|id| MinecraftVersion {
                id: id.to_string(),
                version_type: "release".to_string(),
                url: String::new(),
                time: String::new(),
                release_time: String::new(),
            })
            .collect::<Vec<_>>();
        let fabric = HashSet::from(["1.20.1".to_string(), "1.21.1".to_string()]);
        let quilt = HashSet::from(["1.19.4".to_string()]);
        assert_eq!(
            filter_minecraft_versions_by_ids(&manifest, &fabric)
                .iter()
                .map(|v| v.id.as_str())
                .collect::<Vec<_>>(),
            ["1.20.1", "1.21.1"]
        );
        assert_eq!(
            filter_minecraft_versions_by_ids(&manifest, &quilt)
                .iter()
                .map(|v| v.id.as_str())
                .collect::<Vec<_>>(),
            ["1.19.4"]
        );
    }

    #[test]
    fn forge_promotions_provide_the_supported_minecraft_ids() {
        let promotions = HashMap::from([
            ("1.15.2-recommended".to_string(), "31.2.57".to_string()),
            ("1.15.2-latest".to_string(), "31.2.62".to_string()),
            ("1.20.1-recommended".to_string(), "47.4.28".to_string()),
            ("1.20.1-latest".to_string(), "".to_string()),
        ]);
        let ids = forge_minecraft_version_ids(&promotions);
        assert_eq!(
            ids,
            HashSet::from(["1.15.2".to_string(), "1.20.1".to_string()])
        );
        assert!(!ids.contains("1.19.4"));
    }

    #[test]
    fn validates_exact_loader_and_minecraft_pairings_from_official_metadata() {
        for (loader, minecraft_version, version) in [
            (MinecraftLoader::Fabric, "1.21.1", "0.16.14"),
            (MinecraftLoader::NeoForge, "1.21.1", "21.1.172"),
            (MinecraftLoader::Quilt, "1.21.1", "0.28.1"),
        ] {
            let metadata = [LoaderVersion {
                loader: loader.clone(),
                minecraft_version: minecraft_version.to_string(),
                version: version.to_string(),
                stable: true,
            }];
            assert!(metadata_contains_requested_version(
                &metadata,
                minecraft_version,
                &loader,
                version
            ));
            assert!(!metadata_contains_requested_version(
                &metadata,
                minecraft_version,
                &loader,
                "not-a-metadata-version"
            ));
            assert!(!metadata_contains_requested_version(
                &metadata, "1.20.1", &loader, version
            ));
        }
    }

    #[test]
    fn compares_loader_versions_by_numeric_components() {
        assert!(compare_loader_versions("21.1.172", "21.1.9").is_gt());
        assert!(compare_loader_versions("21.2.0", "21.1.172").is_gt());
        assert!(compare_loader_versions("0.31.0-beta.4", "0.26.4").is_gt());
        assert!(compare_loader_versions("0.20.0", "0.20.0-beta.9").is_gt());
    }
}
