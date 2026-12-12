// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use base64::{engine::general_purpose::STANDARD, Engine};
use futures_util::{future::BoxFuture, StreamExt};
use png::{BitDepth, ColorType, Decoder, Encoder, Limits, Transformations};
use rand::{rngs::OsRng, RngCore};
use reqwest::{redirect, Client, Url};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::future::Future;
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};
use tauri::Manager;
use tauri_plugin_dialog::DialogExt;
use uuid::Uuid;

const MAX_SKIN_BYTES: usize = 2 * 1024 * 1024;
const MAX_SKIN_COUNT: usize = 100;
const MAX_CAPE_COUNT: usize = 100;
const MAX_DECODE_BYTES: usize = 1024 * 1024;
const MAX_CAPE_DECODE_BYTES: usize = 8 * 1024 * 1024;
const MAX_SKIN_NAME_CHARS: usize = 40;
const MAX_METADATA_BYTES: u64 = 1024 * 1024;
const PENDING_IMPORT_TTL: std::time::Duration = std::time::Duration::from_secs(10 * 60);
const MAX_PENDING_IMPORTS: usize = 5;
const MINECRAFT_USERNAME_URL: &str =
    "https://api.minecraftservices.com/minecraft/profile/lookup/name/";
const MOJANG_SESSION_URL: &str = "https://sessionserver.mojang.com/session/minecraft/profile/";
const MINECRAFT_TEXTURE_HOST: &str = "textures.minecraft.net";
const DEFAULT_SKIN_IDS: [&str; 9] = [
    "default-steve",
    "default-alex",
    "default-ari",
    "default-efe",
    "default-kai",
    "default-makena",
    "default-noor",
    "default-sunny",
    "default-zuri",
];

static PENDING_SKIN_IMPORTS: OnceLock<Mutex<HashMap<String, PendingSkinImport>>> = OnceLock::new();
static SKIN_LIBRARY_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

struct PendingSkinImport {
    bytes: Vec<u8>,
    created_at: std::time::Instant,
}

fn lock_skin_library() -> Result<MutexGuard<'static, ()>, String> {
    SKIN_LIBRARY_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .map_err(|_| {
            "Skin library storage is unavailable. Restart Fable Launcher and try again.".to_string()
        })
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "kebab-case")]
pub enum SkinModel {
    Classic,
    Slim,
    AutoDetect,
}

