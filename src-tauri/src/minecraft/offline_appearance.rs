use crate::auth::MinecraftLaunchProfile;
use crate::skins::{LocalAppearanceTextures, SkinModel};
use axum::body::Body;
use axum::extract::{DefaultBodyLimit, Path as AxumPath, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use rand::rngs::OsRng;
use reqwest::blocking::Client;
use rsa::pkcs1v15::SigningKey;
use rsa::pkcs8::{EncodePublicKey, LineEnding};
use rsa::signature::{SignatureEncoding, Signer};
use rsa::RsaPrivateKey;
use serde_json::{json, Value};
use sha1::Sha1;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Path as FilePath, PathBuf};
use std::time::Duration;
use tauri::Manager;
use tokio::net::TcpListener;
use tokio::runtime::Handle;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;
use tower_http::timeout::TimeoutLayer;

const AUTHLIB_INJECTOR_VERSION: &str = "1.2.8";
const AUTHLIB_INJECTOR_FILE: &str = "authlib-injector-1.2.8.jar";
const AUTHLIB_INJECTOR_URL: &str = "https://github.com/yushijinhun/authlib-injector/releases/download/v1.2.8/authlib-injector-1.2.8.jar";
const AUTHLIB_INJECTOR_SHA256: &str =
    "9c7f4343e6c82034958ffb48c14a2cb0c85928be7283103ce17da00c6d5a7b10";
const AUTHLIB_INJECTOR_SIZE: u64 = 349_681;
const MAX_AGENT_BYTES: u64 = 1_000_000;
const MAX_PROFILE_REQUEST_BYTES: usize = 4096;

struct TextureServiceState {
    profile_id: String,
    profile_name: String,
    textures: HashMap<String, Vec<u8>>,
    #[cfg(test)]
    texture_property: Value,
    texture_value: String,
    texture_signature: String,
    public_key: String,
}

pub(crate) struct OfflineAppearanceServer {
    shutdown: Option<oneshot::Sender<()>>,
    task: JoinHandle<()>,
}

pub(crate) struct PreparedOfflineAppearance {
    pub agent_argument: String,
    server: OfflineAppearanceServer,
}

impl PreparedOfflineAppearance {
    pub(crate) fn into_server(self) -> OfflineAppearanceServer {
        self.server
    }
}

impl Drop for OfflineAppearanceServer {
    fn drop(&mut self) {
        if let Some(shutdown) = self.shutdown.take() {
            let _ = shutdown.send(());
        }
        self.task.abort();
    }
}

fn artifact_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_local_data_dir()
        .map_err(|error| format!("Unable to locate launcher data: {error}"))?
        .join("appearance")
        .join(AUTHLIB_INJECTOR_FILE))
}

fn verify_agent(path: &FilePath) -> Result<(), String> {
    let metadata = fs::metadata(path).map_err(|error| {
        format!("Unable to inspect Authlib-Injector {AUTHLIB_INJECTOR_VERSION}: {error}")
    })?;
    if metadata.len() != AUTHLIB_INJECTOR_SIZE || metadata.len() > MAX_AGENT_BYTES {
        return Err("The cached Authlib-Injector artifact has an unexpected size.".to_string());
    }
    let bytes = fs::read(path)
        .map_err(|error| format!("Unable to verify the Authlib-Injector artifact: {error}"))?;
    if !hex::encode(Sha256::digest(bytes)).eq_ignore_ascii_case(AUTHLIB_INJECTOR_SHA256) {
        return Err(
            "The cached Authlib-Injector artifact failed its SHA-256 integrity check.".to_string(),
        );
    }
    Ok(())
}

