use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use ed25519_dalek::{Signature, Signer, SigningKey};
use fable_launcher_lib::inno_update::{
    active_inno_trust, canonical_manifest_payload, package_sha256,
    validate_update_manifest_freshness, verify_update_manifest, InnoUpdateManifest,
    UpdateManifestPolicy, UpdatePackage, UpdateSignature, INNO_SETUP_PACKAGE_TYPE,
};
use serde_json::to_vec_pretty;
use std::env;
use std::error::Error;
use std::fs;
use std::io;
use std::path::Path;
use url::Url;

type Result<T> = std::result::Result<T, Box<dyn Error>>;

fn required(name: &str) -> Result<String> {
    env::var(name).map_err(|_| failure(format!("{name} must be set")))
}

fn failure(message: impl Into<String>) -> Box<dyn Error> {
    io::Error::new(io::ErrorKind::InvalidData, message.into()).into()
}

fn regular_file_bytes(path: &Path, label: &str) -> Result<Vec<u8>> {
    let metadata = fs::symlink_metadata(path)?;
    if !metadata.file_type().is_file() {
        return Err(failure(format!("{label} must be a regular file")));
    }
    Ok(fs::read(path)?)
}

fn signing_key() -> Result<Option<SigningKey>> {
    let inline = env::var("FABLE_INNO_MANIFEST_SIGNING_KEY").ok();
    let path = env::var("FABLE_INNO_MANIFEST_SIGNING_KEY_PATH").ok();
    if inline.is_some() && path.is_some() {
        return Err(failure(
            "set only one of FABLE_INNO_MANIFEST_SIGNING_KEY or FABLE_INNO_MANIFEST_SIGNING_KEY_PATH",
        ));
    }
    let encoded = match (inline, path) {
        (Some(inline), None) => inline,
        (None, Some(path)) => fs::read_to_string(path)?,
        (None, None) => return Ok(None),
        (Some(_), Some(_)) => unreachable!("both signing-key inputs were checked above"),
    };
    Ok(Some(decode_signing_key(&encoded)?))
}

fn decode_signing_key(encoded: &str) -> Result<SigningKey> {
    let bytes: [u8; 32] = BASE64
        .decode(encoded.trim())
        .map_err(|_| failure("Inno signing key must be Base64-encoded raw 32-byte seed material"))?
        .try_into()
        .map_err(|_| failure("Inno signing key must decode to exactly 32 bytes"))?;
    Ok(SigningKey::from_bytes(&bytes))
}

fn supplied_signature() -> Result<Option<String>> {
    let Some(value) = env::var("FABLE_INNO_MANIFEST_SIGNATURE").ok() else {
        return Ok(None);
    };
    let bytes = BASE64
        .decode(value.trim())
        .map_err(|_| failure("FABLE_INNO_MANIFEST_SIGNATURE is not valid Base64"))?;
    Signature::from_slice(&bytes)
        .map_err(|_| failure("FABLE_INNO_MANIFEST_SIGNATURE is not a valid Ed25519 signature"))?;
    Ok(Some(value.trim().to_string()))
}

fn sign_manifest(manifest: &InnoUpdateManifest, key: &SigningKey) -> Result<String> {
    let payload = canonical_manifest_payload(manifest)
        .map_err(|_| failure("unable to canonicalize the Inno manifest payload"))?;
    Ok(BASE64.encode(key.sign(&payload).to_bytes()))
}

fn validate_base_url(value: &str) -> Result<Url> {
    let url = Url::parse(value)?;
    if url.scheme() != "https"
        || url.host_str() != Some("github.com")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(failure(
            "package base URL must be an HTTPS GitHub URL without credentials or queries",
        ));
    }
    Ok(url)
}