impl SkinModel {
    #[cfg(test)]
    fn from_minecraft_variant(variant: Option<&str>) -> Self {
        match variant {
            Some("SLIM") => Self::Slim,
            Some("CLASSIC") => Self::Classic,
            _ => Self::Classic,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
enum SkinOrigin {
    Imported,
    MinecraftAccount,
    PreviousAccount,
}

impl Default for SkinOrigin {
    fn default() -> Self {
        Self::Imported
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct StoredSkin {
    id: String,
    name: String,
    model: SkinModel,
    imported_at: u64,
    sha256: String,
    #[serde(default)]
    origin: SkinOrigin,
    #[serde(default)]
    attribution: Option<SkinAttribution>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum SkinAttributionProvider {
    Mosaicary,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SkinAttribution {
    provider: SkinAttributionProvider,
    name: Option<String>,
    #[serde(default)]
    author: Option<String>,
    #[serde(default)]
    publisher: Option<String>,
    page: String,
    license: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct SkinMetadata {
    version: u8,
    skins: Vec<StoredSkin>,
    selected_skin_id: Option<String>,
    selected_default_skin_id: Option<String>,
    active_offline_skin_id: Option<String>,
    active_offline_default_skin_id: Option<String>,
    active_minecraft_default_skin_id: Option<String>,
    active_minecraft_default_skin_sha256: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkinCard {
    id: String,
    name: String,
    model: SkinModel,
    imported_at: u64,
    thumbnail_data_url: String,
    origin: SkinOrigin,
    attribution: Option<SkinAttribution>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkinLibrary {
    skins: Vec<SkinCard>,
    selected_skin_id: Option<String>,
    selected_default_skin_id: Option<String>,
    active_offline_skin_id: Option<String>,
    active_offline_default_skin_id: Option<String>,
    last_imported_skin_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkinFilePreview {
    import_token: String,
    suggested_name: String,
    texture_data_url: String,
    thumbnail_data_url: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MinecraftSkinPreview {
    texture_data_url: String,
    thumbnail_data_url: String,
    model: SkinModel,
    saved_skin_id: Option<String>,
    default_skin_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MinecraftSkinLookup {
    username: String,
    model_known: bool,
    import_token: String,
    suggested_name: String,
    texture_data_url: String,
    thumbnail_data_url: String,
    model: SkinModel,
}

struct PublicMinecraftSkin {
    profile_name: String,
    rgba: Vec<u8>,
    model: SkinModel,
    model_known: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CapeEntry {
    id: String,
    name: String,
    source: CapeSource,
    texture_data_url: String,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
enum CapeSource {
    Official,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CapeLibrary {
    capes: Vec<CapeEntry>,
    selected_cape_id: String,
    active_official_cape_id: Option<String>,
    warning: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct StoredOfficialCape {
    id: String,
    name: String,
    sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct CapeMetadata {
    official_capes: Vec<StoredOfficialCape>,
    selected_cape_id: String,
    active_official_cape_id: Option<String>,
    official_profile_id: Option<String>,
    official_synced_at: Option<u64>,
}

impl Default for CapeMetadata {
    fn default() -> Self {
        Self {
            official_capes: Vec::new(),
            selected_cape_id: "system:no-cape".to_string(),
            active_official_cape_id: None,
            official_profile_id: None,
            official_synced_at: None,
        }
    }
}

#[derive(Debug, Deserialize)]
struct MinecraftProfileCape {
    id: Option<String>,
    alias: Option<String>,
    url: String,
    state: Option<String>,
}

#[derive(Debug, Deserialize)]
struct MinecraftProfileCapeResponse {
    id: String,
    #[serde(default)]
    capes: Option<Vec<MinecraftProfileCape>>,
}

#[derive(Debug, Deserialize)]
struct MinecraftProfileLookup {
    id: String,
    name: String,
}

#[derive(Debug, Deserialize)]
struct MinecraftSessionProfile {
    id: String,
    name: String,
    properties: Vec<MinecraftSessionProperty>,
}

#[derive(Debug, Deserialize)]
struct MinecraftSessionProperty {
    name: String,
    value: String,
}

#[derive(Debug)]
struct DecodedSkin {
    rgba: Vec<u8>,
    thumbnail_png: Vec<u8>,
}

fn validate_minecraft_username(username: &str) -> Result<&str, String> {
    let username = username.trim();
    if !(3..=16).contains(&username.len())
        || !username
            .bytes()
            .all(|character| character.is_ascii_alphanumeric() || character == b'_')
    {
        return Err(
            "Enter a Minecraft Java username with 3-16 letters, numbers, or underscores."
                .to_string(),
        );
    }
    Ok(username)
}

fn parse_minecraft_profile_lookup(bytes: &[u8]) -> Result<MinecraftProfileLookup, String> {
    let profile: MinecraftProfileLookup = serde_json::from_slice(bytes)
        .map_err(|_| "Minecraft returned a malformed username lookup response.".to_string())?;
    if profile.id.len() != 32 || !profile.id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("Minecraft returned an invalid profile identifier.".to_string());
    }
    validate_minecraft_username(&profile.name)
        .map_err(|_| "Minecraft returned an invalid profile name.".to_string())?;
    Ok(profile)
}

fn parse_minecraft_texture(value: &str) -> Result<Option<(Url, SkinModel, bool)>, String> {
    let decoded = STANDARD
        .decode(value)
        .map_err(|_| "Minecraft returned an unreadable skin profile.".to_string())?;
    if decoded.len() > 64 * 1024 {
        return Err("Minecraft returned an oversized skin profile.".to_string());
    }
    let payload: serde_json::Value = serde_json::from_slice(&decoded)
        .map_err(|_| "Minecraft returned a malformed skin profile.".to_string())?;
    let Some(skin) = payload
        .get("textures")
        .and_then(|textures| textures.get("SKIN"))
    else {
        return Ok(None);
    };
    let texture = skin
        .get("url")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| "Minecraft returned a skin texture without a valid URL.".to_string())?;
    let mut url = Url::parse(texture)
        .map_err(|_| "Minecraft returned a malformed skin texture URL.".to_string())?;
    if !matches!(url.scheme(), "https" | "http")
        || url.host_str() != Some(MINECRAFT_TEXTURE_HOST)
        || url.port().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || !url.path().starts_with("/texture/")
    {
        return Err("Minecraft returned a skin URL from an unsupported host.".to_string());
    }
    let path_segments = url
        .path_segments()
        .map(|segments| segments.collect::<Vec<_>>())
        .unwrap_or_default();
    let texture_id = path_segments.get(1).copied().unwrap_or_default();
    if path_segments.len() != 2 || path_segments.first() != Some(&"texture") {
        return Err("Minecraft returned an invalid skin texture identifier.".to_string());
    }
    if !(32..=64).contains(&texture_id.len())
        || !texture_id.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err("Minecraft returned an invalid skin texture identifier.".to_string());
    }
    url.set_scheme("https")
        .map_err(|_| "The skin texture does not support secure HTTPS.".to_string())?;
    let model = skin
        .get("metadata")
        .and_then(|metadata| metadata.get("model"))
        .and_then(serde_json::Value::as_str);
    let known = matches!(model, Some("slim") | Some("default"));
    let model = match model {
        Some("slim") => SkinModel::Slim,
        Some("default") => SkinModel::Classic,
        _ => SkinModel::Classic,
    };
    Ok(Some((url, model, known)))
}

fn status_error(status: reqwest::StatusCode, service: &str) -> String {
    match status.as_u16() {
        404 => "No Minecraft Java profile was found for that username.".to_string(),
        429 => format!("{service} is rate limiting requests. Wait a moment and try again."),
        401 | 403 => format!("{service} refused the public profile request. Try again later."),
        _ => format!("{service} returned HTTP {status}. Try again later."),
    }
}

fn minecraft_client() -> Result<Client, String> {
    Client::builder()
        .connect_timeout(std::time::Duration::from_secs(8))
        .timeout(std::time::Duration::from_secs(20))
        .redirect(redirect::Policy::none())
        .user_agent(concat!("FableLauncher/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|_| "Unable to prepare a secure Minecraft profile request.".to_string())
}

async fn fetch_public_minecraft_skin<F, Fut>(
    client: &Client,
    username: &str,
    username_lookup_base: &str,
    session_profile_base: &str,
    fetch_texture: F,
) -> Result<Option<PublicMinecraftSkin>, String>
where
    F: FnOnce(Url) -> Fut,
    Fut: Future<Output = Result<Vec<u8>, String>>,
{
    let profile_response = client
        .get(format!("{username_lookup_base}{username}"))
        .send()
        .await
        .map_err(|_| "Minecraft public profile lookup failed.".to_string())?;
    if matches!(
        profile_response.status(),
        reqwest::StatusCode::NOT_FOUND | reqwest::StatusCode::NO_CONTENT
    ) {
        return Ok(None);
    }
    let profile_bytes =
        read_response_limited(profile_response, 64 * 1024, "Minecraft profile lookup").await?;
    let profile = parse_minecraft_profile_lookup(&profile_bytes)?;
    if !profile.name.eq_ignore_ascii_case(username) {
        return Err("Minecraft returned a profile for a different username.".to_string());
    }

    let session_response = client
        .get(format!(
            "{session_profile_base}{}?unsigned=false",
            profile.id
        ))
        .send()
        .await
        .map_err(|_| "Minecraft public skin profile lookup failed.".to_string())?;
    if matches!(
        session_response.status(),
        reqwest::StatusCode::NOT_FOUND | reqwest::StatusCode::NO_CONTENT
    ) {
        return Ok(None);
    }
    let session_bytes =
        read_response_limited(session_response, 256 * 1024, "Minecraft skin profile").await?;
    let session: MinecraftSessionProfile = serde_json::from_slice(&session_bytes)
        .map_err(|_| "Minecraft returned a malformed skin profile response.".to_string())?;
    if !session.id.eq_ignore_ascii_case(&profile.id)
        || !session.name.eq_ignore_ascii_case(&profile.name)
    {
        return Err("Minecraft returned a mismatched skin profile.".to_string());
    }
    let Some(texture_property) = session
        .properties
        .iter()
        .find(|property| property.name == "textures")
    else {
        return Err("The Minecraft profile has no available skin texture.".to_string());
    };
    let Some((texture_url, model, model_known)) = parse_minecraft_texture(&texture_property.value)?
    else {
        return Err("The Minecraft profile has no available skin texture.".to_string());
    };
    let skin_bytes = fetch_texture(texture_url).await?;
    let decoded = decode_skin_png(&skin_bytes)?;
    Ok(Some(PublicMinecraftSkin {
        profile_name: profile.name,
        rgba: decoded.rgba,
        model,
        model_known,
    }))
}

fn minecraft_cosmetic_status_error(status: reqwest::StatusCode, operation: &str) -> String {
    match status.as_u16() {
        400 | 415 => format!(
            "Minecraft rejected the {operation}. Check the skin image or model and try again."
        ),
        401 | 403 => {
            format!("Minecraft could not authorize the {operation}. Sign in to this account again.")
        }
        429 => {
            format!("Minecraft is rate limiting {operation} requests. Wait a moment and try again.")
        }
        _ => format!(
            "Minecraft refused the {operation} (HTTP {}).",
            status.as_u16()
        ),
    }
}

async fn read_response_limited(
    response: reqwest::Response,
    limit: usize,
    service: &str,
) -> Result<Vec<u8>, String> {
    if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS
        && response.url().host_str() == Some("api.minecraftservices.com")
    {
        return Err(crate::minecraft_rate_limit::response_rate_limit_error(
            &response, service,
        ));
    }
    if !response.status().is_success() {
        return Err(status_error(response.status(), service));
    }
    if response
        .content_length()
        .is_some_and(|length| length > limit as u64)
    {
        return Err(format!("{service} returned an oversized response."));
    }
    let mut bytes = Vec::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| format!("Unable to read the response from {service}."))?;
        if bytes.len().saturating_add(chunk.len()) > limit {
            return Err(format!("{service} returned an oversized response."));
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

fn stage_skin_import(bytes: Vec<u8>) -> Result<String, String> {
    let token = Uuid::new_v4().to_string();
    let pending_imports = PENDING_SKIN_IMPORTS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut pending_imports = pending_imports
        .lock()
        .map_err(|_| "Skin import state is unavailable. Try again.".to_string())?;
    pending_imports.retain(|_, pending| pending.created_at.elapsed() < PENDING_IMPORT_TTL);
    if pending_imports.len() >= MAX_PENDING_IMPORTS {
        return Err(
            "Finish or cancel an open skin import before choosing another skin.".to_string(),
        );
    }
    pending_imports.insert(
        token.clone(),
        PendingSkinImport {
            bytes,
            created_at: std::time::Instant::now(),
        },
    );
    Ok(token)
}

fn validate_skin_name(name: &str) -> Result<String, String> {
    let name = name.trim();
    if name.is_empty()
        || name.chars().count() > MAX_SKIN_NAME_CHARS
        || name.chars().any(char::is_control)
    {
        return Err(format!(
            "Skin names must be 1-{MAX_SKIN_NAME_CHARS} characters and cannot contain control characters."
        ));
    }
    Ok(name.to_string())
}

fn validate_mosaicary_skin_id(skin_id: &str) -> Result<(), String> {
    if skin_id.len() != 12
        || !skin_id
            .bytes()
            .all(|character| character.is_ascii_alphanumeric())
    {
        return Err("The selected Mosaicary skin identifier is invalid.".to_string());
    }
    Ok(())
}

fn validate_skin_attribution(attribution: &SkinAttribution) -> Result<(), String> {
    let page = Url::parse(&attribution.page)
        .map_err(|_| "The skin's Mosaicary attribution is invalid.".to_string())?;
    let model_id = page.path().strip_prefix("/models/").unwrap_or_default();
    let has_invalid_credit = [
        &attribution.name,
        &attribution.author,
        &attribution.publisher,
    ]
    .into_iter()
    .flatten()
    .any(|name| {
        name.trim().is_empty() || name.chars().count() > 100 || name.chars().any(char::is_control)
    });
    if has_invalid_credit
        || page.scheme() != "https"
        || page.host_str() != Some("mosaicary.com")
        || page.query().is_some()
        || page.fragment().is_some()
        || validate_mosaicary_skin_id(model_id).is_err()
        || attribution.license.as_ref().is_some_and(|license| {
            license.chars().count() > 80 || license.chars().any(char::is_control)
        })
    {
        return Err("The skin's Mosaicary attribution is invalid.".to_string());
    }
    Ok(())
}

fn rgba_pixels(
    color_type: ColorType,
    data: &[u8],
    width: u32,
    height: u32,
) -> Result<Vec<u8>, String> {
    let mut rgba = Vec::with_capacity(width as usize * height as usize * 4);
    match color_type {
        ColorType::Rgba => rgba.extend_from_slice(data),
        ColorType::Rgb => {
            for pixel in data.chunks_exact(3) {
                rgba.extend_from_slice(&[pixel[0], pixel[1], pixel[2], 255]);
            }
        }
        ColorType::Grayscale => {
            for value in data {
                rgba.extend_from_slice(&[*value, *value, *value, 255]);
            }
        }
        ColorType::GrayscaleAlpha => {
            for pixel in data.chunks_exact(2) {
                rgba.extend_from_slice(&[pixel[0], pixel[0], pixel[0], pixel[1]]);
            }
        }
        ColorType::Indexed => {
            return Err("The PNG color palette could not be decoded.".to_string());
        }
    }
    if rgba.len() != width as usize * height as usize * 4 {
        return Err("The PNG skin image has an invalid pixel layout.".to_string());
    }
    Ok(rgba)
}

fn copy_legacy_skin_region(
    source: &[u8],
    target: &mut [u8],
    source_x: usize,
    source_y: usize,
    width: usize,
    height: usize,
    destination_x: usize,
    destination_y: usize,
) {
    for y in 0..height {
        for x in 0..width {
            let source_offset = ((source_y + y) * 64 + source_x + x) * 4;
            let destination_offset = ((destination_y + y) * 64 + 64 - destination_x - 1 - x) * 4;
            target[destination_offset..destination_offset + 4]
                .copy_from_slice(&source[source_offset..source_offset + 4]);
        }
    }
}

fn convert_legacy_skin(source: &[u8]) -> Vec<u8> {
    let mut target = vec![0; 64 * 64 * 4];
    target[..source.len()].copy_from_slice(source);

    for (source_x, source_y, width, height, destination_x, destination_y) in [
        (4, 16, 4, 4, 20, 48),
        (8, 16, 4, 4, 24, 48),
        (0, 20, 4, 12, 24, 52),
        (4, 20, 4, 12, 20, 52),
        (8, 20, 4, 12, 16, 52),
        (12, 20, 4, 12, 28, 52),
        (44, 16, 4, 4, 36, 48),
        (48, 16, 4, 4, 40, 48),
        (40, 20, 4, 12, 40, 52),
        (44, 20, 4, 12, 36, 52),
        (48, 20, 4, 12, 32, 52),
        (52, 20, 4, 12, 44, 52),
    ] {
        copy_legacy_skin_region(
            source,
            &mut target,
            source_x,
            source_y,
            width,
            height,
            destination_x,
            destination_y,
        );
    }

    if !source.chunks_exact(4).any(|pixel| pixel[3] != 255) {
        for (x, y, width, height) in [
            (40, 0, 8, 8),
            (48, 0, 8, 8),
            (32, 8, 8, 8),
            (40, 8, 8, 8),
            (48, 8, 8, 8),
            (56, 8, 8, 8),
        ] {
            for row in y..y + height {
                for column in x..x + width {
                    let offset = (row * 64 + column) * 4;
                    target[offset..offset + 4].fill(0);
                }
            }
        }
    }
    target
}

fn make_head_thumbnail(rgba: &[u8]) -> Result<Vec<u8>, String> {
    let mut face = Vec::with_capacity(8 * 8 * 4);
    for y in 0..8 {
        for x in 0..8 {
            let base_offset = ((8 + y) * 64 + 8 + x) * 4;
            let overlay_offset = ((8 + y) * 64 + 40 + x) * 4;
            let base = &rgba[base_offset..base_offset + 4];
            let overlay = &rgba[overlay_offset..overlay_offset + 4];
            let top_alpha = overlay[3] as u32;
            let bottom_alpha = base[3] as u32;
            let alpha = top_alpha + (bottom_alpha * (255 - top_alpha) + 127) / 255;
            let mut pixel = [0u8; 4];
            if alpha > 0 {
                for channel in 0..3 {
                    let top = overlay[channel] as u32 * top_alpha;
                    let bottom =
                        (base[channel] as u32 * bottom_alpha * (255 - top_alpha) + 127) / 255;
                    pixel[channel] = ((top + bottom + alpha / 2) / alpha).min(255) as u8;
                }
                pixel[3] = alpha as u8;
            }
            face.extend_from_slice(&pixel);
        }
    }

    let mut output = Vec::new();
    let mut encoder = Encoder::new(&mut output, 8, 8);
    encoder.set_color(ColorType::Rgba);
    encoder.set_depth(BitDepth::Eight);
    let mut writer = encoder
        .write_header()
        .map_err(|_| "Unable to create a skin thumbnail.".to_string())?;
    writer
        .write_image_data(&face)
        .map_err(|_| "Unable to create a skin thumbnail.".to_string())?;
    drop(writer);
    Ok(output)
}

fn validate_thumbnail_png(bytes: &[u8]) -> bool {
    let mut decoder = Decoder::new(Cursor::new(bytes));
    decoder.set_limits(Limits { bytes: 64 * 1024 });
    let Ok(mut reader) = decoder.read_info() else {
        return false;
    };
    if reader.info().width != 8 || reader.info().height != 8 {
        return false;
    }
    let mut decoded = vec![0; reader.output_buffer_size()];
    reader.next_frame(&mut decoded).is_ok()
}

fn decode_skin_png(bytes: &[u8]) -> Result<DecodedSkin, String> {
    if bytes.len() > MAX_SKIN_BYTES {
        return Err("Skin PNG files must be no larger than 2 MB.".to_string());
    }
    if bytes.len() < 8 || &bytes[..8] != b"\x89PNG\r\n\x1a\n" {
        return Err("The selected file is not a valid PNG image.".to_string());
    }

    let mut decoder = Decoder::new(Cursor::new(bytes));
    decoder.set_limits(Limits {
        bytes: MAX_DECODE_BYTES,
    });
    decoder.set_transformations(Transformations::EXPAND | Transformations::STRIP_16);
    let mut reader = decoder
        .read_info()
        .map_err(|_| "The PNG skin image is corrupted or cannot be decoded.".to_string())?;
    let width = reader.info().width;
    let height = reader.info().height;
    let is_legacy_skin = width == 64 && height == 32;
    if width != 64 || (height != 64 && !is_legacy_skin) {
        return Err("Minecraft skins must be 64 × 64 or legacy 64 × 32 pixels.".to_string());
    }
    let mut decoded = vec![0; reader.output_buffer_size()];
    let frame = reader
        .next_frame(&mut decoded)
        .map_err(|_| "The PNG skin image is corrupted or cannot be decoded.".to_string())?;
    let source_rgba = rgba_pixels(
        reader.output_color_type().0,
        &decoded[..frame.buffer_size()],
        width,
        height,
    )?;
    let rgba = if is_legacy_skin {
        convert_legacy_skin(&source_rgba)
    } else {
        source_rgba
    };
    let thumbnail_png = make_head_thumbnail(&rgba)?;
    Ok(DecodedSkin {
        rgba,
        thumbnail_png,
    })
}

fn png_data_url(bytes: &[u8]) -> String {
    format!("data:image/png;base64,{}", STANDARD.encode(bytes))
}

fn default_minecraft_directory() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        std::env::var_os("APPDATA").map(|path| PathBuf::from(path).join(".minecraft"))
    }
    #[cfg(target_os = "macos")]
    {
        std::env::var_os("HOME")
            .map(|path| PathBuf::from(path).join("Library/Application Support/minecraft"))
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        std::env::var_os("HOME").map(|path| PathBuf::from(path).join(".minecraft"))
    }
}

fn minecraft_version_jars(directory: &Path) -> Vec<PathBuf> {
    let Ok(versions) = fs::read_dir(directory.join("versions")) else {
        return Vec::new();
    };
    let mut jars = Vec::new();
    for version in versions.flatten() {
        let Ok(file_type) = version.file_type() else {
            continue;
        };
        if !file_type.is_dir() {
            continue;
        }
        let Ok(files) = fs::read_dir(version.path()) else {
            continue;
        };
        jars.extend(files.flatten().filter_map(|file| {
            let path = file.path();
            (path.extension().is_some_and(|extension| extension == "jar")
                && file.file_type().is_ok_and(|file_type| file_type.is_file()))
            .then_some(path)
        }));
    }
    jars.sort_by_key(|path| {
        std::cmp::Reverse(
            fs::metadata(path)
                .and_then(|metadata| metadata.modified())
                .ok(),
        )
    });
    jars
}

fn elytra_texture_from_jar(path: &Path) -> Result<Option<Vec<u8>>, String> {
    let Ok(file) = fs::File::open(path) else {
        return Ok(None);
    };
    let Ok(mut archive) = zip::ZipArchive::new(file) else {
        return Ok(None);
    };
    for entry_name in [
        "assets/minecraft/textures/entity/equipment/wings/elytra.png",
        "assets/minecraft/textures/entity/elytra.png",
    ] {
        let Ok(mut entry) = archive.by_name(entry_name) else {
            continue;
        };
        let mut bytes = Vec::new();
        entry
            .by_ref()
            .take((MAX_SKIN_BYTES + 1) as u64)
            .read_to_end(&mut bytes)
            .map_err(|error| {
                format!("Unable to read the installed Minecraft Elytra texture: {error}")
            })?;
        if bytes.len() > MAX_SKIN_BYTES {
            return Err(
                "The installed Minecraft Elytra texture exceeds the supported size.".to_string(),
            );
        }
        validate_cape_png(&bytes)
            .map_err(|_| "The installed Minecraft Elytra texture is invalid.".to_string())?;
        return Ok(Some(bytes));
    }
    Ok(None)
}

fn find_default_elytra_texture(directories: &[PathBuf]) -> Result<Vec<u8>, String> {
    for directory in directories {
        for jar in minecraft_version_jars(directory) {
            if let Some(texture) = elytra_texture_from_jar(&jar)? {
                return Ok(texture);
            }
        }
    }
    Err(
        "Install Minecraft in the configured game directory to preview the default Elytra texture."
            .to_string(),
    )
}

#[tauri::command]
pub fn get_default_elytra_texture(app: tauri::AppHandle) -> Result<String, String> {
    let mut directories = Vec::new();
    if let Some(directory) = crate::settings::read_launcher_config(&app)?
        .preferences
        .default_minecraft_directory
        .map(PathBuf::from)
    {
        directories.push(directory);
    }
    if let Some(directory) = default_minecraft_directory() {
        if !directories.contains(&directory) {
            directories.push(directory);
        }
    }
    let texture = find_default_elytra_texture(&directories)?;
    Ok(png_data_url(&texture))
}

fn encode_skin_png(rgba: &[u8]) -> Result<Vec<u8>, String> {
    let mut output = Vec::new();
    let mut encoder = Encoder::new(&mut output, 64, 64);
    encoder.set_color(ColorType::Rgba);
    encoder.set_depth(BitDepth::Eight);
    let mut writer = encoder
        .write_header()
        .map_err(|_| "Unable to prepare the skin preview.".to_string())?;
    writer
        .write_image_data(rgba)
        .map_err(|_| "Unable to prepare the skin preview.".to_string())?;
    drop(writer);
    Ok(output)
}

fn skin_data_url(rgba: &[u8]) -> Result<String, String> {
    Ok(png_data_url(&encode_skin_png(rgba)?))
}

const DEFAULT_GAME_SKINS: [(&str, &[u8]); 9] = [
    (
        "default-steve",
        include_bytes!("../../src/assets/Skins/Steve_(classic_texture)_JE6.png"),
    ),
    (
        "default-alex",
        include_bytes!("../../src/assets/Skins/Alex_(classic_texture)_JE2.png"),
    ),
    (
        "default-ari",
        include_bytes!("../../src/assets/Skins/Ari_(classic_texture)_JE1.png"),
    ),
    (
        "default-efe",
        include_bytes!("../../src/assets/Skins/Efe_(classic_texture)_JE1.png"),
    ),
    (
        "default-kai",
        include_bytes!("../../src/assets/Skins/Kai_(classic_texture)_JE1.png"),
    ),
    (
        "default-makena",
        include_bytes!("../../src/assets/Skins/Makena_(classic_texture)_JE1.png"),
    ),
    (
        "default-noor",
        include_bytes!("../../src/assets/Skins/Noor_(classic_texture)_JE1.png"),
    ),
    (
        "default-sunny",
        include_bytes!("../../src/assets/Skins/Sunny_(classic_texture)_JE1.png"),
    ),
    (
        "default-zuri",
        include_bytes!("../../src/assets/Skins/Zuri_(classic_texture)_JE1.png"),
    ),
];

pub(crate) struct LocalAppearanceTextures {
    pub skin_png: Option<Vec<u8>>,
    pub skin_model: Option<SkinModel>,
}

pub(crate) fn local_appearance_textures(
    app: &tauri::AppHandle,
    profile: &crate::auth::MinecraftLaunchProfile,
) -> Result<Option<LocalAppearanceTextures>, String> {
    let account_id = &profile.account_id;
    if profile.account_type != crate::auth::MinecraftLaunchAccountType::Offline {
        return Err(
            "Local profile appearance delivery is restricted to offline accounts.".to_string(),
        );
    }
    validate_account(app, account_id)?;
    crate::offline::validate_username(&profile.username)?;
    let account_state = crate::auth::read_account_state(app)?;
    let offline_account = account_state
        .accounts
        .iter()
        .find(|account| account.id() == account_id)
        .and_then(crate::auth::Account::offline_profile)
        .ok_or_else(|| "The selected profile is not an offline Minecraft account.".to_string())?;
    if offline_account.username != profile.username
        || offline_account.uuid != profile.uuid
        || crate::offline::offline_uuid(&profile.username) != profile.uuid
    {
        return Err(
            "The offline profile identity changed during appearance preparation.".to_string(),
        );
    }

    let _library_guard = lock_skin_library()?;
    let skin_directory = profile_directory(app, account_id)?;
    remove_legacy_offline_cape_storage(&skin_directory);
    let skin_metadata = read_metadata(&skin_directory)?;
    resolve_local_appearance_textures(&skin_directory, &skin_metadata)
}

fn resolve_local_appearance_textures(
    skin_directory: &Path,
    skin_metadata: &SkinMetadata,
) -> Result<Option<LocalAppearanceTextures>, String> {
    let (skin_png, skin_model) =
        if let Some(skin_id) = skin_metadata.active_offline_skin_id.as_deref() {
            let skin = skin_metadata
                .skins
                .iter()
                .find(|skin| skin.id == skin_id)
                .ok_or_else(|| {
                    "The selected skin is no longer in this profile's library.".to_string()
                })?;
            let bytes = fs::read(asset_path(&skin_directory, skin)?)
                .map_err(|error| format!("Unable to read the selected in-game skin: {error}"))?;
            if hex::encode(Sha256::digest(&bytes)) != skin.sha256 {
                return Err("The selected in-game skin failed its integrity check.".to_string());
            }
            let decoded = decode_skin_png(&bytes)?;
            let model = match skin.model {
                SkinModel::AutoDetect => infer_skin_model(&decoded.rgba),
                explicit => explicit,
            };
            (Some(encode_skin_png(&decoded.rgba)?), Some(model))
        } else if let Some(skin_id) = skin_metadata.active_offline_default_skin_id.as_deref() {
            let bytes = DEFAULT_GAME_SKINS
                .iter()
                .find_map(|(id, bytes)| (*id == skin_id).then_some(*bytes))
                .ok_or_else(|| "The selected bundled default skin is unavailable.".to_string())?;
            let decoded = decode_skin_png(bytes)?;
            (
                Some(encode_skin_png(&decoded.rgba)?),
                Some(infer_skin_model(&decoded.rgba)),
            )
        } else {
            (None, None)
        };

    if skin_png.is_none() {
        return Ok(None);
    }
    Ok(Some(LocalAppearanceTextures {
        skin_png,
        skin_model,
    }))
}

fn infer_skin_model(rgba: &[u8]) -> SkinModel {
    if rgba.len() != 64 * 64 * 4 {
        return SkinModel::Classic;
    }
    let areas = [
        (50, 16, 2, 4),
        (54, 20, 2, 12),
        (42, 48, 2, 4),
        (46, 52, 2, 12),
    ];
    let all_pixels_match = |predicate: &dyn Fn(&[u8]) -> bool| {
        areas.iter().all(|(x, y, width, height)| {
            (0..*height).all(|dy| {
                (0..*width).all(|dx| {
                    let offset = (((y + dy) * 64 + x + dx) * 4) as usize;
                    predicate(&rgba[offset..offset + 4])
                })
            })
        })
    };
    let has_transparency = areas.iter().any(|(x, y, width, height)| {
        (0..*height).any(|dy| {
            (0..*width).any(|dx| {
                let offset = (((y + dy) * 64 + x + dx) * 4 + 3) as usize;
                rgba[offset] != 255
            })
        })
    });
    if has_transparency
        || all_pixels_match(&|pixel| pixel == [0, 0, 0, 255])
        || all_pixels_match(&|pixel| pixel == [255, 255, 255, 255])
    {
        SkinModel::Slim
    } else {
        SkinModel::Classic
    }
}

fn resolved_skin_model(model: SkinModel, rgba: &[u8]) -> SkinModel {
    if model == SkinModel::AutoDetect {
        infer_skin_model(rgba)
    } else {
        model
    }
}

fn profile_directory_name(account_id: &str) -> String {
    hex::encode(Sha256::digest(account_id.as_bytes()))
}

fn profile_directory(app: &tauri::AppHandle, account_id: &str) -> Result<PathBuf, String> {
    let root = app
        .path()
        .app_local_data_dir()
        .map_err(|error| format!("Unable to locate launcher data: {error}"))?
        .join("cosmetics")
        .join(profile_directory_name(account_id));
    fs::create_dir_all(root.join("assets"))
        .map_err(|error| format!("Unable to create the skin library: {error}"))?;
    Ok(root)
}

fn cape_directory(app: &tauri::AppHandle, account_id: &str) -> Result<PathBuf, String> {
    let directory = profile_directory(app, account_id)?.join("capes");
    fs::create_dir_all(directory.join("assets"))
        .map_err(|error| format!("Unable to create the cape library: {error}"))?;
    Ok(directory)
}

fn remove_legacy_offline_cape_storage(profile_directory: &Path) {
    if let Err(error) = fs::remove_dir_all(profile_directory.join("capes")) {
        if error.kind() != std::io::ErrorKind::NotFound {
            eprintln!(
                "[skins] operation=remove-legacy-offline-capes failed kind={:?}",
                error.kind()
            );
        }
    }
}

fn cape_metadata_path(directory: &Path) -> PathBuf {
    directory.join("capes.json")
}

fn cape_asset_path(directory: &Path, digest: &str) -> Result<PathBuf, String> {
    if digest.len() != 64 || !digest.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("Cape library metadata contains an invalid asset identifier.".to_string());
    }
    Ok(directory.join("assets").join(format!("{digest}.png")))
}

fn validate_cape_png(bytes: &[u8]) -> Result<(), String> {
    if bytes.len() > MAX_SKIN_BYTES {
        return Err("Cape PNG files must be no larger than 2 MB.".to_string());
    }
    if bytes.len() < 8 || &bytes[..8] != b"\x89PNG\r\n\x1a\n" {
        return Err("The selected file is not a valid PNG image.".to_string());
    }
    let mut decoder = Decoder::new(Cursor::new(bytes));
    decoder.set_limits(Limits {
        bytes: MAX_CAPE_DECODE_BYTES,
    });
    decoder.set_transformations(Transformations::EXPAND | Transformations::STRIP_16);
    let mut reader = decoder
        .read_info()
        .map_err(|_| "The cape PNG is corrupted or cannot be decoded.".to_string())?;
    let width = reader.info().width;
    let height = reader.info().height;
    let supported = width > 0
        && height > 0
        && width <= 2048
        && height <= 1024
        && ((width % 64 == 0 && height % 32 == 0 && width / 64 == height / 32)
            || (width % 22 == 0 && height % 17 == 0 && width / 22 == height / 17)
            || (width % 46 == 0 && height % 22 == 0 && width / 46 == height / 22));
    if !supported {
        return Err(
            "Cape images must use a supported Minecraft cape layout: 64 × 32, 22 × 17, or 46 × 22 pixels (or an integer-scaled version)."
                .to_string(),
        );
    }
    let mut decoded = vec![0; reader.output_buffer_size()];
    reader
        .next_frame(&mut decoded)
        .map_err(|_| "The cape PNG is corrupted or cannot be decoded.".to_string())?;
    Ok(())
}

fn validate_cape_metadata(metadata: &CapeMetadata) -> Result<(), String> {
    if metadata.official_capes.len() > MAX_CAPE_COUNT {
        return Err("Cape library metadata exceeds the supported item limit.".to_string());
    }
    if metadata
        .official_profile_id
        .as_deref()
        .is_some_and(|profile_id| {
            profile_id.len() != 32 || !profile_id.bytes().all(|byte| byte.is_ascii_hexdigit())
        })
    {
        return Err("Cape library metadata contains an invalid Minecraft profile ID.".to_string());
    }
    let mut ids = std::collections::HashSet::new();
    for cape in &metadata.official_capes {
        if cape.id.is_empty()
            || cape.id.len() > 80
            || !cape
                .id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        {
            return Err(
                "Cape library metadata contains an invalid official cape identifier.".to_string(),
            );
        }
        validate_skin_name(&cape.name)?;
        if cape.sha256.len() != 64
            || !cape.sha256.bytes().all(|byte| byte.is_ascii_hexdigit())
            || !ids.insert(format!("official:{}", cape.id))
        {
            return Err(
                "Cape library metadata is invalid or contains duplicate capes.".to_string(),
            );
        }
    }
    if metadata
        .active_official_cape_id
        .as_deref()
        .is_some_and(|active_id| {
            !metadata
                .official_capes
                .iter()
                .any(|cape| cape.id == active_id)
        })
    {
        return Err("Cape library metadata contains an unknown active official cape.".to_string());
    }
    if metadata.selected_cape_id != "system:no-cape"
        && !metadata
            .official_capes
            .iter()
            .any(|cape| metadata.selected_cape_id == format!("official:{}", cape.id))
    {
        return Err("Cape library metadata refers to a cape that no longer exists.".to_string());
    }
    Ok(())
}

fn read_cape_metadata(directory: &Path) -> Result<CapeMetadata, String> {
    let path = cape_metadata_path(directory);
    match fs::metadata(&path) {
        Ok(metadata) if metadata.len() > MAX_METADATA_BYTES => {
            return Err("The saved cape library exceeds the supported size.".to_string());
        }
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(CapeMetadata::default());
        }
        Err(error) => return Err(format!("Unable to inspect the cape library: {error}")),
    }
    let bytes =
        fs::read(path).map_err(|error| format!("Unable to read the cape library: {error}"))?;
    let mut metadata: CapeMetadata = serde_json::from_slice(&bytes)
        .map_err(|_| "The saved cape library is corrupted and could not be loaded.".to_string())?;
    if metadata.selected_cape_id.starts_with("custom:") {
        metadata.selected_cape_id = "system:no-cape".to_string();
    }
    validate_cape_metadata(&metadata)?;
    Ok(metadata)
}

fn write_cape_metadata(directory: &Path, metadata: &CapeMetadata) -> Result<(), String> {
    validate_cape_metadata(metadata)?;
    let path = cape_metadata_path(directory);
    let temporary = directory.join(format!("capes-{}.tmp", Uuid::new_v4()));
    let bytes = serde_json::to_vec_pretty(metadata)
        .map_err(|_| "Unable to serialize the cape library.".to_string())?;
    if let Err(error) = fs::write(&temporary, bytes) {
        let _ = fs::remove_file(&temporary);
        return Err(format!("Unable to save the cape library: {error}"));
    }
    if let Err(error) = fs::rename(&temporary, &path) {
        let _ = fs::remove_file(&temporary);
        return Err(format!("Unable to save the cape library: {error}"));
    }
    Ok(())
}

fn read_cape_asset(directory: &Path, digest: &str) -> Result<Vec<u8>, String> {
    let bytes = fs::read(cape_asset_path(directory, digest)?)
        .map_err(|error| format!("Unable to read a saved cape: {error}"))?;
    if hex::encode(Sha256::digest(&bytes)) != digest {
        return Err("A saved cape asset failed its integrity check.".to_string());
    }
    validate_cape_png(&bytes)?;
    Ok(bytes)
}

fn remove_unowned_cape_assets(directory: &Path, metadata: &CapeMetadata) -> Result<(), String> {
    let asset_directory = directory.join("assets");
    let entries = match fs::read_dir(&asset_directory) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(format!("Unable to inspect cached cape images: {error}")),
    };
    let referenced = metadata
        .official_capes
        .iter()
        .map(|cape| cape.sha256.as_str())
        .collect::<std::collections::HashSet<_>>();
    for entry in entries {
        let entry =
            entry.map_err(|error| format!("Unable to inspect cached cape images: {error}"))?;
        let path = entry.path();
        let is_png = path
            .extension()
            .and_then(|extension| extension.to_str())
            .is_some_and(|extension| extension.eq_ignore_ascii_case("png"));
        let digest = path
            .file_stem()
            .and_then(|stem| stem.to_str())
            .unwrap_or_default();
        if is_png && !referenced.contains(digest) {
            fs::remove_file(path).map_err(|error| {
                format!("Unable to remove a legacy imported cape image: {error}")
            })?;
        }
    }
    Ok(())
}

fn validate_account(app: &tauri::AppHandle, account_id: &str) -> Result<(), String> {
    let state = crate::auth::read_account_state(app)?;
    if state
        .accounts
        .iter()
        .any(|account| account.id() == account_id)
    {
        Ok(())
    } else {
        Err("Select a valid launcher profile before managing skins.".to_string())
    }
}

fn metadata_path(directory: &Path) -> PathBuf {
    directory.join("skins.json")
}

fn asset_path(directory: &Path, skin: &StoredSkin) -> Result<PathBuf, String> {
    if skin.sha256.len() != 64 || !skin.sha256.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("Skin library metadata contains an invalid asset identifier.".to_string());
    }
    Ok(directory
        .join("assets")
        .join(format!("{}.png", skin.sha256)))
}

fn thumbnail_path(directory: &Path, skin_id: &str) -> Result<PathBuf, String> {
    let id = Uuid::parse_str(skin_id)
        .map_err(|_| "Skin library metadata contains an invalid skin identifier.".to_string())?;
    Ok(directory.join("assets").join(format!("{}-thumb.png", id)))
}

fn validate_metadata(metadata: &SkinMetadata) -> Result<(), String> {
    if metadata.version > 1 || metadata.skins.len() > MAX_SKIN_COUNT {
        return Err("Skin library metadata exceeds the supported item limit.".to_string());
    }
    let mut ids = std::collections::HashSet::new();
    let mut assets = std::collections::HashSet::new();
    for skin in &metadata.skins {
        Uuid::parse_str(&skin.id).map_err(|_| {
            "Skin library metadata contains an invalid skin identifier.".to_string()
        })?;
        validate_skin_name(&skin.name)?;
        if skin.sha256.len() != 64
            || !skin.sha256.bytes().all(|byte| byte.is_ascii_hexdigit())
            || !ids.insert(skin.id.as_str())
            || !assets.insert((skin.sha256.as_str(), skin.model))
        {
            return Err(
                "Skin library metadata is invalid or contains duplicate assets.".to_string(),
            );
        }
        if let Some(attribution) = &skin.attribution {
            validate_skin_attribution(attribution)?;
        }
    }
    if metadata
        .selected_skin_id
        .as_ref()
        .is_some_and(|id| !metadata.skins.iter().any(|skin| &skin.id == id))
    {
        return Err("Skin library metadata refers to a skin that no longer exists.".to_string());
    }
    if metadata
        .selected_default_skin_id
        .as_deref()
        .is_some_and(|id| !DEFAULT_SKIN_IDS.contains(&id))
        || (metadata.selected_skin_id.is_some() && metadata.selected_default_skin_id.is_some())
    {
        return Err(
            "Skin library metadata contains an invalid default skin selection.".to_string(),
        );
    }
    if metadata
        .active_offline_skin_id
        .as_ref()
        .is_some_and(|id| !metadata.skins.iter().any(|skin| &skin.id == id))
        || metadata
            .active_offline_default_skin_id
            .as_deref()
            .is_some_and(|id| !DEFAULT_SKIN_IDS.contains(&id))
        || (metadata.active_offline_skin_id.is_some()
            && metadata.active_offline_default_skin_id.is_some())
    {
        return Err("Skin library metadata contains an invalid active Offline skin.".to_string());
    }
    if metadata
        .active_minecraft_default_skin_id
        .as_deref()
        .is_some_and(|id| !is_default_skin_id(id))
        || metadata.active_minecraft_default_skin_id.is_some()
            != metadata.active_minecraft_default_skin_sha256.is_some()
        || metadata
            .active_minecraft_default_skin_sha256
            .as_deref()
            .is_some_and(|hash| {
                hash.len() != 64 || !hash.bytes().all(|byte| byte.is_ascii_hexdigit())
            })
    {
        return Err(
            "Skin library metadata contains an invalid active Minecraft default skin.".to_string(),
        );
    }
    Ok(())
}

fn is_default_skin_id(skin_id: &str) -> bool {
    DEFAULT_SKIN_IDS.contains(&skin_id)
}

fn valid_default_skin_ids(default_skins: &[(&'static str, &'static [u8])]) -> Vec<&'static str> {
    default_skins
        .iter()
        .filter_map(|(id, bytes)| {
            (DEFAULT_SKIN_IDS.contains(id) && decode_skin_png(bytes).is_ok()).then_some(*id)
        })
        .collect()
}

fn choose_random_default_skin<R: RngCore + ?Sized>(
    default_skins: &[(&'static str, &'static [u8])],
    rng: &mut R,
) -> Option<&'static str> {
    let available = valid_default_skin_ids(default_skins);
    let count = u64::try_from(available.len()).ok()?;
    if count == 0 {
        return None;
    }

    let rejection_threshold = count.wrapping_neg() % count;
    loop {
        let value = rng.next_u64();
        if value >= rejection_threshold {
            return available.get((value % count) as usize).copied();
        }
    }
}

fn stored_skin_asset_is_valid(directory: &Path, skin: &StoredSkin) -> bool {
    let Ok(path) = asset_path(directory, skin) else {
        return false;
    };
    let Ok(bytes) = fs::read(path) else {
        return false;
    };
    hex::encode(Sha256::digest(&bytes)) == skin.sha256 && decode_skin_png(&bytes).is_ok()
}

fn assignment_is_valid(
    skin_id: Option<&str>,
    default_skin_id: Option<&str>,
    saved_skin_ids: &HashSet<String>,
    default_skin_ids: &HashSet<&str>,
) -> bool {
    match (skin_id, default_skin_id) {
        (Some(skin_id), None) => saved_skin_ids.contains(skin_id),
        (None, Some(default_skin_id)) => default_skin_ids.contains(default_skin_id),
        _ => false,
    }
}

fn prune_invalid_offline_skin_assets(
    directory: &Path,
    metadata: &mut SkinMetadata,
    valid_default_ids: &HashSet<&str>,
) -> bool {
    let valid_saved_ids: HashSet<_> = metadata
        .skins
        .iter()
        .filter(|skin| stored_skin_asset_is_valid(directory, skin))
        .map(|skin| skin.id.clone())
        .collect();
    let previous_skin_count = metadata.skins.len();
    metadata
        .skins
        .retain(|skin| valid_saved_ids.contains(&skin.id));
    let mut changed = metadata.skins.len() != previous_skin_count;

    if metadata
        .selected_skin_id
        .as_ref()
        .is_some_and(|id| !valid_saved_ids.contains(id))
    {
        metadata.selected_skin_id = None;
        changed = true;
    }
    if metadata
        .active_offline_skin_id
        .as_ref()
        .is_some_and(|id| !valid_saved_ids.contains(id))
    {
        metadata.active_offline_skin_id = None;
        changed = true;
    }
    if metadata
        .selected_default_skin_id
        .as_deref()
        .is_some_and(|id| !valid_default_ids.contains(id))
    {
        metadata.selected_default_skin_id = None;
        changed = true;
    }
    if metadata
        .active_offline_default_skin_id
        .as_deref()
        .is_some_and(|id| !valid_default_ids.contains(id))
    {
        metadata.active_offline_default_skin_id = None;
        changed = true;
    }
    changed
}

fn has_valid_offline_skin_assignment(
    metadata: &SkinMetadata,
    valid_default_ids: &HashSet<&str>,
) -> bool {
    if !metadata.skins.is_empty() {
        return true;
    }
    let saved_ids: HashSet<_> = metadata.skins.iter().map(|skin| skin.id.clone()).collect();
    assignment_is_valid(
        metadata.selected_skin_id.as_deref(),
        metadata.selected_default_skin_id.as_deref(),
        &saved_ids,
        valid_default_ids,
    ) || assignment_is_valid(
        metadata.active_offline_skin_id.as_deref(),
        metadata.active_offline_default_skin_id.as_deref(),
        &saved_ids,
        valid_default_ids,
    )
}

fn reconcile_offline_skin_assignment<R: RngCore + ?Sized>(
    directory: &Path,
    metadata: &mut SkinMetadata,
    is_offline: bool,
    default_skins: &[(&'static str, &'static [u8])],
    rng: &mut R,
) -> Result<bool, String> {
    if !is_offline {
        return Ok(false);
    }

    let valid_default_skin_ids: HashSet<_> =
        valid_default_skin_ids(default_skins).into_iter().collect();
    let mut changed =
        prune_invalid_offline_skin_assets(directory, metadata, &valid_default_skin_ids);
    let saved_skin_ids: HashSet<_> = metadata.skins.iter().map(|skin| skin.id.clone()).collect();

    let selected_is_valid = assignment_is_valid(
        metadata.selected_skin_id.as_deref(),
        metadata.selected_default_skin_id.as_deref(),
        &saved_skin_ids,
        &valid_default_skin_ids,
    );
    let active_is_valid = assignment_is_valid(
        metadata.active_offline_skin_id.as_deref(),
        metadata.active_offline_default_skin_id.as_deref(),
        &saved_skin_ids,
        &valid_default_skin_ids,
    );

    if selected_is_valid && active_is_valid {
        return Ok(changed);
    }
    if selected_is_valid {
        let selected_skin_id = metadata.selected_skin_id.clone();
        let selected_default_skin_id = metadata.selected_default_skin_id.clone();
        set_active_offline_skin(
            metadata,
            selected_skin_id.as_deref(),
            selected_default_skin_id.as_deref(),
        )?;
        return Ok(true);
    }
    if active_is_valid {
        let active_skin_id = metadata.active_offline_skin_id.clone();
        let active_default_skin_id = metadata.active_offline_default_skin_id.clone();
        set_selected_skin(
            metadata,
            active_skin_id.as_deref(),
            active_default_skin_id.as_deref(),
        )?;
        return Ok(true);
    }

    if let Some(saved_skin) = metadata.skins.iter().max_by_key(|skin| skin.imported_at) {
        let saved_skin_id = saved_skin.id.clone();
        set_offline_skin_as_applied(metadata, Some(&saved_skin_id), None)?;
        return Ok(true);
    }

    let selected_default_skin_id =
        choose_random_default_skin(default_skins, rng).unwrap_or("default-steve");
    set_offline_skin_as_applied(metadata, None, Some(selected_default_skin_id))?;
    changed = true;
    Ok(changed)
}

async fn initialize_offline_skin_with_lookup<R>(
    directory: &Path,
    default_skins: &[(&'static str, &'static [u8])],
    rng: &mut R,
    lookup_timeout: std::time::Duration,
    lookup: BoxFuture<'_, Result<Option<PublicMinecraftSkin>, String>>,
) -> Result<(), String>
where
    R: RngCore + ?Sized,
{
    let valid_default_ids: HashSet<_> = valid_default_skin_ids(default_skins).into_iter().collect();
    {
        let _library_guard = lock_skin_library()?;
        let mut metadata = read_metadata(directory)?;
        let repaired =
            prune_invalid_offline_skin_assets(directory, &mut metadata, &valid_default_ids);
        if has_valid_offline_skin_assignment(&metadata, &valid_default_ids) {
            let reconciled = reconcile_offline_skin_assignment(
                directory,
                &mut metadata,
                true,
                default_skins,
                rng,
            )?;
            if repaired || reconciled {
                write_metadata(directory, &metadata)?;
            }
            return Ok(());
        }
        if repaired {
            write_metadata(directory, &metadata)?;
        }
    }

    let candidate = tokio::time::timeout(lookup_timeout, lookup)
        .await
        .ok()
        .and_then(Result::ok)
        .flatten();
    if let Some(candidate) = candidate {
        let imported = {
            let _library_guard = lock_skin_library()?;
            let mut metadata = read_metadata(directory)?;
            let repaired =
                prune_invalid_offline_skin_assets(directory, &mut metadata, &valid_default_ids);
            if has_valid_offline_skin_assignment(&metadata, &valid_default_ids) {
                let reconciled = reconcile_offline_skin_assignment(
                    directory,
                    &mut metadata,
                    true,
                    default_skins,
                    rng,
                )?;
                if repaired || reconciled {
                    write_metadata(directory, &metadata)?;
                }
                return Ok(());
            }
            if repaired {
                write_metadata(directory, &metadata)?;
            }

            let model = if candidate.model_known {
                candidate.model
            } else {
                infer_skin_model(&candidate.rgba)
            };
            save_profile_skin_to_directory(
                directory,
                &candidate.rgba,
                model,
                &format!("{} skin", candidate.profile_name),
                SkinOrigin::Imported,
            )
            .and_then(|skin_id| {
                let mut metadata = read_metadata(directory)?;
                set_offline_skin_as_applied(&mut metadata, Some(&skin_id), None)?;
                write_metadata(directory, &metadata)
            })
        };
        if imported.is_ok() {
            return Ok(());
        }
    }

    ensure_profile_skin_assignment(directory, true).map(|_| ())
}

fn ensure_profile_skin_assignment(
    directory: &Path,
    is_offline: bool,
) -> Result<SkinMetadata, String> {
    let _library_guard = lock_skin_library()?;
    let mut metadata = read_metadata(directory)?;
    let mut rng = OsRng;
    if reconcile_offline_skin_assignment(
        directory,
        &mut metadata,
        is_offline,
        &DEFAULT_GAME_SKINS,
        &mut rng,
    )? {
        write_metadata(directory, &metadata)?;
    }
    Ok(metadata)
}

pub(crate) fn ensure_offline_skin_assignment(
    app: &tauri::AppHandle,
    account_id: &str,
) -> Result<(), String> {
    let account_state = crate::auth::read_account_state(app)?;
    let is_offline = account_state
        .accounts
        .iter()
        .find(|account| account.id() == account_id)
        .and_then(crate::auth::Account::offline_profile)
        .is_some();
    if !is_offline {
        return Ok(());
    }
    let directory = profile_directory(app, account_id)?;
    ensure_profile_skin_assignment(&directory, true)?;
    Ok(())
}

pub(crate) async fn initialize_offline_profile_skin(
    app: &tauri::AppHandle,
    account_id: &str,
    username: &str,
) -> Result<(), String> {
    let account_state = crate::auth::read_account_state(app)?;
    let profile = account_state
        .accounts
        .iter()
        .find(|account| account.id() == account_id)
        .and_then(crate::auth::Account::offline_profile)
        .ok_or_else(|| "The new profile is not an Offline Minecraft account.".to_string())?;
    let username = validate_minecraft_username(username)?;
    if !profile.username.eq_ignore_ascii_case(username) {
        return Err("The Offline profile changed before its skin was initialized.".to_string());
    }
    let directory = profile_directory(app, account_id)?;
    let username = username.to_string();
    let lookup = Box::pin(async move {
        let client = minecraft_client()?;
        fetch_public_minecraft_skin(
            &client,
            &username,
            MINECRAFT_USERNAME_URL,
            MOJANG_SESSION_URL,
            |url| async {
                let response = client.get(url).send().await.map_err(|_| {
                    "Unable to fetch the public Minecraft skin texture.".to_string()
                })?;
                read_response_limited(response, MAX_SKIN_BYTES, "Minecraft skin image").await
            },
        )
        .await
    });
    let mut rng = OsRng;
    initialize_offline_skin_with_lookup(
        &directory,
        &DEFAULT_GAME_SKINS,
        &mut rng,
        std::time::Duration::from_secs(6),
        lookup,
    )
    .await
}

fn clear_removed_active_skin(metadata: &mut SkinMetadata, removed_skin_id: &str) {
    if metadata.active_offline_skin_id.as_deref() == Some(removed_skin_id) {
        metadata.active_offline_skin_id = None;
    }
}

fn set_active_offline_skin(
    metadata: &mut SkinMetadata,
    skin_id: Option<&str>,
    default_skin_id: Option<&str>,
) -> Result<(), String> {
    match (skin_id, default_skin_id) {
        (Some(skin_id), None) if metadata.skins.iter().any(|skin| skin.id == skin_id) => {}
        (None, Some(default_skin_id)) if is_default_skin_id(default_skin_id) => {}
        _ => return Err("Choose one valid saved or bundled skin to apply locally.".to_string()),
    }
    metadata.version = 1;
    metadata.active_offline_skin_id = skin_id.map(str::to_string);
    metadata.active_offline_default_skin_id = default_skin_id.map(str::to_string);
    Ok(())
}

fn set_selected_skin(
    metadata: &mut SkinMetadata,
    skin_id: Option<&str>,
    default_skin_id: Option<&str>,
) -> Result<(), String> {
    match (skin_id, default_skin_id) {
        (Some(skin_id), None) if metadata.skins.iter().any(|skin| skin.id == skin_id) => {}
        (None, Some(default_skin_id)) if is_default_skin_id(default_skin_id) => {}
        (None, None) => {}
        _ => return Err("Choose one valid saved or bundled skin to preview.".to_string()),
    }
    metadata.selected_skin_id = skin_id.map(str::to_string);
    metadata.selected_default_skin_id = default_skin_id.map(str::to_string);
    Ok(())
}

fn set_offline_skin_as_applied(
    metadata: &mut SkinMetadata,
    skin_id: Option<&str>,
    default_skin_id: Option<&str>,
) -> Result<(), String> {
    set_active_offline_skin(metadata, skin_id, default_skin_id)?;
    set_selected_skin(metadata, skin_id, default_skin_id)
}

fn new_skin_metadata() -> SkinMetadata {
    SkinMetadata {
        version: 1,
        ..SkinMetadata::default()
    }
}

fn read_metadata(directory: &Path) -> Result<SkinMetadata, String> {
    let path = metadata_path(directory);
    match fs::metadata(&path) {
        Ok(metadata) if metadata.len() > MAX_METADATA_BYTES => {
            return Err("The saved skin library exceeds the supported size.".to_string());
        }
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(new_skin_metadata());
        }
        Err(error) => return Err(format!("Unable to inspect the skin library: {error}")),
    }
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(new_skin_metadata());
        }

        Err(error) => return Err(format!("Unable to read the skin library: {error}")),
    };
    let mut metadata: SkinMetadata = serde_json::from_slice(&bytes)
        .map_err(|_| "The saved skin library is corrupted and could not be loaded.".to_string())?;
    if metadata.version == 0 {
        metadata.active_offline_skin_id = metadata.selected_skin_id.clone();
        metadata.active_offline_default_skin_id = metadata.selected_default_skin_id.clone();
        metadata.version = 1;
    }
    validate_metadata(&metadata)?;
    Ok(metadata)
}

#[cfg(test)]
fn find_duplicate_skin<'a>(
    metadata: &'a SkinMetadata,
    digest: &str,
    model: SkinModel,
) -> Option<&'a StoredSkin> {
    metadata
        .skins
        .iter()
        .find(|skin| skin.sha256 == digest && skin.model == model)
}

fn find_matching_skin<'a>(
    directory: &Path,
    metadata: &'a SkinMetadata,
    rgba: &[u8],
    model: SkinModel,
) -> Result<Option<&'a StoredSkin>, String> {
    let candidates =
        metadata
            .skins
            .iter()
            .filter(|skin| skin.model == model)
            .chain(metadata.skins.iter().filter(|skin| {
                skin.model == SkinModel::AutoDetect && model != SkinModel::AutoDetect
            }));
    for skin in candidates {
        let bytes = fs::read(asset_path(directory, skin)?)
            .map_err(|_| format!("Unable to verify saved skin '{}'.", skin.name))?;
        if hex::encode(Sha256::digest(&bytes)) != skin.sha256 {
            return Err(format!(
                "Saved skin '{}' failed its integrity check.",
                skin.name
            ));
        }
        if decode_skin_png(&bytes)?.rgba == rgba {
            return Ok(Some(skin));
        }
    }
    Ok(None)
}

fn write_skin_asset(
    directory: &Path,
    path: &Path,
    bytes: &[u8],
    digest: &str,
) -> Result<(), String> {
    if path.exists() {
        let existing = fs::read(path)
            .map_err(|_| "Unable to verify the existing saved skin texture.".to_string())?;
        if hex::encode(Sha256::digest(existing)) != digest {
            return Err("A saved skin texture already exists with different content.".to_string());
        }
        return Ok(());
    }
    let temporary = directory.join(format!("skin-{}.tmp", Uuid::new_v4()));
    fs::write(&temporary, bytes).map_err(|error| {
        let _ = fs::remove_file(&temporary);
        format!("Unable to persist the skin texture: {error}")
    })?;
    crate::system::atomic_replace(&temporary, path).map_err(|error| {
        let _ = fs::remove_file(&temporary);
        format!("Unable to persist the skin texture: {error}")
    })
}

fn write_metadata(directory: &Path, metadata: &SkinMetadata) -> Result<(), String> {
    let mut metadata = metadata.clone();
    metadata.version = 1;
    validate_metadata(&metadata)?;
    let path = metadata_path(directory);
    let temporary = directory.join(format!("skins-{}.tmp", Uuid::new_v4()));
    let bytes = serde_json::to_vec_pretty(&metadata)
        .map_err(|_| "Unable to serialize the skin library.".to_string())?;
    if let Err(error) = fs::write(&temporary, bytes) {
        let _ = fs::remove_file(&temporary);
        return Err(format!("Unable to save the skin library: {error}"));
    }
    if let Err(error) = crate::system::atomic_replace(&temporary, &path) {
        let _ = fs::remove_file(&temporary);
        return Err(format!("Unable to save the skin library: {error}"));
    }
    Ok(())
}

fn make_skin_card(directory: &Path, skin: &StoredSkin) -> Result<SkinCard, String> {
    let asset_bytes = fs::read(asset_path(directory, skin)?)
        .map_err(|error| format!("Unable to read a saved skin: {error}"))?;
    if hex::encode(Sha256::digest(&asset_bytes)) != skin.sha256 {
        return Err("A saved skin asset failed its integrity check.".to_string());
    }
    let decoded = decode_skin_png(&asset_bytes)?;
    let thumbnail = thumbnail_path(directory, &skin.id)?;
    let bytes = match fs::read(&thumbnail) {
        Ok(bytes) if validate_thumbnail_png(&bytes) => bytes,
        Ok(_) => {
            fs::write(&thumbnail, &decoded.thumbnail_png)
                .map_err(|error| format!("Unable to repair a skin thumbnail: {error}"))?;
            decoded.thumbnail_png
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            fs::write(&thumbnail, &decoded.thumbnail_png)
                .map_err(|error| format!("Unable to recreate a skin thumbnail: {error}"))?;
            decoded.thumbnail_png
        }
        Err(error) => return Err(format!("Unable to read a skin thumbnail: {error}")),
    };
    Ok(SkinCard {
        id: skin.id.clone(),
        name: skin.name.clone(),
        model: resolved_skin_model(skin.model, &decoded.rgba),
        imported_at: skin.imported_at,
        thumbnail_data_url: png_data_url(&bytes),
        origin: skin.origin,
        attribution: skin.attribution.clone(),
    })
}

fn persist_profile_skin(
    app: &tauri::AppHandle,
    account_id: &str,
    rgba: &[u8],
    model: SkinModel,
    suggested_name: &str,
    origin: SkinOrigin,
) -> Result<String, String> {
    let _library_guard = lock_skin_library()?;
    let directory = profile_directory(app, account_id)?;
    save_profile_skin_to_directory(&directory, rgba, model, suggested_name, origin)
}

fn save_profile_skin_to_directory(
    directory: &Path,
    rgba: &[u8],
    model: SkinModel,
    suggested_name: &str,
    origin: SkinOrigin,
) -> Result<String, String> {
    fs::create_dir_all(directory.join("assets"))
        .map_err(|error| format!("Unable to prepare the saved skin library: {error}"))?;
    let mut metadata = read_metadata(directory)?;
    if let Some(existing) = find_matching_skin(&directory, &metadata, rgba, model)? {
        let existing_id = existing.id.clone();
        let index = metadata
            .skins
            .iter()
            .position(|skin| skin.id == existing_id)
            .ok_or_else(|| "The matching saved skin could not be located.".to_string())?;
        let mut changed = false;
        if origin == SkinOrigin::PreviousAccount
            && metadata.skins[index].origin == SkinOrigin::MinecraftAccount
        {
            metadata.skins[index].origin = SkinOrigin::PreviousAccount;
            changed = true;
        } else if origin == SkinOrigin::MinecraftAccount
            && metadata.skins[index].origin == SkinOrigin::PreviousAccount
        {
            metadata.skins[index].origin = SkinOrigin::MinecraftAccount;
            changed = true;
        }
        if changed {
            write_metadata(&directory, &metadata)?;
        }
        return Ok(existing_id);
    }
    if metadata.skins.len() >= MAX_SKIN_COUNT {
        return Err(format!(
            "The saved skin library is full ({MAX_SKIN_COUNT} skins). Remove a saved skin before changing the account skin."
        ));
    }
    let png = encode_skin_png(rgba)?;
    let digest = hex::encode(Sha256::digest(&png));
    let name = validate_skin_name(suggested_name).unwrap_or_else(|_| "Previous Skin".to_string());
    let skin = StoredSkin {
        id: Uuid::new_v4().to_string(),
        name,
        model,
        imported_at: now_millis(),
        sha256: digest,
        origin,
        attribution: None,
    };
    write_skin_asset(
        &directory,
        &asset_path(&directory, &skin)?,
        &png,
        &skin.sha256,
    )?;
    let decoded = decode_skin_png(&png)?;
    let thumbnail = thumbnail_path(&directory, &skin.id)?;
    let temporary = directory.join(format!("skin-thumb-{}.tmp", Uuid::new_v4()));
    fs::write(&temporary, decoded.thumbnail_png).map_err(|error| {
        let _ = fs::remove_file(&temporary);
        format!("Unable to persist the saved skin preview: {error}")
    })?;
    crate::system::atomic_replace(&temporary, &thumbnail).map_err(|error| {
        let _ = fs::remove_file(&temporary);
        format!("Unable to persist the saved skin preview: {error}")
    })?;
    let saved_id = skin.id.clone();
    metadata.skins.insert(0, skin);
    if let Err(error) = write_metadata(&directory, &metadata) {
        return Err(format!(
            "Unable to finish saving the Minecraft profile skin. Its texture was retained safely; retry the account skin change. {error}"
        ));
    }
    Ok(saved_id)
}

async fn save_previous_skin_then_apply<T, S, F, Fut>(
    previous_skin: Result<Option<(Vec<u8>, SkinModel)>, String>,
    save_previous: S,
    apply: F,
) -> Result<T, String>
where
    S: FnOnce(&[u8], SkinModel) -> Result<(), String>,
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<T, String>>,
{
    if let Some((rgba, model)) = previous_skin? {
        save_previous(&rgba, model).map_err(|error| {
            format!(
                "The current Minecraft skin could not be safely saved. No skin change was made. {error}"
            )
        })?;
    }
    apply().await
}

fn confirmed_uploaded_skin(
    expected_rgba: &[u8],
    expected_model: SkinModel,
    refreshed: Option<(MinecraftSkinPreview, Vec<u8>)>,
) -> Result<MinecraftSkinPreview, String> {
    let Some((preview, active_rgba)) = refreshed else {
        return Err(
            "Minecraft accepted the upload but did not confirm an active profile skin.".to_string(),
        );
    };
    if active_rgba != expected_rgba || preview.model != expected_model {
        return Err(
            "Minecraft's refreshed profile does not match the uploaded skin and model.".to_string(),
        );
    }
    Ok(preview)
}

fn validate_skin_upload_status(status: reqwest::StatusCode) -> Result<(), String> {
    if status.is_success() {
        Ok(())
    } else {
        Err(minecraft_cosmetic_status_error(status, "skin update"))
    }
}

fn validate_skin_upload_response(response: &reqwest::Response) -> Result<(), String> {
    if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
        return Err(crate::minecraft_rate_limit::response_rate_limit_error(
            response,
            "skin upload",
        ));
    }
    validate_skin_upload_status(response.status())
}

#[tauri::command]
pub fn list_skins(app: tauri::AppHandle, account_id: String) -> Result<SkinLibrary, String> {
    validate_account(&app, &account_id)?;
    let account_state = crate::auth::read_account_state(&app)?;
    let is_offline = account_state
        .accounts
        .iter()
        .find(|account| account.id() == account_id)
        .and_then(crate::auth::Account::offline_profile)
        .is_some();
    let directory = profile_directory(&app, &account_id)?;
    let metadata = ensure_profile_skin_assignment(&directory, is_offline)?;
    let skins = metadata
        .skins
        .iter()
        .map(|skin| make_skin_card(&directory, skin))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(SkinLibrary {
        skins,
        selected_skin_id: metadata.selected_skin_id,
        selected_default_skin_id: metadata.selected_default_skin_id,
        active_offline_skin_id: metadata.active_offline_skin_id,
        active_offline_default_skin_id: metadata.active_offline_default_skin_id,
        last_imported_skin_id: None,
    })
}

fn read_skin_file(path: &Path) -> Result<Vec<u8>, String> {
    if !path
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("png"))
    {
        return Err("Choose a PNG file to import a Minecraft skin.".to_string());
    }
    let metadata = fs::metadata(path)
        .map_err(|error| format!("Unable to access the selected skin file: {error}"))?;
    if metadata.len() > MAX_SKIN_BYTES as u64 {
        return Err("Skin PNG files must be no larger than 2 MB.".to_string());
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    fs::File::open(path)
        .and_then(|file| file.take(MAX_SKIN_BYTES as u64 + 1).read_to_end(&mut bytes))
        .map_err(|error| format!("Unable to read the selected skin file: {error}"))?;
    if bytes.len() > MAX_SKIN_BYTES {
        return Err("Skin PNG files must be no larger than 2 MB.".to_string());
    }
    Ok(bytes)
}

fn pending_skin_bytes(import_token: &str) -> Result<Vec<u8>, String> {
    let pending_imports = PENDING_SKIN_IMPORTS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut pending_imports = pending_imports
        .lock()
        .map_err(|_| "Skin import state is unavailable. Choose the file again.".to_string())?;
    let expired = pending_imports
        .get(import_token)
        .is_some_and(|pending| pending.created_at.elapsed() >= PENDING_IMPORT_TTL);
    if expired {
        pending_imports.remove(import_token);
        return Err("The skin selection expired. Choose the file again.".to_string());
    }
    pending_imports
        .get(import_token)
        .map(|pending| pending.bytes.clone())
        .ok_or_else(|| "The skin selection expired. Choose the file again.".to_string())
}

fn consume_pending_skin_import(import_token: &str) -> Result<(), String> {
    let pending_imports = PENDING_SKIN_IMPORTS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut pending_imports = pending_imports
        .lock()
        .map_err(|_| "Skin import state is unavailable.".to_string())?;
    pending_imports.remove(import_token);
    Ok(())
}

fn set_saved_skin_model(
    metadata: &mut SkinMetadata,
    skin_id: &str,
    model: SkinModel,
) -> Result<(), String> {
    if model == SkinModel::AutoDetect {
        return Err("Choose Wide or Slim for a saved skin's model type.".to_string());
    }
    let index = metadata
        .skins
        .iter()
        .position(|skin| skin.id == skin_id)
        .ok_or_else(|| "The saved skin no longer exists in this profile.".to_string())?;
    let digest = &metadata.skins[index].sha256;
    if metadata
        .skins
        .iter()
        .enumerate()
        .any(|(other_index, skin)| {
            other_index != index && skin.sha256 == *digest && skin.model == model
        })
    {
        return Err("Another saved copy of this texture already uses that model type.".to_string());
    }
    metadata.skins[index].model = model;
    Ok(())
}

#[tauri::command]
pub async fn pick_skin_file(app: tauri::AppHandle) -> Result<Option<SkinFilePreview>, String> {
    let dialog_app = app.clone();
    let selected = tauri::async_runtime::spawn_blocking(move || {
        dialog_app
            .dialog()
            .file()
            .add_filter("Minecraft skin PNG", &["png"])
            .blocking_pick_file()
    })
    .await
    .map_err(|error| format!("Skin file picker failed: {error}"))?;
    let Some(selected) = selected else {
        return Ok(None);
    };
    let path = selected
        .into_path()
        .map_err(|error| format!("Unable to read the selected skin path: {error}"))?;
    let bytes = read_skin_file(&path)?;
    let decoded = decode_skin_png(&bytes)?;
    let token = stage_skin_import(bytes)?;
    let suggested_name = path
        .file_stem()
        .and_then(|name| name.to_str())
        .map(|name| {
            name.chars()
                .filter(|character| !character.is_control())
                .take(MAX_SKIN_NAME_CHARS)
                .collect::<String>()
        })
        .filter(|name| !name.trim().is_empty())
        .unwrap_or_else(|| "Imported skin".to_string());
    Ok(Some(SkinFilePreview {
        import_token: token,
        suggested_name,
        texture_data_url: skin_data_url(&decoded.rgba)?,
        thumbnail_data_url: png_data_url(&decoded.thumbnail_png),
    }))
}

#[tauri::command]
pub fn prepare_skin_import_path(path: String) -> Result<SkinFilePreview, String> {
    let path = PathBuf::from(path);
    let bytes = read_skin_file(&path)?;
    let decoded = decode_skin_png(&bytes)?;
    let token = stage_skin_import(bytes)?;
    let suggested_name = path
        .file_stem()
        .and_then(|name| name.to_str())
        .map(|name| {
            name.chars()
                .filter(|character| !character.is_control())
                .take(MAX_SKIN_NAME_CHARS)
                .collect::<String>()
        })
        .filter(|name| !name.trim().is_empty())
        .unwrap_or_else(|| "Imported skin".to_string());
    Ok(SkinFilePreview {
        import_token: token,
        suggested_name,
        texture_data_url: skin_data_url(&decoded.rgba)?,
        thumbnail_data_url: png_data_url(&decoded.thumbnail_png),
    })
}

#[tauri::command]
pub async fn lookup_minecraft_skin(username: String) -> Result<MinecraftSkinLookup, String> {
    let username = validate_minecraft_username(&username)?;
    let client = minecraft_client()?;
    let skin = fetch_public_minecraft_skin(
        &client,
        username,
        MINECRAFT_USERNAME_URL,
        MOJANG_SESSION_URL,
        |url| async {
            let response = client.get(url).send().await.map_err(|_| {
                "Could not download the Minecraft skin image. Check your connection and retry."
                    .to_string()
            })?;
            read_response_limited(response, MAX_SKIN_BYTES, "Minecraft skin image").await
        },
    )
    .await?
    .ok_or_else(|| status_error(reqwest::StatusCode::NOT_FOUND, "Minecraft profile lookup"))?;
    let png = encode_skin_png(&skin.rgba)?;
    let decoded = decode_skin_png(&png)?;
    let import_token = stage_skin_import(png)?;
    let suggested_name = format!("{} skin", skin.profile_name);
    Ok(MinecraftSkinLookup {
        username: skin.profile_name,
        model_known: skin.model_known,
        import_token,
        suggested_name,
        texture_data_url: skin_data_url(&skin.rgba)?,
        thumbnail_data_url: png_data_url(&decoded.thumbnail_png),
        model: skin.model,
    })
}

#[tauri::command]
pub async fn prepare_mosaicary_skin_import(skin_id: String) -> Result<SkinFilePreview, String> {
    validate_mosaicary_skin_id(&skin_id)?;
    let client = minecraft_client()?;
    let response = client
        .get(format!(
            "https://mosaicary.com/api/skins/{skin_id}.png?for=view"
        ))
        .header(reqwest::header::ACCEPT, "image/png")
        .send()
        .await
        .map_err(|_| "Unable to contact Mosaicary for this skin. Try again later.".to_string())?;
    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Err("This Mosaicary skin is no longer available.".to_string());
    }
    if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
        return Err(
            "Mosaicary is limiting skin requests. Wait a moment and try again.".to_string(),
        );
    }
    if !response.status().is_success() {
        return Err(format!(
            "Mosaicary refused the skin image (HTTP {}).",
            response.status().as_u16()
        ));
    }
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    if !content_type.to_ascii_lowercase().starts_with("image/png") {
        return Err("Mosaicary did not return a PNG skin image.".to_string());
    }
    let bytes = read_response_limited(response, MAX_SKIN_BYTES, "Mosaicary skin image").await?;
    let decoded = decode_skin_png(&bytes)?;
    let import_token = stage_skin_import(bytes)?;
    Ok(SkinFilePreview {
        import_token,
        suggested_name: "Mosaicary skin".to_string(),
        texture_data_url: skin_data_url(&decoded.rgba)?,
        thumbnail_data_url: png_data_url(&decoded.thumbnail_png),
    })
}

