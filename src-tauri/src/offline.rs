// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use base64::Engine;
use md5::{Digest, Md5};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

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
    crate::moderation::validate_format(username).map_err(str::to_string)
}

pub fn is_blocked_username(username: &str) -> bool {
    crate::moderation::validate_moderation(username).is_err()
}

pub fn validate_new_username(username: &str) -> Result<(), String> {
    validate_username(username)?;
    crate::moderation::validate_moderation(username).map_err(str::to_string)
}

fn username_conflict_code(
    state: &crate::auth::AccountState,
    username: &str,
    account_id: Option<&str>,
) -> Option<&'static str> {
    if let Some(account_id) = account_id {
        return state
            .accounts
            .iter()
            .any(|account| {
                account.id() != account_id
                    && account
                        .offline_profile()
                        .is_some_and(|offline| offline.username.eq_ignore_ascii_case(username))
            })
            .then_some(crate::moderation::DUPLICATE_USERNAME);
    }
    let already_saved = state.accounts.iter().any(|account| {
        account
            .offline_profile()
            .is_some_and(|offline| offline.username.eq_ignore_ascii_case(username))
    });
    if !already_saved && state.accounts.len() >= crate::auth::MAX_SAVED_ACCOUNTS {
        return Some(crate::moderation::PROFILE_LIMIT_REACHED);
    }
    None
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

fn add_synthetic_test_profile(
    state: &mut crate::auth::AccountState,
) -> Result<OfflineProfile, String> {
    let profile = create_profile("TestPlayer")?;
    let selected = state.add_offline(profile);
    validate_profile_identity(&selected)?;
    Ok(selected)
}

pub(crate) fn seed_isolated_test_account(app: &tauri::AppHandle) -> Result<(), String> {
    if !crate::isolated_test_mode() {
        return Err("Synthetic test accounts are only allowed in isolated test mode.".to_string());
    }

    let mut state = crate::auth::read_account_state(app).map_err(|error| {
        eprintln!("[v5-test] Unable to read isolated account state: {error}");
        error
    })?;
    let selected = add_synthetic_test_profile(&mut state).map_err(|error| {
        eprintln!("[v5-test] Unable to create synthetic offline account: {error}");
        error
    })?;

    crate::auth::write_account_state(app, &state).map_err(|error| {
        eprintln!(
            "[v5-test] Unable to persist synthetic offline account; underlying error: {error}"
        );
        error
    })?;

    let persisted = crate::auth::read_account_state(app).map_err(|error| {
        eprintln!("[v5-test] Unable to verify persisted synthetic offline account: {error}");
        error
    })?;
    let persisted_profile = persisted
        .accounts
        .iter()
        .find(|account| account.id() == selected.id)
        .and_then(crate::auth::Account::offline_profile)
        .ok_or_else(|| {
            let error = "Persisted synthetic offline account was not readable.".to_string();
            eprintln!("[v5-test] {error}");
            error
        })?;
    validate_profile_identity(&persisted_profile).map_err(|error| {
        eprintln!("[v5-test] Persisted synthetic offline account is invalid: {error}");
        error
    })?;
    if persisted_profile != selected
        || persisted.active_account_id.as_deref() != Some(selected.id.as_str())
    {
        let error = "Persisted synthetic offline account was not selected.".to_string();
        eprintln!("[v5-test] {error}");
        return Err(error);
    }

    eprintln!(
        "[v5-test] Synthetic offline account created: username={} uuid={}",
        selected.username, selected.uuid
    );
    eprintln!("[v5-test] Synthetic offline account persisted in isolated launcher settings.");
    eprintln!(
        "[v5-test] Synthetic offline account selected: username={} id={}",
        selected.username, selected.id
    );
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
pub async fn validate_offline_username(
    app: tauri::AppHandle,
    username: String,
    account_id: Option<String>,
) -> Result<Option<String>, String> {
    if let Err(code) = validate_new_username(&username) {
        return Ok(Some(code));
    }

    let _state_guard = crate::auth::account_state_lock().lock().await;
    let state = crate::auth::read_account_state(&app)?;
    Ok(username_conflict_code(&state, &username, account_id.as_deref()).map(str::to_string))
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
        let existing = state.accounts.iter().any(|account| {
            account
                .offline_profile()
                .is_some_and(|offline| offline.username.eq_ignore_ascii_case(&profile.username))
        });
        if existing {
            let selected = state.add_offline(profile);
            crate::auth::write_account_state(&app, &state)?;
            selected
        } else {
            crate::auth::ensure_account_can_be_added(&state, &profile.id).map_err(|error| {
                if error == crate::auth::PROFILE_LIMIT_ERROR {
                    crate::moderation::PROFILE_LIMIT_REACHED.to_string()
                } else {
                    error
                }
            })?;
            let selected = state.add_offline(profile);
            crate::auth::write_account_state(&app, &state)?;
            selected
        }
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
    if let Some(code) = username_conflict_code(&state, &profile.username, Some(&account_id)) {
        return Err(code.to_string());
    }
    if is_blocked_username(&existing_profile.username) {
        let selected = profile.clone();
        let was_active = state.active_account_id.as_deref() == Some(account_id.as_str());
        state.accounts[index] = profile.clone().into();
        if was_active {
            state.active_account_id = Some(profile.id.clone());
        }
        crate::auth::write_account_state(&app, &state)?;
        drop(_state_guard);
        if let Err(error) = crate::skins::ensure_offline_skin_assignment(&app, &selected.id) {
            eprintln!("Unable to initialize the replacement offline profile skin: {error}");
        }
        return Ok(selected);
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
        add_synthetic_test_profile, create_profile, is_blocked_username, offline_uuid,
        skin_url_from_session_profile, username_conflict_code, validate_new_username,
        validate_username,
    };
    use base64::Engine;
    use serde_json::json;

    #[test]
    fn synthetic_test_profile_is_deterministic_and_selected() {
        let mut state = crate::auth::AccountState::default();

        let profile = add_synthetic_test_profile(&mut state).unwrap();
        let selected_again = add_synthetic_test_profile(&mut state).unwrap();

        assert_eq!(profile.username, "TestPlayer");
        assert_eq!(profile.uuid, offline_uuid("TestPlayer"));
        assert_eq!(profile, selected_again);
        assert_eq!(state.accounts.len(), 1);
        assert_eq!(
            state.active_account_id.as_deref(),
            Some(profile.id.as_str())
        );
    }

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
            crate::moderation::INVALID_USERNAME_CHARACTERS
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
                crate::moderation::INAPPROPRIATE_USERNAME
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
    fn username_validation_handles_duplicates_profile_limits_and_existing_over_limit_users() {
        let mut state = crate::auth::AccountState::default();
        for index in 0..13 {
            let profile = create_profile(&format!("Player{index}")).unwrap();
            state.accounts.push(profile.into());
        }
        let original_count = state.accounts.len();
        let first_id = state.accounts[0].id().to_string();

        assert_eq!(
            username_conflict_code(&state, "NewPlayer", None),
            Some(crate::moderation::PROFILE_LIMIT_REACHED)
        );
        assert_eq!(
            username_conflict_code(&state, "Player1", Some(&first_id)),
            Some(crate::moderation::DUPLICATE_USERNAME)
        );
        assert_eq!(
            username_conflict_code(&state, "Player0", Some(&first_id)),
            None
        );
        assert_eq!(state.accounts.len(), original_count);

        state.accounts.truncate(crate::auth::MAX_SAVED_ACCOUNTS - 1);
        assert_eq!(username_conflict_code(&state, "NewPlayer", None), None);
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