fn ensure_agent(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let path = artifact_path(app)?;
    let agent_path = path.to_string_lossy();
    if agent_path.contains('=') || agent_path.contains('\n') || agent_path.contains('\r') {
        return Err(
            "The Authlib-Injector cache path cannot be represented safely as a Java agent argument."
                .to_string(),
        );
    }
    if path.is_file() && verify_agent(&path).is_ok() {
        return Ok(path);
    }
    let parent = path
        .parent()
        .ok_or_else(|| "Unable to prepare the Authlib-Injector cache.".to_string())?;
    fs::create_dir_all(parent)
        .map_err(|error| format!("Unable to prepare the Authlib-Injector cache: {error}"))?;
    let client = Client::builder()
        .timeout(Duration::from_secs(45))
        .user_agent("FableLauncher/0.1.5")
        .build()
        .map_err(|error| {
            format!("Unable to create the Authlib-Injector download client: {error}")
        })?;
    let response = client
        .get(AUTHLIB_INJECTOR_URL)
        .send()
        .and_then(reqwest::blocking::Response::error_for_status)
        .map_err(|error| {
            format!(
                "Unable to download pinned Authlib-Injector {AUTHLIB_INJECTOR_VERSION}; check your connection and retry: {error}"
            )
        })?;
    let final_url = response.url();
    if final_url.scheme() != "https"
        || !matches!(
            final_url.host_str(),
            Some("github.com")
                | Some("release-assets.githubusercontent.com")
                | Some("objects.githubusercontent.com")
        )
    {
        return Err("Authlib-Injector redirected to an untrusted download host.".to_string());
    }
    if response
        .content_length()
        .is_some_and(|length| length != AUTHLIB_INJECTOR_SIZE)
    {
        return Err("The Authlib-Injector download has an unexpected size.".to_string());
    }
    let mut bytes = Vec::with_capacity(AUTHLIB_INJECTOR_SIZE as usize);
    response
        .take(MAX_AGENT_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("Unable to read the Authlib-Injector download: {error}"))?;
    if bytes.len() as u64 != AUTHLIB_INJECTOR_SIZE || bytes.len() as u64 > MAX_AGENT_BYTES {
        return Err("The Authlib-Injector download has an unexpected size.".to_string());
    }
    if !hex::encode(Sha256::digest(&bytes)).eq_ignore_ascii_case(AUTHLIB_INJECTOR_SHA256) {
        return Err(
            "The Authlib-Injector download failed its pinned SHA-256 integrity check.".to_string(),
        );
    }
    let temporary = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    if let Err(error) = fs::write(&temporary, bytes) {
        let _ = fs::remove_file(&temporary);
        return Err(format!("Unable to cache Authlib-Injector: {error}"));
    }
    crate::system::atomic_replace(&temporary, &path).map_err(|error| {
        let _ = fs::remove_file(&temporary);
        format!("Unable to cache Authlib-Injector: {error}")
    })?;
    verify_agent(&path)?;
    Ok(path)
}

fn texture_hash(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn create_service_state(
    profile: &MinecraftLaunchProfile,
    appearance: LocalAppearanceTextures,
    root_url: &str,
) -> Result<TextureServiceState, String> {
    let profile_id = uuid::Uuid::parse_str(&profile.uuid)
        .map_err(|_| "The offline Minecraft profile has an invalid UUID.".to_string())?
        .simple()
        .to_string();
    let mut textures = HashMap::new();
    let mut texture_entries = serde_json::Map::new();

    if let Some(skin) = appearance.skin_png {
        let hash = texture_hash(&skin);
        textures.insert(hash.clone(), skin);
        let mut entry = json!({"url": format!("{root_url}textures/{hash}")});
        if skin_model_metadata(appearance.skin_model) == Some("slim") {
            entry["metadata"] = json!({"model": "slim"});
        }
        texture_entries.insert("SKIN".to_string(), entry);
    }
    if let Some(cape) = appearance.cape_png {
        let hash = texture_hash(&cape);
        textures.insert(hash.clone(), cape);
        texture_entries.insert(
            "CAPE".to_string(),
            json!({"url": format!("{root_url}textures/{hash}")}),
        );
    }

    let texture_property = json!({
        "timestamp": now_millis(),
        "profileId": profile_id,
        "profileName": profile.username,
        "textures": texture_entries
    });
    let encoded = STANDARD.encode(
        serde_json::to_vec(&texture_property)
            .map_err(|error| format!("Unable to encode offline profile textures: {error}"))?,
    );
    let key = RsaPrivateKey::new(&mut OsRng, 2048)
        .map_err(|error| format!("Unable to initialize offline texture signing: {error}"))?;
    let signature = SigningKey::<Sha1>::new(key.clone()).sign(encoded.as_bytes());
    let public_key = key
        .to_public_key()
        .to_public_key_pem(LineEnding::LF)
        .map_err(|error| format!("Unable to prepare offline texture signing metadata: {error}"))?;

    Ok(TextureServiceState {
        profile_id,
        profile_name: profile.username.clone(),
        textures,
        #[cfg(test)]
        texture_property,
        texture_value: encoded,
        texture_signature: STANDARD.encode(signature.to_bytes()),
        public_key,
    })
}

fn skin_model_metadata(model: Option<SkinModel>) -> Option<&'static str> {
    match model {
        Some(SkinModel::Slim) => Some("slim"),
        Some(SkinModel::Classic) | Some(SkinModel::AutoDetect) | None => None,
    }
}