#[tauri::command]
pub fn discard_skin_import(import_token: String) -> Result<(), String> {
    consume_pending_skin_import(&import_token)
}

#[tauri::command]
pub fn import_skin(
    app: tauri::AppHandle,
    account_id: String,
    import_token: String,
    name: String,
    model: SkinModel,
    attribution: Option<SkinAttribution>,
    select_after_import: Option<bool>,
) -> Result<SkinLibrary, String> {
    validate_account(&app, &account_id)?;
    let name = validate_skin_name(&name)?;
    let select_after_import = select_after_import.unwrap_or(true);
    if let Some(source) = &attribution {
        validate_skin_attribution(source)?;
    }
    let library_guard = lock_skin_library()?;
    let bytes = pending_skin_bytes(&import_token)?;
    let decoded = decode_skin_png(&bytes)?;
    let directory = profile_directory(&app, &account_id)?;
    let mut metadata = read_metadata(&directory)?;
    if let Some(existing) = find_matching_skin(&directory, &metadata, &decoded.rgba, model)? {
        let existing_id = existing.id.clone();
        if select_after_import {
            metadata.selected_skin_id = Some(existing_id.clone());
            metadata.selected_default_skin_id = None;
        }
        if let Some(source) = attribution {
            if let Some(existing) = metadata
                .skins
                .iter_mut()
                .find(|skin| skin.id == existing_id)
            {
                existing.attribution = Some(source);
            }
        }
        write_metadata(&directory, &metadata)?;
        consume_pending_skin_import(&import_token)?;
        drop(library_guard);
        let mut library = list_skins(app, account_id)?;
        library.last_imported_skin_id = Some(existing_id);
        return Ok(library);
    }
    if metadata.skins.len() >= MAX_SKIN_COUNT {
        return Err(format!("A profile can store up to {MAX_SKIN_COUNT} skins."));
    }

    let normalized_png = encode_skin_png(&decoded.rgba)?;
    let digest = hex::encode(Sha256::digest(&normalized_png));
    let asset_is_referenced = metadata.skins.iter().any(|skin| skin.sha256 == digest);
    let skin = StoredSkin {
        id: Uuid::new_v4().to_string(),
        name,
        model,
        imported_at: now_millis(),
        sha256: digest.clone(),
        origin: SkinOrigin::Imported,
        attribution,
    };
    let asset = asset_path(&directory, &skin)?;
    let thumbnail = thumbnail_path(&directory, &skin.id)?;
    if asset_is_referenced {
        let existing_asset = fs::read(&asset)
            .map_err(|error| format!("Unable to verify the existing skin asset: {error}"))?;
        if hex::encode(Sha256::digest(existing_asset)) != digest {
            return Err(
                "The existing skin asset is corrupted and cannot be safely reused.".to_string(),
            );
        }
    } else {
        fs::write(&asset, normalized_png)
            .map_err(|error| format!("Unable to store the imported skin: {error}"))?;
    }
    if let Err(error) = fs::write(&thumbnail, decoded.thumbnail_png) {
        let asset_cleanup = if asset_is_referenced {
            Ok(())
        } else {
            fs::remove_file(&asset)
        };
        return match asset_cleanup {
            Ok(()) => Err(format!("Unable to store the skin thumbnail: {error}")),
            Err(cleanup_error) => Err(format!(
                "Unable to store the skin thumbnail: {error}. The imported asset also could not be cleaned up: {cleanup_error}"
            )),
        };
    }
    if select_after_import {
        metadata.selected_skin_id = Some(skin.id.clone());
        metadata.selected_default_skin_id = None;
    }
    let imported_skin_id = skin.id.clone();
    metadata.skins.insert(0, skin);
    if let Err(error) = write_metadata(&directory, &metadata) {
        let asset_cleanup = if asset_is_referenced {
            Ok(())
        } else {
            fs::remove_file(&asset)
        };
        let thumbnail_cleanup = fs::remove_file(&thumbnail);
        return match (asset_cleanup, thumbnail_cleanup) {
            (Ok(()), Ok(())) => Err(error),
            (asset_result, thumbnail_result) => Err(format!(
                "{error} Cleanup failed for the imported assets: skin={}, thumbnail={}.",
                asset_result
                    .err()
                    .map(|cleanup| cleanup.to_string())
                    .unwrap_or_else(|| "clean".to_string()),
                thumbnail_result
                    .err()
                    .map(|cleanup| cleanup.to_string())
                    .unwrap_or_else(|| "clean".to_string())
            )),
        };
    }
    consume_pending_skin_import(&import_token)?;
    drop(library_guard);
    let mut library = list_skins(app, account_id)?;
    library.last_imported_skin_id = Some(imported_skin_id);
    Ok(library)
}

