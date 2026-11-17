// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use base64::Engine;
use md5::{Digest, Md5};
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;
use uuid::Uuid;

const BLOCKED_USERNAME_TERMS_JSON: &str =
    include_str!("../../src/features/accounts/offline-username-blocklist.json");
const USERNAME_FORMAT_ERROR: &str =
    "Username must be 3–16 characters and contain only letters, numbers, and underscores.";
const USERNAME_MODERATION_ERROR: &str = "This username is not allowed. Please choose another one.";
const OFFENSIVE_SUFFIXES: &[&str] = &[
    "ed", "er", "ers", "face", "head", "hole", "ing", "s", "wipe",
];
static BLOCKED_USERNAME_TERMS: OnceLock<Vec<String>> = OnceLock::new();

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum AccountType {
    Offline,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OfflineProfile {
    pub id: String,
    pub username: String,
    pub uuid: String,
    pub account_type: AccountType,
}

pub fn validate_username(username: &str) -> Result<(), String> {
    if !(3..=16).contains(&username.len())
        || !username
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
    {
        return Err(USERNAME_FORMAT_ERROR.to_string());
    }
    Ok(())
}

fn normalized_username(username: &str) -> String {
    username
        .bytes()
        .map(|byte| match byte.to_ascii_lowercase() {
            b'0' => 'o',
            b'1' => 'i',
            b'3' => 'e',
            b'4' => 'a',
            b'5' => 's',
            b'7' => 't',
            byte => byte as char,
        })
        .collect()
}

fn contains_blocked_term(normalized: &str, term: &str) -> bool {
    for (start, _) in normalized.char_indices() {
        if start > 0 && normalized.as_bytes()[start - 1] != b'_' {
            continue;
        }
        let mut cursor = start;
        let mut matched = true;
        for character in term.chars() {
            while normalized.as_bytes().get(cursor) == Some(&b'_') {
                cursor += 1;
            }
            if normalized.as_bytes().get(cursor).copied() != Some(character as u8) {
                matched = false;
                break;
            }
            cursor += 1;
        }
        if !matched {
            continue;
        }
        if cursor == normalized.len() || normalized.as_bytes().get(cursor) == Some(&b'_') {
            return true;
        }
        let remaining = normalized[cursor..].split('_').next().unwrap_or_default();
        if OFFENSIVE_SUFFIXES.contains(&remaining) {
            return true;
        }
    }
    false
}

pub fn is_blocked_username(username: &str) -> bool {
    let normalized = normalized_username(username);
    let terms = BLOCKED_USERNAME_TERMS.get_or_init(|| {
        serde_json::from_str(BLOCKED_USERNAME_TERMS_JSON)
            .expect("the bundled offline username blocklist must be valid JSON")
    });
    terms
        .iter()
        .any(|term| contains_blocked_term(&normalized, term))
}

pub fn validate_new_username(username: &str) -> Result<(), String> {
    validate_username(username)?;
    if is_blocked_username(username) {
        return Err(USERNAME_MODERATION_ERROR.to_string());
    }
    Ok(())
}

pub fn offline_uuid(username: &str) -> String {
    let mut digest = Md5::digest(format!("OfflinePlayer:{username}").as_bytes()).to_vec();
    digest[6] = (digest[6] & 0x0f) | 0x30;
    digest[8] = (digest[8] & 0x3f) | 0x80;
    let bytes: [u8; 16] = digest.try_into().expect("MD5 always produces 16 bytes");
    Uuid::from_bytes(bytes).to_string()
}

pub fn create_profile(username: &str) -> Result<OfflineProfile, String> {
    validate_new_username(username)?;
    let uuid = offline_uuid(username);
    Ok(OfflineProfile {
        id: uuid.clone(),
        username: username.to_string(),
        uuid,
        account_type: AccountType::Offline,
    })
}

pub(crate) fn validate_profile_identity(profile: &OfflineProfile) -> Result<(), String> {
    validate_username(&profile.username)?;
    if profile.id != profile.uuid || profile.uuid != offline_uuid(&profile.username) {
        return Err("The active offline profile is invalid. Create or select a valid profile before launching.".to_string());
    }
    Ok(())
}

#[derive(Deserialize)]
struct MojangProfile {
    id: String,
}

#[derive(Deserialize)]
struct MojangSessionProfile {
    properties: Vec<MojangProfileProperty>,
}

#[derive(Deserialize)]
struct MojangProfileProperty {
    name: String,
    value: String,
}

#[derive(Deserialize)]
struct MojangTextures {
    textures: MojangTextureMap,
}

#[derive(Deserialize)]
struct MojangTextureMap {
    #[serde(rename = "SKIN", default)]
    skin: Option<MojangSkin>,
}

#[derive(Deserialize)]
struct MojangSkin {
    url: String,
}

fn skin_url_from_session_profile(profile: MojangSessionProfile) -> Option<String> {
    let value = profile
        .properties
        .into_iter()
        .find(|property| property.name == "textures")?
        .value;
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(value)
        .ok()?;
    let textures: MojangTextures = serde_json::from_slice(&decoded).ok()?;
    let url = textures.textures.skin?.url;
    let mut parsed = reqwest::Url::parse(&url).ok()?;
    if !matches!(parsed.scheme(), "http" | "https")
        || parsed.host_str() != Some("textures.minecraft.net")
        || parsed.port().is_some()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return None;
    }
    parsed.set_scheme("https").ok()?;
    Some(parsed.to_string())
}