fn now_millis() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

async fn metadata(State(state): State<std::sync::Arc<TextureServiceState>>) -> Json<Value> {
    Json(json!({
        "meta": {
            "serverName": "Fable Launcher local appearance",
            "implementationName": "Fable Launcher",
            "implementationVersion": env!("CARGO_PKG_VERSION"),
            "feature.non_email_login": true
        },
        "skinDomains": ["127.0.0.1", "localhost"],
        "signaturePublickey": state.public_key
    }))
}

async fn status() -> Json<Value> {
    Json(json!({"status": "ok"}))
}

async fn profile_lookup(
    State(state): State<std::sync::Arc<TextureServiceState>>,
    Json(names): Json<Vec<String>>,
) -> Json<Vec<Value>> {
    let profiles = names
        .into_iter()
        .any(|name| name.eq_ignore_ascii_case(&state.profile_name))
        .then(|| {
            vec![json!({
                "id": state.profile_id,
                "name": state.profile_name
            })]
        })
        .unwrap_or_default();
    Json(profiles)
}

async fn profile_endpoint(
    State(state): State<std::sync::Arc<TextureServiceState>>,
    AxumPath(uuid): AxumPath<String>,
) -> Response {
    let matches = uuid::Uuid::parse_str(&uuid).ok().is_some_and(|uuid| {
        uuid.simple()
            .to_string()
            .eq_ignore_ascii_case(&state.profile_id)
    });
    if !matches {
        return StatusCode::NOT_FOUND.into_response();
    }
    Json(json!({
        "id": state.profile_id,
        "name": state.profile_name,
        "properties": [{
            "name": "textures",
            "value": state.texture_value,
            "signature": state.texture_signature
        }]
    }))
    .into_response()
}

async fn texture(
    State(state): State<std::sync::Arc<TextureServiceState>>,
    AxumPath(hash): AxumPath<String>,
) -> Response {
    let Some(bytes) = state.textures.get(&hash) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let mut response = Body::from(bytes.clone()).into_response();
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("image/png"));
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=0, must-revalidate"),
    );
    if let Ok(etag) = HeaderValue::from_str(&format!("\"{hash}\"")) {
        headers.insert(header::ETAG, etag);
    }
    response
}

impl OfflineAppearanceServer {
    pub(crate) fn start(
        profile: &MinecraftLaunchProfile,
        appearance: LocalAppearanceTextures,
    ) -> Result<(Self, String), String> {
        let handle = Handle::try_current().map_err(|_| {
            "The offline appearance service requires Fable's active async runtime.".to_string()
        })?;
        let listener = handle
            .block_on(TcpListener::bind(("127.0.0.1", 0)))
            .map_err(|error| {
                format!("Unable to bind the private offline appearance service: {error}")
            })?;
        let port = listener
            .local_addr()
            .map_err(|error| {
                format!("Unable to inspect the private appearance service address: {error}")
            })?
            .port();
        let root_url = format!("http://127.0.0.1:{port}/");
        let state = std::sync::Arc::new(create_service_state(profile, appearance, &root_url)?);
        let router = Router::new()
            .route("/", get(metadata))
            .route("/status", get(status))
            .route("/api/profiles/minecraft", post(profile_lookup))
            .route(
                "/sessionserver/session/minecraft/profile/{uuid}",
                get(profile_endpoint),
            )
            .route("/textures/{hash}", get(texture))
            .with_state(state)
            .layer(DefaultBodyLimit::max(MAX_PROFILE_REQUEST_BYTES))
            .layer(TimeoutLayer::with_status_code(
                StatusCode::REQUEST_TIMEOUT,
                Duration::from_secs(5),
            ));
        let (shutdown, shutdown_rx) = oneshot::channel();
        let task = handle.spawn(async move {
            if let Err(error) = axum::serve(listener, router)
                .with_graceful_shutdown(async {
                    let _ = shutdown_rx.await;
                })
                .await
            {
                eprintln!("Offline appearance service stopped unexpectedly: {error}");
            }
        });
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(3))
            .build()
            .map_err(|error| format!("Unable to check the private appearance service: {error}"))?;
        let health = handle.block_on(async {
            client
                .get(format!("{root_url}status"))
                .send()
                .await?
                .error_for_status()?
                .json::<Value>()
                .await
        });
        if !matches!(health, Ok(value) if value["status"] == "ok") {
            task.abort();
            return Err(
                "The private offline appearance service failed its startup health check."
                    .to_string(),
            );
        }
        Ok((
            Self {
                shutdown: Some(shutdown),
                task,
            },
            root_url,
        ))
    }
}