fn main() -> Result<()> {
    let output_dir = std::path::PathBuf::from(required("FABLE_INNO_PACKAGE_OUTPUT_DIR")?);
    let version = required("FABLE_INNO_PACKAGE_VERSION")?;
    let channel = required("FABLE_INNO_PACKAGE_CHANNEL")?;
    if channel != "beta" && channel != "stable" {
        return Err(failure("FABLE_INNO_PACKAGE_CHANNEL must be beta or stable"));
    }
    semver::Version::parse(&version).map_err(|_| failure("package version is not valid SemVer"))?;
    let release_sequence = required("FABLE_INNO_RELEASE_SEQUENCE")?.parse::<u64>()?;
    let issued_at = required("FABLE_INNO_ISSUED_AT")?;
    let expires_at = required("FABLE_INNO_EXPIRES_AT")?;
    let base_url = validate_base_url(&required("FABLE_INNO_PACKAGE_BASE_URL")?)?;
    let key_id = required("FABLE_INNO_MANIFEST_KEY_ID")?;
    let trust = active_inno_trust().map_err(failure)?;
    if trust.key_id() != key_id {
        return Err(failure(
            "manifest key ID does not match the compiled Inno trust policy",
        ));
    }

    let installer_path = std::path::PathBuf::from(required("FABLE_INNO_INSTALLER_PATH")?);
    let package_name = format!("FableLauncher-{version}-windows-x86_64-inno-setup.exe");
    if installer_path.file_name().and_then(|name| name.to_str()) != Some(&package_name) {
        return Err(failure(
            "final installer filename does not match the release contract",
        ));
    }
    let package_path = installer_path.clone();
    let manifest_path = output_dir.join("FableLauncher-Inno-update.json");
    let unsigned_manifest_path = env::var("FABLE_INNO_MANIFEST_UNSIGNED_OUTPUT_PATH")
        .ok()
        .map(std::path::PathBuf::from);
    if package_path.exists() || manifest_path.exists() {
        return Err(failure(
            "refusing to overwrite an existing Inno package or manifest",
        ));
    }
    if unsigned_manifest_path
        .as_ref()
        .is_some_and(|path| path == &manifest_path || path.exists())
    {
        return Err(failure(
            "refusing to overwrite the unsigned manifest output path",
        ));
    }

    let bytes = regular_file_bytes(&installer_path, "final Inno installer")?;
    if bytes.is_empty() {
        return Err(failure("final Inno installer must not be empty"));
    }
    let package_url = format!(
        "{}/{}",
        base_url.as_str().trim_end_matches('/'),
        package_name
    );
    let mut manifest = InnoUpdateManifest {
        schema_version: 2,
        product: "com.fablelauncher.app".into(),
        channel,
        platform: "windows".into(),
        architecture: "x86_64".into(),
        version,
        issued_at,
        expires_at,
        release_sequence,
        package: UpdatePackage {
            package_type: INNO_SETUP_PACKAGE_TYPE.into(),
            filename: package_name,
            url: package_url,
            size: bytes.len() as u64,
            sha256: package_sha256(&bytes),
        },
        signature: UpdateSignature {
            algorithm: "ed25519".into(),
            key_id,
            value: String::new(),
        },
    };
    validate_update_manifest_freshness(&manifest).map_err(failure)?;

    let key = signing_key()?;
    let generated_signature = key.as_ref().map(|key| sign_manifest(&manifest, key));
    let generated_signature = generated_signature.transpose()?;
    let supplied_signature = supplied_signature()?;
    manifest.signature.value = match (generated_signature, supplied_signature) {
        (Some(generated), Some(supplied)) if generated == supplied => generated,
        (Some(_), Some(_)) => {
            return Err(failure("supplied signature does not match the signing key"));
        }
        (Some(generated), None) => generated,
        (None, Some(supplied)) => supplied,
        (None, None) => return Err(failure("signing material is missing")),
    };

    let manifest_bytes = to_vec_pretty(&manifest)?;
    let policy = UpdateManifestPolicy {
        channel: &manifest.channel,
        installed_version: "0.0.0",
        approved_hosts: &["github.com"],
    };
    let verified = verify_update_manifest(&manifest_bytes, policy, &trust)
        .map_err(|error| failure(format!("completed manifest failed verification: {error}")))?;
    validate_update_manifest_freshness(&verified).map_err(failure)?;
    if let Some(key) = key {
        if !trust.accepts_public_key(&key.verifying_key()) {
            return Err(failure(
                "signing key does not match the compiled trust policy",
            ));
        }
    }

    fs::create_dir_all(&output_dir)?;
    if let Some(path) = unsigned_manifest_path {
        if let Some(parent) = path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
        {
            fs::create_dir_all(parent)?;
        }
        let mut unsigned = manifest.clone();
        unsigned.signature.value.clear();
        fs::write(path, to_vec_pretty(&unsigned)?)?;
    }
    fs::write(&manifest_path, &manifest_bytes)?;
    println!("Created {}", manifest_path.display());
    println!("Installer: {}", package_path.display());
    println!("Installer size: {}", bytes.len());
    println!("Installer SHA-256: {}", package_sha256(&bytes));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_root() -> std::path::PathBuf {
        std::env::temp_dir().join(format!(
            "fable-inno-package-test-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ))
    }

    #[test]
    fn final_installer_metadata_uses_exact_bytes() {
        let root = temp_root();
        fs::create_dir_all(&root).unwrap();
        let installer = root.join("FableLauncher-0.1.11-windows-x86_64-inno-setup.exe");
        fs::write(&installer, b"installer").unwrap();
        let bytes = regular_file_bytes(&installer, "final Inno installer").unwrap();
        assert_eq!(bytes.len(), 9);
        assert_eq!(package_sha256(&bytes), package_sha256(b"installer"));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn package_rejects_missing_and_empty_inputs() {
        let root = temp_root();
        fs::create_dir_all(&root).unwrap();
        let installer = root.join("installer.exe");
        assert!(regular_file_bytes(&root.join("missing.exe"), "final Inno installer").is_err());
        fs::write(&installer, []).unwrap();
        assert!(regular_file_bytes(&installer, "final Inno installer")
            .unwrap()
            .is_empty());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn signing_key_requires_a_base64_32_byte_seed() {
        assert!(decode_signing_key("not-base64").is_err());
        assert!(decode_signing_key(&BASE64.encode([1u8; 31])).is_err());
        assert!(decode_signing_key(&BASE64.encode([1u8; 32])).is_ok());
    }

    #[test]
    fn generated_signature_matches_the_canonical_manifest_payload() {
        use ed25519_dalek::Verifier;
        let key = SigningKey::from_bytes(&[42u8; 32]);
        let manifest: InnoUpdateManifest = serde_json::from_value(serde_json::json!({
            "schemaVersion": 1,
            "product": "com.fablelauncher.app",
            "channel": "beta",
            "platform": "windows",
            "architecture": "x86_64",
            "version": "0.1.11",
            "issuedAt": "2026-10-30T10:00:00Z",
            "expiresAt": "2026-10-31T10:00:00Z",
            "releaseSequence": 2,
            "package": {
            "packageType": "inno-setup-exe",
            "filename": "FableLauncher-0.1.11-windows-x86_64-inno-setup.exe",
            "url": "https://github.com/FableLauncher/Installer/releases/download/Beta/FableLauncher-0.1.11-windows-x86_64-inno-setup.exe",
                "size": 3,
                "sha256": "a".repeat(64)
            },
            "signature": {
                "algorithm": "ed25519",
                "keyId": "test-key-1",
                "value": ""
            }
        })).unwrap();
        let signature = sign_manifest(&manifest, &key).unwrap();
        let signature = Signature::from_slice(&BASE64.decode(signature).unwrap()).unwrap();
        let payload = canonical_manifest_payload(&manifest).unwrap();
        key.verifying_key().verify(&payload, &signature).unwrap();
    }
}