#[tauri::command]
pub async fn get_offline_skin_source(username: String) -> Result<Option<String>, String> {
    let username = username.trim();
    validate_username(username)?;
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .user_agent("FableLauncher/1.0")
        .build()
        .map_err(|error| format!("Unable to create Minecraft profile client: {error}"))?;
    let profile_response = client
        .get(format!(
            "https://api.mojang.com/users/profiles/minecraft/{username}"
        ))
        .send()
        .await
        .map_err(|error| format!("Unable to look up Minecraft username: {error}"))?;
    if profile_response.status() == reqwest::StatusCode::NOT_FOUND
        || profile_response.status() == reqwest::StatusCode::NO_CONTENT
    {
        return Ok(None);
    }
    let profile = profile_response
        .error_for_status()
        .map_err(|error| format!("Mojang username lookup failed: {error}"))?
        .json::<MojangProfile>()
        .await
        .map_err(|error| format!("Mojang username response was invalid: {error}"))?;
    if profile.id.len() != 32 || !profile.id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("Mojang returned an invalid Minecraft profile identifier.".to_string());
    }
    let response = client
        .get(format!(
            "https://sessionserver.mojang.com/session/minecraft/profile/{}",
            profile.id
        ))
        .send()
        .await
        .map_err(|error| format!("Unable to retrieve Minecraft skin profile: {error}"))?;
    if response.status() == reqwest::StatusCode::NOT_FOUND
        || response.status() == reqwest::StatusCode::NO_CONTENT
    {
        return Ok(None);
    }
    let session_profile = response
        .error_for_status()
        .map_err(|error| format!("Minecraft skin profile lookup failed: {error}"))?
        .json::<MojangSessionProfile>()
        .await
        .map_err(|error| format!("Minecraft skin profile response was invalid: {error}"))?;
    Ok(skin_url_from_session_profile(session_profile))
}

#[tauri::command]
pub fn get_offline_profile(app: tauri::AppHandle) -> Result<Option<OfflineProfile>, String> {
    let state = crate::auth::read_account_state(&app)?;
    let profile = state
        .active_account_id
        .as_deref()
        .and_then(|active_id| {
            state
                .accounts
                .iter()
                .find(|account| account.id() == active_id)
        })
        .and_then(crate::auth::Account::offline_profile);
    if let Some(profile) = &profile {
        validate_profile_identity(profile)?;
    }
    Ok(profile)
}

