use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use serde::de::Deserializer;
use serde::{de, Deserialize, Serialize};
use serde_json::{Map, Value};
use serde_json_canonicalizer::to_vec as canonicalize_json;
use std::collections::{BTreeMap, BTreeSet};
use std::time::SystemTime;
use url::Url;

use crate::inno_pipeline::{
    validate_freshness, FreshnessError, FreshnessPolicy, ReplayError, ReplayState,
};

pub const PRODUCT_ID: &str = "com.fablelauncher.app";
const MAX_INSTALLER_SIZE: u64 = 512 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Channel {
    Beta,
    Stable,
}

impl Channel {
    fn as_str(self) -> &'static str {
        match self {
            Self::Beta => "beta",
            Self::Stable => "stable",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Architecture {
    X86_64,
}

impl Architecture {
    fn as_str(self) -> &'static str {
        match self {
            Self::X86_64 => "x86_64",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct InnoManifest {
    pub schema_version: u32,
    pub product: String,
    pub channel: String,
    pub version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issued_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub release_sequence: Option<u64>,
    pub platform: String,
    pub architecture: String,
    pub installer: InstallerMetadata,
    pub signature: ManifestSignature,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct InstallerMetadata {
    pub url: String,
    pub size: u64,
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct ManifestSignature {
    pub algorithm: String,
    pub key_id: String,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedManifest {
    pub manifest: InnoManifest,
}

#[derive(Debug)]
pub enum ManifestError {
    InvalidJson(String),
    DuplicateKey(String),
    UnsupportedSchema(u32),
    InvalidSignatureEncoding,
    UnknownKey(String),
    RevokedKey(String),
    TestOnlyKey(String),
    UnsupportedAlgorithm(String),
    InvalidSignature,
    InvalidField(&'static str),
    WrongValue(&'static str),
    InvalidVersion,
    VersionNotNewer,
    InvalidUrl,
    UnapprovedHost,
    InvalidSize,
    InvalidDigest,
    CanonicalizationFailed,
    Freshness(FreshnessError),
    Replay(ReplayError),
}

impl std::fmt::Display for ManifestError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidJson(message) => write!(formatter, "invalid manifest JSON: {message}"),
            Self::DuplicateKey(key) => write!(formatter, "duplicate manifest key: {key}"),
            Self::UnsupportedSchema(version) => {
                write!(formatter, "unsupported manifest schema: {version}")
            }
            Self::InvalidSignatureEncoding => {
                formatter.write_str("invalid manifest signature encoding")
            }
            Self::UnknownKey(key) => write!(formatter, "unknown manifest signing key: {key}"),
            Self::RevokedKey(key) => write!(formatter, "revoked manifest signing key: {key}"),
            Self::TestOnlyKey(key) => write!(formatter, "test-only manifest signing key: {key}"),
            Self::UnsupportedAlgorithm(algorithm) => {
                write!(formatter, "unsupported signature algorithm: {algorithm}")
            }
            Self::InvalidSignature => formatter.write_str("manifest signature verification failed"),
            Self::InvalidField(field) => write!(formatter, "invalid manifest field: {field}"),
            Self::WrongValue(field) => {
                write!(formatter, "manifest field has an unexpected value: {field}")
            }
            Self::InvalidVersion => formatter.write_str("invalid manifest version"),
            Self::VersionNotNewer => {
                formatter.write_str("manifest version is not newer than the installed version")
            }
            Self::InvalidUrl => formatter.write_str("invalid installer URL"),
            Self::UnapprovedHost => formatter.write_str("installer host is not approved"),
            Self::InvalidSize => {
                formatter.write_str("installer size is outside the permitted range")
            }
            Self::InvalidDigest => formatter.write_str("installer SHA-256 digest is invalid"),
            Self::CanonicalizationFailed => formatter.write_str("manifest canonicalization failed"),
            Self::Freshness(error) => write!(formatter, "manifest freshness rejected: {error:?}"),
            Self::Replay(error) => write!(formatter, "manifest replay rejected: {error:?}"),
        }
    }
}

impl std::error::Error for ManifestError {}

#[derive(Debug, Clone, Copy)]
pub struct ValidationPolicy<'a> {
    pub channel: Channel,
    pub architecture: Architecture,
    pub installed_version: &'a str,
    pub approved_hosts: &'a [&'a str],
}

#[derive(Debug, Default, Clone)]
pub struct TrustedKeySet {
    active: BTreeMap<String, VerifyingKey>,
    revoked: BTreeSet<String>,
    test_only: BTreeSet<String>,
}

impl TrustedKeySet {
    pub fn from_active(active: BTreeMap<String, VerifyingKey>) -> Self {
        Self {
            active,
            revoked: BTreeSet::new(),
            test_only: BTreeSet::new(),
        }
    }

    pub fn with_revoked(mut self, key_ids: impl IntoIterator<Item = String>) -> Self {
        self.revoked.extend(key_ids);
        self
    }

    pub fn with_test_only(mut self, key_ids: impl IntoIterator<Item = String>) -> Self {
        self.test_only.extend(key_ids);
        self
    }

    pub(crate) fn get(&self, key_id: &str) -> Result<&VerifyingKey, ManifestError> {
        if self.revoked.contains(key_id) {
            return Err(ManifestError::RevokedKey(key_id.to_string()));
        }
        if self.test_only.contains(key_id) {
            return Err(ManifestError::TestOnlyKey(key_id.to_string()));
        }
        self.active
            .get(key_id)
            .ok_or_else(|| ManifestError::UnknownKey(key_id.to_string()))
    }
}

pub fn verify_and_validate(
    bytes: &[u8],
    policy: ValidationPolicy<'_>,
    trusted_keys: &BTreeMap<String, VerifyingKey>,
) -> Result<VerifiedManifest, ManifestError> {
    verify_and_validate_with_trust_set(
        bytes,
        policy,
        &TrustedKeySet::from_active(trusted_keys.clone()),
    )
}

pub fn verify_and_validate_with_trust_set(
    bytes: &[u8],
    policy: ValidationPolicy<'_>,
    trusted_keys: &TrustedKeySet,
) -> Result<VerifiedManifest, ManifestError> {
    let manifest = verify_signature_and_parse(bytes, trusted_keys)?;
    validate_manifest(&manifest, policy, false).map(|()| VerifiedManifest { manifest })
}

pub fn verify_and_validate_production(
    bytes: &[u8],
    policy: ValidationPolicy<'_>,
    trusted_keys: &TrustedKeySet,
    now: SystemTime,
    freshness_policy: FreshnessPolicy,
    replay_state: &mut ReplayState,
) -> Result<VerifiedManifest, ManifestError> {
    let manifest = verify_signature_and_parse(bytes, trusted_keys)?;
    if manifest.schema_version != 2 {
        return Err(ManifestError::UnsupportedSchema(manifest.schema_version));
    }
    validate_manifest(&manifest, policy, true)?;
    validate_freshness(&manifest, now, freshness_policy).map_err(ManifestError::Freshness)?;
    replay_state
        .accept(&manifest, policy.installed_version)
        .map_err(ManifestError::Replay)?;
    Ok(VerifiedManifest { manifest })
}

fn verify_signature_and_parse(
    bytes: &[u8],
    trusted_keys: &TrustedKeySet,
) -> Result<InnoManifest, ManifestError> {
    let value = parse_without_duplicate_keys(bytes)?;
    let object = value
        .as_object()
        .ok_or(ManifestError::InvalidField("manifest"))?;
    let signature_value = object
        .get("signature")
        .and_then(Value::as_object)
        .ok_or(ManifestError::InvalidField("signature"))?;
    let key_id = signature_value
        .get("keyId")
        .and_then(Value::as_str)
        .ok_or(ManifestError::InvalidField("signature.keyId"))?;
    let algorithm = signature_value
        .get("algorithm")
        .and_then(Value::as_str)
        .ok_or(ManifestError::InvalidField("signature.algorithm"))?;
    if algorithm != "ed25519" {
        return Err(ManifestError::UnsupportedAlgorithm(algorithm.to_string()));
    }
    let key = trusted_keys.get(key_id)?;
    let signature_text = signature_value
        .get("value")
        .and_then(Value::as_str)
        .ok_or(ManifestError::InvalidField("signature.value"))?;
    let signature_bytes = BASE64
        .decode(signature_text)
        .map_err(|_| ManifestError::InvalidSignatureEncoding)?;
    let signature = Signature::from_slice(&signature_bytes)
        .map_err(|_| ManifestError::InvalidSignatureEncoding)?;
    let mut signed_object = object.clone();
    signed_object.remove("signature");
    let signed_bytes = canonicalize_json(&Value::Object(signed_object))
        .map_err(|_| ManifestError::CanonicalizationFailed)?;
    key.verify(&signed_bytes, &signature)
        .map_err(|_| ManifestError::InvalidSignature)?;
    serde_json::from_value(value).map_err(|error| ManifestError::InvalidJson(error.to_string()))
}

fn validate_manifest(
    manifest: &InnoManifest,
    policy: ValidationPolicy<'_>,
    require_production_fields: bool,
) -> Result<(), ManifestError> {
    if !require_production_fields && manifest.schema_version != 1 {
        return Err(ManifestError::UnsupportedSchema(manifest.schema_version));
    }
    if require_production_fields
        && (manifest.issued_at.is_none()
            || manifest.expires_at.is_none()
            || manifest.release_sequence.is_none())
    {
        return Err(ManifestError::InvalidField("production freshness metadata"));
    }
    if manifest.product != PRODUCT_ID {
        return Err(ManifestError::WrongValue("product"));
    }
    if manifest.channel != policy.channel.as_str() {
        return Err(ManifestError::WrongValue("channel"));
    }
    if manifest.platform != "windows" {
        return Err(ManifestError::WrongValue("platform"));
    }
    if manifest.architecture != policy.architecture.as_str() {
        return Err(ManifestError::WrongValue("architecture"));
    }
    let candidate =
        semver::Version::parse(&manifest.version).map_err(|_| ManifestError::InvalidVersion)?;
    let installed = semver::Version::parse(policy.installed_version)
        .map_err(|_| ManifestError::InvalidVersion)?;
    if candidate <= installed {
        return Err(ManifestError::VersionNotNewer);
    }
    if manifest.installer.size == 0 || manifest.installer.size > MAX_INSTALLER_SIZE {
        return Err(ManifestError::InvalidSize);
    }
    if manifest.installer.sha256.len() != 64
        || !manifest
            .installer
            .sha256
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    {
        return Err(ManifestError::InvalidDigest);
    }
    let url = Url::parse(&manifest.installer.url).map_err(|_| ManifestError::InvalidUrl)?;
    if url.scheme() != "https"
        || url.username() != ""
        || url.password().is_some()
        || url.host_str().is_none()
        || url.path() == "/"
        || (url.port().is_some() && url.port() != Some(443))
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(ManifestError::InvalidUrl);
    }
    if !policy
        .approved_hosts
        .iter()
        .any(|host| Some(*host) == url.host_str())
    {
        return Err(ManifestError::UnapprovedHost);
    }
    Ok(())
}

fn parse_without_duplicate_keys(bytes: &[u8]) -> Result<Value, ManifestError> {
    let mut deserializer = serde_json::Deserializer::from_slice(bytes);
    let value = deserializer
        .deserialize_any(NoDuplicateValue)
        .map_err(|error| {
            let message = error.to_string();
            if let Some(key) = message.strip_prefix("duplicate manifest key: ") {
                ManifestError::DuplicateKey(key.split(" at line").next().unwrap_or(key).to_string())
            } else {
                ManifestError::InvalidJson(message)
            }
        })?;
    deserializer
        .end()
        .map_err(|error| ManifestError::InvalidJson(error.to_string()))?;
    Ok(value)
}

struct NoDuplicateValue;

struct NoDuplicateSeed;

impl<'de> de::DeserializeSeed<'de> for NoDuplicateSeed {
    type Value = Value;

    fn deserialize<D>(self, deserializer: D) -> Result<Value, D::Error>
    where
        D: Deserializer<'de>,
    {
        deserializer.deserialize_any(NoDuplicateValue)
    }
}

impl<'de> de::Visitor<'de> for NoDuplicateValue {
    type Value = Value;

    fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
        formatter.write_str("a JSON value")
    }

    fn visit_bool<E>(self, value: bool) -> Result<Value, E> {
        Ok(Value::Bool(value))
    }

    fn visit_i64<E>(self, value: i64) -> Result<Value, E>
    where
        E: de::Error,
    {
        Ok(Value::Number(value.into()))
    }

    fn visit_u64<E>(self, value: u64) -> Result<Value, E>
    where
        E: de::Error,
    {
        Ok(Value::Number(value.into()))
    }

    fn visit_f64<E>(self, value: f64) -> Result<Value, E>
    where
        E: de::Error,
    {
        serde_json::Number::from_f64(value)
            .map(Value::Number)
            .ok_or_else(|| de::Error::custom("non-finite number"))
    }

    fn visit_str<E>(self, value: &str) -> Result<Value, E>
    where
        E: de::Error,
    {
        Ok(Value::String(value.to_string()))
    }

    fn visit_none<E>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }

    fn visit_unit<E>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }

    fn visit_seq<A>(self, mut sequence: A) -> Result<Value, A::Error>
    where
        A: de::SeqAccess<'de>,
    {
        let mut values = Vec::new();
        while let Some(value) = sequence.next_element_seed(NoDuplicateSeed)? {
            values.push(value);
        }
        Ok(Value::Array(values))
    }

    fn visit_map<A>(self, mut map: A) -> Result<Value, A::Error>
    where
        A: de::MapAccess<'de>,
    {
        let mut values = Map::new();
        let mut keys = BTreeSet::new();
        while let Some(key) = map.next_key::<String>()? {
            if !keys.insert(key.clone()) {
                return Err(de::Error::custom(format!("duplicate manifest key: {key}")));
            }
            values.insert(key, map.next_value_seed(NoDuplicateSeed)?);
        }
        Ok(Value::Object(values))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};
    use serde_json::json;

    const KEY_ID: &str = "test-key-1";
    const APPROVED_HOSTS: &[&str] = &["updates.example.test"];

    fn signing_key() -> SigningKey {
        SigningKey::from_bytes(&[7u8; 32])
    }

    fn manifest_value() -> Value {
        json!({
            "schemaVersion": 1,
            "product": PRODUCT_ID,
            "channel": "beta",
            "version": "0.1.11",
            "platform": "windows",
            "architecture": "x86_64",
            "installer": {
                "url": "https://updates.example.test/FableLauncher-Setup.exe",
                "size": 1234,
                "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
            },
            "signature": {
                "algorithm": "ed25519",
                "keyId": KEY_ID,
                "value": ""
            }
        })
    }