#[tauri::command]
pub fn get_skin_texture(
    app: tauri::AppHandle,
    account_id: String,
    skin_id: String,
) -> Result<String, String> {
    validate_account(&app, &account_id)?;
    let directory = profile_directory(&app, &account_id)?;
    let metadata = read_metadata(&directory)?;
    let skin = metadata
        .skins
        .iter()
        .find(|skin| skin.id == skin_id)
        .ok_or_else(|| "The selected skin is no longer in this profile's library.".to_string())?;
    let bytes = fs::read(asset_path(&directory, skin)?)
        .map_err(|error| format!("Unable to read the selected skin: {error}"))?;
    let decoded = decode_skin_png(&bytes)?;
    skin_data_url(&decoded.rgba)
}

#[tauri::command]
pub fn select_skin(
    app: tauri::AppHandle,
    account_id: String,
    skin_id: Option<String>,
) -> Result<SkinLibrary, String> {
    validate_account(&app, &account_id)?;
    let library_guard = lock_skin_library()?;
    let directory = profile_directory(&app, &account_id)?;
    let mut metadata = read_metadata(&directory)?;
    set_selected_skin(&mut metadata, skin_id.as_deref(), None)?;
    write_metadata(&directory, &metadata)?;
    drop(library_guard);
    list_skins(app, account_id)
}

#[tauri::command]
pub fn select_default_skin(
    app: tauri::AppHandle,
    account_id: String,
    skin_id: String,
) -> Result<SkinLibrary, String> {
    validate_account(&app, &account_id)?;
    let _library_guard = lock_skin_library()?;
    let directory = profile_directory(&app, &account_id)?;
    let mut metadata = read_metadata(&directory)?;
    set_selected_skin(&mut metadata, None, Some(&skin_id))?;
    write_metadata(&directory, &metadata)?;
    drop(_library_guard);
    list_skins(app, account_id)
}

#[tauri::command]
pub fn set_skin_model(
    app: tauri::AppHandle,
    account_id: String,
    skin_id: String,
    model: SkinModel,
) -> Result<SkinLibrary, String> {
    validate_account(&app, &account_id)?;
    let _library_guard = lock_skin_library()?;
    let directory = profile_directory(&app, &account_id)?;
    let mut metadata = read_metadata(&directory)?;
    set_saved_skin_model(&mut metadata, &skin_id, model)?;
    write_metadata(&directory, &metadata)?;
    drop(_library_guard);
    list_skins(app, account_id)
}

#[tauri::command]
pub fn apply_offline_skin(
    app: tauri::AppHandle,
    account_id: String,
    skin_id: Option<String>,
    default_skin_id: Option<String>,
) -> Result<SkinLibrary, String> {
    validate_account(&app, &account_id)?;
    let account_state = crate::auth::read_account_state(&app)?;
    let is_offline = account_state
        .accounts
        .iter()
        .find(|account| account.id() == account_id)
        .and_then(crate::auth::Account::offline_profile)
        .is_some();
    if !is_offline {
        return Err("Local skin application is available only for Offline accounts.".to_string());
    }

    let _library_guard = lock_skin_library()?;
    let directory = profile_directory(&app, &account_id)?;
    let mut metadata = read_metadata(&directory)?;
    match (skin_id.as_deref(), default_skin_id.as_deref()) {
        (Some(skin_id), None) => {
            let skin = metadata
                .skins
                .iter()
                .find(|skin| skin.id == skin_id)
                .ok_or_else(|| "Choose a saved skin from this Offline profile.".to_string())?;
            let bytes = fs::read(asset_path(&directory, skin)?)
                .map_err(|_| "Unable to read the selected Offline skin.".to_string())?;
            if hex::encode(Sha256::digest(&bytes)) != skin.sha256 {
                return Err("The selected Offline skin failed its integrity check.".to_string());
            }
            decode_skin_png(&bytes)?;
        }
        (None, Some(default_skin_id)) => {
            let bytes = DEFAULT_GAME_SKINS
                .iter()
                .find_map(|(id, bytes)| (*id == default_skin_id).then_some(*bytes))
                .ok_or_else(|| "Choose a bundled default skin.".to_string())?;
            decode_skin_png(bytes)?;
        }
        _ => return Err("Choose one skin to apply locally.".to_string()),
    }
    set_offline_skin_as_applied(
        &mut metadata,
        skin_id.as_deref(),
        default_skin_id.as_deref(),
    )?;
    write_metadata(&directory, &metadata)?;
    drop(_library_guard);
    list_skins(app, account_id)
}

#[tauri::command]
pub fn rename_skin(
    app: tauri::AppHandle,
    account_id: String,
    skin_id: String,
    name: String,
) -> Result<SkinLibrary, String> {
    validate_account(&app, &account_id)?;
    let name = validate_skin_name(&name)?;
    let library_guard = lock_skin_library()?;
    let directory = profile_directory(&app, &account_id)?;
    let mut metadata = read_metadata(&directory)?;
    let skin = metadata
        .skins
        .iter_mut()
        .find(|skin| skin.id == skin_id)
        .ok_or_else(|| "The skin is no longer in this profile's library.".to_string())?;
    skin.name = name;
    write_metadata(&directory, &metadata)?;
    drop(library_guard);
    list_skins(app, account_id)
}

#[tauri::command]
pub fn remove_skin(
    app: tauri::AppHandle,
    account_id: String,
    skin_id: String,
) -> Result<SkinLibrary, String> {
    validate_account(&app, &account_id)?;
    let library_guard = lock_skin_library()?;
    let directory = profile_directory(&app, &account_id)?;
    let mut metadata = read_metadata(&directory)?;
    let index = metadata
        .skins
        .iter()
        .position(|skin| skin.id == skin_id)
        .ok_or_else(|| "The skin is no longer in this profile's library.".to_string())?;
    let removed = metadata.skins.remove(index);
    let asset_is_still_referenced = metadata
        .skins
        .iter()
        .any(|skin| skin.sha256 == removed.sha256);
    if metadata.selected_skin_id.as_deref() == Some(&removed.id) {
        metadata.selected_skin_id = None;
    }
    clear_removed_active_skin(&mut metadata, &removed.id);
    write_metadata(&directory, &metadata)?;
    let mut paths = vec![thumbnail_path(&directory, &removed.id)?];
    if !asset_is_still_referenced {
        paths.push(asset_path(&directory, &removed)?);
    }
    for path in paths {
        if let Err(error) = fs::remove_file(path) {
            if error.kind() != std::io::ErrorKind::NotFound {
                return Err(format!(
                    "The skin was removed, but its managed asset could not be cleaned up: {error}"
                ));
            }
        }
    }
    drop(library_guard);
    list_skins(app, account_id)
}

fn make_cape_entry(
    directory: &Path,
    id: String,
    name: String,
    source: CapeSource,
    digest: &str,
) -> Result<CapeEntry, String> {
    let bytes = read_cape_asset(directory, digest)?;
    Ok(CapeEntry {
        id,
        name,
        source,
        texture_data_url: png_data_url(&bytes),
    })
}

#[tauri::command]
pub fn list_capes(app: tauri::AppHandle, account_id: String) -> Result<CapeLibrary, String> {
    validate_account(&app, &account_id)?;
    let expected_profile_id = expected_minecraft_profile_id(&app, &account_id)?;
    let _library_guard = lock_skin_library()?;
    let directory = cape_directory(&app, &account_id)?;
    let mut metadata = read_cape_metadata(&directory)?;
    if metadata.official_profile_id.as_deref() != Some(expected_profile_id.as_str()) {
        metadata = CapeMetadata::default();
    }
    let mut capes = Vec::with_capacity(metadata.official_capes.len());
    let mut warnings = Vec::new();
    for cape in &metadata.official_capes {
        match make_cape_entry(
            &directory,
            format!("official:{}", cape.id),
            cape.name.clone(),
            CapeSource::Official,
            &cape.sha256,
        ) {
            Ok(entry) => capes.push(entry),
            Err(error) => warnings.push(error),
        }
    }
    if metadata.selected_cape_id != "system:no-cape"
        && !capes
            .iter()
            .any(|cape| cape.id == metadata.selected_cape_id)
    {
        metadata.selected_cape_id = "system:no-cape".to_string();
        warnings.push(
            "The selected cape image was unavailable. The active cape state was reset to No Cape."
                .to_string(),
        );
    }
    remove_unowned_cape_assets(&directory, &metadata)?;
    write_cape_metadata(&directory, &metadata)?;
    Ok(CapeLibrary {
        capes,
        selected_cape_id: metadata.selected_cape_id,
        active_official_cape_id: metadata
            .active_official_cape_id
            .map(|id| format!("official:{id}")),
        warning: (!warnings.is_empty()).then(|| warnings.join(" ")),
    })
}

async fn set_official_cape(
    app: &tauri::AppHandle,
    account_id: &str,
    requested_cape_id: Option<&str>,
) -> Result<(), String> {
    let expected_profile_id = expected_minecraft_profile_id(app, account_id)?;
    let directory = cape_directory(app, account_id)?;
    let cached = read_cape_metadata(&directory)?;
    if cached.official_profile_id.as_deref() != Some(expected_profile_id.as_str()) {
        return Err(
            "Refresh owned capes for this Minecraft profile before changing its active cape."
                .to_string(),
        );
    }
    if let Some(cape_id) = requested_cape_id {
        let cape_id = canonical_minecraft_cape_id(cape_id)?;
        if !cached.official_capes.iter().any(|cape| cape.id == cape_id) {
            return Err(
                "That cape is not in this profile's synchronized cape library.".to_string(),
            );
        }
    }
    let token = crate::auth::minecraft_access_token(app, account_id).await?;
    let client = minecraft_client()?;
    let profile = fetch_minecraft_cape_profile(&client, &token, &expected_profile_id).await?;
    let owned_capes = profile
        .capes
        .as_deref()
        .ok_or_else(|| "Minecraft did not return owned cape information.".to_string())?;
    let canonical_requested_id = requested_cape_id
        .map(canonical_minecraft_cape_id)
        .transpose()?;
    if canonical_requested_id.as_ref().is_some_and(|requested_id| {
        !owned_capes.iter().any(|cape| {
            cape.id
                .as_deref()
                .and_then(|id| canonical_minecraft_cape_id(id).ok())
                .as_deref()
                == Some(requested_id.as_str())
        })
    }) {
        return Err("That cape is not owned by this Minecraft profile.".to_string());
    }

    let request = build_cape_change_request(&client, &token, canonical_requested_id.as_deref())?;
    let response = client
        .execute(request)
        .await
        .map_err(|_| "Unable to update the Minecraft profile cape.".to_string())?;
    if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
        return Err(crate::minecraft_rate_limit::response_rate_limit_error(
            &response,
            "cape change",
        ));
    }
    if !response.status().is_success() {
        return Err(minecraft_cosmetic_status_error(
            response.status(),
            "cape change",
        ));
    }

    let refreshed = fetch_minecraft_cape_profile(&client, &token, &expected_profile_id).await?;
    let confirmed_active_id = active_official_cape_id(&refreshed)?;
    if confirmed_active_id != canonical_requested_id {
        return Err(
            "Minecraft accepted the request but did not confirm the requested active cape."
                .to_string(),
        );
    }

    let _library_guard = lock_skin_library()?;
    let mut metadata = read_cape_metadata(&directory)?;
    if metadata.official_profile_id.as_deref() != Some(expected_profile_id.as_str()) {
        return Err(
            "The cached official capes do not match the authenticated Minecraft profile. Refresh capes and try again."
                .to_string(),
        );
    }
    if canonical_requested_id.as_ref().is_some_and(|requested_id| {
        !metadata
            .official_capes
            .iter()
            .any(|cape| cape.id == *requested_id)
    }) {
        return Err(
            "The selected official cape is no longer in this profile's synchronized library."
                .to_string(),
        );
    }
    metadata.active_official_cape_id = canonical_requested_id.clone();
    metadata.selected_cape_id = canonical_requested_id
        .map(|id| format!("official:{id}"))
        .unwrap_or_else(|| "system:no-cape".to_string());
    write_cape_metadata(&directory, &metadata)
}

#[tauri::command]
pub async fn select_cape(
    app: tauri::AppHandle,
    account_id: String,
    cape_id: String,
) -> Result<CapeLibrary, String> {
    validate_account(&app, &account_id)?;
    let expected_profile_id = expected_minecraft_profile_id(&app, &account_id)?;
    let _library_guard = lock_skin_library()?;
    let directory = cape_directory(&app, &account_id)?;
    let mut metadata = read_cape_metadata(&directory)?;
    set_selected_official_cape(&mut metadata, &cape_id, &expected_profile_id)?;
    write_cape_metadata(&directory, &metadata)?;
    drop(_library_guard);
    list_capes(app, account_id)
}

#[cfg(test)]
fn valid_cape_texture_url(value: &str) -> bool {
    official_minecraft_texture_url(value).is_some()
}

fn official_minecraft_texture_url(value: &str) -> Option<Url> {
    let mut url = Url::parse(value).ok()?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str() != Some(MINECRAFT_TEXTURE_HOST)
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    let path_segments = url.path_segments()?.collect::<Vec<_>>();
    let texture_id = path_segments.get(1).copied()?;
    if path_segments.len() != 2
        || path_segments.first() != Some(&"texture")
        || !(32..=64).contains(&texture_id.len())
        || !texture_id.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return None;
    }
    url.set_scheme("https").ok()?;
    Some(url)
}

fn texture_url_diagnostic(value: &str) -> String {
    let Ok(url) = Url::parse(value) else {
        return "parsed=false".to_string();
    };
    let path_segments = url
        .path_segments()
        .map(|segments| segments.collect::<Vec<_>>())
        .unwrap_or_default();
    let texture_id = path_segments.get(1).copied().unwrap_or_default();
    let valid_path = path_segments.len() == 2
        && path_segments.first() == Some(&"texture")
        && (32..=64).contains(&texture_id.len())
        && texture_id.bytes().all(|byte| byte.is_ascii_hexdigit());
    format!(
        "parsed=true scheme_supported={} official_host={} custom_port={} credentials={} query={} fragment={} texture_path={valid_path}",
        matches!(url.scheme(), "http" | "https"),
        url.host_str() == Some(MINECRAFT_TEXTURE_HOST),
        url.port().is_some(),
        !url.username().is_empty() || url.password().is_some(),
        url.query().is_some(),
        url.fragment().is_some(),
    )
}