#[tauri::command]
pub async fn save_offline_profile(
    app: tauri::AppHandle,
    username: String,
) -> Result<OfflineProfile, String> {
    let profile = create_profile(&username)?;
    let selected = {
        let _state_guard = crate::auth::account_state_lock().lock().await;
        let mut state = crate::auth::read_account_state(&app)?;
        let selected = state.add_offline(profile);
        crate::auth::write_account_state(&app, &state)?;
        selected
    };
    if let Err(error) =
        crate::skins::initialize_offline_profile_skin(&app, &selected.id, &selected.username).await
    {
        eprintln!("Unable to initialize the offline profile skin: {error}");
    }
    Ok(selected)
}

#[tauri::command]
pub async fn update_offline_profile(
    app: tauri::AppHandle,
    account_id: String,
    username: String,
) -> Result<OfflineProfile, String> {
    let profile = create_profile(&username)?;
    let _state_guard = crate::auth::account_state_lock().lock().await;
    let mut state = crate::auth::read_account_state(&app)?;
    let index = state
        .accounts
        .iter()
        .position(|account| account.id() == account_id && account.offline_profile().is_some())
        .ok_or_else(|| "Offline account was not found.".to_string())?;
    let existing_profile = state.accounts[index]
        .offline_profile()
        .ok_or_else(|| "Offline account was not found.".to_string())?;
    if is_blocked_username(&existing_profile.username) {
        let selected = state.add_offline(profile);
        crate::auth::write_account_state(&app, &state)?;
        drop(_state_guard);
        if let Err(error) = crate::skins::ensure_offline_skin_assignment(&app, &selected.id) {
            eprintln!("Unable to initialize the replacement offline profile skin: {error}");
        }
        return Ok(selected);
    }
    if state
        .accounts
        .iter()
        .enumerate()
        .any(|(other_index, account)| {
            other_index != index
                && account
                    .offline_profile()
                    .is_some_and(|other| other.username.eq_ignore_ascii_case(&profile.username))
        })
    {
        return Err("An offline account with that username already exists.".to_string());
    }
    let was_active = state.active_account_id.as_deref() == Some(account_id.as_str());
    state.accounts[index] = profile.clone().into();
    if was_active {
        state.active_account_id = Some(profile.id.clone());
    }
    crate::auth::write_account_state(&app, &state)?;
    drop(_state_guard);
    if let Err(error) = crate::skins::ensure_offline_skin_assignment(&app, &profile.id) {
        eprintln!("Unable to initialize the updated offline profile skin: {error}");
    }
    Ok(profile)
}

#[cfg(test)]
mod tests {
    use super::{
        create_profile, is_blocked_username, offline_uuid, skin_url_from_session_profile,
        validate_new_username, validate_username,
    };
    use base64::Engine;
    use serde_json::json;

    #[test]
    fn validates_minecraft_usernames() {
        assert!(validate_username("Rehan_21").is_ok());
        assert!(validate_new_username("Ab1").is_ok());
        assert!(validate_new_username("Abcdefghijklmnop").is_ok());
        for username in [
            "ab",
            "abcdefghijklmnopq",
            "bad name",
            "name-",
            "name!",
            "name\n",
            "plаyer",
        ] {
            assert!(validate_username(username).is_err());
        }
        assert_eq!(
            validate_username("bad name").unwrap_err(),
            "Username must be 3–16 characters and contain only letters, numbers, and underscores."
        );
        assert!(create_profile("Player Name").is_err());
    }

    #[test]
    fn moderation_blocks_profanity_case_separators_and_simple_substitutions() {
        for username in [
            "Fuck",
            "sHiT",
            "f_u_c_k",
            "f_u_c_k_you",
            "fuck_you",
            "sh1t",
            "b1tch",
        ] {
            assert!(validate_new_username(username).is_err(), "{username}");
            assert_eq!(
                validate_new_username(username).unwrap_err(),
                "This username is not allowed. Please choose another one."
            );
            assert!(create_profile(username).is_err());
        }
    }