    fn signed_manifest_bytes() -> Vec<u8> {
        let mut object = manifest_value().as_object().cloned().expect("object");
        object.remove("signature");
        let signature = signing_key()
            .sign(&canonicalize_json(&Value::Object(object)).expect("canonical manifest"));
        let mut manifest = manifest_value();
        manifest["signature"]["value"] = Value::String(BASE64.encode(signature.to_bytes()));
        serde_json::to_vec(&manifest).expect("manifest JSON")
    }

    fn signed_v2_manifest_bytes() -> Vec<u8> {
        let mut manifest = manifest_value();
        manifest["schemaVersion"] = json!(2);
        manifest["issuedAt"] = json!("2026-10-29T10:00:00Z");
        manifest["expiresAt"] = json!("2026-10-29T12:00:00Z");
        manifest["releaseSequence"] = json!(2);
        let mut object = manifest.as_object().cloned().expect("object");
        object.remove("signature");
        let signature = signing_key()
            .sign(&canonicalize_json(&Value::Object(object)).expect("canonical manifest"));
        manifest["signature"]["value"] = Value::String(BASE64.encode(signature.to_bytes()));
        serde_json::to_vec(&manifest).expect("manifest JSON")
    }

    fn policy() -> ValidationPolicy<'static> {
        ValidationPolicy {
            channel: Channel::Beta,
            architecture: Architecture::X86_64,
            installed_version: "0.1.10",
            approved_hosts: APPROVED_HOSTS,
        }
    }

    fn trusted_keys() -> BTreeMap<String, VerifyingKey> {
        BTreeMap::from([(KEY_ID.to_string(), signing_key().verifying_key())])
    }

    fn production_replay_state() -> ReplayState {
        ReplayState {
            product: PRODUCT_ID.to_string(),
            channel: "beta".to_string(),
            highest_sequence: 1,
            highest_version: "0.1.10".to_string(),
            artifact_sha256: "old".to_string(),
        }
    }

    #[test]
    fn verifies_deterministic_manifest() {
        let verified = verify_and_validate(&signed_manifest_bytes(), policy(), &trusted_keys())
            .expect("valid manifest");
        assert_eq!(verified.manifest.version, "0.1.11");
    }

    #[test]
    fn production_acceptance_requires_schema_v2_metadata_and_rejects_legacy_schema() {
        let trusted = TrustedKeySet::from_active(trusted_keys());
        let now = time::macros::datetime!(2026-10-29 11:00 UTC).unix_timestamp() as u64;
        let freshness = FreshnessPolicy {
            max_lifetime: std::time::Duration::from_secs(3 * 60 * 60),
            permitted_clock_skew: std::time::Duration::from_secs(60),
        };
        let mut state = production_replay_state();
        assert!(verify_and_validate_production(
            &signed_v2_manifest_bytes(),
            policy(),
            &trusted,
            std::time::UNIX_EPOCH + std::time::Duration::from_secs(now),
            freshness,
            &mut state
        )
        .is_ok());

        let mut legacy_state = production_replay_state();
        assert!(matches!(
            verify_and_validate_production(
                &signed_manifest_bytes(),
                policy(),
                &trusted,
                std::time::UNIX_EPOCH + std::time::Duration::from_secs(now),
                freshness,
                &mut legacy_state
            ),
            Err(ManifestError::UnsupportedSchema(1))
        ));
    }

    #[test]
    fn production_acceptance_rejects_missing_or_null_required_metadata() {
        let trusted = TrustedKeySet::from_active(trusted_keys());
        for field in ["issuedAt", "expiresAt", "releaseSequence"] {
            let mut value: Value =
                serde_json::from_slice(&signed_v2_manifest_bytes()).expect("JSON");
            value[field] = Value::Null;
            let mut state = production_replay_state();
            let result = verify_and_validate_production(
                &serde_json::to_vec(&value).expect("JSON"),
                policy(),
                &trusted,
                SystemTime::UNIX_EPOCH,
                FreshnessPolicy {
                    max_lifetime: std::time::Duration::from_secs(3600),
                    permitted_clock_skew: std::time::Duration::from_secs(60),
                },
                &mut state,
            );
            assert!(matches!(
                result,
                Err(ManifestError::InvalidSignature) | Err(ManifestError::Freshness(_))
            ));
        }
    }

    #[test]
    fn production_acceptance_rejects_expired_and_replayed_v2_manifests() {
        let trusted = TrustedKeySet::from_active(trusted_keys());
        let mut state = production_replay_state();
        let expired_now = time::macros::datetime!(2026-10-29 12:01 UTC).unix_timestamp() as u64;
        let freshness = FreshnessPolicy {
            max_lifetime: std::time::Duration::from_secs(3 * 60 * 60),
            permitted_clock_skew: std::time::Duration::from_secs(0),
        };
        assert!(matches!(
            verify_and_validate_production(
                &signed_v2_manifest_bytes(),
                policy(),
                &trusted,
                std::time::UNIX_EPOCH + std::time::Duration::from_secs(expired_now),
                freshness,
                &mut state
            ),
            Err(ManifestError::Freshness(FreshnessError::Expired))
        ));

        let now = time::macros::datetime!(2026-10-29 11:00 UTC).unix_timestamp() as u64;
        let mut accepted = production_replay_state();
        verify_and_validate_production(
            &signed_v2_manifest_bytes(),
            policy(),
            &trusted,
            std::time::UNIX_EPOCH + std::time::Duration::from_secs(now),
            FreshnessPolicy {
                max_lifetime: std::time::Duration::from_secs(3 * 60 * 60),
                permitted_clock_skew: std::time::Duration::from_secs(0),
            },
            &mut accepted,
        )
        .unwrap();
        assert!(matches!(
            verify_and_validate_production(
                &signed_v2_manifest_bytes(),
                policy(),
                &trusted,
                std::time::UNIX_EPOCH + std::time::Duration::from_secs(now),
                FreshnessPolicy {
                    max_lifetime: std::time::Duration::from_secs(3 * 60 * 60),
                    permitted_clock_skew: std::time::Duration::from_secs(0),
                },
                &mut accepted
            ),
            Err(ManifestError::Replay(ReplayError::SequenceRegression))
        ));
    }

    #[test]
    fn rejects_tampered_signed_field_and_signature() {
        let mut value: Value = serde_json::from_slice(&signed_manifest_bytes()).expect("JSON");
        value["version"] = Value::String("0.1.12".to_string());
        let tampered = serde_json::to_vec(&value).expect("JSON");
        assert!(matches!(
            verify_and_validate(&tampered, policy(), &trusted_keys()),
            Err(ManifestError::InvalidSignature)
        ));

        value = serde_json::from_slice(&signed_manifest_bytes()).expect("JSON");
        value["signature"]["value"] = Value::String(BASE64.encode([0u8; 64]));
        let tampered = serde_json::to_vec(&value).expect("JSON");
        assert!(matches!(
            verify_and_validate(&tampered, policy(), &trusted_keys()),
            Err(ManifestError::InvalidSignature)
        ));
    }

    #[test]
    fn rejects_duplicate_keys_before_verification() {
        let bytes = br#"{"schemaVersion":1,"schemaVersion":1}"#;
        assert!(matches!(
            verify_and_validate(bytes, policy(), &trusted_keys()),
            Err(ManifestError::DuplicateKey(key)) if key == "schemaVersion"
        ));

        let bytes = br#"{"schemaVersion":1,"product":"com.fablelauncher.app","channel":"beta","version":"0.1.11","platform":"windows","architecture":"x86_64","installer":{"url":"https://updates.example.test/FableLauncher-Setup.exe","url":"https://updates.example.test/other.exe","size":1234,"sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},"signature":{"algorithm":"ed25519","keyId":"test-key-1","value":""}}"#;
        assert!(matches!(
            verify_and_validate(bytes, policy(), &trusted_keys()),
            Err(ManifestError::DuplicateKey(key)) if key == "url"
        ));
    }

    #[test]
    fn rejects_unknown_key_and_algorithm() {
        let mut value: Value = serde_json::from_slice(&signed_manifest_bytes()).expect("JSON");
        value["signature"]["keyId"] = Value::String("unknown".to_string());
        let unknown_key = serde_json::to_vec(&value).expect("JSON");
        assert!(matches!(
            verify_and_validate(&unknown_key, policy(), &trusted_keys()),
            Err(ManifestError::UnknownKey(key)) if key == "unknown"
        ));

        value = serde_json::from_slice(&signed_manifest_bytes()).expect("JSON");
        value["signature"]["algorithm"] = Value::String("rsa".to_string());
        let unsupported = serde_json::to_vec(&value).expect("JSON");
        assert!(matches!(
            verify_and_validate(&unsupported, policy(), &trusted_keys()),
            Err(ManifestError::UnsupportedAlgorithm(algorithm)) if algorithm == "rsa"
        ));

        let mut value: Value = serde_json::from_slice(&signed_manifest_bytes()).expect("JSON");
        value["unexpected"] = Value::Bool(true);
        let mut object = value.as_object().cloned().expect("object");
        object.remove("signature");
        let signature = signing_key()
            .sign(&canonicalize_json(&Value::Object(object)).expect("canonical manifest"));
        value["signature"]["value"] = Value::String(BASE64.encode(signature.to_bytes()));
        let unknown_field = serde_json::to_vec(&value).expect("JSON");
        assert!(matches!(
            verify_and_validate(&unknown_field, policy(), &trusted_keys()),
            Err(ManifestError::InvalidJson(_))
        ));
    }

    #[test]
    fn trusted_key_set_rejects_revoked_and_test_only_keys() {
        let revoked = TrustedKeySet::from_active(trusted_keys()).with_revoked([KEY_ID.to_string()]);
        assert!(matches!(
            verify_and_validate_with_trust_set(&signed_manifest_bytes(), policy(), &revoked),
            Err(ManifestError::RevokedKey(key)) if key == KEY_ID
        ));

        let test_only =
            TrustedKeySet::from_active(trusted_keys()).with_test_only([KEY_ID.to_string()]);
        assert!(matches!(
            verify_and_validate_with_trust_set(&signed_manifest_bytes(), policy(), &test_only),
            Err(ManifestError::TestOnlyKey(key)) if key == KEY_ID
        ));
    }

    #[test]
    fn trusted_key_set_accepts_overlapping_active_rotation_keys() {
        let successor = SigningKey::from_bytes(&[8u8; 32]);
        let mut keys = trusted_keys();
        keys.insert("successor-key".to_string(), successor.verifying_key());
        let trust_set = TrustedKeySet::from_active(keys);

        assert!(
            verify_and_validate_with_trust_set(&signed_manifest_bytes(), policy(), &trust_set)
                .is_ok()
        );

        let mut successor_manifest = manifest_value();
        successor_manifest["signature"]["value"] = Value::String(
            BASE64.encode(
                successor
                    .sign(
                        &canonicalize_json(&{
                            let mut object =
                                successor_manifest.as_object().cloned().expect("object");
                            object.remove("signature");
                            Value::Object(object)
                        })
                        .expect("canonical"),
                    )
                    .to_bytes(),
            ),
        );
        successor_manifest["signature"]["keyId"] = Value::String("successor-key".to_string());
        let bytes = serde_json::to_vec(&successor_manifest).expect("manifest JSON");
        assert!(verify_and_validate_with_trust_set(&bytes, policy(), &trust_set).is_ok());
    }

    #[test]
    fn rejects_tampered_metadata_before_policy_validation() {
        let mut cases = vec![
            ("schemaVersion", Value::Number(2.into())),
            ("product", Value::String("com.other.product".to_string())),
            ("channel", Value::String("stable".to_string())),
            ("version", Value::String("0.1.9".to_string())),
            ("platform", Value::String("linux".to_string())),
            ("architecture", Value::String("aarch64".to_string())),
        ];
        for field in ["installer.url", "installer.size", "installer.sha256"] {
            cases.push((
                field,
                match field {
                    "installer.url" => {
                        Value::String("https://updates.example.test/other.exe".to_string())
                    }
                    "installer.size" => Value::Number(5678.into()),
                    "installer.sha256" => Value::String(
                        "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
                            .to_string(),
                    ),
                    _ => unreachable!(),
                },
            ));
        }

        for (field, replacement) in cases {
            let mut value: Value = serde_json::from_slice(&signed_manifest_bytes()).expect("JSON");
            if let Some(installer_field) = field.strip_prefix("installer.") {
                value["installer"][installer_field] = replacement;
            } else {
                value[field] = replacement;
            }
            let bytes = serde_json::to_vec(&value).expect("JSON");
            assert!(matches!(
                verify_and_validate(&bytes, policy(), &trusted_keys()),
                Err(ManifestError::InvalidSignature)
            ));
        }
    }

    #[test]
    fn rejects_invalid_url_size_and_digest_after_authentication() {
        let cases = [
            (
                "url",
                Value::String("http://updates.example.test/a.exe".to_string()),
            ),
            ("size", Value::Number(0.into())),
            ("sha256", Value::String("not-a-digest".to_string())),
        ];
        for (field, replacement) in cases {
            let mut value: Value = serde_json::from_slice(&signed_manifest_bytes()).expect("JSON");
            value["installer"][field] = replacement;
            let mut object = value.as_object().cloned().expect("object");
            object.remove("signature");
            let signature = signing_key()
                .sign(&canonicalize_json(&Value::Object(object)).expect("canonical manifest"));
            value["signature"]["value"] = Value::String(BASE64.encode(signature.to_bytes()));
            let bytes = serde_json::to_vec(&value).expect("JSON");
            let result = verify_and_validate(&bytes, policy(), &trusted_keys());
            assert!(matches!(
                (field, result),
                ("url", Err(ManifestError::InvalidUrl))
                    | ("size", Err(ManifestError::InvalidSize))
                    | ("sha256", Err(ManifestError::InvalidDigest))
            ));
        }

        let mut value: Value = serde_json::from_slice(&signed_manifest_bytes()).expect("JSON");
        value["installer"]["url"] =
            Value::String("https://unapproved.example.test/FableLauncher.exe".to_string());
        let mut object = value.as_object().cloned().expect("object");
        object.remove("signature");
        let signature = signing_key()
            .sign(&canonicalize_json(&Value::Object(object)).expect("canonical manifest"));
        value["signature"]["value"] = Value::String(BASE64.encode(signature.to_bytes()));
        let bytes = serde_json::to_vec(&value).expect("JSON");
        assert!(matches!(
            verify_and_validate(&bytes, policy(), &trusted_keys()),
            Err(ManifestError::UnapprovedHost)
        ));
    }

    #[test]
    fn canonicalization_is_stable_across_object_key_order() {
        let first = serde_json::from_str::<Value>(r#"{"b":2,"a":{"d":4,"c":3}}"#).expect("JSON");
        let second = serde_json::from_str::<Value>(r#"{"a":{"c":3,"d":4},"b":2}"#).expect("JSON");
        assert_eq!(
            canonicalize_json(&first).expect("canonical JSON"),
            canonicalize_json(&second).expect("canonical JSON")
        );
    }

    #[test]
    fn matches_rfc_8785_ecmascript_serialization_vector() {
        let input = r#"{
          "numbers": [333333333.33333329, 1E30, 4.50, 2e-3, 0.000000000000000000000000001],
          "string": "\u20ac$\u000F\u000aA'\u0042\u0022\u005c\\\"\/",
          "literals": [null, true, false]
        }"#;
        let value = parse_without_duplicate_keys(input.as_bytes()).expect("RFC JSON");
        let expected =
            "{\"literals\":[null,true,false],\"numbers\":[333333333.3333333,1e+30,4.5,0.002,1e-27],\"string\":\"€$\\u000f\\nA'B\\\"\\\\\\\\\\\"/\"}"
                .as_bytes();
        assert_eq!(
            canonicalize_json(&value).expect("RFC canonical JSON"),
            expected
        );
    }

    #[test]
    fn accepts_manifest_canonicalized_and_signed_by_independent_javascript_fixture() {
        let payload = br#"{"schemaVersion":1,"product":"com.fablelauncher.app","channel":"beta","version":"0.1.11","platform":"windows","architecture":"x86_64","installer":{"url":"https://updates.example.test/FableLauncher-Setup.exe","size":1234,"sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}"#;
        let value = parse_without_duplicate_keys(payload).expect("fixture JSON");
        let expected = br#"{"architecture":"x86_64","channel":"beta","installer":{"sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","size":1234,"url":"https://updates.example.test/FableLauncher-Setup.exe"},"platform":"windows","product":"com.fablelauncher.app","schemaVersion":1,"version":"0.1.11"}"#;
        assert_eq!(
            canonicalize_json(&value).expect("canonical fixture"),
            expected
        );

        let mut manifest = value.as_object().cloned().expect("manifest object");
        manifest.insert(
            "signature".to_string(),
            json!({
                "algorithm": "ed25519",
                "keyId": KEY_ID,
                "value": "l+Jp6yUioN4xvcbahSPAW/+EXVhM4CVeBw0k54r/AyBHvH3h3FcRKVDod2hbssk2NdGhfibpreNWYKOmwLMNBw=="
            }),
        );
        let bytes = serde_json::to_vec(&Value::Object(manifest)).expect("fixture manifest");
        assert_eq!(
            verify_and_validate(&bytes, policy(), &trusted_keys())
                .expect("independent fixture should verify")
                .manifest
                .version,
            "0.1.11"
        );
    }

    #[test]
    fn produces_rust_fixture_for_independent_signature_verification() {
        let payload = br#"{"schemaVersion":1,"product":"com.fablelauncher.app","channel":"beta","version":"0.1.11","platform":"windows","architecture":"x86_64","installer":{"url":"https://updates.example.test/FableLauncher-Setup.exe","size":1234,"sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}"#;
        let value = parse_without_duplicate_keys(payload).expect("fixture JSON");
        let canonical = canonicalize_json(&value).expect("canonical fixture");
        assert_eq!(
            canonical,
            br#"{"architecture":"x86_64","channel":"beta","installer":{"sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","size":1234,"url":"https://updates.example.test/FableLauncher-Setup.exe"},"platform":"windows","product":"com.fablelauncher.app","schemaVersion":1,"version":"0.1.11"}"#
        );
        let signature = signing_key().sign(&canonical);
        assert_eq!(
            BASE64.encode(signature.to_bytes()),
            "l+Jp6yUioN4xvcbahSPAW/+EXVhM4CVeBw0k54r/AyBHvH3h3FcRKVDod2hbssk2NdGhfibpreNWYKOmwLMNBw=="
        );
    }

    #[test]
    fn canonicalizer_handles_negative_zero_and_rejects_non_json_values() {
        let negative_zero =
            parse_without_duplicate_keys(br#"{"value":-0}"#).expect("negative zero is valid JSON");
        assert_eq!(
            canonicalize_json(&negative_zero).expect("canonical JSON"),
            br#"{"value":0}"#
        );
        assert!(parse_without_duplicate_keys(br#"{"value":NaN}"#).is_err());
        assert!(parse_without_duplicate_keys(br#"{"value":1e400}"#).is_err());
    }
}
