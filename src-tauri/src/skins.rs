use base64::{engine::general_purpose::STANDARD, Engine};
use futures_util::StreamExt;
use png::{BitDepth, ColorType, Decoder, Encoder, Limits, Transformations};
use reqwest::{redirect, Client, Url};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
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
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct SkinMetadata {
    skins: Vec<StoredSkin>,
    selected_skin_id: Option<String>,
    selected_default_skin_id: Option<String>,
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
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkinLibrary {
    skins: Vec<SkinCard>,
    selected_skin_id: Option<String>,
    selected_default_skin_id: Option<String>,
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
    Custom,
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

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CapeFilePreview {
    import_token: String,
    suggested_name: String,
    texture_data_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct StoredCape {
    id: String,
    name: String,
    sha256: String,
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
    capes: Vec<StoredCape>,
    official_capes: Vec<StoredOfficialCape>,
    selected_cape_id: String,
    active_official_cape_id: Option<String>,
    official_profile_id: Option<String>,
    official_synced_at: Option<u64>,
}

impl Default for CapeMetadata {
    fn default() -> Self {
        Self {
            capes: Vec::new(),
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

#[derive(Debug, Clone)]
struct PendingCapeImport {
    bytes: Vec<u8>,
    created_at: std::time::Instant,
}

static PENDING_CAPE_IMPORTS: OnceLock<Mutex<HashMap<String, PendingCapeImport>>> = OnceLock::new();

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

fn parse_minecraft_texture(value: &str) -> Result<(Url, SkinModel, bool), String> {
    let decoded = STANDARD
        .decode(value)
        .map_err(|_| "Minecraft returned an unreadable skin profile.".to_string())?;
    if decoded.len() > 64 * 1024 {
        return Err("Minecraft returned an oversized skin profile.".to_string());
    }
    let payload: serde_json::Value = serde_json::from_slice(&decoded)
        .map_err(|_| "Minecraft returned a malformed skin profile.".to_string())?;
    let skin = payload
        .get("textures")
        .and_then(|textures| textures.get("SKIN"))
        .ok_or_else(|| "This Minecraft profile does not have a skin.".to_string())?;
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
    Ok((url, model, known))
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
    pub cape_png: Option<Vec<u8>>,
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
    let skin_metadata = read_metadata(&skin_directory)?;
    let (skin_png, skin_model) = if let Some(skin_id) = skin_metadata.selected_skin_id.as_deref() {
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
    } else if let Some(skin_id) = skin_metadata.selected_default_skin_id.as_deref() {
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

    let cape_directory = cape_directory(app, account_id)?;
    let cape_metadata = read_cape_metadata(&cape_directory)?;
    let cape_png = match selected_game_cape(&cape_metadata, profile)? {
        GameCapeSelection::NoCape => None,
        GameCapeSelection::Custom(digest) | GameCapeSelection::Official(digest) => {
            let bytes = fs::read(cape_asset_path(&cape_directory, digest)?)
                .map_err(|error| format!("Unable to read the selected in-game cape: {error}"))?;
            if hex::encode(Sha256::digest(&bytes)) != digest {
                return Err("The selected in-game cape failed its integrity check.".to_string());
            }
            Some(normalize_cape_png(&bytes)?)
        }
    };

    if skin_png.is_none() && cape_png.is_none() {
        return Ok(None);
    }
    Ok(Some(LocalAppearanceTextures {
        skin_png,
        skin_model,
        cape_png,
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

#[derive(Debug)]
enum GameCapeSelection<'a> {
    NoCape,
    Custom(&'a str),
    Official(&'a str),
}

fn selected_game_cape<'a>(
    metadata: &'a CapeMetadata,
    profile: &crate::auth::MinecraftLaunchProfile,
) -> Result<GameCapeSelection<'a>, String> {
    if metadata.selected_cape_id == "system:no-cape" {
        return Ok(GameCapeSelection::NoCape);
    }
    if let Some(cape_id) = metadata.selected_cape_id.strip_prefix("custom:") {
        return metadata
            .capes
            .iter()
            .find(|cape| cape.id == cape_id)
            .map(|cape| GameCapeSelection::Custom(cape.sha256.as_str()))
            .ok_or_else(|| {
                "The selected cape is no longer in this profile's library.".to_string()
            });
    }
    if let Some(cape_id) = metadata.selected_cape_id.strip_prefix("official:") {
        if profile.account_type != crate::auth::MinecraftLaunchAccountType::Microsoft {
            return Err(
                "Official Minecraft capes are not applied to offline game profiles.".to_string(),
            );
        }
        let profile_id = profile.minecraft_profile_id.as_deref().ok_or_else(|| {
            "Official capes require a verified Minecraft Java profile.".to_string()
        })?;
        if metadata.official_profile_id.as_deref() != Some(profile_id) {
            return Err(
                "The selected official cape is not verified for this Minecraft profile. Synchronize owned capes and try again."
                    .to_string(),
            );
        }
        return metadata
            .official_capes
            .iter()
            .find(|cape| cape.id == cape_id)
            .map(|cape| GameCapeSelection::Official(cape.sha256.as_str()))
            .ok_or_else(|| {
                "The selected official cape is no longer available for this profile.".to_string()
            });
    }
    Err("Cape library metadata refers to an unsupported cape selection.".to_string())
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

fn normalize_cape_png(bytes: &[u8]) -> Result<Vec<u8>, String> {
    validate_cape_png(bytes)?;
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
    let color_type = reader.output_color_type().0;
    let mut decoded = vec![0; reader.output_buffer_size()];
    let frame = reader
        .next_frame(&mut decoded)
        .map_err(|_| "The cape PNG is corrupted or cannot be decoded.".to_string())?;
    let rgba = rgba_pixels(color_type, &decoded[..frame.buffer_size()], width, height)?;
    let mut output = Vec::new();
    let mut encoder = Encoder::new(&mut output, width, height);
    encoder.set_color(ColorType::Rgba);
    encoder.set_depth(BitDepth::Eight);
    let mut writer = encoder
        .write_header()
        .map_err(|_| "Unable to normalize the selected cape texture.".to_string())?;
    writer
        .write_image_data(&rgba)
        .map_err(|_| "Unable to normalize the selected cape texture.".to_string())?;
    drop(writer);
    Ok(output)
}

fn validate_cape_metadata(metadata: &CapeMetadata) -> Result<(), String> {
    if metadata.capes.len() + metadata.official_capes.len() > MAX_CAPE_COUNT {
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
    let mut assets = std::collections::HashSet::new();
    for cape in &metadata.capes {
        Uuid::parse_str(&cape.id).map_err(|_| {
            "Cape library metadata contains an invalid custom cape identifier.".to_string()
        })?;
        validate_skin_name(&cape.name)?;
        if cape.sha256.len() != 64
            || !cape.sha256.bytes().all(|byte| byte.is_ascii_hexdigit())
            || !ids.insert(format!("custom:{}", cape.id))
            || !assets.insert(cape.sha256.as_str())
        {
            return Err(
                "Cape library metadata is invalid or contains duplicate capes.".to_string(),
            );
        }
    }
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
            .capes
            .iter()
            .any(|cape| metadata.selected_cape_id == format!("custom:{}", cape.id))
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
    let metadata: CapeMetadata = serde_json::from_slice(&bytes)
        .map_err(|_| "The saved cape library is corrupted and could not be loaded.".to_string())?;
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

fn stage_cape_import(bytes: Vec<u8>) -> Result<String, String> {
    let token = Uuid::new_v4().to_string();
    let imports = PENDING_CAPE_IMPORTS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut imports = imports
        .lock()
        .map_err(|_| "Cape import state is unavailable. Try again.".to_string())?;
    imports.retain(|_, pending| pending.created_at.elapsed() < PENDING_IMPORT_TTL);
    if imports.len() >= MAX_PENDING_IMPORTS {
        return Err(
            "Finish or cancel an open cape import before choosing another cape.".to_string(),
        );
    }
    imports.insert(
        token.clone(),
        PendingCapeImport {
            bytes,
            created_at: std::time::Instant::now(),
        },
    );
    Ok(token)
}

fn consume_cape_import(token: &str) -> Result<Vec<u8>, String> {
    let imports = PENDING_CAPE_IMPORTS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut imports = imports
        .lock()
        .map_err(|_| "Cape import state is unavailable. Try again.".to_string())?;
    let pending = imports
        .remove(token)
        .ok_or_else(|| "This cape import expired. Choose the cape file again.".to_string())?;
    if pending.created_at.elapsed() >= PENDING_IMPORT_TTL {
        return Err("This cape import expired. Choose the cape file again.".to_string());
    }
    Ok(pending.bytes)
}

fn discard_pending_cape_import(token: &str) -> Result<(), String> {
    let imports = PENDING_CAPE_IMPORTS.get_or_init(|| Mutex::new(HashMap::new()));
    imports
        .lock()
        .map_err(|_| "Cape import state is unavailable. Try again.".to_string())?
        .remove(token);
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
    if metadata.skins.len() > MAX_SKIN_COUNT {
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
    Ok(())
}

fn is_default_skin_id(skin_id: &str) -> bool {
    DEFAULT_SKIN_IDS.contains(&skin_id)
}

fn should_assign_default_skin(is_offline: bool, metadata: &SkinMetadata) -> bool {
    is_offline && metadata.selected_skin_id.is_none() && metadata.selected_default_skin_id.is_none()
}

fn read_metadata(directory: &Path) -> Result<SkinMetadata, String> {
    let path = metadata_path(directory);
    match fs::metadata(&path) {
        Ok(metadata) if metadata.len() > MAX_METADATA_BYTES => {
            return Err("The saved skin library exceeds the supported size.".to_string());
        }
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(SkinMetadata::default());
        }
        Err(error) => return Err(format!("Unable to inspect the skin library: {error}")),
    }
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(SkinMetadata::default());
        }

        Err(error) => return Err(format!("Unable to read the skin library: {error}")),
    };
    let metadata: SkinMetadata = serde_json::from_slice(&bytes)
        .map_err(|_| "The saved skin library is corrupted and could not be loaded.".to_string())?;
    validate_metadata(&metadata)?;
    Ok(metadata)
}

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
    for skin in metadata.skins.iter().filter(|skin| skin.model == model) {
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
    validate_metadata(metadata)?;
    let path = metadata_path(directory);
    let temporary = directory.join(format!("skins-{}.tmp", Uuid::new_v4()));
    let bytes = serde_json::to_vec_pretty(metadata)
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
        model: skin.model,
        imported_at: skin.imported_at,
        thumbnail_data_url: png_data_url(&bytes),
        origin: skin.origin,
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
    let mut metadata = read_metadata(&directory)?;
    if should_assign_default_skin(is_offline, &metadata) {
        let _library_guard = lock_skin_library()?;
        metadata = read_metadata(&directory)?;
        if should_assign_default_skin(is_offline, &metadata) {
            metadata.selected_default_skin_id = Some("default-steve".to_string());
            write_metadata(&directory, &metadata)?;
        }
    }
    let skins = metadata
        .skins
        .iter()
        .map(|skin| make_skin_card(&directory, skin))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(SkinLibrary {
        skins,
        selected_skin_id: metadata.selected_skin_id,
        selected_default_skin_id: metadata.selected_default_skin_id,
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
pub async fn lookup_minecraft_skin(username: String) -> Result<MinecraftSkinLookup, String> {
    let username = validate_minecraft_username(&username)?;
    let client = minecraft_client()?;
    let profile_response = client
        .get(format!("{MINECRAFT_USERNAME_URL}{username}"))
        .send()
        .await
        .map_err(|_| {
            "Could not reach Minecraft profile lookup. Check your connection and retry.".to_string()
        })?;
    if !profile_response.status().is_success() {
        return Err(status_error(
            profile_response.status(),
            "Minecraft profile lookup",
        ));
    }
    let profile_bytes =
        read_response_limited(profile_response, 64 * 1024, "Minecraft profile lookup").await?;
    let profile = parse_minecraft_profile_lookup(&profile_bytes)?;

    let session_response = client
        .get(format!("{MOJANG_SESSION_URL}{}?unsigned=false", profile.id))
        .send()
        .await
        .map_err(|_| {
            "Could not retrieve the Minecraft skin profile. Check your connection and retry."
                .to_string()
        })?;
    if !session_response.status().is_success() {
        if session_response.status().as_u16() == 404 {
            return Err("The Minecraft profile has no available skin texture.".to_string());
        }
        return Err(status_error(
            session_response.status(),
            "Minecraft skin profile",
        ));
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
    let texture_property = session
        .properties
        .iter()
        .find(|property| property.name == "textures")
        .ok_or_else(|| "The Minecraft profile has no available skin texture.".to_string())?;
    let (texture_url, model, model_known) = parse_minecraft_texture(&texture_property.value)?;
    let texture_response = client.get(texture_url).send().await.map_err(|_| {
        "Could not download the Minecraft skin image. Check your connection and retry.".to_string()
    })?;
    let bytes =
        read_response_limited(texture_response, MAX_SKIN_BYTES, "Minecraft skin image").await?;
    let decoded = decode_skin_png(&bytes)?;
    let import_token = stage_skin_import(bytes)?;
    let suggested_name = format!("{} skin", profile.name);
    Ok(MinecraftSkinLookup {
        username: profile.name,
        model_known,
        import_token,
        suggested_name,
        texture_data_url: skin_data_url(&decoded.rgba)?,
        thumbnail_data_url: png_data_url(&decoded.thumbnail_png),
        model,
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
) -> Result<SkinLibrary, String> {
    validate_account(&app, &account_id)?;
    let name = validate_skin_name(&name)?;
    let library_guard = lock_skin_library()?;
    let bytes = pending_skin_bytes(&import_token)?;
    let decoded = decode_skin_png(&bytes)?;
    let directory = profile_directory(&app, &account_id)?;
    let mut metadata = read_metadata(&directory)?;
    if let Some(existing) = find_matching_skin(&directory, &metadata, &decoded.rgba, model)? {
        metadata.selected_skin_id = Some(existing.id.clone());
        metadata.selected_default_skin_id = None;
        write_metadata(&directory, &metadata)?;
        consume_pending_skin_import(&import_token)?;
        drop(library_guard);
        return list_skins(app, account_id);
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
    metadata.selected_skin_id = Some(skin.id.clone());
    metadata.selected_default_skin_id = None;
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
    list_skins(app, account_id)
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
    if skin_id
        .as_ref()
        .is_some_and(|id| !metadata.skins.iter().any(|skin| &skin.id == id))
    {
        return Err("Choose a skin from this profile's library.".to_string());
    }
    metadata.selected_skin_id = skin_id;
    metadata.selected_default_skin_id = None;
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
    if !is_default_skin_id(&skin_id) {
        return Err("Choose a bundled default skin.".to_string());
    }
    let _library_guard = lock_skin_library()?;
    let directory = profile_directory(&app, &account_id)?;
    let mut metadata = read_metadata(&directory)?;
    metadata.selected_skin_id = None;
    metadata.selected_default_skin_id = Some(skin_id);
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
    let _library_guard = lock_skin_library()?;
    let directory = cape_directory(&app, &account_id)?;
    let mut metadata = read_cape_metadata(&directory)?;
    let mut capes = Vec::with_capacity(metadata.capes.len() + metadata.official_capes.len());
    let mut warnings = Vec::new();
    for cape in &metadata.capes {
        match make_cape_entry(
            &directory,
            format!("custom:{}", cape.id),
            cape.name.clone(),
            CapeSource::Custom,
            &cape.sha256,
        ) {
            Ok(entry) => capes.push(entry),
            Err(error) => warnings.push(error),
        }
    }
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
        write_cape_metadata(&directory, &metadata)?;
        warnings.push(
            "The selected cape image was unavailable. Preview selection was reset to No Cape."
                .to_string(),
        );
    }
    Ok(CapeLibrary {
        capes,
        selected_cape_id: metadata.selected_cape_id,
        active_official_cape_id: metadata
            .active_official_cape_id
            .map(|id| format!("official:{id}")),
        warning: (!warnings.is_empty()).then(|| warnings.join(" ")),
    })
}

#[tauri::command]
pub async fn pick_cape_file(app: tauri::AppHandle) -> Result<Option<CapeFilePreview>, String> {
    let dialog_app = app.clone();
    let selected = tauri::async_runtime::spawn_blocking(move || {
        dialog_app
            .dialog()
            .file()
            .add_filter("Minecraft cape PNG", &["png"])
            .blocking_pick_file()
    })
    .await
    .map_err(|error| format!("Cape file picker failed: {error}"))?;
    let Some(selected) = selected else {
        return Ok(None);
    };
    let path = selected
        .into_path()
        .map_err(|_| "The selected cape file path is unavailable.".to_string())?;
    let metadata = fs::metadata(&path)
        .map_err(|error| format!("Unable to inspect the selected cape file: {error}"))?;
    if metadata.len() > MAX_SKIN_BYTES as u64 {
        return Err("Cape PNG files must be no larger than 2 MB.".to_string());
    }
    let bytes = fs::read(&path)
        .map_err(|error| format!("Unable to read the selected cape file: {error}"))?;
    validate_cape_png(&bytes)?;
    let import_token = stage_cape_import(bytes.clone())?;
    let suggested_name = path
        .file_stem()
        .and_then(|name| name.to_str())
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .unwrap_or("Imported cape")
        .chars()
        .take(MAX_SKIN_NAME_CHARS)
        .collect::<String>();
    Ok(Some(CapeFilePreview {
        import_token,
        suggested_name,
        texture_data_url: png_data_url(&bytes),
    }))
}

#[tauri::command]
pub fn discard_cape_import(import_token: String) -> Result<(), String> {
    discard_pending_cape_import(&import_token)
}

#[tauri::command]
pub fn import_cape(
    app: tauri::AppHandle,
    account_id: String,
    import_token: String,
    name: String,
) -> Result<CapeLibrary, String> {
    validate_account(&app, &account_id)?;
    let name = validate_skin_name(&name)?;
    let library_guard = lock_skin_library()?;
    let bytes = PENDING_CAPE_IMPORTS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .map_err(|_| "Cape import state is unavailable. Try again.".to_string())?
        .get(&import_token)
        .filter(|pending| pending.created_at.elapsed() < PENDING_IMPORT_TTL)
        .map(|pending| pending.bytes.clone())
        .ok_or_else(|| "This cape import expired. Choose the cape file again.".to_string())?;
    validate_cape_png(&bytes)?;
    let digest = hex::encode(Sha256::digest(&bytes));
    let directory = cape_directory(&app, &account_id)?;
    let mut metadata = read_cape_metadata(&directory)?;
    if let Some(existing) = metadata.capes.iter().find(|cape| cape.sha256 == digest) {
        metadata.selected_cape_id = format!("custom:{}", existing.id);
        write_cape_metadata(&directory, &metadata)?;
        consume_cape_import(&import_token)?;
        drop(library_guard);
        return list_capes(app, account_id);
    }
    if metadata.capes.len() + metadata.official_capes.len() >= MAX_CAPE_COUNT {
        return Err(format!("A profile can store up to {MAX_CAPE_COUNT} capes."));
    }

    let asset = cape_asset_path(&directory, &digest)?;
    let asset_created = !asset.exists();
    if asset_created {
        fs::write(&asset, &bytes)
            .map_err(|error| format!("Unable to store the imported cape: {error}"))?;
    }
    let cape = StoredCape {
        id: Uuid::new_v4().to_string(),
        name,
        sha256: digest,
    };
    metadata.selected_cape_id = format!("custom:{}", cape.id);
    metadata.capes.insert(0, cape);
    if let Err(error) = write_cape_metadata(&directory, &metadata) {
        if asset_created {
            let _ = fs::remove_file(asset);
        }
        return Err(error);
    }
    consume_cape_import(&import_token)?;
    drop(library_guard);
    list_capes(app, account_id)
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
    let account = crate::auth::read_account_state(&app)?
        .accounts
        .into_iter()
        .find(|account| account.id() == account_id)
        .ok_or_else(|| "Select a valid launcher profile before managing capes.".to_string())?;
    let is_microsoft = matches!(account, crate::auth::Account::Microsoft { .. });
    let directory = cape_directory(&app, &account_id)?;
    let mut metadata = read_cape_metadata(&directory)?;
    if cape_id != "system:no-cape"
        && !metadata
            .capes
            .iter()
            .any(|cape| cape_id == format!("custom:{}", cape.id))
        && !metadata
            .official_capes
            .iter()
            .any(|cape| cape_id == format!("official:{}", cape.id))
    {
        return Err("Choose a cape from this profile's library.".to_string());
    }
    if let Some(official_id) = cape_id.strip_prefix("official:") {
        if !is_microsoft {
            return Err("Official Minecraft capes require a Microsoft profile.".to_string());
        }
        set_official_cape(&app, &account_id, Some(official_id)).await?;
        return list_capes(app, account_id);
    }
    if cape_id == "system:no-cape" && is_microsoft {
        set_official_cape(&app, &account_id, None).await?;
        return list_capes(app, account_id);
    }

    let _library_guard = lock_skin_library()?;
    metadata = read_cape_metadata(&directory)?;
    metadata.selected_cape_id = cape_id;
    write_cape_metadata(&directory, &metadata)?;
    drop(_library_guard);
    list_capes(app, account_id)
}

#[tauri::command]
pub fn rename_cape(
    app: tauri::AppHandle,
    account_id: String,
    cape_id: String,
    name: String,
) -> Result<CapeLibrary, String> {
    validate_account(&app, &account_id)?;
    let name = validate_skin_name(&name)?;
    let _library_guard = lock_skin_library()?;
    let directory = cape_directory(&app, &account_id)?;
    let mut metadata = read_cape_metadata(&directory)?;
    let id = cape_id
        .strip_prefix("custom:")
        .ok_or_else(|| "Only imported capes can be renamed.".to_string())?;
    let cape = metadata
        .capes
        .iter_mut()
        .find(|cape| cape.id == id)
        .ok_or_else(|| "The imported cape is no longer in this profile's library.".to_string())?;
    cape.name = name;
    write_cape_metadata(&directory, &metadata)?;
    drop(_library_guard);
    list_capes(app, account_id)
}

#[tauri::command]
pub fn remove_cape(
    app: tauri::AppHandle,
    account_id: String,
    cape_id: String,
) -> Result<CapeLibrary, String> {
    validate_account(&app, &account_id)?;
    let _library_guard = lock_skin_library()?;
    let directory = cape_directory(&app, &account_id)?;
    let mut metadata = read_cape_metadata(&directory)?;
    let id = cape_id
        .strip_prefix("custom:")
        .ok_or_else(|| "Only imported capes can be removed.".to_string())?;
    let index = metadata
        .capes
        .iter()
        .position(|cape| cape.id == id)
        .ok_or_else(|| "The imported cape is no longer in this profile's library.".to_string())?;
    let removed = metadata.capes.remove(index);
    if metadata.selected_cape_id == cape_id {
        metadata.selected_cape_id = "system:no-cape".to_string();
    }
    write_cape_metadata(&directory, &metadata)?;
    if !metadata
        .capes
        .iter()
        .any(|cape| cape.sha256 == removed.sha256)
        && !metadata
            .official_capes
            .iter()
            .any(|cape| cape.sha256 == removed.sha256)
    {
        let asset = cape_asset_path(&directory, &removed.sha256)?;
        if let Err(error) = fs::remove_file(asset) {
            if error.kind() != std::io::ErrorKind::NotFound {
                return Err(format!(
                    "The cape was removed, but its managed image could not be cleaned up: {error}"
                ));
            }
        }
    }
    drop(_library_guard);
    list_capes(app, account_id)
}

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
    let previous_selection = metadata.selected_cape_id.clone();
    metadata.official_capes = official_capes;
    metadata.active_official_cape_id = active_official_cape_id;
    metadata.official_synced_at = Some(synced_at);
    metadata.selected_cape_id = if previous_selection == "system:no-cape"
        || metadata
            .capes
            .iter()
            .any(|cape| previous_selection == format!("custom:{}", cape.id))
        || metadata
            .official_capes
            .iter()
            .any(|cape| previous_selection == format!("official:{}", cape.id))
    {
        previous_selection
    } else {
        "system:no-cape".to_string()
    };
    Ok(())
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
    };
    Ok(Some((preview, decoded.rgba)))
}

fn valid_minecraft_skin_url(value: &str) -> bool {
    official_minecraft_texture_url(value).is_some()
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
    preview.saved_skin_id = Some(persist_profile_skin(
        &app,
        &account_id,
        &rgba,
        preview.model,
        "Current Skin",
        SkinOrigin::MinecraftAccount,
    )?);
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
    model: SkinModel,
) -> Result<MinecraftSkinPreview, String> {
    validate_account(&app, &account_id)?;
    let expected_profile_id = expected_minecraft_profile_id(&app, &account_id)?;
    minecraft_skin_variant(model)?;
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
    let upload_png = encode_skin_png(&decoded.rgba)?;

    let token = crate::auth::minecraft_access_token(&app, &account_id).await?;
    let client = minecraft_client()?;
    let previous_skin = active_minecraft_skin_preview(&client, &token, &expected_profile_id)
        .await
        .map(|previous| previous.map(|(preview, rgba)| (rgba, preview.model)));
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
            validate_skin_upload_status(response.status())?;
            let refreshed =
                active_minecraft_skin_preview(&client, &token, &expected_profile_id).await?;
            confirmed_uploaded_skin(&decoded.rgba, model, refreshed)
        },
    )
    .await?;
    preview.saved_skin_id = Some(skin_id);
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
        active_official_cape_id, apply_official_cape_sync, asset_path, build_cape_change_request,
        build_skin_upload_request, canonical_minecraft_cape_id, confirmed_uploaded_skin,
        convert_legacy_skin, decode_skin_png, find_default_elytra_texture, find_duplicate_skin,
        infer_skin_model, is_default_skin_id, make_head_thumbnail, minecraft_skin_variant,
        normalize_cape_png, official_minecraft_texture_url, parse_minecraft_profile_lookup,
        parse_minecraft_texture, profile_directory_name, read_metadata,
        save_previous_skin_then_apply, save_profile_skin_to_directory, selected_game_cape,
        should_assign_default_skin, valid_cape_texture_url, valid_minecraft_skin_url,
        validate_cape_metadata, validate_cape_png, validate_metadata, validate_minecraft_username,
        validate_skin_name, validate_skin_upload_status, write_metadata, CapeMetadata,
        GameCapeSelection, MinecraftProfileCapeResponse, MinecraftProfileResponse, SkinMetadata,
        SkinModel, SkinOrigin, StoredCape, StoredOfficialCape, StoredSkin,
    };
    use base64::{engine::general_purpose::STANDARD, Engine};
    use png::{BitDepth, ColorType, Encoder};
    use std::fs;
    use std::io::{Cursor, Read};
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
        assert!(normalize_cape_png(&png(64, 32)).is_ok());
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
        assert!(defaults.capes.is_empty());
        assert!(defaults.official_capes.is_empty());
        assert!(validate_cape_metadata(&defaults).is_ok());

        let invalid = CapeMetadata {
            selected_cape_id: "system:import".to_string(),
            ..defaults
        };
        assert!(validate_cape_metadata(&invalid).is_err());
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
    fn microsoft_launch_identity_applies_only_its_verified_official_cape() {
        let profile_id = "0123456789abcdef0123456789abcdef";
        let account = crate::auth::Account::Microsoft {
            id: "microsoft-account-id".to_string(),
            display_name: "Player".to_string(),
            minecraft_profile: Some(crate::auth::MinecraftProfileSummary {
                id: profile_id.to_string(),
                name: "Player_1".to_string(),
                avatar_url: None,
            }),
            requires_reauthentication: false,
            microsoft_expires_at: 0,
            minecraft_expires_at: 0,
        };
        let launch_profile = crate::auth::launch_profile_for_account(
            &account,
            Some("real-session-token".to_string()),
        )
        .unwrap();
        let metadata = CapeMetadata {
            official_capes: vec![StoredOfficialCape {
                id: "00000000-0000-0000-0000-000000000003".to_string(),
                name: "Migrator".to_string(),
                sha256: "a".repeat(64),
            }],
            selected_cape_id: "official:00000000-0000-0000-0000-000000000003".to_string(),
            official_profile_id: Some(profile_id.to_string()),
            ..CapeMetadata::default()
        };

        assert_eq!(
            launch_profile.account_type,
            crate::auth::MinecraftLaunchAccountType::Microsoft
        );
        assert_eq!(
            launch_profile.minecraft_profile_id.as_deref(),
            Some(profile_id)
        );
        assert_eq!(launch_profile.uuid, "01234567-89ab-cdef-0123-456789abcdef");
        assert!(matches!(
            selected_game_cape(&metadata, &launch_profile).unwrap(),
            GameCapeSelection::Official(digest) if digest == "a".repeat(64)
        ));
        let mut stale_metadata = metadata;
        stale_metadata.official_profile_id = Some("fedcba9876543210fedcba9876543210".to_string());
        assert!(selected_game_cape(&stale_metadata, &launch_profile)
            .unwrap_err()
            .contains("not verified for this Minecraft profile"));
    }

    #[test]
    fn microsoft_profile_without_cape_uses_the_no_cape_texture() {
        let account = crate::auth::Account::Microsoft {
            id: "microsoft-account-id".to_string(),
            display_name: "Player".to_string(),
            minecraft_profile: Some(crate::auth::MinecraftProfileSummary {
                id: "0123456789abcdef0123456789abcdef".to_string(),
                name: "Player_1".to_string(),
                avatar_url: None,
            }),
            requires_reauthentication: false,
            microsoft_expires_at: 0,
            minecraft_expires_at: 0,
        };
        let profile = crate::auth::launch_profile_for_account(
            &account,
            Some("real-session-token".to_string()),
        )
        .unwrap();

        assert!(matches!(
            selected_game_cape(&CapeMetadata::default(), &profile).unwrap(),
            GameCapeSelection::NoCape
        ));
    }

    #[test]
    fn offline_profile_without_cape_uses_the_no_cape_texture() {
        let account =
            crate::auth::Account::from(crate::offline::create_profile("OfflineUser").unwrap());
        let profile = crate::auth::launch_profile_for_account(&account, None).unwrap();
        assert!(matches!(
            selected_game_cape(&CapeMetadata::default(), &profile).unwrap(),
            GameCapeSelection::NoCape
        ));
    }

    #[test]
    fn offline_profile_can_apply_imported_cape_but_not_official_capes() {
        let account =
            crate::auth::Account::from(crate::offline::create_profile("OfflineUser").unwrap());
        let profile = crate::auth::launch_profile_for_account(&account, None).unwrap();
        let imported_id = Uuid::new_v4().to_string();
        let imported = CapeMetadata {
            capes: vec![StoredCape {
                id: imported_id.clone(),
                name: "Imported".to_string(),
                sha256: "b".repeat(64),
            }],
            selected_cape_id: format!("custom:{imported_id}"),
            ..CapeMetadata::default()
        };
        assert!(matches!(
            selected_game_cape(&imported, &profile).unwrap(),
            GameCapeSelection::Custom(digest) if digest == "b".repeat(64)
        ));

        let official = CapeMetadata {
            official_capes: vec![StoredOfficialCape {
                id: "00000000-0000-0000-0000-000000000004".to_string(),
                name: "Official".to_string(),
                sha256: "c".repeat(64),
            }],
            selected_cape_id: "official:00000000-0000-0000-0000-000000000004".to_string(),
            official_profile_id: Some("0123456789abcdef0123456789abcdef".to_string()),
            ..CapeMetadata::default()
        };
        assert!(selected_game_cape(&official, &profile)
            .unwrap_err()
            .contains("not applied to offline"));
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
        };
        let valid = SkinMetadata {
            skins: vec![skin.clone()],
            selected_skin_id: Some(skin.id.clone()),
            selected_default_skin_id: None,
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
        let (url, model, known) = parse_minecraft_texture(&payload).unwrap();
        assert_eq!(url.scheme(), "https");
        assert_eq!(url.host_str(), Some("textures.minecraft.net"));
        assert_eq!(model, SkinModel::Slim);
        assert!(known);

        let fallback = STANDARD.encode(
            br#"{"textures":{"SKIN":{"url":"https://textures.minecraft.net/texture/0123456789abcdef0123456789abcdef"}}}"#,
        );
        let (_, model, known) = parse_minecraft_texture(&fallback).unwrap();
        assert_eq!(model, SkinModel::Classic);
        assert!(!known);

        let missing_skin = STANDARD.encode(br#"{"textures":{}}"#);
        assert!(parse_minecraft_texture(&missing_skin)
            .unwrap_err()
            .contains("does not have a skin"));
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
        };
        let metadata = SkinMetadata {
            skins: vec![skin.clone()],
            selected_skin_id: Some(skin.id.clone()),
            selected_default_skin_id: None,
        };
        write_metadata(&directory, &metadata).unwrap();
        assert_eq!(read_metadata(&directory).unwrap().skins, vec![skin]);

        fs::write(directory.join("skins.json"), b"{broken").unwrap();
        assert!(read_metadata(&directory).is_err());
        fs::remove_dir_all(directory).unwrap();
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
        };
        let metadata = SkinMetadata {
            skins: vec![skin.clone()],
            selected_skin_id: None,
            selected_default_skin_id: None,
        };
        assert_eq!(
            find_duplicate_skin(&metadata, &skin.sha256, skin.model),
            Some(&skin)
        );
        assert!(find_duplicate_skin(&metadata, &"d".repeat(64), skin.model).is_none());
        assert!(find_duplicate_skin(&metadata, &skin.sha256, SkinModel::Slim).is_none());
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
        };
        let conflicting = SkinMetadata {
            skins: vec![skin.clone()],
            selected_skin_id: Some(skin.id),
            selected_default_skin_id: Some("default-steve".to_string()),
        };
        assert!(validate_metadata(&conflicting).is_err());
    }

    #[test]
    fn automatic_default_selection_only_fills_an_empty_offline_profile() {
        let empty = SkinMetadata::default();
        assert!(should_assign_default_skin(true, &empty));
        assert!(!should_assign_default_skin(false, &empty));

        let custom_skin = StoredSkin {
            id: Uuid::new_v4().to_string(),
            name: "Custom".to_string(),
            model: SkinModel::Classic,
            imported_at: 1,
            sha256: "f".repeat(64),
            origin: SkinOrigin::Imported,
        };
        let custom = SkinMetadata {
            skins: vec![custom_skin.clone()],
            selected_skin_id: Some(custom_skin.id),
            ..SkinMetadata::default()
        };
        assert!(!should_assign_default_skin(true, &custom));

        let bundled = SkinMetadata {
            selected_default_skin_id: Some("default-alex".to_string()),
            ..SkinMetadata::default()
        };
        assert!(!should_assign_default_skin(true, &bundled));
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
