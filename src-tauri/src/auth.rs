// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use rand::{rngs::OsRng, RngCore};
use reqwest::{Client, StatusCode};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::net::{Ipv4Addr, Ipv6Addr};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tauri::AppHandle;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

const CLIENT_ID: &str = "d55f1c0d-27e1-445c-906b-f0e4656fc244";
const OAUTH_SCOPES: &str = "XboxLive.signin offline_access";
const AUTHORIZE_ENDPOINT: &str =
    "https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize";
const TOKEN_ENDPOINT: &str = "https://login.microsoftonline.com/consumers/oauth2/v2.0/token";
const REDIRECT_HOST: &str = "localhost";
const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(300);
const EXPIRY_SAFETY_WINDOW: u64 = 300;
const CREDENTIAL_SERVICE: &str = "FableLauncher.Microsoft";
const CREDENTIAL_CHUNK_UTF16_UNITS: usize = 1200;
const MAX_CREDENTIAL_CHUNKS: usize = 32;
const CALLBACK_RECEIVED_LOG: &str = "[auth] stage=localhost callback callback_received=true state_validation=success authorization_code_extracted=true";

static ACTIVE_SIGN_IN: OnceLock<Mutex<Option<CancellationToken>>> = OnceLock::new();
static ACCOUNT_STATE_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
pub const MAX_SAVED_ACCOUNTS: usize = 5;
pub const PROFILE_LIMIT_ERROR: &str =
    "Profile limit reached. Remove an existing profile to add a new one.";

pub(crate) fn account_state_lock() -> &'static tokio::sync::Mutex<()> {
    ACCOUNT_STATE_LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