pub(crate) fn prepare_offline_appearance(
    app: &tauri::AppHandle,
    profile: &MinecraftLaunchProfile,
) -> Result<Option<PreparedOfflineAppearance>, String> {
    if profile.account_type != crate::auth::MinecraftLaunchAccountType::Offline {
        return Ok(None);
    }
    let Some(appearance) = crate::skins::local_appearance_textures(app, profile)? else {
        return Ok(None);
    };
    let agent = ensure_agent(app)?;
    let agent_path = agent.to_string_lossy();
    let (server, root_url) = OfflineAppearanceServer::start(profile, appearance)?;
    Ok(Some(PreparedOfflineAppearance {
        agent_argument: format!("-javaagent:{agent_path}={root_url}"),
        server,
    }))
}

#[cfg(test)]
mod tests {
    use super::{
        create_service_state, skin_model_metadata, texture_hash, OfflineAppearanceServer,
        AUTHLIB_INJECTOR_SHA256, AUTHLIB_INJECTOR_SIZE, AUTHLIB_INJECTOR_VERSION,
    };
    use crate::auth::{MinecraftLaunchAccountType, MinecraftLaunchProfile};
    use crate::skins::{LocalAppearanceTextures, SkinModel};
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine;
    use rsa::pkcs1v15::{Signature, VerifyingKey};
    use rsa::pkcs8::DecodePublicKey;
    use rsa::signature::Verifier;
    use serde_json::json;
    use std::collections::HashMap;

    fn profile() -> MinecraftLaunchProfile {
        let offline = crate::offline::create_profile("BluePlayer").unwrap();
        MinecraftLaunchProfile {
            account_id: offline.id,
            username: offline.username,
            uuid: offline.uuid,
            access_token: "0".to_string(),
            user_type: "legacy",
            account_type: MinecraftLaunchAccountType::Offline,
            minecraft_profile_id: None,
        }
    }

    fn profile_named(name: &str, uuid: &str) -> MinecraftLaunchProfile {
        let mut profile = profile();
        profile.username = name.to_string();
        profile.uuid = uuid.to_string();
        profile
    }

    #[test]
    fn provider_keeps_the_existing_name_based_offline_uuid() {
        let offline = crate::offline::create_profile("BluePlayer").unwrap();
        let service = create_service_state(
            &profile(),
            LocalAppearanceTextures {
                skin_png: Some(b"skin".to_vec()),
                skin_model: Some(SkinModel::Classic),
                cape_png: None,
            },
            "http://127.0.0.1:1234/",
        )
        .unwrap();
        assert_eq!(service.profile_id, offline.uuid.replace('-', ""));
        assert_eq!(
            crate::offline::offline_uuid(&offline.username),
            offline.uuid
        );
    }

    #[test]
    fn texture_service_builds_signed_classic_slim_and_cape_properties() {
        let classic = create_service_state(
            &profile(),
            LocalAppearanceTextures {
                skin_png: Some(b"classic-texture".to_vec()),
                skin_model: Some(SkinModel::Classic),
                cape_png: None,
            },
            "http://127.0.0.1:1234/",
        )
        .unwrap();
        assert_eq!(classic.profile_id, profile().uuid.replace('-', ""));
        assert!(classic.texture_property["textures"]["SKIN"]["metadata"].is_null());
        assert!(classic.texture_property["textures"]["CAPE"].is_null());

        let slim = create_service_state(
            &profile(),
            LocalAppearanceTextures {
                skin_png: Some(b"slim-texture".to_vec()),
                skin_model: Some(SkinModel::Slim),
                cape_png: Some(b"cape-texture".to_vec()),
            },
            "http://127.0.0.1:1234/",
        )
        .unwrap();
        assert_eq!(
            slim.texture_property["textures"]["SKIN"]["metadata"]["model"],
            "slim"
        );
        assert_eq!(
            slim.texture_property["textures"]["SKIN"]["url"],
            format!(
                "http://127.0.0.1:1234/textures/{}",
                texture_hash(b"slim-texture")
            )
        );
        assert_eq!(
            slim.texture_property["textures"]["CAPE"]["url"],
            format!(
                "http://127.0.0.1:1234/textures/{}",
                texture_hash(b"cape-texture")
            )
        );
        assert_eq!(skin_model_metadata(Some(SkinModel::Slim)), Some("slim"));
        assert_eq!(skin_model_metadata(Some(SkinModel::Classic)), None);
    }