    #[test]
    fn moderation_avoids_harmless_substrings_and_does_not_change_username_identity() {
        for username in ["Classic", "Assistant", "Scunthorpe"] {
            assert!(validate_new_username(username).is_ok(), "{username}");
        }
        let profile = create_profile("Player_1").unwrap();
        assert_eq!(profile.username, "Player_1");
        assert_eq!(profile.uuid, offline_uuid("Player_1"));
    }

    #[test]
    fn legacy_blocked_profiles_remain_valid_and_replacements_preserve_the_old_account() {
        let legacy_username = "FuckHead";
        let legacy_uuid = offline_uuid(legacy_username);
        let legacy_profile = super::OfflineProfile {
            id: legacy_uuid.clone(),
            username: legacy_username.to_string(),
            uuid: legacy_uuid.clone(),
            account_type: super::AccountType::Offline,
        };
        assert!(is_blocked_username(legacy_username));
        assert!(super::validate_profile_identity(&legacy_profile).is_ok());

        let mut state = crate::auth::AccountState {
            accounts: vec![crate::auth::Account::from(legacy_profile.clone())],
            active_account_id: Some(legacy_uuid.clone()),
        };
        let replacement = create_profile("CompliantPlayer").unwrap();
        state.add_offline(replacement.clone());

        assert_eq!(state.accounts.len(), 2);
        assert_eq!(state.accounts[0].offline_profile().unwrap(), legacy_profile);
        assert_eq!(state.accounts[1].id(), replacement.id);
        assert_eq!(
            state.active_account_id.as_deref(),
            Some(replacement.id.as_str())
        );
    }

    #[test]
    fn offline_uuid_matches_standard_name_based_uuid() {
        assert_eq!(
            offline_uuid("Steve"),
            "5627dd98-e6be-3c21-b8a8-e92344183641"
        );
        assert_eq!(offline_uuid("Steve"), offline_uuid("Steve"));
        assert_ne!(offline_uuid("Steve"), offline_uuid("Alex"));
    }

    #[test]
    fn creates_an_offline_account_model() {
        let profile = create_profile("Rehan").unwrap();
        assert_eq!(profile.id, profile.uuid);
        assert_eq!(profile.account_type, super::AccountType::Offline);
        assert!(super::validate_profile_identity(&profile).is_ok());
    }

    #[test]
    fn rejects_corrupted_offline_account_identity() {
        let mut profile = create_profile("Rehan").unwrap();
        profile.uuid = "not-a-valid-uuid".to_string();
        assert!(super::validate_profile_identity(&profile).is_err());
    }

    #[test]
    fn skin_lookup_upgrades_official_http_urls_to_https() {
        let encoded = base64::engine::general_purpose::STANDARD.encode(
            serde_json::to_vec(&json!({
                "textures": {
                    "SKIN": {
                        "url": "http://textures.minecraft.net/texture/abc123"
                    }
                }
            }))
            .unwrap(),
        );
        let profile = serde_json::from_value(json!({
            "properties": [{"name": "textures", "value": encoded}]
        }))
        .unwrap();
        assert_eq!(
            skin_url_from_session_profile(profile).as_deref(),
            Some("https://textures.minecraft.net/texture/abc123")
        );
    }

    #[test]
    fn skin_lookup_rejects_missing_or_untrusted_texture_urls() {
        for url in [
            "https://example.com/texture/abc123",
            "https://user@textures.minecraft.net/texture/abc123",
        ] {
            let encoded = base64::engine::general_purpose::STANDARD.encode(
                serde_json::to_vec(&json!({
                    "textures": {"SKIN": {"url": url}}
                }))
                .unwrap(),
            );
            let profile = serde_json::from_value(json!({
                "properties": [{"name": "textures", "value": encoded}]
            }))
            .unwrap();
            assert_eq!(skin_url_from_session_profile(profile), None);
        }

        let profile = serde_json::from_value(json!({"properties": []})).unwrap();
        assert_eq!(skin_url_from_session_profile(profile), None);
    }
}
