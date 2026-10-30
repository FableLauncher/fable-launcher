use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use ed25519_dalek::{Signature, Signer, SigningKey};
use fable_launcher_lib::inno_update::{
    active_inno_trust, canonical_manifest_payload, package_sha256, validate_package_bytes,
    validate_update_manifest_freshness, verify_update_manifest, InnoUpdateManifest,
    UpdateManifestPolicy, UpdatePackage, UpdateSignature,
};
use serde_json::to_vec_pretty;
use std::env;
use std::error::Error;
use std::fs;
use std::io::{self, Cursor};
use std::path::Path;
use url::Url;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, DateTime, ZipWriter};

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

fn package_bytes(executable: &Path, icon: &Path) -> Result<Vec<u8>> {
    let executable_bytes = regular_file_bytes(executable, "launcher executable")?;
    let icon_bytes = regular_file_bytes(icon, "icon")?;
    if executable_bytes.is_empty() || icon_bytes.is_empty() {
        return Err(failure("package inputs must not be empty"));
    }

    let mut archive = ZipWriter::new(Cursor::new(Vec::new()));
    let options = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Deflated)
        .last_modified_time(DateTime::default())
        .unix_permissions(0o100644);
    for (name, bytes) in [
        ("fable-launcher.exe", executable_bytes),
        ("resources/icon.ico", icon_bytes),
    ] {
        archive.start_file(name, options)?;
        std::io::Write::write_all(&mut archive, &bytes)?;
    }
    let bytes = archive.finish()?.into_inner();
    validate_package_bytes(&bytes)
        .map_err(|_| failure("generated package contents are invalid"))?;
    Ok(bytes)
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
    let root = std::path::PathBuf::from(required("FABLE_PROJECT_ROOT")?);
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

    let executable = root.join("src-tauri/target/release/fable-launcher.exe");
    let icon = root.join("src-tauri/target/release/resources/icon.ico");
    let package_name = format!("FableLauncher-{version}-windows-x86_64.zip");
    let package_path = output_dir.join(&package_name);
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

    let bytes = package_bytes(&executable, &icon)?;
    let package_url = format!(
        "{}/{}",
        base_url.as_str().trim_end_matches('/'),
        package_name
    );
    let mut manifest = InnoUpdateManifest {
        schema_version: 1,
        product: "com.fablelauncher.app".into(),
        channel,
        platform: "windows".into(),
        architecture: "x86_64".into(),
        version,
        issued_at,
        expires_at,
        release_sequence,
        package: UpdatePackage {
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
    fs::write(&package_path, &bytes)?;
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
    println!("Created {}", package_path.display());
    println!("Created {}", manifest_path.display());
    println!("Package size: {}", bytes.len());
    println!("Package SHA-256: {}", package_sha256(&bytes));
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
    fn package_has_exact_deterministic_contents() {
        let root = temp_root();
        fs::create_dir_all(root.join("resources")).unwrap();
        fs::write(root.join("launcher.exe"), b"launcher").unwrap();
        fs::write(root.join("resources/icon.ico"), b"icon").unwrap();
        let first =
            package_bytes(&root.join("launcher.exe"), &root.join("resources/icon.ico")).unwrap();
        let second =
            package_bytes(&root.join("launcher.exe"), &root.join("resources/icon.ico")).unwrap();
        assert_eq!(first, second);
        let mut archive = zip::ZipArchive::new(Cursor::new(first)).unwrap();
        assert_eq!(archive.len(), 2);
        assert_eq!(archive.by_index(0).unwrap().name(), "fable-launcher.exe");
        assert_eq!(archive.by_index(1).unwrap().name(), "resources/icon.ico");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn package_rejects_missing_and_empty_inputs() {
        let root = temp_root();
        fs::create_dir_all(&root).unwrap();
        let icon = root.join("icon.ico");
        fs::write(&icon, b"icon").unwrap();
        assert!(package_bytes(&root.join("missing.exe"), &icon).is_err());
        let executable = root.join("launcher.exe");
        fs::write(&executable, []).unwrap();
        assert!(package_bytes(&executable, &icon).is_err());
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
                "filename": "FableLauncher-0.1.11-windows-x86_64.zip",
                "url": "https://github.com/FableLauncher/Installer/releases/download/Beta/FableLauncher-0.1.11-windows-x86_64.zip",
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