fn authorization_code_token_fields<'a>(
    code: &'a str,
    redirect_uri: &'a str,
    verifier: &'a str,
) -> [(&'static str, &'a str); 5] {
    [
        ("grant_type", "authorization_code"),
        ("client_id", CLIENT_ID),
        ("code", code),
        ("redirect_uri", redirect_uri),
        ("code_verifier", verifier),
    ]
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MinecraftProfileSummary {
    pub id: String,
    pub name: String,
    pub avatar_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MicrosoftAccountSummary {
    pub id: String,
    pub account_type: String,
    pub display_name: String,
    pub minecraft_profile: Option<MinecraftProfileSummary>,
    pub requires_reauthentication: bool,
    #[serde(default)]
    pub microsoft_expires_at: u64,
    #[serde(default)]
    pub minecraft_expires_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(
    tag = "accountType",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum Account {
    Offline {
        id: String,
        username: String,
        uuid: String,
    },
    Microsoft {
        id: String,
        display_name: String,
        minecraft_profile: Option<MinecraftProfileSummary>,
        requires_reauthentication: bool,
        #[serde(default)]
        microsoft_expires_at: u64,
        #[serde(default)]
        minecraft_expires_at: u64,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum MinecraftLaunchAccountType {
    Offline,
    Microsoft,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct MinecraftLaunchProfile {
    pub account_id: String,
    pub username: String,
    pub uuid: String,
    pub access_token: String,
    pub user_type: &'static str,
    pub account_type: MinecraftLaunchAccountType,
    pub minecraft_profile_id: Option<String>,
}

fn dashed_profile_uuid(value: &str) -> Option<String> {
    if value.len() != 32 || !value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    Some(format!(
        "{}-{}-{}-{}-{}",
        &value[0..8],
        &value[8..12],
        &value[12..16],
        &value[16..20],
        &value[20..32]
    ))
}

pub(crate) fn launch_profile_for_account(
    account: &Account,
    microsoft_access_token: Option<String>,
) -> Result<MinecraftLaunchProfile, String> {
    match account {
        Account::Offline { id, username, uuid } => {
            crate::offline::validate_username(username)
                .map_err(|_| "Configure an offline username before launching.".to_string())?;
            let profile = crate::offline::OfflineProfile {
                id: id.clone(),
                username: username.clone(),
                uuid: uuid.clone(),
                account_type: crate::offline::AccountType::Offline,
            };
            crate::offline::validate_profile_identity(&profile)?;
            Ok(MinecraftLaunchProfile {
                account_id: id.clone(),
                username: username.clone(),
                uuid: uuid.clone(),
                access_token: "0".to_string(),
                user_type: "legacy",
                account_type: MinecraftLaunchAccountType::Offline,
                minecraft_profile_id: None,
            })
        }
        Account::Microsoft {
            id,
            minecraft_profile,
            requires_reauthentication,
            ..
        } => {
            if *requires_reauthentication {
                return Err(
                    "Your Microsoft account needs you to sign in again before launching."
                        .to_string(),
                );
            }
            let profile = minecraft_profile.as_ref().ok_or_else(|| {
                "Your Microsoft account has no verified Minecraft Java profile. Sign in again before launching."
                    .to_string()
            })?;
            if !(3..=16).contains(&profile.name.len())
                || !profile
                    .name
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
            {
                return Err(
                    "Your Microsoft account's Minecraft profile is invalid. Sign in again before launching."
                        .to_string(),
                );
            }
            let uuid = dashed_profile_uuid(&profile.id).ok_or_else(|| {
                "Your Microsoft account's Minecraft profile is invalid. Sign in again before launching."
                    .to_string()
            })?;
            let access_token = microsoft_access_token
                .filter(|token| !token.trim().is_empty())
                .ok_or_else(|| {
                    "Your Microsoft session credentials are missing or expired. Sign in again before launching."
                        .to_string()
                })?;
            Ok(MinecraftLaunchProfile {
                account_id: id.clone(),
                username: profile.name.clone(),
                uuid,
                access_token,
                user_type: "msa",
                account_type: MinecraftLaunchAccountType::Microsoft,
                minecraft_profile_id: Some(profile.id.clone()),
            })
        }
    }
}

fn selected_launch_account(state: &AccountState) -> Result<&Account, String> {
    let account_id = state
        .active_account_id
        .as_deref()
        .ok_or_else(|| "Select or configure an account before launching Minecraft.".to_string())?;
    state
        .accounts
        .iter()
        .find(|account| account.id() == account_id)
        .ok_or_else(|| {
            "The selected account is unavailable. Select an account and try again.".to_string()
        })
}

impl Account {
    pub fn id(&self) -> &str {
        match self {
            Self::Offline { id, .. } | Self::Microsoft { id, .. } => id,
        }
    }

    fn is_usable(&self, allow_microsoft: bool) -> bool {
        match self {
            Self::Offline { .. } => self
                .offline_profile()
                .is_some_and(|profile| crate::offline::validate_profile_identity(&profile).is_ok()),
            Self::Microsoft {
                id,
                display_name,
                minecraft_profile,
                requires_reauthentication,
                ..
            } => {
                allow_microsoft
                    && !id.is_empty()
                    && id.len() <= 128
                    && !id.chars().any(char::is_control)
                    && !*requires_reauthentication
                    && !display_name.trim().is_empty()
                    && minecraft_profile.as_ref().is_some_and(|profile| {
                        profile.id.len() == 32
                            && profile.id.bytes().all(|byte| byte.is_ascii_hexdigit())
                            && (3..=16).contains(&profile.name.len())
                            && profile
                                .name
                                .bytes()
                                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
                    })
            }
        }
    }

    pub fn offline_profile(&self) -> Option<crate::offline::OfflineProfile> {
        match self {
            Self::Offline { id, username, uuid } => Some(crate::offline::OfflineProfile {
                id: id.clone(),
                username: username.clone(),
                uuid: uuid.clone(),
                account_type: crate::offline::AccountType::Offline,
            }),
            Self::Microsoft { .. } => None,
        }
    }

    fn microsoft_summary(&self) -> Option<MicrosoftAccountSummary> {
        match self {
            Self::Microsoft {
                id,
                display_name,
                minecraft_profile,
                requires_reauthentication,
                microsoft_expires_at,
                minecraft_expires_at,
            } => Some(MicrosoftAccountSummary {
                id: id.clone(),
                account_type: "microsoft".to_string(),
                display_name: display_name.clone(),
                minecraft_profile: minecraft_profile.clone(),
                requires_reauthentication: *requires_reauthentication,
                microsoft_expires_at: *microsoft_expires_at,
                minecraft_expires_at: *minecraft_expires_at,
            }),
            Self::Offline { .. } => None,
        }
    }
}

impl From<crate::offline::OfflineProfile> for Account {
    fn from(profile: crate::offline::OfflineProfile) -> Self {
        Self::Offline {
            id: profile.id,
            username: profile.username,
            uuid: profile.uuid,
        }
    }
}

impl From<MicrosoftAccountSummary> for Account {
    fn from(account: MicrosoftAccountSummary) -> Self {
        Self::Microsoft {
            id: account.id,
            display_name: account.display_name,
            minecraft_profile: account.minecraft_profile,
            requires_reauthentication: account.requires_reauthentication,
            microsoft_expires_at: account.microsoft_expires_at,
            minecraft_expires_at: account.minecraft_expires_at,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AccountState {
    pub accounts: Vec<Account>,
    pub active_account_id: Option<String>,
}

pub(crate) fn ensure_account_can_be_added(
    state: &AccountState,
    account_id: &str,
) -> Result<(), String> {
    if state.accounts.iter().any(|account| account.id() == account_id) {
        return Ok(());
    }
    if state.accounts.len() >= MAX_SAVED_ACCOUNTS {
        return Err(PROFILE_LIMIT_ERROR.to_string());
    }
    Ok(())
}

impl AccountState {
    fn select(&mut self, account_id: &str) -> Result<(), String> {
        if !self
            .accounts
            .iter()
            .any(|account| account.id() == account_id)
        {
            return Err("Choose an account configured in Fable Launcher.".to_string());
        }
        self.active_account_id = Some(account_id.to_string());
        Ok(())
    }

    fn remove(&mut self, account_id: &str) -> Result<Account, String> {
        let index = self
            .accounts
            .iter()
            .position(|account| account.id() == account_id)
            .ok_or_else(|| "Account was not found.".to_string())?;
        let removed = self.accounts.remove(index);
        if self.active_account_id.as_deref() == Some(account_id) {
            self.active_account_id = self
                .accounts
                .first()
                .map(|account| account.id().to_string());
        }
        Ok(removed)
    }

    fn ensure_active_account(&mut self) -> bool {
        if self.active_account_id.as_ref().is_some_and(|active_id| {
            self.accounts
                .iter()
                .any(|account| account.id() == active_id)
        }) {
            return false;
        }
        let next_active = self
            .accounts
            .first()
            .map(|account| account.id().to_string());
        if self.active_account_id == next_active {
            return false;
        }
        self.active_account_id = next_active;
        true
    }

    fn ensure_usable_active_account(&mut self, allow_microsoft: bool) -> bool {
        if self.active_account_id.as_deref().is_some_and(|active_id| {
            self.accounts
                .iter()
                .any(|account| account.id() == active_id && account.is_usable(allow_microsoft))
        }) {
            return false;
        }
        let Some(next_active) = self
            .accounts
            .iter()
            .find(|account| account.is_usable(allow_microsoft))
            .map(|account| account.id().to_string())
        else {
            return false;
        };
        if self.active_account_id.as_deref() == Some(next_active.as_str()) {
            return false;
        }
        self.active_account_id = Some(next_active);
        true
    }

    pub(crate) fn add_offline(
        &mut self,
        profile: crate::offline::OfflineProfile,
    ) -> crate::offline::OfflineProfile {
        let existing = self.accounts.iter().find_map(|account| {
            let existing = account.offline_profile()?;
            existing
                .username
                .eq_ignore_ascii_case(&profile.username)
                .then_some(existing)
        });
        let selected = existing.unwrap_or_else(|| {
            self.accounts.push(profile.clone().into());
            profile
        });
        self.active_account_id = Some(selected.id.clone());
        selected
    }
}

#[derive(Clone)]
struct StoredCredentials {
    microsoft_access_token: String,
    microsoft_refresh_token: String,
    microsoft_expires_at: u64,
    minecraft_access_token: String,
    minecraft_expires_at: u64,
}

#[derive(Deserialize)]
struct OAuthTokenResponse {
    access_token: String,
    refresh_token: Option<String>,
    expires_in: u64,
}

#[derive(Default, Deserialize)]
struct OAuthErrorResponse {
    error: String,
    error_description: Option<String>,
    error_codes: Option<Vec<u64>>,
    trace_id: Option<String>,
    correlation_id: Option<String>,
}

fn classify_oauth_error(
    error: &OAuthErrorResponse,
    status: StatusCode,
    stage: &'static str,
) -> AuthFailure {
    let oauth_error = sanitize_error_code(&error.error);
    let description = error
        .error_description
        .as_deref()
        .map(sanitize_auth_detail)
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "No error description returned.".to_string());
    let error_codes = error
        .error_codes
        .as_ref()
        .map(|codes| {
            codes
                .iter()
                .map(u64::to_string)
                .collect::<Vec<_>>()
                .join(",")
        })
        .filter(|codes| !codes.is_empty())
        .unwrap_or_else(|| "not provided".to_string());
    let trace_id = sanitize_diagnostic_id(error.trace_id.as_deref());
    let correlation_id = sanitize_diagnostic_id(error.correlation_id.as_deref());
    eprintln!(
        "[auth] stage={stage} method=POST endpoint={} status={} oauth_error={oauth_error} oauth_description=\"{description}\" error_codes={error_codes} trace_id={trace_id} correlation_id={correlation_id}",
        endpoint_host_path(TOKEN_ENDPOINT),
        status.as_u16()
    );
    AuthFailure::Diagnostic(format!(
        "Token exchange failed: HTTP {} · OAuth error: {oauth_error} · error_description: {description} · error_codes: {error_codes} · trace_id: {trace_id} · correlation_id: {correlation_id}",
        status.as_u16()
    ))
}

fn endpoint_host_path(endpoint: &str) -> String {
    reqwest::Url::parse(endpoint)
        .ok()
        .and_then(|url| {
            let host = url.host_str()?;
            let port = url
                .port()
                .map(|port| format!(":{port}"))
                .unwrap_or_default();
            Some(format!("{}://{host}{port}{}", url.scheme(), url.path()))
        })
        .unwrap_or_else(|| "unavailable".to_string())
}

fn sanitize_error_code(value: &str) -> String {
    if value.len() <= 80
        && !value.is_empty()
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.'))
    {
        value.to_string()
    } else {
        "unknown_error".to_string()
    }
}

fn sanitize_diagnostic_id(value: Option<&str>) -> String {
    value
        .filter(|value| {
            !value.is_empty()
                && value.len() <= 64
                && value
                    .bytes()
                    .all(|byte| byte.is_ascii_hexdigit() || byte == b'-')
        })
        .unwrap_or("not provided")
        .to_string()
}

fn sanitize_auth_detail(value: &str) -> String {
    let sensitive_headers =
        regex::Regex::new(r"(?im)^\s*(authorization|set-cookie|cookie)\s*:\s*[^\r\n]+")
            .expect("static auth header redaction expression is valid");
    let authorization_credentials = regex::Regex::new(
        r#"(?i)(authorization)\s*["']?\s*[:=]\s*["']?\s*(?:bearer|basic)\s+[^"'\s,;}\r\n]+"#,
    )
    .expect("static authorization redaction expression is valid");
    let cookie_fields =
        regex::Regex::new(r#"(?i)(set-cookie|cookie)\s*["']?\s*[:=]\s*["']?[^"'\r\n}]+"#)
            .expect("static cookie redaction expression is valid");
    let secrets = regex::Regex::new(
        r#"(?i)(authorization_code|client_secret|client_assertion|client_assertion_type|access_token|refresh_token|id_token_hint|id_token|code_verifier|code_challenge|identityToken|RpsTicket|authorization|code|session_state)\s*["']?\s*[:=]\s*["']?([^"'\s&;,}]+)"#,
    )
    .expect("static auth redaction expression is valid");
    let jwt = regex::Regex::new(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b")
        .expect("static JWT redaction expression is valid");
    let long_secret = regex::Regex::new(r"\b[A-Za-z0-9_+/=-]{64,}\b")
        .expect("static long-secret redaction expression is valid");
    let sanitized = sensitive_headers.replace_all(value, "$1=[redacted]");
    let sanitized = authorization_credentials.replace_all(&sanitized, "$1=[redacted]");
    let sanitized = cookie_fields.replace_all(&sanitized, "$1=[redacted]");
    let sanitized = secrets.replace_all(&sanitized, "$1=[redacted]");
    let sanitized = jwt.replace_all(&sanitized, "[redacted]");
    let sanitized = long_secret.replace_all(&sanitized, "[redacted]");
    sanitized
        .chars()
        .filter(|character| !character.is_control())
        .take(320)
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn service_response_failure(
    stage: &str,
    method: &str,
    endpoint: &str,
    status: StatusCode,
    payload: &serde_json::Value,
    retry_after_ms: Option<u64>,
) -> AuthFailure {
    let error_code = ["error", "code", "XErr"]
        .iter()
        .find_map(|key| payload.get(*key).map(|value| value.to_string()))
        .map(|value| sanitize_auth_detail(&value))
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "unspecified".to_string());
    let description = ["error_description", "errorMessage", "Message"]
        .iter()
        .find_map(|key| payload.get(*key).and_then(serde_json::Value::as_str))
        .map(sanitize_auth_detail)
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "No service error description returned.".to_string());
    eprintln!(
        "[auth] stage={stage} method={method} endpoint={} status={} response_error={error_code} response_description=\"{description}\"",
        endpoint_host_path(endpoint),
        status.as_u16()
    );
    if status == StatusCode::TOO_MANY_REQUESTS
        && reqwest::Url::parse(endpoint)
            .ok()
            .and_then(|url| url.host_str().map(str::to_string))
            .as_deref()
            == Some("api.minecraftservices.com")
    {
        return AuthFailure::RateLimited {
            endpoint: endpoint_host_path(endpoint),
            retry_after_ms,
            operation: stage.to_string(),
        };
    }
    AuthFailure::Diagnostic(format!(
        "{stage} failed (HTTP {}): {error_code}. {description}",
        status.as_u16()
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct XboxTokenResponse {
    token: String,
    display_claims: XboxDisplayClaims,
}

#[derive(Deserialize)]
struct XboxDisplayClaims {
    xui: Vec<XboxUserClaim>,
}

#[derive(Deserialize)]
struct XboxUserClaim {
    uhs: String,
}

#[derive(Deserialize)]
struct MinecraftTokenResponse {
    access_token: String,
    expires_in: u64,
}

#[derive(Deserialize)]
struct MinecraftEntitlements {
    items: Vec<MinecraftEntitlement>,
}

fn has_java_entitlement(entitlements: &MinecraftEntitlements) -> bool {
    entitlements
        .items
        .iter()
        .any(|item| matches!(item.name.as_str(), "product_minecraft" | "game_minecraft"))
}

#[derive(Deserialize)]
struct MinecraftEntitlement {
    name: String,
}

#[derive(Deserialize)]
struct MinecraftProfileResponse {
    id: String,
    name: String,
    #[serde(default)]
    skins: Vec<MinecraftSkin>,
}

#[derive(Deserialize)]
struct MinecraftSkin {
    url: String,
}

struct PkcePair {
    verifier: String,
    challenge: String,
}

struct CallbackData {
    code: String,
}

#[derive(Debug, PartialEq, Eq)]
enum CallbackError {
    Malformed,
    InvalidState,
    Denied,
    Failed,
}

#[derive(Debug, PartialEq, Eq)]
enum AuthFailure {
    Reauthentication,
    Network,
    RateLimited {
        endpoint: String,
        retry_after_ms: Option<u64>,
        operation: String,
    },
    UserMessage(&'static str),
    Diagnostic(String),
}

impl AuthFailure {
    fn safe_message(&self) -> String {
        match self {
            Self::Reauthentication => "Microsoft sign-in expired. Please sign in again.".to_string(),
            Self::Network => "Unable to contact Microsoft authentication services. Check your connection and try again.".to_string(),
            Self::RateLimited { endpoint, retry_after_ms, operation } => {
                crate::minecraft_rate_limit::format_rate_limit_error(endpoint, *retry_after_ms, operation)
            }
            Self::UserMessage(message) => (*message).to_string(),
            Self::Diagnostic(message) => message.clone(),
        }
    }

    fn requires_reauthentication(&self) -> bool {
        matches!(self, Self::Reauthentication)
            || matches!(self, Self::Diagnostic(message) if message.contains("invalid_grant"))
            || matches!(
                self,
                Self::UserMessage(
                    "The Microsoft account could not access Xbox or Minecraft services."
                        | "Minecraft Java Edition is required for this account."
                        | "This account does not have a Minecraft Java profile."
                        | "Minecraft returned an invalid Java profile."
                )
            )
    }
}

fn now_unix() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |duration| duration.as_secs())
}

fn commit_microsoft_account(
    state: &mut AccountState,
    account: MicrosoftAccountSummary,
    store: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    ensure_account_can_be_added(state, &account.id)?;
    store()?;
    state.accounts.retain(|saved| saved.id() != account.id);
    state.active_account_id = Some(account.id.clone());
    state.accounts.push(account.into());
    Ok(())
}

fn mark_account_reauthentication(state: &mut AccountState, account_id: &str) -> bool {
    let Some(Account::Microsoft {
        minecraft_profile,
        requires_reauthentication,
        ..
    }) = state
        .accounts
        .iter_mut()
        .find(|account| account.id() == account_id)
    else {
        return false;
    };
    *minecraft_profile = None;
    *requires_reauthentication = true;
    true
}

fn token_expiration(now: u64, expires_in: u64) -> u64 {
    now.saturating_add(expires_in)
}

fn random_url_token(byte_count: usize) -> Result<String, String> {
    let mut bytes = vec![0u8; byte_count];
    OsRng
        .try_fill_bytes(&mut bytes)
        .map_err(|_| "Unable to generate secure authentication values.".to_string())?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

fn create_pkce_pair() -> Result<PkcePair, String> {
    let verifier = random_url_token(32)?;
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    Ok(PkcePair {
        verifier,
        challenge,
    })
}

fn validate_state(expected: &str, actual: &str) -> bool {
    expected.len() == actual.len()
        && expected
            .as_bytes()
            .iter()
            .zip(actual.as_bytes())
            .fold(0u8, |difference, (left, right)| difference | (left ^ right))
            == 0
}

fn callback_values(request: &str) -> Result<Vec<(String, String)>, CallbackError> {
    let mut lines = request.split("\r\n");
    let request_line = lines.next().ok_or(CallbackError::Malformed)?;
    let mut request_parts = request_line.split_whitespace();
    if request_parts.next() != Some("GET") {
        return Err(CallbackError::Malformed);
    }
    let target = request_parts.next().ok_or(CallbackError::Malformed)?;
    if request_parts.next() != Some("HTTP/1.1") || !target.starts_with("/") {
        return Err(CallbackError::Malformed);
    }
    let host = lines
        .take_while(|line| !line.is_empty())
        .find_map(|line| {
            let (name, value) = line.split_once(':')?;
            name.eq_ignore_ascii_case("host").then(|| value.trim())
        })
        .ok_or(CallbackError::Malformed)?;
    if !(host == REDIRECT_HOST || host.starts_with("localhost:")) {
        return Err(CallbackError::Malformed);
    }
    let url = reqwest::Url::parse(&format!("http://{REDIRECT_HOST}{target}"))
        .map_err(|_| CallbackError::Malformed)?;
    if url.path() != "/" {
        return Err(CallbackError::Malformed);
    }
    Ok(url
        .query_pairs()
        .map(|(name, value)| (name.into_owned(), value.into_owned()))
        .collect())
}

fn unique_parameter<'a>(
    values: &'a [(String, String)],
    key: &str,
) -> Result<Option<&'a str>, CallbackError> {
    let mut matching = values.iter().filter(|(name, _)| name == key);
    let first = matching.next().map(|(_, value)| value.as_str());
    if matching.next().is_some() {
        return Err(CallbackError::Malformed);
    }
    Ok(first)
}

fn parse_callback(request: &str, expected_state: &str) -> Result<CallbackData, CallbackError> {
    let values = callback_values(request)?;
    let state = unique_parameter(&values, "state")?.ok_or(CallbackError::InvalidState)?;
    if !validate_state(expected_state, state) {
        return Err(CallbackError::InvalidState);
    }
    if let Some(error) = unique_parameter(&values, "error")? {
        return Err(if matches!(error, "access_denied" | "user_cancelled") {
            CallbackError::Denied
        } else {
            CallbackError::Failed
        });
    }
    if let Some(issuer) = unique_parameter(&values, "iss")? {
        if !issuer.starts_with("https://login.microsoftonline.com/") || !issuer.ends_with("/v2.0") {
            return Err(CallbackError::Malformed);
        }
    }
    let code = unique_parameter(&values, "code")?
        .filter(|code| !code.is_empty() && code.len() <= 8192)
        .ok_or(CallbackError::Malformed)?;
    Ok(CallbackData {
        code: code.to_string(),
    })
}

#[derive(Clone, Copy)]
enum CallbackPage {
    Success,
    Cancelled,
    Failed,
    Invalid,
}

fn callback_page_html(page: CallbackPage) -> String {
    let logo = base64::engine::general_purpose::STANDARD
        .encode(include_bytes!("../../src/assets/fable-logo.jpeg"));
    let (state_class, icon, heading, message) = match page {
        CallbackPage::Success => (
            "success",
            r#"<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4L19 6"/></svg>"#,
            "Sign-in complete",
            "Your Microsoft sign-in has been received. You can return to Fable Launcher.",
        ),
        CallbackPage::Cancelled => (
            "error",
            r#"<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m7 7 10 10M17 7 7 17"/></svg>"#,
            "Sign-in cancelled",
            "Microsoft sign-in was cancelled. You can return to Fable Launcher and try again.",
        ),
        CallbackPage::Failed => (
            "error",
            r#"<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 8v4m0 4h.01"/><circle cx="12" cy="12" r="9"/></svg>"#,
            "Sign-in not completed",
            "Microsoft couldn't complete sign-in. Return to Fable Launcher and try again.",
        ),
        CallbackPage::Invalid => (
            "error",
            r#"<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 8v4m0 4h.01"/><circle cx="12" cy="12" r="9"/></svg>"#,
            "Sign-in response invalid",
            "This sign-in response could not be verified. Return to Fable Launcher and try again.",
        ),
    };
    format!(
        r#"<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <title>{heading} · Fable Launcher</title>
  <style>
    :root {{ color-scheme: dark; font-family: "Segoe UI", system-ui, sans-serif; background: #090b0a; color: #f4f5f4; }}
    * {{ box-sizing: border-box; }}
    body {{ min-height: 100vh; margin: 0; display: grid; place-items: center; padding: 24px; background: radial-gradient(ellipse at 50% 38%, #142019 0, #0b0d0c 44%, #080909 100%); }}
    main {{ width: min(100%, 420px); padding: 34px 32px 30px; border: 1px solid #2a332d; border-radius: 18px; background: rgba(18, 21, 19, .96); box-shadow: 0 24px 70px rgba(0, 0, 0, .48), inset 0 1px rgba(255, 255, 255, .035); text-align: center; }}
    .brand {{ display: inline-flex; align-items: center; gap: 9px; margin-bottom: 26px; color: #b7c0b9; font-size: 13px; font-weight: 600; letter-spacing: .02em; }}
    .brand img {{ width: 27px; height: 27px; border-radius: 8px; object-fit: cover; }}
    .status {{ display: grid; width: 54px; height: 54px; place-items: center; margin: 0 auto 18px; border: 1px solid #2a4935; border-radius: 16px; background: #14231a; color: #79d69a; }}
    .status svg {{ width: 26px; height: 26px; fill: none; stroke: currentColor; stroke-linecap: round; stroke-linejoin: round; stroke-width: 1.8; }}
    .error .status {{ border-color: #4a3836; background: #241817; color: #e4a49a; }}
    h1 {{ margin: 0; font-size: clamp(22px, 6vw, 26px); font-weight: 650; letter-spacing: -.035em; line-height: 1.2; }}
    p {{ max-width: 32ch; margin: 11px auto 0; color: #a5ada7; font-size: 14px; line-height: 1.65; }}
    .footnote {{ display: block; margin-top: 27px; padding-top: 17px; border-top: 1px solid #272c29; color: #737c76; font-size: 12px; }}
    @media (max-width: 420px) {{ main {{ padding: 28px 22px 24px; }} }}
    @media (prefers-reduced-motion: reduce) {{ *, *::before, *::after {{ animation-duration: .01ms !important; transition-duration: .01ms !important; }} }}
  </style>
</head>
<body>
  <main class="{state_class}">
    <div class="brand"><img src="data:image/jpeg;base64,{logo}" alt="">Fable Launcher</div>
    <div class="status">{icon}</div>
    <h1>{heading}</h1>
    <p>{message}</p>
    <span class="footnote">You can close this browser tab.</span>
  </main>
  <script>history.replaceState(null, "", location.pathname);</script>
</body>
</html>"#
    )
}

fn callback_http_response(status: &str, page: CallbackPage) -> String {
    let body = callback_page_html(page);
    format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nX-Content-Type-Options: nosniff\r\nX-Frame-Options: DENY\r\nContent-Security-Policy: default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'\r\n\r\n{body}",
        body.len()
    )
}

async fn answer_callback(stream: &mut tokio::net::TcpStream, status: &str, page: CallbackPage) {
    let response = callback_http_response(status, page);
    let _ = stream.write_all(response.as_bytes()).await;
    let _ = stream.shutdown().await;
}

async fn bind_callback_listeners() -> Result<(TcpListener, TcpListener, u16), String> {
    let ipv4_listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .await
        .map_err(|_| "Unable to start the local Microsoft sign-in listener.".to_string())?;
    let port = ipv4_listener
        .local_addr()
        .map_err(|_| "Unable to start the local Microsoft sign-in listener.".to_string())?
        .port();
    let ipv6_listener = TcpListener::bind((Ipv6Addr::LOCALHOST, port))
        .await
        .map_err(|_| "Unable to start the local Microsoft sign-in listener.".to_string())?;
    Ok((ipv4_listener, ipv6_listener, port))
}

async fn wait_for_callback(
    ipv4_listener: TcpListener,
    ipv6_listener: TcpListener,
    state: String,
    cancellation: CancellationToken,
) -> Result<String, String> {
    let callback = async {
        loop {
            let (mut stream, address) = tokio::select! {
                _ = cancellation.cancelled() => return Err("Microsoft sign-in was cancelled.".to_string()),
                accepted = ipv4_listener.accept() => accepted.map_err(|_| "Unable to receive the Microsoft sign-in response.".to_string())?,
                accepted = ipv6_listener.accept() => accepted.map_err(|_| "Unable to receive the Microsoft sign-in response.".to_string())?,
            };
            if !address.ip().is_loopback() {
                answer_callback(&mut stream, "403 Forbidden", CallbackPage::Invalid).await;
                continue;
            }
            let mut request = Vec::with_capacity(1024);
            let mut chunk = [0u8; 1024];
            let parsed = loop {
                if request.len() > 8192 {
                    break Err(CallbackError::Malformed);
                }
                let read = tokio::select! {
                    _ = cancellation.cancelled() => return Err("Microsoft sign-in was cancelled.".to_string()),
                    result = stream.read(&mut chunk) => result.map_err(|_| "Unable to read the Microsoft sign-in response.".to_string())?,
                };
                if read == 0 {
                    break Err(CallbackError::Malformed);
                }
                request.extend_from_slice(&chunk[..read]);
                if request.windows(4).any(|window| window == b"\r\n\r\n") {
                    let request = String::from_utf8(request).map_err(|_| {
                        "Microsoft returned a malformed sign-in response.".to_string()
                    })?;
                    break parse_callback(&request, &state);
                }
            };
            match parsed {
                Ok(callback) => {
                    eprintln!("{CALLBACK_RECEIVED_LOG}");
                    answer_callback(&mut stream, "200 OK", CallbackPage::Success).await;
                    return Ok(callback.code);
                }
                Err(CallbackError::Denied) => {
                    answer_callback(&mut stream, "200 OK", CallbackPage::Cancelled).await;
                    return Err("Microsoft sign-in was cancelled or denied.".to_string());
                }
                Err(CallbackError::Failed) => {
                    answer_callback(&mut stream, "200 OK", CallbackPage::Failed).await;
                    return Err("Microsoft sign-in could not be completed.".to_string());
                }
                Err(_) => {
                    answer_callback(&mut stream, "400 Bad Request", CallbackPage::Invalid).await;
                }
            }
        }
    };
    tokio::time::timeout(SIGN_IN_TIMEOUT, callback)
        .await
        .map_err(|_| "Microsoft sign-in timed out. Please try again.".to_string())?
}

async fn oauth_request(
    client: &Client,
    stage: &'static str,
    fields: &[(&str, &str)],
) -> Result<OAuthTokenResponse, AuthFailure> {
    let response = client
        .post(TOKEN_ENDPOINT)
        .form(fields)
        .send()
        .await
        .map_err(|_| {
            eprintln!(
                "[auth] stage={stage} method=POST endpoint={} network_error=true",
                endpoint_host_path(TOKEN_ENDPOINT)
            );
            AuthFailure::Network
        })?;
    if !response.status().is_success() {
        let status = response.status();
        let error = response
            .json::<OAuthErrorResponse>()
            .await
            .unwrap_or_default();
        return Err(classify_oauth_error(&error, status, stage));
    }
    let token = response.json::<OAuthTokenResponse>().await.map_err(|_| {
        eprintln!(
            "[auth] stage={stage} method=POST endpoint={} status=200 response_parse=failed",
            endpoint_host_path(TOKEN_ENDPOINT)
        );
        AuthFailure::UserMessage("Microsoft returned an invalid sign-in response.")
    })?;
    eprintln!(
        "[auth] stage={stage} method=POST endpoint={} status=200 token_response_parsed=true access_token_present=true refresh_token_present={}",
        endpoint_host_path(TOKEN_ENDPOINT),
        token.refresh_token.is_some()
    );
    Ok(token)
}

async fn post_json<T: for<'de> Deserialize<'de>, B: Serialize>(
    client: &Client,
    stage: &'static str,
    endpoint: &str,
    body: &B,
) -> Result<T, AuthFailure> {
    let response = client.post(endpoint).json(body).send().await.map_err(|_| {
        eprintln!(
            "[auth] stage={stage} method=POST endpoint={} network_error=true",
            endpoint_host_path(endpoint)
        );
        AuthFailure::Diagnostic(format!("{stage} failed: network request failed."))
    })?;
    let status = response.status();
    eprintln!(
        "[auth] stage={stage} method=POST endpoint={} status={}",
        endpoint_host_path(endpoint),
        status.as_u16()
    );
    if !status.is_success() {
        let retry_after_ms = crate::minecraft_rate_limit::parse_retry_after(
            response.headers(),
            std::time::SystemTime::now(),
        );
        let payload = response
            .json::<serde_json::Value>()
            .await
            .unwrap_or_default();
        return Err(service_response_failure(
            stage,
            "POST",
            endpoint,
            status,
            &payload,
            retry_after_ms,
        ));
    }
    let parsed = response.json::<T>().await.map_err(|_| {
        eprintln!(
            "[auth] stage={stage} method=POST endpoint={} status={} response_parse=failed",
            endpoint_host_path(endpoint),
            status.as_u16()
        );
        AuthFailure::Diagnostic(format!("{stage} returned an invalid response."))
    })?;
    eprintln!(
        "[auth] stage={stage} method=POST endpoint={} status={} response_parse=success",
        endpoint_host_path(endpoint),
        status.as_u16()
    );
    Ok(parsed)
}

async fn authenticate_minecraft(
    client: &Client,
    microsoft_access_token: &str,
) -> Result<(String, String, u64, MinecraftProfileSummary), AuthFailure> {
    let xbox: XboxTokenResponse = post_json(
        client,
        "Xbox Live user authentication",
        "https://user.auth.xboxlive.com/user/authenticate",
        &serde_json::json!({
            "Properties": {
                "AuthMethod": "RPS",
                "SiteName": "user.auth.xboxlive.com",
                "RpsTicket": format!("d={microsoft_access_token}")
            },
            "RelyingParty": "http://auth.xboxlive.com",
            "TokenType": "JWT"
        }),
    )
    .await?;
    let xsts: XboxTokenResponse = post_json(
        client,
        "Xbox XSTS authorization",
        "https://xsts.auth.xboxlive.com/xsts/authorize",
        &serde_json::json!({
            "Properties": { "SandboxId": "RETAIL", "UserTokens": [xbox.token] },
            "RelyingParty": "rp://api.minecraftservices.com/",
            "TokenType": "JWT"
        }),
    )
    .await?;
    let user_hash = xsts
        .display_claims
        .xui
        .first()
        .map(|claim| claim.uhs.as_str())
        .filter(|value| !value.is_empty())
        .ok_or(AuthFailure::UserMessage(
            "Xbox authentication did not return a user identity.",
        ))?;
    let minecraft_token: MinecraftTokenResponse = post_json(
        client,
        "Minecraft Services authentication",
        "https://api.minecraftservices.com/authentication/login_with_xbox",
        &serde_json::json!({ "identityToken": format!("XBL3.0 x={user_hash};{}", xsts.token) }),
    )
    .await?;
    let entitlements_response = client
        .get("https://api.minecraftservices.com/entitlements/mcstore")
        .bearer_auth(&minecraft_token.access_token)
        .send()
        .await
        .map_err(|_| {
            eprintln!("[auth] stage=Minecraft Java entitlement check method=GET endpoint=https://api.minecraftservices.com/entitlements/mcstore network_error=true");
            AuthFailure::Diagnostic("Minecraft Java entitlement check failed: network request failed.".to_string())
        })?;
    let entitlement_status = entitlements_response.status();
    eprintln!("[auth] stage=Minecraft Java entitlement check method=GET endpoint=https://api.minecraftservices.com/entitlements/mcstore status={}", entitlement_status.as_u16());
    if !entitlement_status.is_success() {
        let retry_after_ms = crate::minecraft_rate_limit::parse_retry_after(
            entitlements_response.headers(),
            std::time::SystemTime::now(),
        );
        let payload = entitlements_response
            .json::<serde_json::Value>()
            .await
            .unwrap_or_default();
        return Err(service_response_failure(
            "Minecraft Java entitlement check",
            "GET",
            "https://api.minecraftservices.com/entitlements/mcstore",
            entitlement_status,
            &payload,
            retry_after_ms,
        ));
    }
    let entitlements = entitlements_response
        .json::<MinecraftEntitlements>()
        .await
        .map_err(|_| {
            eprintln!("[auth] stage=Minecraft Java entitlement check method=GET endpoint=https://api.minecraftservices.com/entitlements/mcstore status={} response_parse=failed", entitlement_status.as_u16());
            AuthFailure::Diagnostic("Minecraft Java entitlement response was invalid.".to_string())
        })?;
    if !has_java_entitlement(&entitlements) {
        eprintln!("[auth] stage=Minecraft Java entitlement check result=not_owned");
        return Err(AuthFailure::UserMessage(
            "Minecraft Java Edition is required for this account.",
        ));
    }
    eprintln!("[auth] stage=Minecraft Java entitlement check result=owned");
    let profile_response = client
        .get("https://api.minecraftservices.com/minecraft/profile")
        .bearer_auth(&minecraft_token.access_token)
        .send()
        .await
        .map_err(|_| {
            eprintln!("[auth] stage=Minecraft Java profile lookup method=GET endpoint=https://api.minecraftservices.com/minecraft/profile network_error=true");
            AuthFailure::Diagnostic("Minecraft Java profile lookup failed: network request failed.".to_string())
        })?;
    let profile_status = profile_response.status();
    eprintln!("[auth] stage=Minecraft Java profile lookup method=GET endpoint=https://api.minecraftservices.com/minecraft/profile status={}", profile_status.as_u16());
    if !profile_status.is_success() {
        let retry_after_ms = crate::minecraft_rate_limit::parse_retry_after(
            profile_response.headers(),
            std::time::SystemTime::now(),
        );
        let payload = profile_response
            .json::<serde_json::Value>()
            .await
            .unwrap_or_default();
        return Err(service_response_failure(
            "Minecraft Java profile lookup",
            "GET",
            "https://api.minecraftservices.com/minecraft/profile",
            profile_status,
            &payload,
            retry_after_ms,
        ));
    }
    let profile = profile_response
        .json::<MinecraftProfileResponse>()
        .await
        .map_err(|_| {
            eprintln!("[auth] stage=Minecraft Java profile lookup method=GET endpoint=https://api.minecraftservices.com/minecraft/profile status={} response_parse=failed", profile_status.as_u16());
            AuthFailure::Diagnostic("Minecraft Java profile response was invalid.".to_string())
        })?;
    if validate_minecraft_profile(&profile).is_err() {
        eprintln!("[auth] stage=Minecraft Java profile lookup profile_validation=failed");
        return Err(AuthFailure::Diagnostic(
            "Minecraft Java profile validation failed.".to_string(),
        ));
    }
    eprintln!("[auth] stage=Minecraft Java profile lookup profile_validation=success");
    let avatar_url = profile
        .skins
        .into_iter()
        .map(|skin| skin.url)
        .find(|url| url.starts_with("https://"));
    Ok((
        user_hash.to_string(),
        minecraft_token.access_token,
        token_expiration(now_unix(), minecraft_token.expires_in),
        MinecraftProfileSummary {
            id: profile.id,
            name: profile.name,
            avatar_url,
        },
    ))
}

fn validate_minecraft_profile(profile: &MinecraftProfileResponse) -> Result<(), ()> {
    if profile.id.len() != 32
        || !profile.id.bytes().all(|byte| byte.is_ascii_hexdigit())
        || !(3..=16).contains(&profile.name.len())
        || !profile
            .name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
    {
        return Err(());
    }
    Ok(())
}

fn client() -> Result<Client, String> {
    Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(30))
        .user_agent(concat!("Fable Launcher/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|_| "Unable to initialize Microsoft authentication.".to_string())
}

async fn acquire_authorization_code(
    cancellation: CancellationToken,
) -> Result<(String, String, String), String> {
    let (ipv4_listener, ipv6_listener, port) = bind_callback_listeners().await?;
    let redirect_uri = format!("http://{REDIRECT_HOST}:{port}");
    let state = random_url_token(32)?;
    let pkce = create_pkce_pair()?;
    eprintln!("[auth] stage=PKCE generation callback_listener=loopback ephemeral_port=true state_generated=true code_challenge_method=S256 verifier_retained=true");
    let mut authorization_url = reqwest::Url::parse(AUTHORIZE_ENDPOINT)
        .map_err(|_| "Unable to construct the Microsoft sign-in request.".to_string())?;
    authorization_url.query_pairs_mut().extend_pairs([
        ("client_id", CLIENT_ID),
        ("response_type", "code"),
        ("redirect_uri", redirect_uri.as_str()),
        ("response_mode", "query"),
        ("scope", OAUTH_SCOPES),
        ("code_challenge", pkce.challenge.as_str()),
        ("code_challenge_method", "S256"),
        ("state", state.as_str()),
        ("prompt", "select_account"),
    ]);
    eprintln!("[auth] operation=open-sign-in-browser handler=system-url-association");
    // Windows ShellExecuteEx delegates the URL to its registered browser without PowerShell or cmd.exe.
    open::that_detached(authorization_url.as_str()).map_err(|_| {
        eprintln!("[auth] operation=open-sign-in-browser failed=true");
        "Unable to open the system browser for Microsoft sign-in.".to_string()
    })?;
    let code = wait_for_callback(ipv4_listener, ipv6_listener, state, cancellation).await?;
    Ok((code, redirect_uri, pkce.verifier))
}

#[cfg(windows)]
fn credential_entry(account_id: &str, item: &str) -> Result<keyring::Entry, keyring::Error> {
    if crate::isolated_test_mode() {
        return Err(keyring::Error::NoStorageAccess(Box::new(
            std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "credential access is disabled in isolated test mode",
            ),
        )));
    }
    keyring::Entry::new(CREDENTIAL_SERVICE, &format!("{account_id}:{item}"))
}

#[cfg(windows)]
fn credential_store_error(
    operation: &str,
    item: &str,
    value: Option<&str>,
    error: &keyring::Error,
) -> String {
    let (win32_error_code, diagnostic) = match error {
        keyring::Error::TooLong(_, limit) => (
            "not-called".to_string(),
            format!("keyring pre-validation exceeded the {limit}-byte credential limit"),
        ),
        keyring::Error::PlatformFailure(source) | keyring::Error::NoStorageAccess(source) => {
            let code = source
                .downcast_ref::<keyring::windows::Error>()
                .map(|error| error.0);
            match code {
                Some(code) => (
                    code.to_string(),
                    format!("Windows Credential Manager API returned error {code}"),
                ),
                None => (
                    "unavailable".to_string(),
                    "Windows Credential Manager returned a platform storage error".to_string(),
                ),
            }
        }
        keyring::Error::NoEntry => (
            "not-applicable".to_string(),
            "credential entry was not found".to_string(),
        ),
        _ => (
            "unavailable".to_string(),
            "keyring rejected the credential operation".to_string(),
        ),
    };
    let value_length_utf16 = value.map_or(0, |value| value.encode_utf16().count());
    eprintln!(
        "[auth] stage=credential-storage operation={operation} item={item} value_length_utf16={value_length_utf16} win32_error_code={win32_error_code} diagnostic=\"{diagnostic}\""
    );
    "Unable to securely access Microsoft credentials in Windows Credential Manager. Check that Windows Credential Manager is available, then try signing in again.".to_string()
}

#[cfg(windows)]
fn credential_part_item(item: &str, part: usize) -> String {
    if part == 0 {
        item.to_string()
    } else {
        format!("{item}:chunk:{part}")
    }
}

#[cfg(windows)]
fn credential_parts_item(item: &str) -> String {
    format!("{item}:parts")
}

fn split_credential(value: &str) -> Result<Vec<&str>, ()> {
    let mut parts = Vec::new();
    let mut start = 0;
    let mut utf16_units = 0;
    for (index, character) in value.char_indices() {
        let character_units = character.len_utf16();
        if utf16_units > 0 && utf16_units + character_units > CREDENTIAL_CHUNK_UTF16_UNITS {
            parts.push(&value[start..index]);
            start = index;
            utf16_units = 0;
        }
        utf16_units += character_units;
    }
    if start < value.len() || parts.is_empty() {
        parts.push(&value[start..]);
    }
    if parts.len() > MAX_CREDENTIAL_CHUNKS {
        return Err(());
    }
    Ok(parts)
}

#[cfg(windows)]
fn read_credential_entry(account_id: &str, item: &str) -> Result<Option<String>, String> {
    let entry = credential_entry(account_id, item)
        .map_err(|error| credential_store_error("entry-create", item, None, &error))?;
    match entry.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(error) => Err(credential_store_error("read", item, None, &error)),
    }
}

#[cfg(windows)]
fn credential_parts_count(account_id: &str, item: &str) -> Result<usize, String> {
    let parts_item = credential_parts_item(item);
    let Some(value) = read_credential_entry(account_id, &parts_item)? else {
        return Ok(1);
    };
    match value.parse::<usize>() {
        Ok(count) if (1..=MAX_CREDENTIAL_CHUNKS).contains(&count) => Ok(count),
        _ => {
            eprintln!(
                "[auth] stage=credential-storage item={item} diagnostic=\"credential chunk metadata was invalid\""
            );
            Err("Unable to read Microsoft credentials from Windows Credential Manager.".to_string())
        }
    }
}

#[cfg(windows)]
fn write_credential_entry(account_id: &str, item: &str, value: &str) -> Result<(), String> {
    let entry = credential_entry(account_id, item)
        .map_err(|error| credential_store_error("entry-create", item, Some(value), &error))?;
    entry
        .set_password(value)
        .map_err(|error| credential_store_error("write", item, Some(value), &error))
}

#[cfg(windows)]
fn store_credential_value(account_id: &str, item: &str, value: &str) -> Result<(), String> {
    let parts = split_credential(value).map_err(|()| {
        eprintln!(
            "[auth] stage=credential-storage item={item} value_length_utf16={} win32_error_code=not-called diagnostic=\"credential exceeds the supported chunk count\"",
            value.encode_utf16().count()
        );
        "Microsoft returned a credential that exceeds Windows secure-storage limits. No new account was added. Please try signing in again.".to_string()
    })?;
    let old_count = credential_parts_count(account_id, item)?;
    let parts_item = credential_parts_item(item);
    write_credential_entry(account_id, &parts_item, &parts.len().to_string())?;
    for (part, value) in parts.iter().enumerate() {
        let part_item = credential_part_item(item, part);
        write_credential_entry(account_id, &part_item, value)?;
    }
    for part in parts.len()..old_count {
        let part_item = credential_part_item(item, part);
        delete_credential_entry(account_id, &part_item)?;
    }
    Ok(())
}

#[cfg(windows)]
fn store_credentials(account_id: &str, credentials: &StoredCredentials) -> Result<(), String> {
    for (item, secret) in [
        ("microsoft-access", &credentials.microsoft_access_token),
        ("microsoft-refresh", &credentials.microsoft_refresh_token),
        ("minecraft-access", &credentials.minecraft_access_token),
    ] {
        if let Err(error) = store_credential_value(account_id, item, secret) {
            if let Err(cleanup_error) = delete_credentials(account_id) {
                eprintln!(
                    "[auth] stage=credential-storage cleanup=failed diagnostic=\"{}\"",
                    sanitize_auth_detail(&cleanup_error)
                );
            }
            return Err(error);
        }
    }
    Ok(())
}

#[cfg(windows)]
fn load_credentials(
    account: &MicrosoftAccountSummary,
) -> Result<Option<StoredCredentials>, String> {
    fn get(account_id: &str, item: &str) -> Result<Option<String>, String> {
        let Some(first_part) = read_credential_entry(account_id, item)? else {
            return Ok(None);
        };
        let part_count = credential_parts_count(account_id, item)?;
        let mut value = first_part;
        for part in 1..part_count {
            let part_item = credential_part_item(item, part);
            let Some(next_part) = read_credential_entry(account_id, &part_item)? else {
                eprintln!(
                    "[auth] stage=credential-storage item={item} diagnostic=\"credential chunk was missing\""
                );
                return Err(
                    "Unable to read Microsoft credentials from Windows Credential Manager."
                        .to_string(),
                );
            };
            value.push_str(&next_part);
        }
        Ok(Some(value))
    }
    let (Some(microsoft_access_token), Some(microsoft_refresh_token), Some(minecraft_access_token)) = (
        get(&account.id, "microsoft-access")?,
        get(&account.id, "microsoft-refresh")?,
        get(&account.id, "minecraft-access")?,
    ) else {
        return Ok(None);
    };
    Ok(Some(StoredCredentials {
        microsoft_access_token,
        microsoft_refresh_token,
        microsoft_expires_at: account.microsoft_expires_at,
        minecraft_access_token,
        minecraft_expires_at: account.minecraft_expires_at,
    }))
}

#[cfg(windows)]
fn delete_credential_entry(account_id: &str, item: &str) -> Result<(), String> {
    let entry = credential_entry(account_id, item)
        .map_err(|error| credential_store_error("entry-create", item, None, &error))?;
    match entry.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(error) => Err(credential_store_error("delete", item, None, &error)),
    }
}

#[cfg(windows)]
fn delete_credentials(account_id: &str) -> Result<(), String> {
    let mut first_error = None;
    for item in ["microsoft-access", "microsoft-refresh", "minecraft-access"] {
        let part_count = match credential_parts_count(account_id, item) {
            Ok(count) => count,
            Err(error) => {
                first_error.get_or_insert(error);
                MAX_CREDENTIAL_CHUNKS
            }
        };
        for part in 0..part_count {
            let part_item = credential_part_item(item, part);
            if let Err(error) = delete_credential_entry(account_id, &part_item) {
                first_error.get_or_insert(error);
            }
        }
        if let Err(error) = delete_credential_entry(account_id, &credential_parts_item(item)) {
            first_error.get_or_insert(error);
        }
    }
    first_error.map_or(Ok(()), Err)
}

#[cfg(not(windows))]
fn store_credentials(_account_id: &str, _credentials: &StoredCredentials) -> Result<(), String> {
    Err("Microsoft authentication requires Windows Credential Manager.".to_string())
}

#[cfg(not(windows))]
fn load_credentials(
    _account: &MicrosoftAccountSummary,
) -> Result<Option<StoredCredentials>, String> {
    Err("Microsoft authentication requires Windows Credential Manager.".to_string())
}

#[cfg(not(windows))]
fn delete_credentials(_account_id: &str) -> Result<(), String> {
    Err("Microsoft authentication requires Windows Credential Manager.".to_string())
}

pub(crate) fn read_account_state(app: &AppHandle) -> Result<AccountState, String> {
    let mut config = crate::settings::read_launcher_config(app)?;
    let mut state = AccountState {
        accounts: config.accounts.clone(),
        active_account_id: config.active_account_id.clone(),
    };
    let mut changed = config.migrate_legacy_accounts();
    if changed {
        state.accounts = config.accounts.clone();
        state.active_account_id = config.active_account_id.clone();
    }
    changed |= state.ensure_active_account();
    if changed {
        config.accounts = state.accounts.clone();
        config.active_account_id = state.active_account_id.clone();
        crate::settings::write_launcher_config(app, &config)?;
    }
    Ok(state)
}

pub(crate) fn write_account_state(app: &AppHandle, state: &AccountState) -> Result<(), String> {
    let mut config = crate::settings::read_launcher_config(app)?;
    config.migrate_legacy_accounts();
    config.accounts = state.accounts.clone();
    config.active_account_id = state.active_account_id.clone();
    crate::settings::write_launcher_config(app, &config)
}

fn ensure_isolated_account_can_be_selected(
    state: &AccountState,
    account_id: &str,
) -> Result<(), String> {
    match state
        .accounts
        .iter()
        .find(|account| account.id() == account_id)
    {
        Some(Account::Offline { .. }) => Ok(()),
        Some(Account::Microsoft { .. }) => {
            Err("Microsoft account access is disabled in isolated hibernation testing.".to_string())
        }
        None => Err("Choose an account configured in Fable Launcher.".to_string()),
    }
}

async fn refresh_credentials(
    client: &Client,
    account_id: &str,
    credentials: &mut StoredCredentials,
    summary: &mut MicrosoftAccountSummary,
) -> Result<(), AuthFailure> {
    let now = now_unix();
    let mut changed = false;
    if token_needs_refresh(credentials.microsoft_expires_at, now) {
        let refreshed = oauth_request(
            client,
            "refresh token exchange",
            &[
                ("client_id", CLIENT_ID),
                ("grant_type", "refresh_token"),
                (
                    "refresh_token",
                    credentials.microsoft_refresh_token.as_str(),
                ),
                ("scope", OAUTH_SCOPES),
            ],
        )
        .await?;
        credentials.microsoft_access_token = refreshed.access_token;
        if let Some(refresh_token) = refreshed.refresh_token {
            credentials.microsoft_refresh_token = refresh_token;
        }
        credentials.microsoft_expires_at = token_expiration(now, refreshed.expires_in);
        changed = true;
    }
    if token_needs_refresh(credentials.minecraft_expires_at, now) {
        let (_account_id, minecraft_access_token, minecraft_expires_at, profile) =
            authenticate_minecraft(client, &credentials.microsoft_access_token)
                .await
                .map_err(|failure| match failure {
                    AuthFailure::Network => AuthFailure::Network,
                    failure @ AuthFailure::RateLimited { .. } => failure,
                    _ => AuthFailure::Reauthentication,
                })?;
        credentials.minecraft_access_token = minecraft_access_token;
        credentials.minecraft_expires_at = minecraft_expires_at;
        summary.minecraft_profile = Some(profile);
        changed = true;
    }
    summary.microsoft_expires_at = credentials.microsoft_expires_at;
    summary.minecraft_expires_at = credentials.minecraft_expires_at;
    if changed {
        store_credentials(account_id, credentials).map_err(|_| {
            AuthFailure::UserMessage("Unable to securely update Microsoft account credentials.")
        })?;
    }
    Ok(())
}

fn token_needs_refresh(expires_at: u64, now: u64) -> bool {
    expires_at <= now.saturating_add(EXPIRY_SAFETY_WINDOW)
}

#[tauri::command]
pub async fn microsoft_sign_in(app: AppHandle) -> Result<AccountState, String> {
    if crate::isolated_test_mode() {
        return Err("Microsoft sign-in is disabled in isolated hibernation testing.".to_string());
    }
    let token = CancellationToken::new();
    {
        let active = ACTIVE_SIGN_IN.get_or_init(|| Mutex::new(None));
        let mut active = active
            .lock()
            .map_err(|_| "Unable to start Microsoft sign-in.".to_string())?;
        if active.is_some() {
            return Err("Microsoft sign-in is already in progress.".to_string());
        }
        *active = Some(token.clone());
    }
    let result = microsoft_sign_in_inner(app, token).await;
    if let Some(active) = ACTIVE_SIGN_IN.get() {
        if let Ok(mut active) = active.lock() {
            *active = None;
        }
    }
    result
}

async fn microsoft_sign_in_inner(
    app: AppHandle,
    cancellation: CancellationToken,
) -> Result<AccountState, String> {
    let (code, redirect_uri, verifier) = acquire_authorization_code(cancellation.clone()).await?;
    eprintln!("[auth] stage=PKCE verifier retrieval authorization_code_available=true verifier_available=true redirect_uri=localhost_ephemeral");
    let client = client()?;
    let token = oauth_request(
        &client,
        "authorization code exchange",
        &authorization_code_token_fields(&code, &redirect_uri, &verifier),
    )
    .await
    .map_err(|failure| failure.safe_message().to_string())?;
    let (account_id, minecraft_access_token, minecraft_expires_at, profile) =
        authenticate_minecraft(&client, &token.access_token)
            .await
            .map_err(|failure| failure.safe_message().to_string())?;
    if account_id.len() > 128 || account_id.chars().any(char::is_control) {
        return Err("Xbox returned an invalid account identity.".to_string());
    }
    let display_name = profile.name.clone();
    let credentials = StoredCredentials {
        microsoft_access_token: token.access_token,
        microsoft_refresh_token: token
            .refresh_token
            .ok_or_else(|| "Microsoft did not return a refresh token.".to_string())?,
        microsoft_expires_at: token_expiration(now_unix(), token.expires_in),
        minecraft_access_token,
        minecraft_expires_at,
    };
    let summary = MicrosoftAccountSummary {
        id: account_id.clone(),
        account_type: "microsoft".to_string(),
        display_name,
        minecraft_profile: Some(profile),
        requires_reauthentication: false,
        microsoft_expires_at: credentials.microsoft_expires_at,
        minecraft_expires_at: credentials.minecraft_expires_at,
    };
    let _state_guard = account_state_lock().lock().await;
    let mut state = read_account_state(&app)?;
    let previous_credentials = state
        .accounts
        .iter()
        .find(|account| account.id() == account_id)
        .and_then(Account::microsoft_summary)
        .map(|account| load_credentials(&account))
        .transpose()?
        .flatten();
    let existing_account = state
        .accounts
        .iter()
        .any(|account| account.id() == account_id);
    if let Err(error) = commit_microsoft_account(&mut state, summary, || {
        store_credentials(&account_id, &credentials)
    }) {
        if let Some(previous_credentials) = previous_credentials.as_ref() {
            if let Err(restore_error) = store_credentials(&account_id, previous_credentials) {
                eprintln!(
                    "[auth] stage=credential-storage rollback=failed diagnostic=\"{}\"",
                    sanitize_auth_detail(&restore_error)
                );
                mark_account_reauthentication(&mut state, &account_id);
                if let Err(state_error) = write_account_state(&app, &state) {
                    eprintln!(
                        "[auth] stage=account-state persist=failed diagnostic=\"{}\"",
                        sanitize_auth_detail(&state_error)
                    );
                }
                return Err(
                    "Microsoft credentials could not be restored securely. Sign in to this account again."
                        .to_string(),
                );
            }
        } else if existing_account && mark_account_reauthentication(&mut state, &account_id) {
            if let Err(state_error) = write_account_state(&app, &state) {
                eprintln!(
                    "[auth] stage=account-state persist=failed diagnostic=\"{}\"",
                    sanitize_auth_detail(&state_error)
                );
            }
        }
        return Err(error);
    }
    if let Err(error) = write_account_state(&app, &state) {
        if let Some(previous_credentials) = previous_credentials.as_ref() {
            if let Err(restore_error) = store_credentials(&account_id, previous_credentials) {
                eprintln!(
                    "[auth] stage=credential-storage rollback=failed diagnostic=\"{}\"",
                    sanitize_auth_detail(&restore_error)
                );
            }
        } else {
            if let Err(cleanup_error) = delete_credentials(&account_id) {
                eprintln!(
                    "[auth] stage=credential-storage cleanup=failed diagnostic=\"{}\"",
                    sanitize_auth_detail(&cleanup_error)
                );
            }
        }
        return Err(error);
    }
    Ok(state)
}

#[tauri::command]
pub fn cancel_microsoft_sign_in() -> bool {
    ACTIVE_SIGN_IN
        .get()
        .and_then(|active| active.lock().ok())
        .and_then(|active| active.as_ref().cloned())
        .is_some_and(|token| {
            token.cancel();
            true
        })
}

#[tauri::command]
pub async fn get_account_state(app: AppHandle) -> Result<AccountState, String> {
    if crate::isolated_test_mode() {
        let _state_guard = account_state_lock().lock().await;
        let mut state = read_account_state(&app)?;
        if state.ensure_usable_active_account(false) {
            write_account_state(&app, &state)?;
        }
        return Ok(state);
    }
    let _state_guard = account_state_lock().lock().await;
    let mut state = read_account_state(&app)?;
    let client = client()?;
    let mut changed = false;
    for account in &mut state.accounts {
        let Some(mut summary) = account.microsoft_summary() else {
            continue;
        };
        let account_id = summary.id.clone();
        let previous = summary.clone();
        match load_credentials(&summary)? {
            None => {
                summary.requires_reauthentication = true;
                summary.minecraft_profile = None;
                let _ = delete_credentials(&account_id);
            }
            Some(mut credentials) => {
                match refresh_credentials(&client, &account_id, &mut credentials, &mut summary)
                    .await
                {
                    Ok(()) => {
                        summary.requires_reauthentication = false;
                    }
                    Err(failure) if failure.requires_reauthentication() => {
                        summary.requires_reauthentication = true;
                        summary.minecraft_profile = None;
                        let _ = delete_credentials(&account_id);
                    }
                    Err(_) => {}
                }
            }
        }
        if summary != previous {
            *account = summary.into();
            changed = true;
        }
    }
    changed |= state.ensure_usable_active_account(true);
    if changed {
        write_account_state(&app, &state)?;
    }
    if let Some(active_account_id) = state.active_account_id.as_deref() {
        if let Err(error) = crate::skins::ensure_offline_skin_assignment(&app, active_account_id) {
            eprintln!("Unable to initialize the active offline profile skin: {error}");
        }
    }
    Ok(state)
}

#[tauri::command]
pub async fn select_account(app: AppHandle, account_id: String) -> Result<AccountState, String> {
    let _state_guard = account_state_lock().lock().await;
    let mut state = read_account_state(&app)?;
    if crate::isolated_test_mode() {
        ensure_isolated_account_can_be_selected(&state, &account_id)?;
    }
    state.select(&account_id)?;
    write_account_state(&app, &state)?;
    if !crate::isolated_test_mode() {
        if let Err(error) = crate::skins::ensure_offline_skin_assignment(&app, &account_id) {
            eprintln!("Unable to initialize the selected offline profile skin: {error}");
        }
    }
    Ok(state)
}

#[tauri::command]
pub async fn remove_account(app: AppHandle, account_id: String) -> Result<AccountState, String> {
    if crate::isolated_test_mode() {
        return Err(
            "Microsoft account access is disabled in isolated hibernation testing.".to_string(),
        );
    }
    let _state_guard = account_state_lock().lock().await;
    let mut state = read_account_state(&app)?;
    let removed = state.remove(&account_id)?;
    if matches!(removed, Account::Microsoft { .. }) {
        delete_credentials(&account_id)?;
    }
    write_account_state(&app, &state)?;
    Ok(state)
}

#[allow(dead_code)]
pub async fn minecraft_access_token(app: &AppHandle, account_id: &str) -> Result<String, String> {
    let _state_guard = account_state_lock().lock().await;
    let mut state = read_account_state(app)?;
    let index = state
        .accounts
        .iter()
        .position(|account| {
            account.id() == account_id
                && account
                    .microsoft_summary()
                    .is_some_and(|summary| !summary.requires_reauthentication)
        })
        .ok_or_else(|| "Microsoft account requires sign-in again.".to_string())?;
    let mut summary = state.accounts[index]
        .microsoft_summary()
        .ok_or_else(|| "Microsoft account requires sign-in again.".to_string())?;
    let mut credentials = load_credentials(&summary)?
        .ok_or_else(|| "Microsoft account requires sign-in again.".to_string())?;
    let client = client()?;
    refresh_credentials(&client, account_id, &mut credentials, &mut summary)
        .await
        .map_err(|failure| failure.safe_message().to_string())?;
    let updated_account = Account::from(summary);
    if state.accounts[index] != updated_account {
        state.accounts[index] = updated_account;
        write_account_state(app, &state)?;
    }
    if credentials.minecraft_access_token.is_empty() {
        return Err("Microsoft account requires sign-in again.".to_string());
    }
    Ok(credentials.minecraft_access_token)
}

pub(crate) async fn active_minecraft_launch_profile(
    app: &AppHandle,
) -> Result<MinecraftLaunchProfile, String> {
    let state = read_account_state(app)?;
    let account = selected_launch_account(&state)?.clone();
    let account_id = account.id();
    let microsoft_access_token = match &account {
        Account::Offline { .. } => None,
        Account::Microsoft {
            requires_reauthentication: true,
            ..
        } => {
            return Err(
                "Your Microsoft account needs you to sign in again before launching.".to_string(),
            );
        }
        Account::Microsoft {
            minecraft_profile: None,
            ..
        } => {
            return Err(
                "Your Microsoft account has no verified Minecraft Java profile. Sign in again before launching."
                    .to_string(),
            );
        }
        Account::Microsoft { .. } => Some(
            minecraft_access_token(app, account_id)
                .await
                .map_err(|_| {
                    "Your Microsoft session credentials are missing or expired. Sign in again before launching."
                        .to_string()
                })?,
        ),
    };
    let current_state = read_account_state(app)?;
    if current_state.active_account_id.as_deref() != Some(account_id) {
        return Err(
            "The selected account changed during launch preparation. Try launching again."
                .to_string(),
        );
    }
    launch_profile_for_account(&account, microsoft_access_token)
}

#[cfg(test)]
mod tests {
    use super::{
        authorization_code_token_fields, bind_callback_listeners, callback_http_response,
        callback_page_html, classify_oauth_error, commit_microsoft_account, create_pkce_pair,
        ensure_isolated_account_can_be_selected, has_java_entitlement, launch_profile_for_account,
        parse_callback, service_response_failure, split_credential, token_expiration,
        token_needs_refresh, validate_minecraft_profile, validate_state, wait_for_callback,
        Account, AccountState, AuthFailure, CallbackError, CallbackPage, MicrosoftAccountSummary,
        MinecraftEntitlements, MinecraftProfileResponse, MinecraftProfileSummary,
        OAuthErrorResponse, XboxTokenResponse,
        AUTHORIZE_ENDPOINT, CALLBACK_RECEIVED_LOG, CLIENT_ID, CREDENTIAL_CHUNK_UTF16_UNITS,
        ensure_account_can_be_added, MAX_CREDENTIAL_CHUNKS, MAX_SAVED_ACCOUNTS,
        OAUTH_SCOPES, TOKEN_ENDPOINT,
    };
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    use serde_json::json;
    use sha2::{Digest, Sha256};
    use std::{sync::Arc, time::Duration};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;
    use tokio_util::sync::CancellationToken;

    #[test]
    fn isolated_account_selection_allows_offline_but_rejects_microsoft_accounts() {
        let offline = crate::offline::create_profile("TestPlayer").unwrap();
        let microsoft = Account::from(MicrosoftAccountSummary {
            id: "microsoft-account-id".to_string(),
            account_type: "microsoft".to_string(),
            display_name: "MicrosoftPlayer".to_string(),
            minecraft_profile: None,
            requires_reauthentication: true,
            microsoft_expires_at: 0,
            minecraft_expires_at: 0,
        });
        let state = AccountState {
            accounts: vec![offline.clone().into(), microsoft],
            active_account_id: None,
        };

        assert!(ensure_isolated_account_can_be_selected(&state, &offline.id).is_ok());
        assert!(ensure_isolated_account_can_be_selected(&state, "microsoft-account-id").is_err());
    }

    #[test]
    fn account_refresh_fallback_preserves_a_usable_selection_and_replaces_only_an_unusable_one() {
        let offline = crate::offline::create_profile("OfflineUser").unwrap();
        let microsoft = Account::from(MicrosoftAccountSummary {
            id: "microsoft-account-id".to_string(),
            account_type: "microsoft".to_string(),
            display_name: "MicrosoftPlayer".to_string(),
            minecraft_profile: Some(super::MinecraftProfileSummary {
                id: "0123456789abcdef0123456789abcdef".to_string(),
                name: "MicrosoftPlayer".to_string(),
                avatar_url: None,
            }),
            requires_reauthentication: false,
            microsoft_expires_at: u64::MAX,
            minecraft_expires_at: u64::MAX,
        });
        let unusable = Account::from(MicrosoftAccountSummary {
            id: "needs-reauthentication".to_string(),
            account_type: "microsoft".to_string(),
            display_name: "NeedsReauthentication".to_string(),
            minecraft_profile: None,
            requires_reauthentication: true,
            microsoft_expires_at: 0,
            minecraft_expires_at: 0,
        });
        let mut state = AccountState {
            accounts: vec![unusable.clone(), microsoft.clone(), offline.clone().into()],
            active_account_id: Some(microsoft.id().to_string()),
        };

        assert!(!state.ensure_usable_active_account(true));
        assert_eq!(state.active_account_id.as_deref(), Some(microsoft.id()));

        state.active_account_id = Some(unusable.id().to_string());
        assert!(state.ensure_usable_active_account(true));
        assert_eq!(state.active_account_id.as_deref(), Some(microsoft.id()));
    }

    #[test]
    fn account_refresh_does_not_replace_selection_when_no_account_is_usable() {
        let unusable = Account::from(MicrosoftAccountSummary {
            id: "needs-reauthentication".to_string(),
            account_type: "microsoft".to_string(),
            display_name: "NeedsReauthentication".to_string(),
            minecraft_profile: None,
            requires_reauthentication: true,
            microsoft_expires_at: 0,
            minecraft_expires_at: 0,
        });
        let mut state = AccountState {
            accounts: vec![unusable.clone()],
            active_account_id: Some(unusable.id().to_string()),
        };

        assert!(!state.ensure_usable_active_account(true));
        assert_eq!(state.active_account_id.as_deref(), Some(unusable.id()));
    }

    #[test]
    fn isolated_account_refresh_never_selects_a_microsoft_account() {
        let offline = crate::offline::create_profile("TestPlayer").unwrap();
        let microsoft = Account::from(MicrosoftAccountSummary {
            id: "microsoft-account-id".to_string(),
            account_type: "microsoft".to_string(),
            display_name: "MicrosoftPlayer".to_string(),
            minecraft_profile: Some(super::MinecraftProfileSummary {
                id: "0123456789abcdef0123456789abcdef".to_string(),
                name: "MicrosoftPlayer".to_string(),
                avatar_url: None,
            }),
            requires_reauthentication: false,
            microsoft_expires_at: u64::MAX,
            minecraft_expires_at: u64::MAX,
        });
        let mut state = AccountState {
            accounts: vec![microsoft.clone(), offline.clone().into()],
            active_account_id: Some(microsoft.id().to_string()),
        };

        assert!(state.ensure_usable_active_account(false));
        assert_eq!(
            state.active_account_id.as_deref(),
            Some(offline.id.as_str())
        );
    }

    #[test]
    fn account_refresh_uses_the_existing_expiry_safety_margin() {
        assert!(token_needs_refresh(1_300, 1_000));
        assert!(!token_needs_refresh(1_301, 1_000));
    }

    #[test]
    fn pkce_verifier_and_s256_challenge_are_well_formed() {
        let pair = create_pkce_pair().unwrap();
        assert!(pair.verifier.len() >= 43);
        assert_eq!(
            URL_SAFE_NO_PAD.encode(Sha256::digest(pair.verifier.as_bytes())),
            pair.challenge
        );
        assert!(!pair.verifier.contains('='));
    }

    #[test]
    fn minecraft_oauth_uses_consumer_endpoints_and_only_xbox_scopes() {
        assert_eq!(
            AUTHORIZE_ENDPOINT,
            "https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize"
        );
        assert_eq!(
            TOKEN_ENDPOINT,
            "https://login.microsoftonline.com/consumers/oauth2/v2.0/token"
        );
        assert_eq!(OAUTH_SCOPES, "XboxLive.signin offline_access");
        assert!(!OAUTH_SCOPES.contains("openid"));
        assert!(!OAUTH_SCOPES.contains("profile"));
        assert!(!OAUTH_SCOPES.contains("User.Read"));
    }

    #[test]
    fn minecraft_services_profile_429_preserves_endpoint_and_retry_after() {
        let endpoint = "https://api.minecraftservices.com/minecraft/profile";
        let failure = service_response_failure(
            "Minecraft Java profile lookup",
            "GET",
            endpoint,
            reqwest::StatusCode::TOO_MANY_REQUESTS,
            &json!({}),
            Some(12_000),
        );

        assert!(matches!(failure, AuthFailure::RateLimited { .. }));
        assert!(!failure.requires_reauthentication());
        let message = failure.safe_message();
        assert!(message.contains(endpoint));
        assert!(message.contains("FABLE_RATE_LIMIT:"));
        assert!(message.contains("12000"));
    }

    #[test]
    fn authorization_code_exchange_keeps_required_values_exact() {
        let fields = authorization_code_token_fields(
            "code-from-callback%2Funtouched",
            "http://localhost:49152",
            "the-original-pkce-verifier",
        );
        assert_eq!(fields.len(), 5);
        assert!(fields.contains(&("grant_type", "authorization_code")));
        assert!(fields.contains(&("client_id", CLIENT_ID)));
        assert!(fields.contains(&("code", "code-from-callback%2Funtouched")));
        assert!(fields.contains(&("redirect_uri", "http://localhost:49152")));
        assert!(fields.contains(&("code_verifier", "the-original-pkce-verifier")));
        assert!(!fields.iter().any(|(name, _)| *name == "client_secret"));
        assert!(!fields.iter().any(|(name, _)| *name == "scope"));
    }

    #[tokio::test]
    async fn localhost_callback_listener_accepts_ipv4_and_ipv6_loopback() {
        let (ipv4_listener, ipv6_listener, port) = bind_callback_listeners().await.unwrap();
        let addresses = [
            ipv4_listener.local_addr().unwrap(),
            ipv6_listener.local_addr().unwrap(),
        ];
        assert!(addresses.iter().all(|address| address.port() == port));

        let cancellation = CancellationToken::new();
        let callback = tokio::spawn(wait_for_callback(
            ipv4_listener,
            ipv6_listener,
            "expected-state".to_string(),
            cancellation.clone(),
        ));
        for address in addresses {
            let mut stream = TcpStream::connect(address).await.unwrap();
            let request = format!("GET /invalid HTTP/1.1\r\nHost: localhost:{port}\r\n\r\n");
            stream.write_all(request.as_bytes()).await.unwrap();
            let mut response = Vec::new();
            stream.read_to_end(&mut response).await.unwrap();
            assert!(String::from_utf8_lossy(&response).starts_with("HTTP/1.1 400 Bad Request"));
        }
        cancellation.cancel();
        assert!(tokio::time::timeout(Duration::from_secs(2), callback)
            .await
            .unwrap()
            .unwrap()
            .unwrap_err()
            .contains("cancelled"));
    }

    #[test]
    fn state_validation_requires_exact_bytes() {
        assert!(validate_state("state-value", "state-value"));
        assert!(!validate_state("state-value", "state-valuf"));
        assert!(!validate_state("state-value", "state"));
    }

    #[test]
    fn callback_parser_accepts_only_valid_localhost_state_and_code() {
        let request = "GET /?code=authorization-code&state=expected HTTP/1.1\r\nHost: localhost:49152\r\n\r\n";
        assert_eq!(
            parse_callback(request, "expected").unwrap().code,
            "authorization-code"
        );
        assert!(matches!(
            parse_callback(
                "GET /?code=c&state=other HTTP/1.1\r\nHost: localhost:49152\r\n\r\n",
                "expected"
            ),
            Err(CallbackError::InvalidState)
        ));
        assert!(matches!(
            parse_callback(
                "POST /?code=c&state=expected HTTP/1.1\r\nHost: localhost:49152\r\n\r\n",
                "expected"
            ),
            Err(CallbackError::Malformed)
        ));
    }

    #[test]
    fn callback_error_and_malformed_query_are_not_treated_as_success() {
        assert!(matches!(
            parse_callback("GET /?error=access_denied&state=expected HTTP/1.1\r\nHost: localhost:49152\r\n\r\n", "expected"),
            Err(CallbackError::Denied)
        ));
        assert!(matches!(
            parse_callback(
                "GET /?error=server_error&state=expected HTTP/1.1\r\nHost: localhost:49152\r\n\r\n",
                "expected"
            ),
            Err(CallbackError::Failed)
        ));
        assert!(matches!(
            parse_callback(
                "GET /?code=c&code=d&state=expected HTTP/1.1\r\nHost: localhost:49152\r\n\r\n",
                "expected"
            ),
            Err(CallbackError::Malformed)
        ));
        assert!(matches!(
            parse_callback(
                "GET /?code=c HTTP/1.1\r\nHost: localhost:49152\r\n\r\n",
                "expected"
            ),
            Err(CallbackError::InvalidState)
        ));
    }

    #[test]
    fn callback_pages_are_branded_local_and_never_include_oauth_values() {
        let code = "authorization-code-must-not-appear";
        let state = "state-value-must-not-appear";
        let access_token = "access-token-must-not-appear";
        for page in [
            CallbackPage::Success,
            CallbackPage::Cancelled,
            CallbackPage::Failed,
            CallbackPage::Invalid,
        ] {
            let html = callback_page_html(page);
            assert!(html.contains("Fable Launcher"));
            assert!(html.contains("data:image/jpeg;base64,"));
            assert!(!html.contains("https://"));
            assert!(!html.contains(code));
            assert!(!html.contains(state));
            assert!(!html.contains(access_token));
        }
        let success = callback_http_response("200 OK", CallbackPage::Success);
        assert!(success.starts_with("HTTP/1.1 200 OK\r\n"));
        assert!(success.contains("Cache-Control: no-store"));
        assert!(success.contains("Referrer-Policy: no-referrer"));
        assert!(success.contains("Sign-in complete"));
        assert!(success.contains(
            "Your Microsoft sign-in has been received. You can return to Fable Launcher."
        ));
        let failure = callback_http_response("400 Bad Request", CallbackPage::Invalid);
        assert!(failure.starts_with("HTTP/1.1 400 Bad Request\r\n"));
        assert!(failure.contains("Sign-in response invalid"));
        assert!(!CALLBACK_RECEIVED_LOG.contains(code));
        assert!(!CALLBACK_RECEIVED_LOG.contains(state));
        assert!(!CALLBACK_RECEIVED_LOG.contains(access_token));
    }

    #[test]
    fn credential_values_split_below_windows_password_limit_without_data_loss() {
        let token = "t".repeat(CREDENTIAL_CHUNK_UTF16_UNITS * 2 + 31);
        let parts = split_credential(&token).unwrap();
        assert_eq!(parts.concat(), token);
        assert_eq!(parts.len(), 3);
        assert!(parts
            .iter()
            .all(|part| part.encode_utf16().count() <= CREDENTIAL_CHUNK_UTF16_UNITS));

        let unicode_token = "🔐".repeat(CREDENTIAL_CHUNK_UTF16_UNITS);
        let unicode_parts = split_credential(&unicode_token).unwrap();
        assert_eq!(unicode_parts.concat(), unicode_token);
        assert!(unicode_parts
            .iter()
            .all(|part| part.encode_utf16().count() <= CREDENTIAL_CHUNK_UTF16_UNITS));

        let oversized = "x".repeat(CREDENTIAL_CHUNK_UTF16_UNITS * MAX_CREDENTIAL_CHUNKS + 1);
        assert!(split_credential(&oversized).is_err());
    }

    #[test]
    fn failed_secure_storage_does_not_publish_or_select_the_new_account() {
        let offline = crate::offline::create_profile("ExistingPlayer").unwrap();
        let mut state = AccountState {
            accounts: vec![offline.clone().into()],
            active_account_id: Some(offline.id),
        };
        let initial_state = state.clone();
        let new_account = MicrosoftAccountSummary {
            id: "microsoft-account-id".to_string(),
            account_type: "microsoft".to_string(),
            display_name: "MicrosoftPlayer".to_string(),
            minecraft_profile: None,
            requires_reauthentication: false,
            microsoft_expires_at: 1_800_000_000,
            minecraft_expires_at: 1_800_000_000,
        };

        let result = commit_microsoft_account(&mut state, new_account, || {
            Err("secure storage failed".to_string())
        });

        assert!(result.is_err());
        assert_eq!(state, initial_state);
    }

    #[test]
    fn successful_secure_storage_publishes_and_selects_the_account() {
        let mut state = AccountState::default();
        let account = MicrosoftAccountSummary {
            id: "stored-microsoft-account".to_string(),
            account_type: "microsoft".to_string(),
            display_name: "StoredPlayer".to_string(),
            minecraft_profile: None,
            requires_reauthentication: false,
            microsoft_expires_at: 1_800_000_000,
            minecraft_expires_at: 1_800_000_000,
        };
        let mut stored = false;

        commit_microsoft_account(&mut state, account, || {
            stored = true;
            Ok(())
        })
        .unwrap();

        assert!(stored);
        assert_eq!(state.accounts.len(), 1);
        assert_eq!(
            state.active_account_id.as_deref(),
            Some("stored-microsoft-account")
        );
    }

    #[cfg(windows)]
    #[test]
    fn windows_credential_storage_round_trips_long_tokens_securely() {
        use super::{delete_credentials, load_credentials, store_credentials, StoredCredentials};

        let account_id = uuid::Uuid::new_v4().to_string();
        let credentials = StoredCredentials {
            microsoft_access_token: "m".repeat(2_800),
            microsoft_refresh_token: "r".repeat(3_100),
            microsoft_expires_at: 1_800_000_000,
            minecraft_access_token: "c".repeat(3_500),
            minecraft_expires_at: 1_800_000_000,
        };
        let summary = MicrosoftAccountSummary {
            id: account_id.clone(),
            account_type: "microsoft".to_string(),
            display_name: "StorageTest".to_string(),
            minecraft_profile: None,
            requires_reauthentication: false,
            microsoft_expires_at: credentials.microsoft_expires_at,
            minecraft_expires_at: credentials.minecraft_expires_at,
        };
        let result = (|| {
            store_credentials(&account_id, &credentials)?;
            let restored = load_credentials(&summary)?
                .ok_or_else(|| "Stored test credentials were not found.".to_string())?;
            if restored.microsoft_access_token != credentials.microsoft_access_token
                || restored.microsoft_refresh_token != credentials.microsoft_refresh_token
                || restored.minecraft_access_token != credentials.minecraft_access_token
            {
                return Err("Stored test credentials did not round-trip.".to_string());
            }
            Ok(())
        })();
        let cleanup_result = delete_credentials(&account_id);

        assert!(result.is_ok(), "credential round-trip failed: {result:?}");
        assert!(cleanup_result.is_ok(), "test credential cleanup failed");
    }

    #[cfg(windows)]
    #[test]
    fn windows_keyring_reports_the_credential_blob_limit_before_write() {
        let entry = keyring::Entry::new("FableLauncher.AuthLimitTest", "synthetic-token").unwrap();
        let oversized = "x".repeat(1_281);
        let error = entry.set_password(&oversized).unwrap_err();

        assert!(matches!(&error, keyring::Error::TooLong(_, 2_560)));
        let message =
            super::credential_store_error("write", "microsoft-access", Some(&oversized), &error);
        assert!(!message.contains(&oversized));
    }

    #[test]
    fn token_expiry_calculation_saturates_and_tracks_duration() {
        assert_eq!(token_expiration(1_000, 3_600), 4_600);
        assert_eq!(token_expiration(u64::MAX - 1, 10), u64::MAX);
    }

    #[test]
    fn account_state_serialization_never_contains_credentials() {
        let state = AccountState {
            accounts: vec![MicrosoftAccountSummary {
                id: "account-id".into(),
                account_type: "microsoft".into(),
                display_name: "Player".into(),
                minecraft_profile: None,
                requires_reauthentication: false,
                microsoft_expires_at: 1_800_000_000,
                minecraft_expires_at: 1_800_000_000,
            }
            .into()],
            active_account_id: Some("account-id".into()),
        };
        let encoded = serde_json::to_string(&state).unwrap();
        assert!(encoded.contains("Player"));
        assert!(!encoded.contains("access_token"));
        assert!(!encoded.contains("refresh_token"));
        assert!(!encoded.contains("minecraft_access_token"));
    }

    #[test]
    fn account_state_selection_and_removal_are_safe_model_transitions() {
        let mut state: AccountState = serde_json::from_value(json!({
            "accounts":[{"id":"one","accountType":"microsoft","displayName":"One","minecraftProfile":null,"requiresReauthentication":false}],
            "activeAccountId":"one"
        })).unwrap();
        assert_eq!(state.active_account_id.as_deref(), Some("one"));
        assert!(state.select("unknown").is_err());
        let offline = crate::offline::create_profile("OfflineA").unwrap();
        state.accounts.push(offline.clone().into());
        state.select(&offline.id).unwrap();
        assert!(matches!(state.remove("one"), Ok(Account::Microsoft { .. })));
        assert_eq!(state.accounts.len(), 1);
        assert_eq!(
            state.active_account_id.as_deref(),
            Some(offline.id.as_str())
        );
        assert!(state.remove("one").is_err());
        state.remove(&offline.id).unwrap();
        assert_eq!(state.active_account_id, None);
    }

    #[test]
    fn saved_profile_limit_allows_existing_reauthentication_and_blocks_new_profiles() {
        assert_eq!(MAX_SAVED_ACCOUNTS, 5);
        let mut state = AccountState::default();
        for index in 0..MAX_SAVED_ACCOUNTS {
            state.accounts.push(Account::from(MicrosoftAccountSummary {
                id: format!("existing-{index}"),
                account_type: "microsoft".to_string(),
                display_name: format!("Existing {index}"),
                minecraft_profile: Some(MinecraftProfileSummary {
                    id: format!("{index:032x}"),
                    name: format!("Player{index}"),
                    avatar_url: None,
                }),
                requires_reauthentication: false,
                microsoft_expires_at: u64::MAX,
                minecraft_expires_at: u64::MAX,
            }));
        }

        assert!(ensure_account_can_be_added(&state, "existing-2").is_ok());
        assert!(ensure_account_can_be_added(&state, "new-profile").is_err());

        state.accounts.remove(0);
        assert!(ensure_account_can_be_added(&state, "new-profile").is_ok());
    }

    #[tokio::test]
    async fn concurrent_profile_additions_observe_the_shared_limit() {
        let state = Arc::new(tokio::sync::Mutex::new(AccountState {
            accounts: (0..4)
                .map(|index| Account::from(MicrosoftAccountSummary {
                    id: format!("existing-{index}"),
                    account_type: "microsoft".to_string(),
                    display_name: format!("Existing {index}"),
                    minecraft_profile: Some(MinecraftProfileSummary {
                        id: format!("{index:032x}"),
                        name: format!("Player{index}"),
                        avatar_url: None,
                    }),
                    requires_reauthentication: false,
                    microsoft_expires_at: u64::MAX,
                    minecraft_expires_at: u64::MAX,
                }))
                .collect(),
            active_account_id: Some("existing-0".to_string()),
        }));

        let first_state = Arc::clone(&state);
        let first = tokio::spawn(async move {
            let mut state = first_state.lock().await;
            if ensure_account_can_be_added(&state, "new-a").is_ok() {
                state.accounts.push(Account::from(MicrosoftAccountSummary {
                    id: "new-a".to_string(),
                    account_type: "microsoft".to_string(),
                    display_name: "New A".to_string(),
                    minecraft_profile: None,
                    requires_reauthentication: false,
                    microsoft_expires_at: u64::MAX,
                    minecraft_expires_at: u64::MAX,
                }));
                true
            } else {
                false
            }
        });
        let second_state = Arc::clone(&state);
        let second = tokio::spawn(async move {
            let mut state = second_state.lock().await;
            if ensure_account_can_be_added(&state, "new-b").is_ok() {
                state.accounts.push(Account::from(MicrosoftAccountSummary {
                    id: "new-b".to_string(),
                    account_type: "microsoft".to_string(),
                    display_name: "New B".to_string(),
                    minecraft_profile: None,
                    requires_reauthentication: false,
                    microsoft_expires_at: u64::MAX,
                    minecraft_expires_at: u64::MAX,
                }));
                true
            } else {
                false
            }
        });

        let (first_added, second_added) = tokio::join!(first, second);
        assert_eq!(first_added.unwrap() as u8 + second_added.unwrap() as u8, 1);
        assert_eq!(state.lock().await.accounts.len(), 5);
    }

    #[test]
    fn saved_profile_limit_preserves_existing_users_above_the_limit() {
        let mut state = AccountState::default();
        for index in 0..13 {
            state.accounts.push(Account::from(MicrosoftAccountSummary {
                id: format!("existing-{index}"),
                account_type: "microsoft".to_string(),
                display_name: format!("Existing {index}"),
                minecraft_profile: Some(MinecraftProfileSummary {
                    id: format!("{index:032x}"),
                    name: format!("Player{index}"),
                    avatar_url: None,
                }),
                requires_reauthentication: false,
                microsoft_expires_at: u64::MAX,
                minecraft_expires_at: u64::MAX,
            }));
        }

        assert!(ensure_account_can_be_added(&state, "existing-12").is_ok());
        assert!(ensure_account_can_be_added(&state, "new-profile").is_err());
    }

    #[test]
    fn offline_accounts_append_deduplicate_and_restore_active_selection() {
        let mut state = AccountState::default();
        let first = state.add_offline(crate::offline::create_profile("PlayerOne").unwrap());
        let second = state.add_offline(crate::offline::create_profile("PlayerTwo").unwrap());
        let duplicate = state.add_offline(crate::offline::create_profile("playerone").unwrap());
        assert_eq!(state.accounts.len(), 2);
        assert_eq!(duplicate.id, first.id);
        assert_eq!(duplicate.username, first.username);
        assert_eq!(state.active_account_id.as_deref(), Some(first.id.as_str()));

        state.active_account_id = Some("missing-account".into());
        assert!(state.ensure_active_account());
        assert_eq!(state.active_account_id.as_deref(), Some(first.id.as_str()));
        state.select(&second.id).unwrap();
        state.remove(&second.id).unwrap();
        assert_eq!(state.accounts.len(), 1);
        assert_eq!(state.active_account_id.as_deref(), Some(first.id.as_str()));
    }

    #[test]
    fn minecraft_entitlements_and_profiles_parse_real_response_shapes() {
        let entitlements: MinecraftEntitlements = serde_json::from_value(json!({
            "items":[{"name":"product_minecraft","signature":"signature"}]
        }))
        .unwrap();
        assert!(has_java_entitlement(&entitlements));
        let no_java: MinecraftEntitlements =
            serde_json::from_value(json!({"items":[{"name":"minecraft_dungeons"}]})).unwrap();
        assert!(!has_java_entitlement(&no_java));
        let profile: MinecraftProfileResponse = serde_json::from_value(json!({
            "id":"0123456789abcdef0123456789abcdef","name":"Player_1",
            "skins":[{"id":"skin-id","state":"ACTIVE","url":"https://textures.minecraft.net/texture/abc","variant":"CLASSIC"}],"capes":[]
        })).unwrap();
        assert!(validate_minecraft_profile(&profile).is_ok());
        let invalid: MinecraftProfileResponse =
            serde_json::from_value(json!({"id":"bad","name":"Player"})).unwrap();
        assert!(validate_minecraft_profile(&invalid).is_err());
    }

    #[test]
    fn xbox_and_xsts_token_claims_parse_official_shape() {
        let response: XboxTokenResponse = serde_json::from_value(json!({
            "IssueInstant":"2025-01-01T00:00:00.0000000Z","NotAfter":"2025-01-01T01:00:00.0000000Z",
            "Token":"xsts-token","DisplayClaims":{"xui":[{"uhs":"user-hash","gtg":"Player"}]}
        }))
        .unwrap();
        assert_eq!(response.token, "xsts-token");
        assert_eq!(response.display_claims.xui[0].uhs, "user-hash");
    }

    #[test]
    fn oauth_error_response_uses_only_provider_error_code() {
        let response: OAuthErrorResponse = serde_json::from_value(json!({
            "error":"invalid_grant",
            "error_description":"AADSTS50011: redirect_uri mismatch; code=do-not-leak-this",
            "error_codes":[9002327],
            "trace_id":"11223344-5566-7788-99aa-bbccddeeff00",
            "correlation_id":"00112233-4455-6677-8899-aabbccddeeff"
        }))
        .unwrap();
        assert_eq!(response.error, "invalid_grant");
        let safe_message = classify_oauth_error(
            &response,
            reqwest::StatusCode::BAD_REQUEST,
            "authorization code exchange",
        )
        .safe_message();
        assert!(safe_message.contains("HTTP 400"));
        assert!(safe_message.contains("OAuth error: invalid_grant"));
        assert!(safe_message.contains("AADSTS50011"));
        assert!(safe_message.contains("code=[redacted]"));
        assert!(safe_message.contains("error_codes: 9002327"));
        assert!(safe_message.contains("trace_id: 11223344-5566-7788-99aa-bbccddeeff00"));
        assert!(safe_message.contains("correlation_id: 00112233-4455-6677-8899-aabbccddeeff"));
        assert!(!safe_message.contains("do-not-leak-this"));
        let generic_response: OAuthErrorResponse = serde_json::from_value(json!({
            "error":"provider_error",
            "error_description":"refresh_token=do-not-leak-this"
        }))
        .unwrap();
        let generic_error = classify_oauth_error(
            &generic_response,
            reqwest::StatusCode::BAD_REQUEST,
            "authorization code exchange",
        )
        .safe_message();
        assert!(!generic_error.contains("do-not-leak-this"));
        assert!(generic_error.contains("refresh_token=[redacted]"));
    }

    #[test]
    fn auth_diagnostic_redaction_covers_credentials_and_cookie_fields() {
        let sanitized = super::sanitize_auth_detail(
            "client_secret=plain-s3cr3t client_assertion=assertion-value id_token=idtoken-value \
             \nAuthorization: Bearer bearer-value\nCookie: session=cookie-value; other=other-value \
             \nSet-Cookie: refresh=refresh-value; HttpOnly\n\
             {\"authorization\":\"Bearer json-bearer-value\",\"cookie\":\"sid=json-cookie; other=json-other\"} \
             authorization_code=auth-code-value RpsTicket=bearer-ticket-value",
        );
        for secret in [
            "plain-s3cr3t",
            "assertion-value",
            "idtoken-value",
            "cookie-value",
            "other-value",
            "refresh-value",
            "bearer-value",
            "json-bearer-value",
            "json-cookie",
            "json-other",
            "auth-code-value",
            "bearer-ticket-value",
        ] {
            assert!(!sanitized.contains(secret));
        }
        assert!(sanitized.contains("client_secret=[redacted]"));
        assert!(sanitized.contains("client_assertion=[redacted]"));
        assert!(sanitized.contains("Cookie=[redacted]"));
    }

    #[test]
    fn auth_diagnostic_endpoint_omits_query_and_fragment() {
        let endpoint = super::endpoint_host_path(
            "https://login.example.test/oauth/token?code=secret#fragment",
        );
        assert_eq!(endpoint, "https://login.example.test/oauth/token");
    }

    #[test]
    fn offline_launch_requires_a_valid_configured_username() {
        let profile = crate::offline::create_profile("PlayerOne").unwrap();
        let account = Account::from(profile);
        let launch_profile = launch_profile_for_account(&account, None).unwrap();
        assert_eq!(launch_profile.user_type, "legacy");
        assert_eq!(launch_profile.access_token, "0");

        let missing_username = Account::Offline {
            id: String::new(),
            username: String::new(),
            uuid: String::new(),
        };
        assert_eq!(
            launch_profile_for_account(&missing_username, None).unwrap_err(),
            "Configure an offline username before launching."
        );
    }

    #[test]
    fn microsoft_launch_uses_verified_profile_and_requires_a_real_session_token() {
        let account = Account::from(MicrosoftAccountSummary {
            id: "xbox-account".to_string(),
            account_type: "microsoft".to_string(),
            display_name: "Account".to_string(),
            minecraft_profile: Some(super::MinecraftProfileSummary {
                id: "0123456789abcdef0123456789abcdef".to_string(),
                name: "Player_1".to_string(),
                avatar_url: None,
            }),
            requires_reauthentication: false,
            microsoft_expires_at: 0,
            minecraft_expires_at: 0,
        });
        let launch_profile =
            launch_profile_for_account(&account, Some("real-session-token".to_string())).unwrap();
        assert_eq!(launch_profile.username, "Player_1");
        assert_eq!(launch_profile.uuid, "01234567-89ab-cdef-0123-456789abcdef");
        assert_eq!(launch_profile.access_token, "real-session-token");
        assert_eq!(launch_profile.user_type, "msa");
        assert!(launch_profile_for_account(&account, None)
            .unwrap_err()
            .contains("Sign in again"));
    }

    #[test]
    fn microsoft_launch_requires_reauthentication_when_session_is_expired() {
        let account = Account::Microsoft {
            id: "xbox-account".to_string(),
            display_name: "Account".to_string(),
            minecraft_profile: Some(super::MinecraftProfileSummary {
                id: "0123456789abcdef0123456789abcdef".to_string(),
                name: "Player_1".to_string(),
                avatar_url: None,
            }),
            requires_reauthentication: true,
            microsoft_expires_at: 0,
            minecraft_expires_at: 0,
        };
        assert!(launch_profile_for_account(&account, None)
            .unwrap_err()
            .contains("sign in again"));
    }

    #[test]
    fn resolving_launch_profile_does_not_change_selected_account() {
        let mut state = AccountState::default();
        let offline = crate::offline::create_profile("OfflineUser").unwrap();
        let microsoft = Account::from(MicrosoftAccountSummary {
            id: "xbox-account".to_string(),
            account_type: "microsoft".to_string(),
            display_name: "Account".to_string(),
            minecraft_profile: Some(super::MinecraftProfileSummary {
                id: "0123456789abcdef0123456789abcdef".to_string(),
                name: "Player_1".to_string(),
                avatar_url: None,
            }),
            requires_reauthentication: false,
            microsoft_expires_at: 0,
            minecraft_expires_at: 0,
        });
        state.accounts.push(Account::from(offline));
        state.accounts.push(microsoft.clone());
        state.active_account_id = Some(microsoft.id().to_string());

        let selected = super::selected_launch_account(&state).unwrap();
        let resolved =
            launch_profile_for_account(selected, Some("real-session-token".to_string())).unwrap();

        assert_eq!(resolved.account_id, "xbox-account");
        assert_eq!(state.active_account_id.as_deref(), Some("xbox-account"));
    }
}