    #[test]
    fn profile_texture_signature_verifies_with_advertised_public_key() {
        let state = create_service_state(
            &profile(),
            LocalAppearanceTextures {
                skin_png: Some(b"texture-bytes".to_vec()),
                skin_model: Some(SkinModel::Slim),
                cape_png: None,
            },
            "http://127.0.0.1:1234/",
        )
        .unwrap();
        let public_key = rsa::RsaPublicKey::from_public_key_pem(&state.public_key).unwrap();
        let verifier = VerifyingKey::<sha1::Sha1>::new(public_key);
        let signature =
            Signature::try_from(STANDARD.decode(state.texture_signature).unwrap().as_slice())
                .unwrap();
        verifier
            .verify(state.texture_value.as_bytes(), &signature)
            .unwrap();
        assert_eq!(
            STANDARD.decode(&state.texture_value).unwrap(),
            serde_json::to_vec(&state.texture_property).unwrap()
        );
    }

    #[test]
    fn session_texture_map_only_contains_registered_hashes() {
        let state = create_service_state(
            &profile(),
            LocalAppearanceTextures {
                skin_png: Some(b"skin".to_vec()),
                skin_model: None,
                cape_png: None,
            },
            "http://127.0.0.1:1234/",
        )
        .unwrap();
        let expected = texture_hash(b"skin");
        assert_eq!(
            state.textures,
            HashMap::from([(expected, b"skin".to_vec())])
        );
        assert!(!state.textures.contains_key("../skin"));
        assert_eq!(state.profile_name, "BluePlayer");
        assert_eq!(
            state.texture_property["profileId"],
            profile().uuid.replace('-', "")
        );
    }