fn apply_official_cape_sync<T>(
    metadata: &mut CapeMetadata,
    result: Result<(Vec<StoredOfficialCape>, Option<String>, u64), T>,
) -> Result<(), T> {
    let (official_capes, active_official_cape_id, synced_at) = result?;
    let keep_selection = metadata.official_synced_at.is_some()
        && (metadata.selected_cape_id == "system:no-cape"
            || official_capes
                .iter()
                .any(|cape| metadata.selected_cape_id == format!("official:{}", cape.id)));
    let previous_selection = metadata.selected_cape_id.clone();
    metadata.official_capes = official_capes;
    metadata.active_official_cape_id = active_official_cape_id.clone();
    metadata.official_synced_at = Some(synced_at);
    metadata.selected_cape_id = if keep_selection {
        previous_selection
    } else {
        active_official_cape_id
            .map(|id| format!("official:{id}"))
            .unwrap_or_else(|| "system:no-cape".to_string())
    };
    Ok(())
}

fn set_selected_official_cape(
    metadata: &mut CapeMetadata,
    cape_id: &str,
    expected_profile_id: &str,
) -> Result<(), String> {
    if metadata.official_profile_id.as_deref() != Some(expected_profile_id) {
        return Err("Refresh capes for this Minecraft profile before selecting one.".to_string());
    }
    if cape_id != "system:no-cape"
        && !metadata
            .official_capes
            .iter()
            .any(|cape| cape_id == format!("official:{}", cape.id))
    {
        return Err("Choose a cape from this profile's library.".to_string());
    }
    metadata.selected_cape_id = cape_id.to_string();
    Ok(())
}

#[tauri::command]
pub async fn apply_cape(
    app: tauri::AppHandle,
    account_id: String,
    cape_id: String,
) -> Result<CapeLibrary, String> {
    validate_account(&app, &account_id)?;
    expected_minecraft_profile_id(&app, &account_id)?;
    let requested_cape_id = if cape_id == "system:no-cape" {
        None
    } else {
        Some(
            cape_id
                .strip_prefix("official:")
                .ok_or_else(|| "Choose an owned cape from this Minecraft profile.".to_string())?,
        )
    };
    set_official_cape(&app, &account_id, requested_cape_id).await?;
    list_capes(app, account_id)
}

fn expected_minecraft_profile_id(
    app: &tauri::AppHandle,
    account_id: &str,
) -> Result<String, String> {
    crate::auth::read_account_state(app)?
        .accounts
        .iter()
        .find(|account| account.id() == account_id)
        .and_then(|account| match account {
            crate::auth::Account::Microsoft {
                minecraft_profile: Some(profile),
                requires_reauthentication: false,
                ..
            } => Some(profile.id.clone()),
            _ => None,
        })
        .filter(|id| id.len() == 32 && id.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .ok_or_else(|| {
            "A signed-in Minecraft account with a verified Java profile is required.".to_string()
        })
}

fn canonical_minecraft_cape_id(value: &str) -> Result<String, String> {
    Uuid::parse_str(value)
        .map(|id| id.hyphenated().to_string())
        .map_err(|_| "Minecraft returned an invalid official cape identifier.".to_string())
}

async fn fetch_minecraft_cape_profile(
    client: &Client,
    token: &str,
    expected_profile_id: &str,
) -> Result<MinecraftProfileCapeResponse, String> {
    let response = client
        .get("https://api.minecraftservices.com/minecraft/profile")
        .bearer_auth(token)
        .send()
        .await
        .map_err(|_| {
            "Unable to contact Minecraft to load the authenticated profile.".to_string()
        })?;
    let bytes = read_response_limited(response, 256 * 1024, "Minecraft profile").await?;
    let profile: MinecraftProfileCapeResponse = serde_json::from_slice(&bytes)
        .map_err(|_| "Minecraft returned a malformed profile response.".to_string())?;
    if profile.id != expected_profile_id
        || profile.id.len() != 32
        || !profile.id.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err("Minecraft returned a profile that does not match this account.".to_string());
    }
    if profile.capes.is_none() {
        return Err(
            "Minecraft's profile response did not include cape ownership data.".to_string(),
        );
    }
    Ok(profile)
}

fn active_official_cape_id(
    profile: &MinecraftProfileCapeResponse,
) -> Result<Option<String>, String> {
    let mut active = profile
        .capes
        .as_deref()
        .unwrap_or_default()
        .iter()
        .filter(|cape| cape.state.as_deref() == Some("ACTIVE"));
    let Some(cape) = active.next() else {
        return Ok(None);
    };
    if active.next().is_some() {
        return Err("Minecraft returned multiple active official capes.".to_string());
    }
    let id = cape
        .id
        .as_deref()
        .ok_or_else(|| "Minecraft returned an active cape without an identifier.".to_string())?;
    canonical_minecraft_cape_id(id).map(Some)
}

fn build_cape_change_request(
    client: &Client,
    token: &str,
    cape_id: Option<&str>,
) -> Result<reqwest::Request, String> {
    let request = match cape_id {
        Some(cape_id) => client
            .put("https://api.minecraftservices.com/minecraft/profile/capes/active")
            .bearer_auth(token)
            .json(&serde_json::json!({ "capeId": cape_id })),
        None => client
            .delete("https://api.minecraftservices.com/minecraft/profile/capes/active")
            .bearer_auth(token),
    };
    request
        .build()
        .map_err(|_| "Unable to prepare the Minecraft cape request.".to_string())
}

fn minecraft_skin_variant(model: SkinModel) -> Result<&'static str, String> {
    match model {
        SkinModel::Classic => Ok("classic"),
        SkinModel::Slim => Ok("slim"),
        SkinModel::AutoDetect => Err(
            "Choose Classic or Slim explicitly before applying this skin to Minecraft.".to_string(),
        ),
    }
}

fn build_skin_upload_request(
    client: &Client,
    token: &str,
    png: Vec<u8>,
    model: SkinModel,
) -> Result<reqwest::Request, String> {
    let variant = minecraft_skin_variant(model)?;
    let file = reqwest::multipart::Part::bytes(png)
        .file_name("skin.png")
        .mime_str("image/png")
        .map_err(|_| "Unable to prepare the skin upload.".to_string())?;
    client
        .post("https://api.minecraftservices.com/minecraft/profile/skins")
        .bearer_auth(token)
        .multipart(
            reqwest::multipart::Form::new()
                .text("variant", variant)
                .part("file", file),
        )
        .build()
        .map_err(|_| "Unable to prepare the Minecraft skin upload.".to_string())
}

#[tauri::command]
pub async fn sync_minecraft_capes(
    app: tauri::AppHandle,
    account_id: String,
    force: bool,
) -> Result<CapeLibrary, String> {
    validate_account(&app, &account_id)?;
    let expected_profile_id = expected_minecraft_profile_id(&app, &account_id)?;
    if !force {
        let directory = cape_directory(&app, &account_id)?;
        let metadata = read_cape_metadata(&directory)?;
        if metadata.official_profile_id.as_deref() == Some(expected_profile_id.as_str())
            && metadata
                .official_synced_at
                .is_some_and(|timestamp| now_millis().saturating_sub(timestamp) < 5 * 60 * 1000)
        {
            return list_capes(app, account_id);
        }
    }
    let token = crate::auth::minecraft_access_token(&app, &account_id).await?;
    let client = minecraft_client()?;
    let profile = fetch_minecraft_cape_profile(&client, &token, &expected_profile_id).await?;
    let active_id = active_official_cape_id(&profile)?;
    let official_capes = profile.capes.ok_or_else(|| {
        "Minecraft's profile response did not include cape ownership data.".to_string()
    })?;
    if official_capes.len() > MAX_CAPE_COUNT {
        return Err("Minecraft returned more capes than the launcher supports.".to_string());
    }
    if active_id.as_ref().is_some_and(|active_id| {
        !official_capes.iter().any(|cape| {
            cape.id
                .as_deref()
                .and_then(|id| canonical_minecraft_cape_id(id).ok())
                .as_deref()
                == Some(active_id.as_str())
        })
    }) {
        return Err("Minecraft returned an active cape it did not list as owned.".to_string());
    }

    let directory = cape_directory(&app, &account_id)?;
    let mut synchronized = Vec::with_capacity(official_capes.len());
    let mut assets = Vec::with_capacity(official_capes.len());
    for cape in official_capes {
        let Some(texture_url) = official_minecraft_texture_url(&cape.url) else {
            eprintln!(
                "[skins] operation=sync-official-cape texture_url_rejected {}",
                texture_url_diagnostic(&cape.url)
            );
            return Err("Minecraft returned an unsupported official cape texture URL.".to_string());
        };
        let response =
            client.get(texture_url).send().await.map_err(|_| {
                "Unable to download an official Minecraft cape texture.".to_string()
            })?;
        let bytes =
            read_response_limited(response, MAX_SKIN_BYTES, "Official Minecraft cape").await?;
        validate_cape_png(&bytes)?;
        let digest = hex::encode(Sha256::digest(&bytes));
        let id = canonical_minecraft_cape_id(cape.id.as_deref().ok_or_else(|| {
            "Minecraft returned an owned cape without an identifier.".to_string()
        })?)?;
        let name = cape
            .alias
            .as_deref()
            .map(str::trim)
            .filter(|alias| !alias.is_empty())
            .unwrap_or("Official cape")
            .to_string();
        validate_skin_name(&name)
            .map_err(|_| "Minecraft returned an invalid official cape name.".to_string())?;
        synchronized.push(StoredOfficialCape {
            id,
            name,
            sha256: digest.clone(),
        });
        assets.push((digest, bytes));
    }

    let _library_guard = lock_skin_library()?;
    let mut metadata = read_cape_metadata(&directory)?;
    for (digest, bytes) in assets {
        let asset = cape_asset_path(&directory, &digest)?;
        if !asset.exists() {
            fs::write(asset, bytes)
                .map_err(|error| format!("Unable to cache an official cape texture: {error}"))?;
        }
    }
    apply_official_cape_sync(
        &mut metadata,
        Ok::<_, std::convert::Infallible>((synchronized, active_id, now_millis())),
    )
    .map_err(|never| -> String { match never {} })?;
    metadata.official_profile_id = Some(profile.id);
    write_cape_metadata(&directory, &metadata)?;
    drop(_library_guard);
    list_capes(app, account_id)
}

#[derive(Deserialize)]
struct MinecraftProfileResponse {
    id: String,
    #[serde(default)]
    skins: Vec<MinecraftProfileSkin>,
}

#[derive(Deserialize)]
struct MinecraftProfileSkin {
    url: String,
    variant: Option<String>,
    state: Option<String>,
}

async fn active_minecraft_skin_preview(
    client: &Client,
    token: &str,
    expected_profile_id: &str,
) -> Result<Option<(MinecraftSkinPreview, Vec<u8>)>, String> {
    let response = client
        .get("https://api.minecraftservices.com/minecraft/profile")
        .bearer_auth(token)
        .send()
        .await
        .map_err(|_| "Unable to refresh the authenticated Minecraft profile.".to_string())?;
    let bytes = read_response_limited(response, 256 * 1024, "Minecraft profile").await?;
    let profile: MinecraftProfileResponse = serde_json::from_slice(&bytes)
        .map_err(|_| "Minecraft returned an invalid profile skin response.".to_string())?;
    if profile.id != expected_profile_id
        || profile.id.len() != 32
        || !profile.id.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err("Minecraft returned a profile that does not match this account.".to_string());
    }
    let Some(skin) = profile
        .skins
        .iter()
        .find(|skin| skin.state.as_deref() == Some("ACTIVE"))
    else {
        return Ok(None);
    };
    let texture_url = official_minecraft_texture_url(&skin.url)
        .ok_or_else(|| "Minecraft returned an unsupported skin texture URL.".to_string())?;
    let response = client
        .get(texture_url)
        .send()
        .await
        .map_err(|_| "Unable to download the active Minecraft skin texture.".to_string())?;
    let bytes = read_response_limited(response, MAX_SKIN_BYTES, "Minecraft skin texture").await?;
    let decoded = decode_skin_png(&bytes)?;
    let model = match skin.variant.as_deref() {
        Some("CLASSIC") => SkinModel::Classic,
        Some("SLIM") => SkinModel::Slim,
        _ => {
            return Err(
                "Minecraft did not return a recognized model for the active profile skin."
                    .to_string(),
            );
        }
    };
    let preview = MinecraftSkinPreview {
        texture_data_url: skin_data_url(&decoded.rgba)?,
        thumbnail_data_url: png_data_url(&decoded.thumbnail_png),
        model,
        saved_skin_id: None,
        default_skin_id: matching_default_skin_id(&decoded.rgba, model),
    };
    Ok(Some((preview, decoded.rgba)))
}

#[cfg(test)]
fn valid_minecraft_skin_url(value: &str) -> bool {
    official_minecraft_texture_url(value).is_some()
}

fn matching_default_skin_id(rgba: &[u8], model: SkinModel) -> Option<String> {
    DEFAULT_GAME_SKINS.iter().find_map(|(id, bytes)| {
        let decoded = decode_skin_png(bytes).ok()?;
        (decoded.rgba == rgba && infer_skin_model(&decoded.rgba) == model)
            .then(|| (*id).to_string())
    })
}

fn active_minecraft_default_skin_id(metadata: &SkinMetadata, rgba: &[u8]) -> Option<String> {
    let skin_id = metadata.active_minecraft_default_skin_id.as_ref()?;
    let expected_hash = metadata.active_minecraft_default_skin_sha256.as_deref()?;
    (hex::encode(Sha256::digest(rgba)) == expected_hash).then(|| skin_id.clone())
}

fn set_active_minecraft_default_skin(
    metadata: &mut SkinMetadata,
    skin_id: Option<&str>,
    rgba: Option<&[u8]>,
) -> Result<(), String> {
    match (skin_id, rgba) {
        (Some(skin_id), Some(rgba)) if is_default_skin_id(skin_id) => {
            metadata.active_minecraft_default_skin_id = Some(skin_id.to_string());
            metadata.active_minecraft_default_skin_sha256 = Some(hex::encode(Sha256::digest(rgba)));
        }
        (None, None) => {
            metadata.active_minecraft_default_skin_id = None;
            metadata.active_minecraft_default_skin_sha256 = None;
        }
        _ => return Err("Choose a valid bundled Minecraft skin reference.".to_string()),
    }
    Ok(())
}

fn update_active_minecraft_default_skin(
    app: &tauri::AppHandle,
    account_id: &str,
    skin_id: Option<&str>,
    rgba: Option<&[u8]>,
) -> Result<(), String> {
    let _library_guard = lock_skin_library()?;
    let directory = profile_directory(app, account_id)?;
    let mut metadata = read_metadata(&directory)?;
    let previous_skin_id = metadata.active_minecraft_default_skin_id.clone();
    let previous_hash = metadata.active_minecraft_default_skin_sha256.clone();
    set_active_minecraft_default_skin(&mut metadata, skin_id, rgba)?;
    if metadata.active_minecraft_default_skin_id == previous_skin_id
        && metadata.active_minecraft_default_skin_sha256 == previous_hash
    {
        return Ok(());
    }
    write_metadata(&directory, &metadata)
}

fn should_persist_minecraft_skin(preview: &MinecraftSkinPreview) -> bool {
    preview.default_skin_id.is_none()
}

fn previous_skin_for_persistence(
    preview: MinecraftSkinPreview,
    rgba: Vec<u8>,
) -> Option<(Vec<u8>, SkinModel)> {
    should_persist_minecraft_skin(&preview).then_some((rgba, preview.model))
}

#[tauri::command]
pub async fn get_minecraft_profile_skin(
    app: tauri::AppHandle,
    account_id: String,
) -> Result<Option<MinecraftSkinPreview>, String> {
    let expected_profile_id = expected_minecraft_profile_id(&app, &account_id)?;
    let token = crate::auth::minecraft_access_token(&app, &account_id).await?;
    let client = minecraft_client()?;
    let Some((mut preview, rgba)) =
        active_minecraft_skin_preview(&client, &token, &expected_profile_id).await?
    else {
        return Ok(None);
    };
    let directory = profile_directory(&app, &account_id)?;
    let metadata = read_metadata(&directory)?;
    let default_skin_id = active_minecraft_default_skin_id(&metadata, &rgba)
        .or_else(|| preview.default_skin_id.clone());
    update_active_minecraft_default_skin(
        &app,
        &account_id,
        default_skin_id.as_deref(),
        default_skin_id.as_ref().map(|_| rgba.as_slice()),
    )?;
    preview.default_skin_id = default_skin_id;
    if should_persist_minecraft_skin(&preview) {
        preview.saved_skin_id = Some(persist_profile_skin(
            &app,
            &account_id,
            &rgba,
            preview.model,
            "Current Skin",
            SkinOrigin::MinecraftAccount,
        )?);
    }
    Ok(Some(preview))
}

#[tauri::command]
pub async fn get_minecraft_profile_avatar(
    app: tauri::AppHandle,
    account_id: String,
) -> Result<Option<String>, String> {
    let expected_profile_id = expected_minecraft_profile_id(&app, &account_id)?;
    let token = crate::auth::minecraft_access_token(&app, &account_id).await?;
    let client = minecraft_client()?;
    Ok(
        active_minecraft_skin_preview(&client, &token, &expected_profile_id)
            .await?
            .map(|(preview, _)| preview.thumbnail_data_url),
    )
}

#[tauri::command]
pub async fn apply_minecraft_skin(
    app: tauri::AppHandle,
    account_id: String,
    skin_id: String,
) -> Result<MinecraftSkinPreview, String> {
    validate_account(&app, &account_id)?;
    let expected_profile_id = expected_minecraft_profile_id(&app, &account_id)?;
    let directory = profile_directory(&app, &account_id)?;
    let metadata = read_metadata(&directory)?;
    let skin = metadata
        .skins
        .iter()
        .find(|skin| skin.id == skin_id)
        .ok_or_else(|| "Choose a custom skin from this profile's library.".to_string())?;
    let source = fs::read(asset_path(&directory, skin)?)
        .map_err(|_| "Unable to read the selected custom skin.".to_string())?;
    if hex::encode(Sha256::digest(&source)) != skin.sha256 {
        return Err("The selected custom skin failed its integrity check.".to_string());
    }
    let decoded = decode_skin_png(&source)?;
    let model = resolved_skin_model(skin.model, &decoded.rgba);
    minecraft_skin_variant(model)?;
    let upload_png = encode_skin_png(&decoded.rgba)?;

    let token = crate::auth::minecraft_access_token(&app, &account_id).await?;
    let client = minecraft_client()?;
    let previous_skin = active_minecraft_skin_preview(&client, &token, &expected_profile_id)
        .await
        .map(|previous| {
            previous.and_then(|(preview, rgba)| previous_skin_for_persistence(preview, rgba))
        });
    let mut preview = save_previous_skin_then_apply(
        previous_skin,
        |rgba, previous_model| {
            persist_profile_skin(
                &app,
                &account_id,
                rgba,
                previous_model,
                "Previous Skin",
                SkinOrigin::PreviousAccount,
            )
            .map(|_| ())
        },
        || async {
            let request = build_skin_upload_request(&client, &token, upload_png, model)?;
            let response = client
                .execute(request)
                .await
                .map_err(|_| "Unable to contact Minecraft to apply this skin.".to_string())?;
            validate_skin_upload_response(&response)?;
            let refreshed =
                active_minecraft_skin_preview(&client, &token, &expected_profile_id).await?;
            confirmed_uploaded_skin(&decoded.rgba, model, refreshed)
        },
    )
    .await?;
    preview.saved_skin_id = Some(skin_id);
    Ok(preview)
}

#[tauri::command]
pub async fn apply_minecraft_default_skin(
    app: tauri::AppHandle,
    account_id: String,
    default_skin_id: String,
) -> Result<MinecraftSkinPreview, String> {
    validate_account(&app, &account_id)?;
    let expected_profile_id = expected_minecraft_profile_id(&app, &account_id)?;
    let source = DEFAULT_GAME_SKINS
        .iter()
        .find_map(|(id, bytes)| (*id == default_skin_id).then_some(*bytes))
        .ok_or_else(|| "Choose a bundled default skin.".to_string())?;
    let decoded = decode_skin_png(source)?;
    let model = infer_skin_model(&decoded.rgba);
    let upload_png = encode_skin_png(&decoded.rgba)?;

    let token = crate::auth::minecraft_access_token(&app, &account_id).await?;
    let client = minecraft_client()?;
    let previous_skin = active_minecraft_skin_preview(&client, &token, &expected_profile_id)
        .await
        .map(|previous| {
            previous.and_then(|(preview, rgba)| previous_skin_for_persistence(preview, rgba))
        });
    let mut preview = save_previous_skin_then_apply(
        previous_skin,
        |rgba, previous_model| {
            persist_profile_skin(
                &app,
                &account_id,
                rgba,
                previous_model,
                "Previous Skin",
                SkinOrigin::PreviousAccount,
            )
            .map(|_| ())
        },
        || async {
            let request = build_skin_upload_request(&client, &token, upload_png, model)?;
            let response = client
                .execute(request)
                .await
                .map_err(|_| "Unable to contact Minecraft to apply this skin.".to_string())?;
            validate_skin_upload_response(&response)?;
            let refreshed =
                active_minecraft_skin_preview(&client, &token, &expected_profile_id).await?;
            confirmed_uploaded_skin(&decoded.rgba, model, refreshed)
        },
    )
    .await?;
    preview.default_skin_id = Some(default_skin_id.clone());
    update_active_minecraft_default_skin(
        &app,
        &account_id,
        Some(&default_skin_id),
        Some(&decoded.rgba),
    )?;
    Ok(preview)
}

fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(u64::MAX as u128) as u64
}

#[cfg(test)]
mod tests {
    use super::{
        active_minecraft_default_skin_id, active_official_cape_id, apply_official_cape_sync,
        asset_path, build_cape_change_request, build_skin_upload_request,
        canonical_minecraft_cape_id, cape_metadata_path, choose_random_default_skin,
        clear_removed_active_skin, confirmed_uploaded_skin, convert_legacy_skin, decode_skin_png,
        encode_skin_png, fetch_public_minecraft_skin, find_default_elytra_texture,
        find_duplicate_skin, find_matching_skin, infer_skin_model,
        initialize_offline_skin_with_lookup, is_default_skin_id, make_head_thumbnail,
        matching_default_skin_id, metadata_path, minecraft_skin_variant,
        official_minecraft_texture_url, parse_minecraft_profile_lookup, parse_minecraft_texture,
        previous_skin_for_persistence, profile_directory_name, read_cape_metadata, read_metadata,
        reconcile_offline_skin_assignment, remove_legacy_offline_cape_storage,
        remove_unowned_cape_assets, resolved_skin_model, save_previous_skin_then_apply,
        save_profile_skin_to_directory, set_active_minecraft_default_skin, set_active_offline_skin,
        set_offline_skin_as_applied, set_saved_skin_model, set_selected_official_cape,
        set_selected_skin, should_persist_minecraft_skin, valid_cape_texture_url,
        valid_default_skin_ids, valid_minecraft_skin_url, validate_cape_metadata,
        validate_cape_png, validate_metadata, validate_minecraft_username,
        validate_mosaicary_skin_id, validate_skin_attribution, validate_skin_name,
        validate_skin_upload_status, write_cape_metadata, write_metadata, CapeMetadata,
        MinecraftProfileCapeResponse, MinecraftProfileResponse, MinecraftSkinPreview,
        PublicMinecraftSkin, SkinAttribution, SkinAttributionProvider, SkinMetadata, SkinModel,
        SkinOrigin, StoredOfficialCape, StoredSkin, DEFAULT_GAME_SKINS,
    };
    use base64::{engine::general_purpose::STANDARD, Engine};
    use png::{BitDepth, ColorType, Encoder};
    use rand::{
        rngs::{mock::StepRng, StdRng},
        SeedableRng,
    };
    use sha2::{Digest, Sha256};
    use std::fs;
    use std::io::{Cursor, Read};
    use std::time::Duration;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use uuid::Uuid;

    fn png(width: u32, height: u32) -> Vec<u8> {
        let mut bytes = Vec::new();
        let mut encoder = Encoder::new(&mut bytes, width, height);
        encoder.set_color(ColorType::Rgba);
        encoder.set_depth(BitDepth::Eight);
        let mut writer = encoder.write_header().unwrap();
        writer
            .write_image_data(&vec![128; width as usize * height as usize * 4])
            .unwrap();
        drop(writer);
        bytes
    }

    fn solid_skin(red: u8, green: u8, blue: u8) -> Vec<u8> {
        let mut rgba = vec![0; 64 * 64 * 4];
        for pixel in rgba.chunks_exact_mut(4) {
            pixel.copy_from_slice(&[red, green, blue, 255]);
        }
        super::encode_skin_png(&rgba).unwrap()
    }

    async fn mock_profile_service(
        responses: Vec<(u16, String)>,
    ) -> (String, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let task = tokio::spawn(async move {
            for (status, body) in responses {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                let mut buffer = [0; 1024];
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
                let reason = match status {
                    200 => "OK",
                    404 => "Not Found",
                    429 => "Too Many Requests",
                    _ => "Service Unavailable",
                };
                let header = format!(
                    "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                stream.write_all(header.as_bytes()).await.unwrap();
                stream.write_all(body.as_bytes()).await.unwrap();
                stream.shutdown().await.unwrap();
            }
        });
        (format!("http://{address}"), task)
    }

    fn public_skin_responses() -> Vec<(u16, String)> {
        let profile_id = "0123456789abcdef0123456789abcdef";
        let profile = serde_json::json!({ "id": profile_id, "name": "Dream" }).to_string();
        let textures = serde_json::json!({
            "textures": {
                "SKIN": {
                    "url": "https://textures.minecraft.net/texture/0123456789abcdef0123456789abcdef01234567",
                    "metadata": { "model": "slim" }
                }
            }
        });
        let session = serde_json::json!({
            "id": profile_id,
            "name": "Dream",
            "properties": [{
                "name": "textures",
                "value": STANDARD.encode(serde_json::to_vec(&textures).unwrap())
            }]
        })
        .to_string();
        vec![(200, profile), (200, session)]
    }

    async fn mock_public_skin_lookup(
        responses: Vec<(u16, String)>,
        texture_png: Vec<u8>,
    ) -> (Option<PublicMinecraftSkin>, tokio::task::JoinHandle<()>) {
        let (base, server) = mock_profile_service(responses).await;
        let client = reqwest::Client::new();
        let skin = fetch_public_minecraft_skin(
            &client,
            "Dream",
            &format!("{base}/lookup/"),
            &format!("{base}/session/"),
            move |url| async move {
                assert_eq!(url.host_str(), Some("textures.minecraft.net"));
                Ok(texture_png)
            },
        )
        .await
        .unwrap();
        (skin, server)
    }

    #[test]
    fn skin_png_decoder_accepts_modern_and_legacy_skins_and_rejects_invalid_content() {
        let valid = decode_skin_png(&png(64, 64)).unwrap();
        assert_eq!(valid.rgba.len(), 64 * 64 * 4);
        assert!(!valid.thumbnail_png.is_empty());
        let legacy = decode_skin_png(&png(64, 32)).unwrap();
        assert_eq!(legacy.rgba.len(), 64 * 64 * 4);
        assert!(!legacy.thumbnail_png.is_empty());
        assert!(decode_skin_png(b"not a png").is_err());
        assert!(decode_skin_png(&png(32, 32)).is_err());
    }

    #[test]
    fn cape_png_validation_accepts_supported_layouts_and_scaled_textures() {
        for (width, height) in [(64, 32), (128, 64), (22, 17), (44, 34), (46, 22), (92, 44)] {
            validate_cape_png(&png(width, height)).unwrap();
        }
        for (width, height) in [(64, 64), (65, 32), (22, 22), (46, 32)] {
            assert!(validate_cape_png(&png(width, height)).is_err());
        }
        assert!(validate_cape_png(b"not a png").is_err());
    }

    #[test]
    fn default_elytra_texture_is_read_from_installed_minecraft_jar() {
        use std::io::Write;

        let directory = std::env::temp_dir().join(format!("fable-elytra-test-{}", Uuid::new_v4()));
        let version_directory = directory.join("versions").join("test-version");
        fs::create_dir_all(&version_directory).unwrap();
        let jar_path = version_directory.join("test-version.jar");
        let file = fs::File::create(&jar_path).unwrap();
        let mut archive = zip::ZipWriter::new(file);
        archive
            .start_file(
                "assets/minecraft/textures/entity/equipment/wings/elytra.png",
                zip::write::SimpleFileOptions::default(),
            )
            .unwrap();
        archive.write_all(&png(64, 32)).unwrap();
        archive.finish().unwrap();

        assert_eq!(
            find_default_elytra_texture(std::slice::from_ref(&directory)).unwrap(),
            {
                let mut archive = zip::ZipArchive::new(fs::File::open(jar_path).unwrap()).unwrap();
                let mut texture = Vec::new();
                archive
                    .by_name("assets/minecraft/textures/entity/equipment/wings/elytra.png")
                    .unwrap()
                    .read_to_end(&mut texture)
                    .unwrap();
                texture
            }
        );

        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn cape_metadata_defaults_to_the_system_no_cape_card_and_rejects_unknown_selection() {
        let defaults = CapeMetadata::default();
        assert_eq!(defaults.selected_cape_id, "system:no-cape");
        assert!(defaults.official_capes.is_empty());
        assert!(validate_cape_metadata(&defaults).is_ok());

        let invalid = CapeMetadata {
            selected_cape_id: "system:import".to_string(),
            ..defaults
        };
        assert!(validate_cape_metadata(&invalid).is_err());
    }

    #[test]
    fn legacy_offline_cape_cleanup_preserves_skin_library_files() {
        let directory =
            std::env::temp_dir().join(format!("fable-offline-cape-cleanup-{}", Uuid::new_v4()));
        let cape_directory = directory.join("capes").join("assets");
        let skin_directory = directory.join("assets");
        fs::create_dir_all(&cape_directory).unwrap();
        fs::create_dir_all(&skin_directory).unwrap();
        fs::write(cape_directory.join("legacy.png"), b"legacy cape").unwrap();
        fs::write(skin_directory.join("skin.png"), b"saved skin").unwrap();

        remove_legacy_offline_cape_storage(&directory);

        assert!(!directory.join("capes").exists());
        assert_eq!(
            fs::read(skin_directory.join("skin.png")).unwrap(),
            b"saved skin"
        );
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn cape_profile_response_distinguishes_missing_ownership_data_from_no_capes() {
        let missing: MinecraftProfileCapeResponse =
            serde_json::from_str(r#"{"id":"0123456789abcdef0123456789abcdef"}"#).unwrap();
        assert!(missing.capes.is_none());

        let empty: MinecraftProfileCapeResponse =
            serde_json::from_str(r#"{"id":"0123456789abcdef0123456789abcdef","capes":[]}"#)
                .unwrap();
        assert!(empty.capes.unwrap().is_empty());
    }

    #[test]
    fn official_texture_urls_are_upgraded_to_https_and_restricted_to_valid_texture_paths() {
        let hash = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        for scheme in ["http", "https"] {
            let value = format!("{scheme}://textures.minecraft.net/texture/{hash}");
            let url = official_minecraft_texture_url(&value).unwrap();
            assert_eq!(url.scheme(), "https");
            assert_eq!(url.host_str(), Some("textures.minecraft.net"));
            assert_eq!(url.path(), format!("/texture/{hash}"));
            assert!(valid_minecraft_skin_url(&value));
            assert!(valid_cape_texture_url(&value));
        }
    }

    #[test]
    fn official_texture_urls_reject_lookalikes_untrusted_schemes_and_malformed_paths() {
        let hash = "0123456789abcdef0123456789abcdef";
        for value in [
            format!("https://example.com/texture/{hash}"),
            format!("https://textures.minecraft.net.evil.example/texture/{hash}"),
            format!("https://textures-minecraft.net/texture/{hash}"),
            format!("ftp://textures.minecraft.net/texture/{hash}"),
            format!("https://user@textures.minecraft.net/texture/{hash}"),
            format!("https://textures.minecraft.net:444/texture/{hash}"),
            format!("https://textures.minecraft.net/texture/{hash}?download=1"),
            format!("https://textures.minecraft.net/texture/{hash}#fragment"),
            "not a URL".to_string(),
            "https://textures.minecraft.net/texture/".to_string(),
            "https://textures.minecraft.net/texture/short".to_string(),
            format!("https://textures.minecraft.net/texture/{hash}/extra"),
            format!("https://textures.minecraft.net/not-texture/{hash}"),
            format!("https://textures.minecraft.net/texture/{}", "g".repeat(32)),
        ] {
            assert!(
                official_minecraft_texture_url(&value).is_none(),
                "unexpectedly accepted an invalid texture URL"
            );
            assert!(!valid_minecraft_skin_url(&value));
            assert!(!valid_cape_texture_url(&value));
        }
    }

    #[test]
    fn sanitized_official_profile_fixtures_parse_skin_cape_and_missing_metadata() {
        let profile: MinecraftProfileResponse = serde_json::from_str(
            r#"{
                "id":"0123456789abcdef0123456789abcdef",
                "skins":[{
                    "url":"http://textures.minecraft.net/texture/0123456789abcdef0123456789abcdef",
                    "variant":"CLASSIC",
                    "state":"ACTIVE"
                }]
            }"#,
        )
        .unwrap();
        assert_eq!(profile.skins.len(), 1);
        assert_eq!(profile.skins[0].state.as_deref(), Some("ACTIVE"));
        assert_eq!(profile.skins[0].variant.as_deref(), Some("CLASSIC"));
        assert_eq!(
            official_minecraft_texture_url(&profile.skins[0].url)
                .unwrap()
                .scheme(),
            "https"
        );

        let profile_with_cape: MinecraftProfileCapeResponse = serde_json::from_str(
            r#"{
                "id":"0123456789abcdef0123456789abcdef",
                "capes":[{
                    "id":"00000000-0000-0000-0000-000000000001",
                    "alias":"Migrator",
                    "url":"http://textures.minecraft.net/texture/abcdef0123456789abcdef0123456789",
                    "state":"ACTIVE"
                }]
            }"#,
        )
        .unwrap();
        let capes = profile_with_cape.capes.unwrap();
        assert_eq!(capes.len(), 1);
        assert_eq!(capes[0].alias.as_deref(), Some("Migrator"));
        assert!(valid_cape_texture_url(&capes[0].url));
        assert_eq!(
            active_official_cape_id(&MinecraftProfileCapeResponse {
                id: "0123456789abcdef0123456789abcdef".to_string(),
                capes: Some(capes),
            })
            .unwrap()
            .as_deref(),
            Some("00000000-0000-0000-0000-000000000001")
        );
        assert!(canonical_minecraft_cape_id("not-a-cape-id").is_err());

        let no_skin: MinecraftProfileResponse =
            serde_json::from_str(r#"{"id":"0123456789abcdef0123456789abcdef"}"#).unwrap();
        assert!(no_skin.skins.is_empty());
        let no_cape: MinecraftProfileCapeResponse =
            serde_json::from_str(r#"{"id":"0123456789abcdef0123456789abcdef","capes":[]}"#)
                .unwrap();
        assert!(no_cape.capes.unwrap().is_empty());
    }

    #[test]
    fn official_cosmetic_requests_match_the_minecraft_services_contract() {
        let client = reqwest::Client::new();
        let skin_request =
            build_skin_upload_request(&client, "test-token", png(64, 64), SkinModel::Slim).unwrap();
        assert_eq!(skin_request.method(), reqwest::Method::POST);
        assert_eq!(
            skin_request.url().as_str(),
            "https://api.minecraftservices.com/minecraft/profile/skins"
        );
        assert_eq!(
            skin_request
                .headers()
                .get(reqwest::header::AUTHORIZATION)
                .unwrap(),
            "Bearer test-token"
        );
        assert!(skin_request
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .unwrap()
            .to_str()
            .unwrap()
            .starts_with("multipart/form-data; boundary="));
        assert!(skin_request.body().is_some());
        assert_eq!(
            minecraft_skin_variant(SkinModel::Classic).unwrap(),
            "classic"
        );
        assert_eq!(minecraft_skin_variant(SkinModel::Slim).unwrap(), "slim");
        assert!(minecraft_skin_variant(SkinModel::AutoDetect).is_err());
        assert!(build_skin_upload_request(
            &client,
            "test-token",
            png(64, 64),
            SkinModel::AutoDetect
        )
        .is_err());

        let cape_id = "00000000-0000-0000-0000-000000000005";
        let activate = build_cape_change_request(&client, "test-token", Some(cape_id)).unwrap();
        assert_eq!(activate.method(), reqwest::Method::PUT);
        assert_eq!(
            activate.url().as_str(),
            "https://api.minecraftservices.com/minecraft/profile/capes/active"
        );
        assert_eq!(
            activate.body().and_then(reqwest::Body::as_bytes).unwrap(),
            format!(r#"{{"capeId":"{cape_id}"}}"#).as_bytes()
        );
        let hide = build_cape_change_request(&client, "test-token", None).unwrap();
        assert_eq!(hide.method(), reqwest::Method::DELETE);
        assert_eq!(
            hide.url().as_str(),
            "https://api.minecraftservices.com/minecraft/profile/capes/active"
        );
        assert!(hide.body().is_none());
    }

    #[test]
    fn failed_official_cape_refresh_preserves_cached_metadata() {
        let cached = StoredOfficialCape {
            id: "00000000-0000-0000-0000-000000000002".to_string(),
            name: "Migrator".to_string(),
            sha256: "a".repeat(64),
        };
        let mut metadata = CapeMetadata {
            official_capes: vec![cached],
            selected_cape_id: "official:00000000-0000-0000-0000-000000000002".to_string(),
            official_profile_id: Some("0123456789abcdef0123456789abcdef".to_string()),
            official_synced_at: Some(1234),
            ..CapeMetadata::default()
        };
        let previous = metadata.clone();

        assert!(apply_official_cape_sync::<&str>(&mut metadata, Err("download failed")).is_err());
        assert_eq!(metadata.official_capes, previous.official_capes);
        assert_eq!(metadata.selected_cape_id, previous.selected_cape_id);
        assert_eq!(metadata.official_profile_id, previous.official_profile_id);
        assert_eq!(metadata.official_synced_at, previous.official_synced_at);
        assert_eq!(
            metadata.active_official_cape_id,
            previous.active_official_cape_id
        );
    }

    #[test]
    fn selecting_official_cape_changes_preview_without_changing_active_cape() {
        let profile_id = "0123456789abcdef0123456789abcdef";
        let active_id = "00000000-0000-0000-0000-000000000001";
        let preview_id = "00000000-0000-0000-0000-000000000002";
        let mut metadata = CapeMetadata {
            official_capes: vec![
                StoredOfficialCape {
                    id: active_id.to_string(),
                    name: "Active".to_string(),
                    sha256: "a".repeat(64),
                },
                StoredOfficialCape {
                    id: preview_id.to_string(),
                    name: "Preview".to_string(),
                    sha256: "b".repeat(64),
                },
            ],
            selected_cape_id: format!("official:{active_id}"),
            active_official_cape_id: Some(active_id.to_string()),
            official_profile_id: Some(profile_id.to_string()),
            ..CapeMetadata::default()
        };

        set_selected_official_cape(&mut metadata, &format!("official:{preview_id}"), profile_id)
            .unwrap();
        assert_eq!(metadata.selected_cape_id, format!("official:{preview_id}"));
        assert_eq!(metadata.active_official_cape_id.as_deref(), Some(active_id));
    }

    #[test]
    fn cape_refresh_preserves_a_valid_preview_selection_and_updates_active_state() {
        let active_id = "00000000-0000-0000-0000-000000000001";
        let preview_id = "00000000-0000-0000-0000-000000000002";
        let mut metadata = CapeMetadata {
            official_capes: vec![StoredOfficialCape {
                id: preview_id.to_string(),
                name: "Preview".to_string(),
                sha256: "b".repeat(64),
            }],
            selected_cape_id: format!("official:{preview_id}"),
            active_official_cape_id: None,
            official_profile_id: Some("0123456789abcdef0123456789abcdef".to_string()),
            official_synced_at: Some(1),
        };

        apply_official_cape_sync::<()>(
            &mut metadata,
            Ok((
                vec![StoredOfficialCape {
                    id: preview_id.to_string(),
                    name: "Preview".to_string(),
                    sha256: "b".repeat(64),
                }],
                Some(active_id.to_string()),
                2,
            )),
        )
        .unwrap();
        assert_eq!(metadata.selected_cape_id, format!("official:{preview_id}"));
        assert_eq!(metadata.active_official_cape_id.as_deref(), Some(active_id));
    }

    #[test]
    fn legacy_custom_capes_are_removed_without_changing_official_cache_entries() {
        let directory =
            std::env::temp_dir().join(format!("fable-cape-migration-{}", Uuid::new_v4()));
        let digest = "b".repeat(64);
        let asset_directory = directory.join("assets");
        fs::create_dir_all(&asset_directory).unwrap();
        let legacy_asset = asset_directory.join(format!("{digest}.png"));
        fs::write(&legacy_asset, b"legacy cape bytes").unwrap();
        fs::write(
            cape_metadata_path(&directory),
            serde_json::json!({
                "capes": [{ "id": "00000000-0000-0000-0000-000000000001", "name": "Imported", "sha256": digest }],
                "officialCapes": [],
                "selectedCapeId": "custom:00000000-0000-0000-0000-000000000001"
            })
            .to_string(),
        )
        .unwrap();

        let metadata = read_cape_metadata(&directory).unwrap();
        assert_eq!(metadata.selected_cape_id, "system:no-cape");
        assert!(metadata.official_capes.is_empty());
        remove_unowned_cape_assets(&directory, &metadata).unwrap();
        write_cape_metadata(&directory, &metadata).unwrap();
        assert!(!legacy_asset.exists());
        let saved = fs::read_to_string(cape_metadata_path(&directory)).unwrap();
        assert!(!saved.contains("Imported"));
        assert!(!saved.contains("custom:"));
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn legacy_skin_conversion_maps_arm_pixels_to_modern_uvs() {
        let mut source = vec![0; 64 * 32 * 4];
        let source_offset = (20 * 64 + 40) * 4;
        source[source_offset..source_offset + 4].copy_from_slice(&[19, 87, 143, 255]);

        let converted = convert_legacy_skin(&source);
        let destination_offset = (52 * 64 + 23) * 4;
        assert_eq!(
            &converted[destination_offset..destination_offset + 4],
            &[19, 87, 143, 255]
        );
    }

    #[test]
    fn skin_names_and_library_metadata_are_validated() {
        assert_eq!(validate_skin_name("  My skin  ").unwrap(), "My skin");
        assert!(validate_skin_name("  ").is_err());
        assert!(validate_skin_name(&"a".repeat(41)).is_err());
        let skin = StoredSkin {
            id: Uuid::new_v4().to_string(),
            name: "Skin".to_string(),
            model: SkinModel::Classic,
            imported_at: 1,
            sha256: "a".repeat(64),
            origin: SkinOrigin::Imported,
            attribution: None,
        };
        let valid = SkinMetadata {
            skins: vec![skin.clone()],
            selected_skin_id: Some(skin.id.clone()),
            selected_default_skin_id: None,
            ..SkinMetadata::default()
        };
        assert!(validate_metadata(&valid).is_ok());
        let invalid = SkinMetadata {
            selected_skin_id: Some("not-present".to_string()),
            ..valid
        };
        assert!(validate_metadata(&invalid).is_err());
    }

    #[test]
    fn minecraft_username_lookup_rejects_invalid_names() {
        assert_eq!(
            validate_minecraft_username("  Player_1 ").unwrap(),
            "Player_1"
        );
        assert!(validate_minecraft_username("ab").is_err());
        assert!(validate_minecraft_username("player-name").is_err());
        assert!(validate_minecraft_username("player name").is_err());
        assert!(validate_minecraft_username(&"a".repeat(17)).is_err());
    }

    #[test]
    fn minecraft_username_lookup_parses_canonical_profiles_and_rejects_malformed_responses() {
        let profile = parse_minecraft_profile_lookup(
            br#"{"id":"069a79f444e94726a5befca90e38aaf5","name":"Notch"}"#,
        )
        .unwrap();
        assert_eq!(profile.name, "Notch");
        assert!(parse_minecraft_profile_lookup(br#"{"name":"Notch"}"#).is_err());
        assert!(parse_minecraft_profile_lookup(br#"{"id":"not-a-uuid","name":"Notch"}"#).is_err());
        assert!(parse_minecraft_profile_lookup(
            br#"{"id":"069a79f444e94726a5befca90e38aaf5","name":"bad-name"}"#
        )
        .is_err());
    }

    #[test]
    fn minecraft_lookup_errors_distinguish_not_found_and_rate_limits() {
        assert!(
            super::status_error(reqwest::StatusCode::NOT_FOUND, "Minecraft profile lookup")
                .contains("No Minecraft Java profile")
        );
        assert!(super::status_error(
            reqwest::StatusCode::TOO_MANY_REQUESTS,
            "Minecraft profile lookup"
        )
        .contains("rate limiting"));
    }

    #[test]
    fn minecraft_texture_payload_requires_the_official_texture_host_and_reports_model_fallback() {
        let payload = STANDARD.encode(
            br#"{"textures":{"SKIN":{"url":"http://textures.minecraft.net/texture/0123456789abcdef0123456789abcdef","metadata":{"model":"slim"}}}}"#,
        );
        let (url, model, known) = parse_minecraft_texture(&payload).unwrap().unwrap();
        assert_eq!(url.scheme(), "https");
        assert_eq!(url.host_str(), Some("textures.minecraft.net"));
        assert_eq!(model, SkinModel::Slim);
        assert!(known);

        let fallback = STANDARD.encode(
            br#"{"textures":{"SKIN":{"url":"https://textures.minecraft.net/texture/0123456789abcdef0123456789abcdef"}}}"#,
        );
        let (_, model, known) = parse_minecraft_texture(&fallback).unwrap().unwrap();
        assert_eq!(model, SkinModel::Classic);
        assert!(!known);

        let missing_skin = STANDARD.encode(br#"{"textures":{}}"#);
        assert!(parse_minecraft_texture(&missing_skin).unwrap().is_none());
        let untrusted = STANDARD.encode(
            br#"{"textures":{"SKIN":{"url":"https://example.com/texture/0123456789abcdef0123456789abcdef"}}}"#,
        );
        assert!(parse_minecraft_texture(&untrusted).is_err());
    }

    #[test]
    fn skin_models_preserve_auto_detection_and_minecraft_variants() {
        assert_eq!(
            SkinModel::from_minecraft_variant(Some("SLIM")),
            SkinModel::Slim
        );
        assert_eq!(
            SkinModel::from_minecraft_variant(Some("CLASSIC")),
            SkinModel::Classic
        );
        assert_eq!(
            serde_json::to_string(&SkinModel::AutoDetect).unwrap(),
            "\"auto-detect\""
        );
        assert_eq!(
            serde_json::from_str::<SkinModel>("\"auto-detect\"").unwrap(),
            SkinModel::AutoDetect
        );
    }

    #[test]
    fn offline_model_auto_detection_matches_the_preview_model_rules() {
        let mut classic = vec![0; 64 * 64 * 4];
        for pixel in classic.chunks_exact_mut(4) {
            pixel.copy_from_slice(&[20, 40, 60, 255]);
        }
        assert_eq!(infer_skin_model(&classic), SkinModel::Classic);

        let mut slim = classic.clone();
        for (x, y, width, height) in [
            (50, 16, 2, 4),
            (54, 20, 2, 12),
            (42, 48, 2, 4),
            (46, 52, 2, 12),
        ] {
            for dy in 0..height {
                for dx in 0..width {
                    let offset = ((y + dy) * 64 + x + dx) * 4;
                    slim[offset + 3] = 0;
                }
            }
        }
        assert_eq!(infer_skin_model(&slim), SkinModel::Slim);
    }

    #[test]
    fn profile_storage_names_are_hashed_and_not_path_controlled() {
        let path_name = profile_directory_name("../../account");
        assert_eq!(path_name.len(), 64);
        assert!(path_name.bytes().all(|byte| byte.is_ascii_hexdigit()));
        assert_ne!(path_name, profile_directory_name("account"));
    }

    #[test]
    fn skin_metadata_round_trips_and_corruption_is_reported() {
        let directory = std::env::temp_dir().join(format!("fable-skins-test-{}", Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        let skin = StoredSkin {
            id: Uuid::new_v4().to_string(),
            name: "Saved".to_string(),
            model: SkinModel::Slim,
            imported_at: 17,
            sha256: "b".repeat(64),
            origin: SkinOrigin::Imported,
            attribution: None,
        };
        let metadata = SkinMetadata {
            skins: vec![skin.clone()],
            selected_skin_id: Some(skin.id.clone()),
            selected_default_skin_id: None,
            ..SkinMetadata::default()
        };
        write_metadata(&directory, &metadata).unwrap();
        assert_eq!(read_metadata(&directory).unwrap().skins, vec![skin]);

        fs::write(directory.join("skins.json"), b"{broken").unwrap();
        assert!(read_metadata(&directory).is_err());
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn mosaicary_skin_attribution_is_validated_and_persisted() {
        validate_mosaicary_skin_id("9kPQ3TKUhrI8").unwrap();
        assert!(validate_mosaicary_skin_id("../outside").is_err());
        let attribution = SkinAttribution {
            provider: SkinAttributionProvider::Mosaicary,
            name: Some("Artist".to_string()),
            author: Some("Artist".to_string()),
            publisher: Some("Publisher".to_string()),
            page: "https://mosaicary.com/models/9kPQ3TKUhrI8".to_string(),
            license: Some("cc-by".to_string()),
        };
        validate_skin_attribution(&attribution).unwrap();
        let invalid = SkinAttribution {
            page: "https://example.com/models/9kPQ3TKUhrI8".to_string(),
            ..attribution.clone()
        };
        assert!(validate_skin_attribution(&invalid).is_err());

        let skin = StoredSkin {
            id: Uuid::new_v4().to_string(),
            name: "Saved Mosaicary skin".to_string(),
            model: SkinModel::Classic,
            imported_at: 1,
            sha256: "d".repeat(64),
            origin: SkinOrigin::Imported,
            attribution: Some(attribution.clone()),
        };
        let metadata = SkinMetadata {
            skins: vec![skin],
            ..SkinMetadata::default()
        };
        assert!(validate_metadata(&metadata).is_ok());
        let serialized = serde_json::to_string(&metadata).unwrap();
        let restored: SkinMetadata = serde_json::from_str(&serialized).unwrap();
        assert_eq!(restored.skins[0].attribution, Some(attribution));

        let legacy: SkinAttribution = serde_json::from_str(
            r#"{"provider":"mosaicary","name":"Artist","page":"https://mosaicary.com/models/9kPQ3TKUhrI8","license":"cc-by"}"#,
        )
        .unwrap();
        assert_eq!(legacy.author, None);
        assert_eq!(legacy.publisher, None);
    }

    #[test]
    fn duplicate_skin_assets_resolve_to_the_existing_entry() {
        let skin = StoredSkin {
            id: Uuid::new_v4().to_string(),
            name: "Existing".to_string(),
            model: SkinModel::Classic,
            imported_at: 1,
            sha256: "c".repeat(64),
            origin: SkinOrigin::Imported,
            attribution: None,
        };
        let metadata = SkinMetadata {
            skins: vec![skin.clone()],
            selected_skin_id: None,
            selected_default_skin_id: None,
            ..SkinMetadata::default()
        };
        assert_eq!(
            find_duplicate_skin(&metadata, &skin.sha256, skin.model),
            Some(&skin)
        );
        assert!(find_duplicate_skin(&metadata, &"d".repeat(64), skin.model).is_none());
        assert!(find_duplicate_skin(&metadata, &skin.sha256, SkinModel::Slim).is_none());
    }

    #[test]
    fn active_profile_texture_matches_auto_detect_saved_skin_by_pixels() {
        let directory =
            std::env::temp_dir().join(format!("fable-auto-skin-match-{}", Uuid::new_v4()));
        let decoded = decode_skin_png(&solid_skin(0, 0, 255)).unwrap();
        let saved_id = save_profile_skin_to_directory(
            &directory,
            &decoded.rgba,
            SkinModel::AutoDetect,
            "Auto skin",
            SkinOrigin::Imported,
        )
        .unwrap();
        let metadata = read_metadata(&directory).unwrap();
        let matched = find_matching_skin(&directory, &metadata, &decoded.rgba, SkinModel::Classic)
            .unwrap()
            .map(|skin| skin.id.as_str());
        assert_eq!(matched, Some(saved_id.as_str()));
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn saved_model_edit_preserves_skin_asset_identity_and_attribution() {
        let directory =
            std::env::temp_dir().join(format!("fable-skin-model-edit-{}", Uuid::new_v4()));
        let decoded = decode_skin_png(&solid_skin(0, 0, 255)).unwrap();
        let skin_id = save_profile_skin_to_directory(
            &directory,
            &decoded.rgba,
            SkinModel::AutoDetect,
            "Saved skin",
            SkinOrigin::Imported,
        )
        .unwrap();
        let mut metadata = read_metadata(&directory).unwrap();
        let skin = metadata
            .skins
            .iter_mut()
            .find(|skin| skin.id == skin_id)
            .unwrap();
        skin.attribution = Some(SkinAttribution {
            provider: SkinAttributionProvider::Mosaicary,
            name: Some("Artist".to_string()),
            author: Some("Artist".to_string()),
            publisher: None,
            page: "https://mosaicary.com/models/9kPQ3TKUhrI8".to_string(),
            license: Some("cc-by".to_string()),
        });
        metadata.selected_skin_id = Some(skin_id.clone());
        metadata.active_offline_skin_id = Some(skin_id.clone());
        write_metadata(&directory, &metadata).unwrap();
        let asset_path = asset_path(
            &directory,
            metadata
                .skins
                .iter()
                .find(|skin| skin.id == skin_id)
                .unwrap(),
        )
        .unwrap();
        let original_png = fs::read(&asset_path).unwrap();

        set_saved_skin_model(&mut metadata, &skin_id, SkinModel::Slim).unwrap();
        assert!(set_saved_skin_model(&mut metadata, &skin_id, SkinModel::AutoDetect).is_err());
        write_metadata(&directory, &metadata).unwrap();

        let saved = read_metadata(&directory).unwrap();
        let skin = saved.skins.iter().find(|skin| skin.id == skin_id).unwrap();
        assert_eq!(skin.model, SkinModel::Slim);
        assert_eq!(
            skin.attribution
                .as_ref()
                .and_then(|credit| credit.author.as_deref()),
            Some("Artist")
        );
        assert_eq!(saved.selected_skin_id.as_deref(), Some(skin_id.as_str()));
        assert_eq!(
            saved.active_offline_skin_id.as_deref(),
            Some(skin_id.as_str())
        );
        assert_eq!(fs::read(asset_path).unwrap(), original_png);
        assert_eq!(
            resolved_skin_model(SkinModel::Slim, &decoded.rgba),
            SkinModel::Slim
        );
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn bundled_default_skin_ids_are_allowlisted_and_separate_from_custom_skins() {
        assert!(is_default_skin_id("default-steve"));
        assert!(is_default_skin_id("default-alex"));
        assert!(!is_default_skin_id("default-unknown"));

        let valid = SkinMetadata {
            selected_default_skin_id: Some("default-steve".to_string()),
            ..SkinMetadata::default()
        };
        assert!(validate_metadata(&valid).is_ok());

        let invalid = SkinMetadata {
            selected_default_skin_id: Some("default-unknown".to_string()),
            ..SkinMetadata::default()
        };
        assert!(validate_metadata(&invalid).is_err());

        let skin = StoredSkin {
            id: Uuid::new_v4().to_string(),
            name: "Custom".to_string(),
            model: SkinModel::Classic,
            imported_at: 1,
            sha256: "e".repeat(64),
            origin: SkinOrigin::Imported,
            attribution: None,
        };
        let conflicting = SkinMetadata {
            skins: vec![skin.clone()],
            selected_skin_id: Some(skin.id),
            selected_default_skin_id: Some("default-steve".to_string()),
            ..SkinMetadata::default()
        };
        assert!(validate_metadata(&conflicting).is_err());
    }

    #[test]
    fn bundled_default_skin_textures_are_detected_by_normalized_pixels() {
        for (skin_id, bytes) in DEFAULT_GAME_SKINS {
            let decoded = decode_skin_png(bytes).unwrap();
            let model = infer_skin_model(&decoded.rgba);
            assert_eq!(
                matching_default_skin_id(&decoded.rgba, model).as_deref(),
                Some(skin_id)
            );
        }
    }

    #[test]
    fn bundled_defaults_are_not_persisted_as_current_or_previous_saved_skins() {
        let bundled = MinecraftSkinPreview {
            texture_data_url: String::new(),
            thumbnail_data_url: String::new(),
            model: SkinModel::Slim,
            saved_skin_id: None,
            default_skin_id: Some("default-alex".to_string()),
        };
        assert!(!should_persist_minecraft_skin(&bundled));
        assert!(previous_skin_for_persistence(bundled, vec![1, 2, 3]).is_none());

        let custom = MinecraftSkinPreview {
            texture_data_url: String::new(),
            thumbnail_data_url: String::new(),
            model: SkinModel::Classic,
            saved_skin_id: None,
            default_skin_id: None,
        };
        assert!(should_persist_minecraft_skin(&custom));
        assert_eq!(
            previous_skin_for_persistence(custom, vec![1, 2, 3]),
            Some((vec![1, 2, 3], SkinModel::Classic))
        );
    }

    #[test]
    fn active_minecraft_default_identity_is_bound_to_the_confirmed_texture() {
        let (_, bytes) = DEFAULT_GAME_SKINS
            .iter()
            .find(|(skin_id, _)| *skin_id == "default-alex")
            .unwrap();
        let decoded = decode_skin_png(bytes).unwrap();
        let mut metadata = SkinMetadata::default();
        set_active_minecraft_default_skin(&mut metadata, Some("default-alex"), Some(&decoded.rgba))
            .unwrap();

        assert_eq!(
            active_minecraft_default_skin_id(&metadata, &decoded.rgba).as_deref(),
            Some("default-alex")
        );
        let mut changed_texture = decoded.rgba.clone();
        changed_texture[0] ^= 1;
        assert_eq!(
            active_minecraft_default_skin_id(&metadata, &changed_texture),
            None
        );

        set_active_minecraft_default_skin(&mut metadata, None, None).unwrap();
        assert_eq!(metadata.active_minecraft_default_skin_id, None);
        assert_eq!(metadata.active_minecraft_default_skin_sha256, None);
    }

    #[test]
    fn new_offline_account_receives_a_valid_default_and_reload_keeps_it() {
        let directory =
            std::env::temp_dir().join(format!("fable-offline-initial-skin-{}", Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        let mut metadata = SkinMetadata::default();
        let mut rng = StdRng::seed_from_u64(17);

        assert!(reconcile_offline_skin_assignment(
            &directory,
            &mut metadata,
            true,
            &DEFAULT_GAME_SKINS,
            &mut rng,
        )
        .unwrap());
        let selected = metadata.selected_default_skin_id.as_deref().unwrap();
        assert!(DEFAULT_GAME_SKINS
            .iter()
            .any(|(id, bytes)| *id == selected && decode_skin_png(bytes).is_ok()));
        assert_eq!(
            metadata.active_offline_default_skin_id.as_deref(),
            Some(selected)
        );

        write_metadata(&directory, &metadata).unwrap();
        let mut reloaded = read_metadata(&directory).unwrap();
        assert!(!reconcile_offline_skin_assignment(
            &directory,
            &mut reloaded,
            true,
            &DEFAULT_GAME_SKINS,
            &mut rng,
        )
        .unwrap());
        assert_eq!(reloaded.selected_default_skin_id.as_deref(), Some(selected));
        assert_eq!(
            reloaded.active_offline_default_skin_id.as_deref(),
            Some(selected)
        );
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn random_default_selection_uses_the_controlled_random_index() {
        let available = valid_default_skin_ids(&DEFAULT_GAME_SKINS);
        assert!(available.len() > 1);
        let expected = available[14 % available.len()];
        let mut rng = StepRng::new(14, 0);

        assert_eq!(
            choose_random_default_skin(&DEFAULT_GAME_SKINS, &mut rng),
            Some(expected)
        );
        assert_ne!(expected, "default-steve");
    }

    #[test]
    fn random_default_candidates_exclude_invalid_assets_and_unknown_ids() {
        let valid_skin = DEFAULT_GAME_SKINS
            .iter()
            .find(|(id, _)| *id == "default-zuri")
            .unwrap();
        let invalid_asset: &'static [u8] = &[0, 1, 2, 3];
        let candidates = [
            ("default-steve", invalid_asset),
            (valid_skin.0, valid_skin.1),
            ("default-unlisted", valid_skin.1),
        ];
        let mut rng = StepRng::new(0, 0);

        assert_eq!(valid_default_skin_ids(&candidates), vec!["default-zuri"]);
        assert_eq!(
            choose_random_default_skin(&candidates, &mut rng),
            Some("default-zuri")
        );
    }

    #[test]
    fn valid_saved_and_explicit_skin_assignments_are_never_replaced() {
        let directory =
            std::env::temp_dir().join(format!("fable-offline-preserved-skin-{}", Uuid::new_v4()));
        fs::create_dir_all(directory.join("assets")).unwrap();
        let saved_id = save_profile_skin_to_directory(
            &directory,
            &decode_skin_png(&solid_skin(20, 40, 60)).unwrap().rgba,
            SkinModel::Classic,
            "Saved",
            SkinOrigin::Imported,
        )
        .unwrap();
        let mut metadata = read_metadata(&directory).unwrap();
        set_offline_skin_as_applied(&mut metadata, Some(&saved_id), None).unwrap();
        let mut rng = StdRng::seed_from_u64(31);

        assert!(!reconcile_offline_skin_assignment(
            &directory,
            &mut metadata,
            true,
            &DEFAULT_GAME_SKINS,
            &mut rng,
        )
        .unwrap());
        assert_eq!(
            metadata.selected_skin_id.as_deref(),
            Some(saved_id.as_str())
        );
        assert_eq!(
            metadata.active_offline_skin_id.as_deref(),
            Some(saved_id.as_str())
        );

        metadata.selected_skin_id = None;
        metadata.active_offline_skin_id = None;
        metadata.selected_default_skin_id = Some("default-alex".to_string());
        metadata.active_offline_default_skin_id = Some("default-zuri".to_string());
        assert!(!reconcile_offline_skin_assignment(
            &directory,
            &mut metadata,
            true,
            &DEFAULT_GAME_SKINS,
            &mut rng,
        )
        .unwrap());
        assert_eq!(
            metadata.selected_default_skin_id.as_deref(),
            Some("default-alex")
        );
        assert_eq!(
            metadata.active_offline_default_skin_id.as_deref(),
            Some("default-zuri")
        );
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn missing_or_corrupt_saved_assets_are_removed_and_recovered() {
        for write_corrupt_asset in [false, true] {
            let directory =
                std::env::temp_dir().join(format!("fable-offline-invalid-skin-{}", Uuid::new_v4()));
            fs::create_dir_all(directory.join("assets")).unwrap();
            let corrupt_bytes = [0, 1, 2, 3];
            let skin = StoredSkin {
                id: Uuid::new_v4().to_string(),
                name: "Unavailable".to_string(),
                model: SkinModel::Classic,
                imported_at: 1,
                sha256: if write_corrupt_asset {
                    hex::encode(Sha256::digest(corrupt_bytes))
                } else {
                    "f".repeat(64)
                },
                origin: SkinOrigin::Imported,
                attribution: None,
            };
            if write_corrupt_asset {
                fs::write(asset_path(&directory, &skin).unwrap(), corrupt_bytes).unwrap();
            }
            let mut metadata = SkinMetadata {
                skins: vec![skin.clone()],
                selected_skin_id: Some(skin.id.clone()),
                active_offline_skin_id: Some(skin.id),
                ..SkinMetadata::default()
            };
            let mut rng = StdRng::seed_from_u64(47);

            assert!(reconcile_offline_skin_assignment(
                &directory,
                &mut metadata,
                true,
                &DEFAULT_GAME_SKINS,
                &mut rng,
            )
            .unwrap());
            assert!(metadata.skins.is_empty());
            assert!(metadata.selected_skin_id.is_none());
            assert!(metadata.active_offline_skin_id.is_none());
            assert!(metadata.selected_default_skin_id.is_some());
            assert_eq!(
                metadata.selected_default_skin_id,
                metadata.active_offline_default_skin_id
            );
            fs::remove_dir_all(directory).unwrap();
        }
    }

    #[test]
    fn empty_default_collection_uses_steve_and_microsoft_skin_state_is_unchanged() {
        let directory =
            std::env::temp_dir().join(format!("fable-offline-fallback-skin-{}", Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        let mut metadata = SkinMetadata::default();
        let mut rng = StdRng::seed_from_u64(59);

        assert!(
            reconcile_offline_skin_assignment(&directory, &mut metadata, true, &[], &mut rng)
                .unwrap()
        );
        assert_eq!(
            metadata.selected_default_skin_id.as_deref(),
            Some("default-steve")
        );
        assert_eq!(
            metadata.active_offline_default_skin_id.as_deref(),
            Some("default-steve")
        );

        let mut unchanged = SkinMetadata::default();
        assert!(!reconcile_offline_skin_assignment(
            &directory,
            &mut unchanged,
            false,
            &DEFAULT_GAME_SKINS,
            &mut rng,
        )
        .unwrap());
        assert!(unchanged.selected_default_skin_id.is_none());
        assert!(unchanged.active_offline_default_skin_id.is_none());
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn account_directories_keep_assignments_independent() {
        let first = profile_directory_name("offline-account-one");
        let second = profile_directory_name("offline-account-two");
        assert_ne!(first, second);
        let root =
            std::env::temp_dir().join(format!("fable-offline-account-skins-{}", Uuid::new_v4()));
        let first_directory = root.join(first);
        let second_directory = root.join(second);
        fs::create_dir_all(&first_directory).unwrap();
        fs::create_dir_all(&second_directory).unwrap();
        let mut first_metadata = SkinMetadata {
            selected_default_skin_id: Some("default-alex".to_string()),
            active_offline_default_skin_id: Some("default-alex".to_string()),
            ..SkinMetadata::default()
        };
        let mut second_metadata = SkinMetadata::default();
        let mut rng = StdRng::seed_from_u64(73);

        assert!(!reconcile_offline_skin_assignment(
            &first_directory,
            &mut first_metadata,
            true,
            &DEFAULT_GAME_SKINS,
            &mut rng,
        )
        .unwrap());
        assert!(reconcile_offline_skin_assignment(
            &second_directory,
            &mut second_metadata,
            true,
            &DEFAULT_GAME_SKINS,
            &mut rng,
        )
        .unwrap());
        assert_eq!(
            first_metadata.selected_default_skin_id.as_deref(),
            Some("default-alex")
        );
        assert_eq!(
            second_metadata.selected_default_skin_id,
            second_metadata.active_offline_default_skin_id
        );
        write_metadata(&first_directory, &first_metadata).unwrap();
        write_metadata(&second_directory, &second_metadata).unwrap();
        let first_reloaded = read_metadata(&first_directory).unwrap();
        let second_reloaded = read_metadata(&second_directory).unwrap();
        assert_eq!(
            first_reloaded.selected_default_skin_id.as_deref(),
            Some("default-alex")
        );
        assert_eq!(
            first_reloaded.active_offline_default_skin_id.as_deref(),
            Some("default-alex")
        );
        assert_eq!(
            second_reloaded.selected_default_skin_id,
            second_metadata.selected_default_skin_id
        );
        assert_eq!(
            second_reloaded.active_offline_default_skin_id,
            second_metadata.active_offline_default_skin_id
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn existing_public_profile_skin_is_imported_and_assigned_to_the_offline_account() {
        let directory =
            std::env::temp_dir().join(format!("fable-public-skin-import-{}", Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        let mut rng = StdRng::seed_from_u64(101);
        let texture = solid_skin(20, 40, 60);
        let responses = public_skin_responses();
        let lookup = Box::pin(async move {
            let (candidate, server) = mock_public_skin_lookup(responses, texture).await;
            server.await.unwrap();
            Ok(candidate)
        });

        initialize_offline_skin_with_lookup(
            &directory,
            &DEFAULT_GAME_SKINS,
            &mut rng,
            Duration::from_secs(5),
            lookup,
        )
        .await
        .unwrap();

        let metadata = read_metadata(&directory).unwrap();
        assert_eq!(metadata.skins.len(), 1);
        let assigned_id = metadata.selected_skin_id.as_deref().unwrap();
        assert_eq!(
            metadata.active_offline_skin_id.as_deref(),
            Some(assigned_id)
        );
        assert!(metadata.selected_default_skin_id.is_none());
        assert!(metadata.active_offline_default_skin_id.is_none());
        let assigned = metadata
            .skins
            .iter()
            .find(|skin| skin.id == assigned_id)
            .unwrap();
        assert_eq!(assigned.name, "Dream skin");
        assert_eq!(assigned.model, SkinModel::Slim);
        assert_eq!(assigned.origin, SkinOrigin::Imported);

        let reloaded = read_metadata(&directory).unwrap();
        let no_second_lookup = Box::pin(std::future::pending::<
            Result<Option<PublicMinecraftSkin>, String>,
        >());
        initialize_offline_skin_with_lookup(
            &directory,
            &DEFAULT_GAME_SKINS,
            &mut rng,
            Duration::ZERO,
            no_second_lookup,
        )
        .await
        .unwrap();
        assert_eq!(
            read_metadata(&directory).unwrap().selected_skin_id,
            reloaded.selected_skin_id
        );
        fs::remove_dir_all(directory).unwrap();
    }

    #[tokio::test]
    async fn absent_profile_skin_and_lookup_failure_fall_back_to_a_bundled_default() {
        let directory =
            std::env::temp_dir().join(format!("fable-public-skin-fallback-{}", Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        let profile_id = "0123456789abcdef0123456789abcdef";
        let profile = serde_json::json!({ "id": profile_id, "name": "Dream" }).to_string();
        let no_skin = serde_json::json!({
            "id": profile_id,
            "name": "Dream",
            "properties": []
        })
        .to_string();
        let (base, server) = mock_profile_service(vec![(200, profile), (200, no_skin)]).await;
        let client = reqwest::Client::new();
        let lookup_base = format!("{base}/lookup/");
        let session_base = format!("{base}/session/");
        let no_skin_lookup = Box::pin(fetch_public_minecraft_skin(
            &client,
            "Dream",
            &lookup_base,
            &session_base,
            |_| async { panic!("must not fetch a texture for a profile without a skin") },
        ));
        let mut rng = StdRng::seed_from_u64(103);
        initialize_offline_skin_with_lookup(
            &directory,
            &DEFAULT_GAME_SKINS,
            &mut rng,
            Duration::from_secs(5),
            no_skin_lookup,
        )
        .await
        .unwrap();
        server.await.unwrap();
        let metadata = read_metadata(&directory).unwrap();
        assert!(metadata.skins.is_empty());
        assert!(DEFAULT_GAME_SKINS
            .iter()
            .any(|(id, _)| Some(*id) == metadata.selected_default_skin_id.as_deref()));

        let network_failure = Box::pin(async { Err("profile service unavailable".to_string()) });
        let mut retry_rng = StdRng::seed_from_u64(107);
        initialize_offline_skin_with_lookup(
            &directory,
            &DEFAULT_GAME_SKINS,
            &mut retry_rng,
            Duration::from_secs(5),
            network_failure,
        )
        .await
        .unwrap();
        assert_eq!(
            read_metadata(&directory).unwrap().selected_default_skin_id,
            metadata.selected_default_skin_id
        );
        fs::remove_dir_all(directory).unwrap();

        let timeout_directory =
            std::env::temp_dir().join(format!("fable-public-skin-timeout-{}", Uuid::new_v4()));
        fs::create_dir_all(&timeout_directory).unwrap();
        let timed_out = Box::pin(std::future::pending::<
            Result<Option<PublicMinecraftSkin>, String>,
        >());
        let mut timeout_rng = StdRng::seed_from_u64(108);
        initialize_offline_skin_with_lookup(
            &timeout_directory,
            &DEFAULT_GAME_SKINS,
            &mut timeout_rng,
            Duration::ZERO,
            timed_out,
        )
        .await
        .unwrap();
        assert!(read_metadata(&timeout_directory)
            .unwrap()
            .selected_default_skin_id
            .is_some());
        fs::remove_dir_all(timeout_directory).unwrap();
    }

    #[tokio::test]
    async fn missing_profile_and_lookup_timeout_fall_back_without_blocking() {
        let directory =
            std::env::temp_dir().join(format!("fable-missing-profile-fallback-{}", Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        let (base, server) = mock_profile_service(vec![(404, String::new())]).await;
        let client = reqwest::Client::new();
        let lookup_base = format!("{base}/lookup/");
        let session_base = format!("{base}/session/");
        let missing_profile = Box::pin(fetch_public_minecraft_skin(
            &client,
            "Dream",
            &lookup_base,
            &session_base,
            |_| async { panic!("must not fetch a texture for a missing profile") },
        ));
        let mut rng = StdRng::seed_from_u64(109);
        initialize_offline_skin_with_lookup(
            &directory,
            &DEFAULT_GAME_SKINS,
            &mut rng,
            Duration::from_secs(5),
            missing_profile,
        )
        .await
        .unwrap();
        server.await.unwrap();
        assert!(read_metadata(&directory)
            .unwrap()
            .selected_default_skin_id
            .is_some());

        let timed_out = Box::pin(std::future::pending::<
            Result<Option<PublicMinecraftSkin>, String>,
        >());
        let mut timeout_rng = StdRng::seed_from_u64(113);
        initialize_offline_skin_with_lookup(
            &directory,
            &DEFAULT_GAME_SKINS,
            &mut timeout_rng,
            Duration::ZERO,
            timed_out,
        )
        .await
        .unwrap();
        assert!(read_metadata(&directory)
            .unwrap()
            .selected_default_skin_id
            .is_some());
        fs::remove_dir_all(directory).unwrap();
    }

    #[tokio::test]
    async fn profile_service_rate_limit_falls_back_to_a_default_skin() {
        let directory =
            std::env::temp_dir().join(format!("fable-profile-rate-limit-{}", Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        let (base, server) = mock_profile_service(vec![(429, String::new())]).await;
        let client = reqwest::Client::new();
        let lookup_base = format!("{base}/lookup/");
        let session_base = format!("{base}/session/");
        let lookup = Box::pin(fetch_public_minecraft_skin(
            &client,
            "Dream",
            &lookup_base,
            &session_base,
            |_| async { panic!("must not fetch a texture after a rate limit") },
        ));
        let mut rng = StdRng::seed_from_u64(119);

        initialize_offline_skin_with_lookup(
            &directory,
            &DEFAULT_GAME_SKINS,
            &mut rng,
            Duration::from_secs(5),
            lookup,
        )
        .await
        .unwrap();
        server.await.unwrap();
        let metadata = read_metadata(&directory).unwrap();
        assert!(metadata.selected_default_skin_id.is_some());
        assert!(metadata.active_offline_default_skin_id.is_some());
        fs::remove_dir_all(directory).unwrap();
    }

    #[tokio::test]
    async fn an_existing_valid_account_skin_skips_lookup_and_duplicate_imports_reuse_it() {
        let directory =
            std::env::temp_dir().join(format!("fable-existing-skin-priority-{}", Uuid::new_v4()));
        fs::create_dir_all(directory.join("assets")).unwrap();
        let rgba = decode_skin_png(&solid_skin(70, 80, 90)).unwrap().rgba;
        let existing_id = save_profile_skin_to_directory(
            &directory,
            &rgba,
            SkinModel::Slim,
            "Existing",
            SkinOrigin::Imported,
        )
        .unwrap();
        let mut metadata = read_metadata(&directory).unwrap();
        set_offline_skin_as_applied(&mut metadata, Some(&existing_id), None).unwrap();
        write_metadata(&directory, &metadata).unwrap();
        let never_lookup = Box::pin(std::future::pending::<
            Result<Option<PublicMinecraftSkin>, String>,
        >());
        let mut rng = StdRng::seed_from_u64(127);
        initialize_offline_skin_with_lookup(
            &directory,
            &DEFAULT_GAME_SKINS,
            &mut rng,
            Duration::ZERO,
            never_lookup,
        )
        .await
        .unwrap();
        assert_eq!(
            read_metadata(&directory)
                .unwrap()
                .selected_skin_id
                .as_deref(),
            Some(existing_id.as_str())
        );

        let duplicate = PublicMinecraftSkin {
            profile_name: "Dream".to_string(),
            rgba,
            model: SkinModel::Slim,
            model_known: true,
        };
        let duplicate_lookup = Box::pin(async { Ok(Some(duplicate)) });
        let mut duplicate_rng = StdRng::seed_from_u64(131);
        initialize_offline_skin_with_lookup(
            &directory,
            &DEFAULT_GAME_SKINS,
            &mut duplicate_rng,
            Duration::from_secs(5),
            duplicate_lookup,
        )
        .await
        .unwrap();
        let metadata = read_metadata(&directory).unwrap();
        assert_eq!(metadata.skins.len(), 1);
        assert_eq!(
            metadata.selected_skin_id.as_deref(),
            Some(existing_id.as_str())
        );
        fs::remove_dir_all(directory).unwrap();
    }

    #[tokio::test]
    async fn concurrent_public_skin_results_for_one_account_are_deduplicated() {
        let directory =
            std::env::temp_dir().join(format!("fable-concurrent-public-skins-{}", Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        let first_rgba = decode_skin_png(&solid_skin(31, 42, 53)).unwrap().rgba;
        let second_rgba = decode_skin_png(&solid_skin(71, 82, 93)).unwrap().rgba;
        let barrier = std::sync::Arc::new(tokio::sync::Barrier::new(2));
        let first_barrier = barrier.clone();
        let first_candidate = PublicMinecraftSkin {
            profile_name: "Dream".to_string(),
            rgba: first_rgba.clone(),
            model: SkinModel::Classic,
            model_known: true,
        };
        let second_candidate = PublicMinecraftSkin {
            profile_name: "Dream".to_string(),
            rgba: second_rgba.clone(),
            model: SkinModel::Classic,
            model_known: true,
        };
        let first_digest = hex::encode(Sha256::digest(encode_skin_png(&first_rgba).unwrap()));
        let second_digest = hex::encode(Sha256::digest(encode_skin_png(&second_rgba).unwrap()));
        let mut first_rng = StdRng::seed_from_u64(139);
        let mut second_rng = StdRng::seed_from_u64(149);
        let first_lookup = Box::pin(async move {
            first_barrier.wait().await;
            Ok(Some(first_candidate))
        });
        let second_lookup = Box::pin(async move {
            barrier.wait().await;
            Ok(Some(second_candidate))
        });

        let (first_result, second_result) = tokio::join!(
            initialize_offline_skin_with_lookup(
                &directory,
                &DEFAULT_GAME_SKINS,
                &mut first_rng,
                Duration::from_secs(5),
                first_lookup,
            ),
            initialize_offline_skin_with_lookup(
                &directory,
                &DEFAULT_GAME_SKINS,
                &mut second_rng,
                Duration::from_secs(5),
                second_lookup,
            ),
        );
        first_result.unwrap();
        second_result.unwrap();

        let metadata = read_metadata(&directory).unwrap();
        assert_eq!(metadata.skins.len(), 1);
        assert_eq!(metadata.selected_skin_id, metadata.active_offline_skin_id);
        assert!(
            metadata.skins[0].sha256 == first_digest || metadata.skins[0].sha256 == second_digest
        );
        fs::remove_dir_all(directory).unwrap();
    }

    #[tokio::test]
    async fn an_unassigned_valid_saved_skin_precedes_public_lookup_and_default_assignment() {
        let directory =
            std::env::temp_dir().join(format!("fable-unassigned-saved-skin-{}", Uuid::new_v4()));
        fs::create_dir_all(directory.join("assets")).unwrap();
        let saved_id = save_profile_skin_to_directory(
            &directory,
            &decode_skin_png(&solid_skin(25, 50, 75)).unwrap().rgba,
            SkinModel::Classic,
            "Saved before account activation",
            SkinOrigin::Imported,
        )
        .unwrap();
        let mut rng = StdRng::seed_from_u64(137);
        let no_lookup = Box::pin(std::future::pending::<
            Result<Option<PublicMinecraftSkin>, String>,
        >());

        initialize_offline_skin_with_lookup(
            &directory,
            &DEFAULT_GAME_SKINS,
            &mut rng,
            Duration::ZERO,
            no_lookup,
        )
        .await
        .unwrap();

        let metadata = read_metadata(&directory).unwrap();
        assert_eq!(metadata.skins.len(), 1);
        assert_eq!(
            metadata.selected_skin_id.as_deref(),
            Some(saved_id.as_str())
        );
        assert_eq!(
            metadata.active_offline_skin_id.as_deref(),
            Some(saved_id.as_str())
        );
        assert!(metadata.selected_default_skin_id.is_none());
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn offline_launch_resolves_the_applied_skin_png_and_model_not_the_preview_selection() {
        let directory =
            std::env::temp_dir().join(format!("fable-offline-active-skin-{}", Uuid::new_v4()));
        let selected = decode_skin_png(&solid_skin(0, 0, 255)).unwrap();
        let applied = decode_skin_png(&solid_skin(0, 255, 0)).unwrap();
        let selected_id = save_profile_skin_to_directory(
            &directory,
            &selected.rgba,
            SkinModel::Classic,
            "Preview only",
            SkinOrigin::Imported,
        )
        .unwrap();
        let applied_id = save_profile_skin_to_directory(
            &directory,
            &applied.rgba,
            SkinModel::Slim,
            "Applied from Browse",
            SkinOrigin::Imported,
        )
        .unwrap();
        let mut metadata = read_metadata(&directory).unwrap();
        metadata.selected_skin_id = Some(selected_id);
        set_active_offline_skin(&mut metadata, Some(&applied_id), None).unwrap();
        write_metadata(&directory, &metadata).unwrap();

        let resolved = super::resolve_local_appearance_textures(&directory, &metadata)
            .unwrap()
            .unwrap();
        let resolved_skin = decode_skin_png(resolved.skin_png.as_deref().unwrap()).unwrap();

        assert_eq!(resolved_skin.rgba, applied.rgba);
        assert_eq!(resolved.skin_model, Some(SkinModel::Slim));
        assert_eq!(
            metadata.active_offline_skin_id.as_deref(),
            Some(applied_id.as_str())
        );
        assert_ne!(metadata.active_offline_skin_id, metadata.selected_skin_id);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn offline_application_and_preview_selection_are_independent() {
        let mut metadata = SkinMetadata {
            selected_default_skin_id: Some("default-alex".to_string()),
            ..SkinMetadata::default()
        };
        set_active_offline_skin(&mut metadata, None, Some("default-steve")).unwrap();
        assert_eq!(
            metadata.selected_default_skin_id.as_deref(),
            Some("default-alex")
        );
        assert_eq!(
            metadata.active_offline_default_skin_id.as_deref(),
            Some("default-steve")
        );

        metadata.selected_default_skin_id = Some("default-zuri".to_string());
        assert_eq!(
            metadata.active_offline_default_skin_id.as_deref(),
            Some("default-steve")
        );
    }

    #[test]
    fn saved_and_default_selection_update_only_preview_references() {
        let active_id = Uuid::new_v4().to_string();
        let selected_id = Uuid::new_v4().to_string();
        let mut metadata = SkinMetadata {
            skins: vec![active_id.clone(), selected_id.clone()]
                .into_iter()
                .map(|id| StoredSkin {
                    id,
                    name: "Skin".to_string(),
                    model: SkinModel::Classic,
                    imported_at: 1,
                    sha256: "a".repeat(64),
                    origin: SkinOrigin::Imported,
                    attribution: None,
                })
                .collect(),
            active_offline_skin_id: Some(active_id.clone()),
            selected_skin_id: None,
            ..SkinMetadata::default()
        };

        set_selected_skin(&mut metadata, Some(&selected_id), None).unwrap();
        assert_eq!(
            metadata.selected_skin_id.as_deref(),
            Some(selected_id.as_str())
        );
        assert_eq!(
            metadata.active_offline_skin_id.as_deref(),
            Some(active_id.as_str())
        );

        set_selected_skin(&mut metadata, None, Some("default-alex")).unwrap();
        assert_eq!(metadata.selected_skin_id, None);
        assert_eq!(
            metadata.selected_default_skin_id.as_deref(),
            Some("default-alex")
        );
        assert_eq!(
            metadata.active_offline_skin_id.as_deref(),
            Some(active_id.as_str())
        );
    }

    #[test]
    fn successful_offline_application_synchronizes_selection_after_validation() {
        let previous_id = Uuid::new_v4().to_string();
        let next_id = Uuid::new_v4().to_string();
        let missing_id = Uuid::new_v4().to_string();
        let make_skin = |id: String| StoredSkin {
            id,
            name: "Skin".to_string(),
            model: SkinModel::Classic,
            imported_at: 1,
            sha256: "a".repeat(64),
            origin: SkinOrigin::Imported,
            attribution: None,
        };
        let mut metadata = SkinMetadata {
            skins: vec![make_skin(previous_id.clone()), make_skin(next_id.clone())],
            selected_skin_id: Some(previous_id.clone()),
            active_offline_skin_id: Some(previous_id.clone()),
            ..SkinMetadata::default()
        };

        set_offline_skin_as_applied(&mut metadata, Some(&next_id), None).unwrap();
        assert_eq!(metadata.selected_skin_id.as_deref(), Some(next_id.as_str()));
        assert_eq!(
            metadata.active_offline_skin_id.as_deref(),
            Some(next_id.as_str())
        );

        assert!(set_offline_skin_as_applied(&mut metadata, Some(&missing_id), None).is_err());
        assert_eq!(metadata.selected_skin_id.as_deref(), Some(next_id.as_str()));
        assert_eq!(
            metadata.active_offline_skin_id.as_deref(),
            Some(next_id.as_str())
        );

        set_offline_skin_as_applied(&mut metadata, None, Some("default-sunny")).unwrap();
        assert_eq!(metadata.selected_skin_id, None);
        assert_eq!(
            metadata.selected_default_skin_id.as_deref(),
            Some("default-sunny")
        );
        assert_eq!(metadata.active_offline_skin_id, None);
        assert_eq!(
            metadata.active_offline_default_skin_id.as_deref(),
            Some("default-sunny")
        );
    }

    #[test]
    fn failed_offline_skin_replacement_preserves_the_previous_active_reference() {
        let previous_id = Uuid::new_v4().to_string();
        let missing_id = Uuid::new_v4().to_string();
        let mut metadata = SkinMetadata {
            skins: vec![StoredSkin {
                id: previous_id.clone(),
                name: "Previously applied".to_string(),
                model: SkinModel::Classic,
                imported_at: 1,
                sha256: "a".repeat(64),
                origin: SkinOrigin::Imported,
                attribution: None,
            }],
            active_offline_skin_id: Some(previous_id.clone()),
            ..SkinMetadata::default()
        };

        assert!(set_active_offline_skin(&mut metadata, Some(&missing_id), None).is_err());
        assert_eq!(
            metadata.active_offline_skin_id.as_deref(),
            Some(previous_id.as_str())
        );
    }

    #[test]
    fn removing_an_active_offline_saved_skin_clears_its_active_reference() {
        let active_id = Uuid::new_v4().to_string();
        let removed_id = Uuid::new_v4().to_string();
        let mut metadata = SkinMetadata {
            active_offline_skin_id: Some(active_id.clone()),
            ..SkinMetadata::default()
        };
        clear_removed_active_skin(&mut metadata, &removed_id);
        assert_eq!(
            metadata.active_offline_skin_id.as_deref(),
            Some(active_id.as_str())
        );
        clear_removed_active_skin(&mut metadata, &active_id);
        assert_eq!(metadata.active_offline_skin_id, None);
    }

    #[test]
    fn legacy_offline_appearance_migrates_once_and_survives_preview_changes() {
        let directory = std::env::temp_dir().join(format!("fable-skin-state-{}", Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        fs::write(
            metadata_path(&directory),
            serde_json::json!({
                "skins": [],
                "selectedSkinId": null,
                "selectedDefaultSkinId": "default-steve"
            })
            .to_string(),
        )
        .unwrap();

        let mut metadata = read_metadata(&directory).unwrap();
        assert_eq!(
            metadata.active_offline_default_skin_id.as_deref(),
            Some("default-steve")
        );
        metadata.selected_default_skin_id = Some("default-alex".to_string());
        write_metadata(&directory, &metadata).unwrap();

        let restored = read_metadata(&directory).unwrap();
        assert_eq!(
            restored.selected_default_skin_id.as_deref(),
            Some("default-alex")
        );
        assert_eq!(
            restored.active_offline_default_skin_id.as_deref(),
            Some("default-steve")
        );
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn legacy_skin_metadata_migrates_with_no_default_selection() {
        let metadata: SkinMetadata =
            serde_json::from_str(r#"{"skins":[],"selectedSkinId":null}"#).unwrap();
        assert_eq!(metadata.selected_default_skin_id, None);
        assert!(validate_metadata(&metadata).is_ok());
    }

    #[test]
    fn existing_skin_metadata_migrates_missing_origin_without_changing_id_or_selection() {
        let id = Uuid::new_v4().to_string();
        let json = serde_json::json!({
            "skins": [{
                "id": id,
                "name": "Blue",
                "model": "classic",
                "importedAt": 123,
                "sha256": "a".repeat(64)
            }],
            "selectedSkinId": id,
            "selectedDefaultSkinId": null
        });
        let metadata: SkinMetadata = serde_json::from_value(json).unwrap();
        assert_eq!(metadata.skins[0].id, id);
        assert_eq!(metadata.skins[0].name, "Blue");
        assert_eq!(metadata.skins[0].origin, SkinOrigin::Imported);
        assert_eq!(metadata.skins[0].imported_at, 123);
        assert_eq!(metadata.selected_skin_id.as_deref(), Some(id.as_str()));
    }

    #[test]
    fn profile_skin_history_keeps_previous_and_new_textures_and_deduplicates() {
        let directory = std::env::temp_dir().join(format!("fable-skin-history-{}", Uuid::new_v4()));
        let blue = decode_skin_png(&solid_skin(0, 0, 255)).unwrap();
        let orange = decode_skin_png(&solid_skin(255, 128, 0)).unwrap();
        let blue_id = save_profile_skin_to_directory(
            &directory,
            &blue.rgba,
            SkinModel::Slim,
            "Blue",
            SkinOrigin::PreviousAccount,
        )
        .unwrap();
        let orange_id = save_profile_skin_to_directory(
            &directory,
            &orange.rgba,
            SkinModel::Classic,
            "Orange",
            SkinOrigin::Imported,
        )
        .unwrap();
        let repeated_blue_id = save_profile_skin_to_directory(
            &directory,
            &blue.rgba,
            SkinModel::Slim,
            "Previous Skin",
            SkinOrigin::PreviousAccount,
        )
        .unwrap();
        let metadata = read_metadata(&directory).unwrap();
        assert_eq!(blue_id, repeated_blue_id);
        assert_ne!(blue_id, orange_id);
        assert_eq!(metadata.skins.len(), 2);
        let saved_blue = metadata
            .skins
            .iter()
            .find(|skin| skin.id == blue_id)
            .unwrap();
        let saved_orange = metadata
            .skins
            .iter()
            .find(|skin| skin.id == orange_id)
            .unwrap();
        assert_eq!(saved_blue.name, "Blue");
        assert_eq!(saved_blue.model, SkinModel::Slim);
        assert_eq!(saved_orange.name, "Orange");
        assert_eq!(
            decode_skin_png(&fs::read(asset_path(&directory, saved_blue).unwrap()).unwrap())
                .unwrap()
                .rgba,
            blue.rgba
        );
        assert_eq!(
            decode_skin_png(&fs::read(asset_path(&directory, saved_orange).unwrap()).unwrap())
                .unwrap()
                .rgba,
            orange.rgba
        );
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn profile_skin_deduplication_uses_model_and_keeps_accounts_isolated() {
        let root = std::env::temp_dir().join(format!("fable-skin-accounts-{}", Uuid::new_v4()));
        let first = root.join("account-one");
        let second = root.join("account-two");
        let texture = decode_skin_png(&solid_skin(12, 34, 56)).unwrap();
        let first_id = save_profile_skin_to_directory(
            &first,
            &texture.rgba,
            SkinModel::Classic,
            "Account One",
            SkinOrigin::MinecraftAccount,
        )
        .unwrap();
        let slim_id = save_profile_skin_to_directory(
            &first,
            &texture.rgba,
            SkinModel::Slim,
            "Slim",
            SkinOrigin::Imported,
        )
        .unwrap();
        let second_id = save_profile_skin_to_directory(
            &second,
            &texture.rgba,
            SkinModel::Classic,
            "Account Two",
            SkinOrigin::MinecraftAccount,
        )
        .unwrap();
        assert_ne!(first_id, slim_id);
        assert_ne!(first_id, second_id);
        assert_eq!(read_metadata(&first).unwrap().skins.len(), 2);
        assert_eq!(read_metadata(&second).unwrap().skins.len(), 1);
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn failed_previous_skin_fetch_or_persistence_prevents_upload() {
        let upload_called = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let upload_flag = upload_called.clone();
        let fetch_failed = save_previous_skin_then_apply(
            Err("texture download failed".to_string()),
            |_, _| Ok(()),
            move || async move {
                upload_flag.store(true, std::sync::atomic::Ordering::SeqCst);
                Ok(())
            },
        )
        .await;
        assert!(fetch_failed.is_err());
        assert!(!upload_called.load(std::sync::atomic::Ordering::SeqCst));

        let upload_flag = upload_called.clone();
        let save_failed = save_previous_skin_then_apply(
            Ok(Some((vec![1, 2, 3], SkinModel::Classic))),
            |_, _| Err("disk full".to_string()),
            move || async move {
                upload_flag.store(true, std::sync::atomic::Ordering::SeqCst);
                Ok(())
            },
        )
        .await;
        assert!(save_failed.unwrap_err().contains("No skin change was made"));
        assert!(!upload_called.load(std::sync::atomic::Ordering::SeqCst));
    }

    #[test]
    fn upload_failure_and_missing_or_mismatched_confirmation_are_errors() {
        assert!(validate_skin_upload_status(reqwest::StatusCode::BAD_REQUEST).is_err());
        assert!(confirmed_uploaded_skin(&[], SkinModel::Classic, None).is_err());
        let mismatched = confirmed_uploaded_skin(
            &[0, 1],
            SkinModel::Classic,
            Some((
                super::MinecraftSkinPreview {
                    texture_data_url: String::new(),
                    thumbnail_data_url: String::new(),
                    model: SkinModel::Slim,
                    saved_skin_id: None,
                    default_skin_id: None,
                },
                vec![0, 1],
            )),
        );
        assert!(mismatched.is_err());
    }

    #[test]
    fn minecraft_skin_textures_are_upgraded_to_https_on_the_official_mojang_host() {
        let texture = "0123456789abcdef0123456789abcdef";
        assert!(valid_minecraft_skin_url(&format!(
            "https://textures.minecraft.net/texture/{texture}"
        )));
        assert!(valid_minecraft_skin_url(&format!(
            "http://textures.minecraft.net/texture/{texture}"
        )));
        assert!(!valid_minecraft_skin_url(&format!(
            "https://example.com/texture/{texture}"
        )));
        assert!(!valid_minecraft_skin_url(
            "https://textures.minecraft.net:444/texture/0123456789abcdef0123456789abcdef"
        ));
    }

    #[test]
    fn thumbnail_is_a_decoded_png_face_crop() {
        let pixels = vec![0; 64 * 64 * 4];
        let thumb = make_head_thumbnail(&pixels).unwrap();
        let decoder = png::Decoder::new(Cursor::new(thumb));
        let reader = decoder.read_info().unwrap();
        assert_eq!(reader.info().width, 8);
        assert_eq!(reader.info().height, 8);
    }
}