    #[test]
    fn pinned_agent_version_has_a_fixed_published_digest_and_size() {
        assert_eq!(AUTHLIB_INJECTOR_VERSION, "1.2.8");
        assert_eq!(AUTHLIB_INJECTOR_SIZE, 349_681);
        assert_eq!(
            AUTHLIB_INJECTOR_SHA256,
            "9c7f4343e6c82034958ffb48c14a2cb0c85928be7283103ce17da00c6d5a7b10"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn loopback_service_returns_metadata_profile_and_only_registered_textures() {
        let profile = profile();
        let skin = b"registered-skin-png".to_vec();
        let (server, root) = tokio::task::spawn_blocking({
            let profile = profile.clone();
            let skin = skin.clone();
            move || {
                OfflineAppearanceServer::start(
                    &profile,
                    LocalAppearanceTextures {
                        skin_png: Some(skin),
                        skin_model: Some(SkinModel::Slim),
                        cape_png: None,
                    },
                )
            }
        })
        .await
        .unwrap()
        .unwrap();
        let client = reqwest::Client::new();

        let metadata: serde_json::Value = client
            .get(&root)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(metadata["skinDomains"], json!(["127.0.0.1", "localhost"]));
        assert!(metadata["signaturePublickey"]
            .as_str()
            .unwrap()
            .contains("BEGIN PUBLIC KEY"));

        let lookup = client
            .post(format!("{root}api/profiles/minecraft"))
            .json(&vec!["BluePlayer"])
            .send()
            .await
            .unwrap()
            .json::<Vec<serde_json::Value>>()
            .await
            .unwrap();
        assert_eq!(
            lookup,
            vec![json!({"id": profile.uuid.replace('-', ""), "name": "BluePlayer"})]
        );

        let profile_json: serde_json::Value = client
            .get(format!(
                "{root}sessionserver/session/minecraft/profile/{}",
                profile.uuid
            ))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(profile_json["id"], profile.uuid.replace('-', ""));
        assert_eq!(profile_json["name"], "BluePlayer");
        let encoded = profile_json["properties"][0]["value"].as_str().unwrap();
        let textures: serde_json::Value =
            serde_json::from_slice(&STANDARD.decode(encoded).unwrap()).unwrap();
        assert_eq!(textures["textures"]["SKIN"]["metadata"]["model"], "slim");
        assert!(textures["textures"]["CAPE"].is_null());
        let verifier = VerifyingKey::<sha1::Sha1>::new(
            rsa::RsaPublicKey::from_public_key_pem(
                metadata["signaturePublickey"].as_str().unwrap(),
            )
            .unwrap(),
        );
        let signature = Signature::try_from(
            STANDARD
                .decode(profile_json["properties"][0]["signature"].as_str().unwrap())
                .unwrap()
                .as_slice(),
        )
        .unwrap();
        verifier.verify(encoded.as_bytes(), &signature).unwrap();

        let hash = texture_hash(&skin);
        let texture_response = client
            .get(format!("{root}textures/{hash}"))
            .send()
            .await
            .unwrap();
        assert_eq!(
            texture_response.headers()[reqwest::header::CONTENT_TYPE],
            "image/png"
        );
        assert_eq!(texture_response.bytes().await.unwrap().as_ref(), skin);
        assert_eq!(
            client
                .get(format!("{root}textures/../secret"))
                .send()
                .await
                .unwrap()
                .status(),
            reqwest::StatusCode::NOT_FOUND
        );
        assert_eq!(
            client
                .get(format!(
                    "{root}sessionserver/session/minecraft/profile/00000000000000000000000000000000"
                ))
                .send()
                .await
                .unwrap()
                .status(),
            reqwest::StatusCode::NOT_FOUND
        );
        let address = reqwest::Url::parse(&root).unwrap();
        assert_eq!(address.host_str(), Some("127.0.0.1"));
        drop(server);
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        assert!(client.get(format!("{root}status")).send().await.is_err());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn concurrent_services_keep_profiles_and_textures_isolated() {
        let first = profile_named("FirstPlayer", "e3f5f3f5-43fc-3f7c-9e0c-a58b2c143c91");
        let second = profile_named("SecondPlayer", "e3f5f3f5-43fc-3f7c-9e0c-a58b2c143c92");
        let (first_server, first_root) = tokio::task::spawn_blocking({
            let first = first.clone();
            move || {
                OfflineAppearanceServer::start(
                    &first,
                    LocalAppearanceTextures {
                        skin_png: Some(b"first-skin".to_vec()),
                        skin_model: Some(SkinModel::Classic),
                        cape_png: None,
                    },
                )
            }
        })
        .await
        .unwrap()
        .unwrap();
        let (second_server, second_root) = tokio::task::spawn_blocking({
            let second = second.clone();
            move || {
                OfflineAppearanceServer::start(
                    &second,
                    LocalAppearanceTextures {
                        skin_png: Some(b"second-skin".to_vec()),
                        skin_model: Some(SkinModel::Slim),
                        cape_png: Some(b"second-cape".to_vec()),
                    },
                )
            }
        })
        .await
        .unwrap()
        .unwrap();
        let client = reqwest::Client::new();
        let first_lookup: Vec<serde_json::Value> = client
            .post(format!("{first_root}api/profiles/minecraft"))
            .json(&vec!["SecondPlayer"])
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let second_lookup: Vec<serde_json::Value> = client
            .post(format!("{second_root}api/profiles/minecraft"))
            .json(&vec!["FirstPlayer"])
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(first_lookup.is_empty());
        assert!(second_lookup.is_empty());
        assert_eq!(
            client
                .get(format!(
                    "{first_root}sessionserver/session/minecraft/profile/{}",
                    second.uuid
                ))
                .send()
                .await
                .unwrap()
                .status(),
            reqwest::StatusCode::NOT_FOUND
        );
        assert_eq!(
            client
                .get(format!(
                    "{second_root}sessionserver/session/minecraft/profile/{}",
                    first.uuid
                ))
                .send()
                .await
                .unwrap()
                .status(),
            reqwest::StatusCode::NOT_FOUND
        );
        drop(first_server);
        drop(second_server);
    }
}
