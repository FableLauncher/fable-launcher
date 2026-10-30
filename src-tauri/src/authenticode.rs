use sha2::{Digest, Sha256};
use std::{fs, path::Path};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TimestampPolicy {
    RequireValidTimestamp,
    AllowUntimestamped,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AuthenticodePolicy<'a> {
    pub publisher_subject: Option<&'a str>,
    pub publisher_thumbprint: Option<&'a str>,
    pub timestamp_policy: TimestampPolicy,
    pub check_revocation: bool,
    pub expected_size: Option<u64>,
    pub expected_sha256: Option<&'a str>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AuthenticodeError {
    UnsupportedPlatform,
    VerificationUnavailable,
    MissingSignature,
    InvalidSignature,
    InvalidChain,
    MissingCodeSigningEku,
    InvalidCertificate,
    UntrustedPublisher,
    InvalidTimestamp,
    RevokedCertificate,
    PolicyConfiguration,
    ArtifactUnavailable,
    ArtifactSizeMismatch,
    ArtifactHashMismatch,
}

pub trait AuthenticodeVerifier {
    fn verify(
        &self,
        installer: &Path,
        policy: AuthenticodePolicy<'_>,
    ) -> Result<(), AuthenticodeError>;
}

fn validate_publisher_policy(policy: AuthenticodePolicy<'_>) -> Result<(), AuthenticodeError> {
    if policy.publisher_subject.is_none_or(str::is_empty)
        || policy.publisher_thumbprint.is_none_or(str::is_empty)
    {
        return Err(AuthenticodeError::PolicyConfiguration);
    }
    let thumbprint = policy.publisher_thumbprint.expect("checked above");
    if thumbprint.len() != 64 || !thumbprint.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(AuthenticodeError::PolicyConfiguration);
    }
    Ok(())
}

fn publisher_identity_matches(
    expected_subject: &str,
    expected_thumbprint: &str,
    actual_subject: Option<&str>,
    actual_thumbprint: &str,
) -> bool {
    actual_subject == Some(expected_subject)
        && actual_thumbprint.eq_ignore_ascii_case(expected_thumbprint)
}

#[derive(Debug, Default, Clone, Copy)]
pub struct PlatformAuthenticodeVerifier;

#[cfg(windows)]
impl AuthenticodeVerifier for PlatformAuthenticodeVerifier {
    fn verify(
        &self,
        installer: &Path,
        policy: AuthenticodePolicy<'_>,
    ) -> Result<(), AuthenticodeError> {
        validate_publisher_policy(policy)?;
        if matches!(
            policy.timestamp_policy,
            TimestampPolicy::RequireValidTimestamp
        ) {
            return Err(AuthenticodeError::VerificationUnavailable);
        }

        let verifier = verifysign::CodeSignVerifier::new(
            verifysign::VerifyPolicy::new()
                .revocation(if policy.check_revocation {
                    verifysign::Revocation::Chain
                } else {
                    verifysign::Revocation::None
                })
                .allow_network(policy.check_revocation)
                .strict_expiration(true),
        )
        .map_err(|_| AuthenticodeError::VerificationUnavailable)?;
        let context = verifier
            .verify_file(installer)
            .map_err(map_verifysign_error)?;
        let subject = context.subject_name();
        if !publisher_identity_matches(
            policy.publisher_subject.unwrap_or_default(),
            policy.publisher_thumbprint.unwrap_or_default(),
            subject.common_name.as_deref(),
            &context.sha256_thumbprint(),
        ) {
            return Err(AuthenticodeError::UntrustedPublisher);
        }
        Ok(())
    }
}

#[cfg(not(windows))]
impl AuthenticodeVerifier for PlatformAuthenticodeVerifier {
    fn verify(
        &self,
        _installer: &Path,
        _policy: AuthenticodePolicy<'_>,
    ) -> Result<(), AuthenticodeError> {
        Err(AuthenticodeError::UnsupportedPlatform)
    }
}

#[cfg(windows)]
fn map_verifysign_error(error: verifysign::Error) -> AuthenticodeError {
    match error {
        verifysign::Error::Unsigned => AuthenticodeError::MissingSignature,
        verifysign::Error::LeafCertNotFound => AuthenticodeError::InvalidCertificate,
        verifysign::Error::InvalidPath | verifysign::Error::OsError(_) => {
            AuthenticodeError::InvalidSignature
        }
        _ => AuthenticodeError::VerificationUnavailable,
    }
}

pub fn verify_installer(
    installer: &Path,
    policy: AuthenticodePolicy<'_>,
) -> Result<(), AuthenticodeError> {
    validate_publisher_policy(policy)?;
    verify_artifact_integrity(installer, policy)?;
    PlatformAuthenticodeVerifier.verify(installer, policy)
}

fn verify_artifact_integrity(
    installer: &Path,
    policy: AuthenticodePolicy<'_>,
) -> Result<(), AuthenticodeError> {
    let expected_size = policy.expected_size;
    let expected_sha256 = policy.expected_sha256;
    if expected_size.is_none() && expected_sha256.is_none() {
        return Ok(());
    }
    let bytes = fs::read(installer).map_err(|_| AuthenticodeError::ArtifactUnavailable)?;
    if expected_size.is_some_and(|expected| expected != bytes.len() as u64) {
        return Err(AuthenticodeError::ArtifactSizeMismatch);
    }
    if let Some(expected) = expected_sha256 {
        if expected.len() != 64 || !expected.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(AuthenticodeError::PolicyConfiguration);
        }
        let digest = hex::encode(Sha256::digest(&bytes));
        if !digest.eq_ignore_ascii_case(expected) {
            return Err(AuthenticodeError::ArtifactHashMismatch);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    struct FakeVerifier {
        result: Result<(), AuthenticodeError>,
    }

    impl AuthenticodeVerifier for FakeVerifier {
        fn verify(
            &self,
            _installer: &Path,
            _policy: AuthenticodePolicy<'_>,
        ) -> Result<(), AuthenticodeError> {
            self.result.clone()
        }
    }

    fn policy() -> AuthenticodePolicy<'static> {
        AuthenticodePolicy {
            publisher_subject: None,
            publisher_thumbprint: None,
            timestamp_policy: TimestampPolicy::RequireValidTimestamp,
            check_revocation: true,
            expected_size: None,
            expected_sha256: None,
        }
    }

    #[test]
    fn production_boundary_fails_closed_when_verification_cannot_satisfy_policy() {
        let result = verify_installer(
            Path::new("installer.exe"),
            AuthenticodePolicy {
                publisher_subject: Some("Example Publisher"),
                publisher_thumbprint: Some(
                    "0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF",
                ),
                timestamp_policy: TimestampPolicy::RequireValidTimestamp,
                check_revocation: true,
                expected_size: None,
                expected_sha256: None,
            },
        );
        assert!(matches!(
            result,
            Err(AuthenticodeError::UnsupportedPlatform)
                | Err(AuthenticodeError::VerificationUnavailable)
        ));
    }

    #[test]
    fn production_boundary_rejects_unconfigured_publisher_policy() {
        assert_eq!(
            verify_installer(Path::new("installer.exe"), policy()),
            Err(AuthenticodeError::PolicyConfiguration)
        );
    }

    #[test]
    fn publisher_policy_requires_a_sha256_thumbprint_shape() {
        let invalid = AuthenticodePolicy {
            publisher_subject: Some("Example Publisher"),
            publisher_thumbprint: Some("not-a-thumbprint"),
            ..policy()
        };
        assert_eq!(
            validate_publisher_policy(invalid),
            Err(AuthenticodeError::PolicyConfiguration)
        );
    }

    #[test]
    fn publisher_identity_matching_requires_exact_subject_and_thumbprint() {
        let subject = "Example Publisher";
        let thumbprint = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        assert!(publisher_identity_matches(
            subject,
            thumbprint,
            Some(subject),
            &thumbprint.to_ascii_uppercase()
        ));
        assert!(!publisher_identity_matches(
            subject,
            thumbprint,
            Some(subject),
            "wrong"
        ));
        assert!(!publisher_identity_matches(
            subject,
            thumbprint,
            Some("wrong"),
            &thumbprint.to_ascii_uppercase()
        ));
        assert!(!publisher_identity_matches(
            subject,
            thumbprint,
            Some("wrong"),
            "wrong"
        ));
        assert!(!publisher_identity_matches(
            subject,
            thumbprint,
            Some("Example Publisher "),
            "wrong"
        ));
    }

    #[test]
    fn fake_verifier_can_model_valid_signature_without_claiming_production_support() {
        let verifier = FakeVerifier { result: Ok(()) };
        assert_eq!(
            verifier.verify(Path::new("installer.exe"), policy()),
            Ok(())
        );
    }

    #[test]
    fn fake_verifier_models_unsigned_tampered_and_untrusted_failures() {
        for error in [
            AuthenticodeError::MissingSignature,
            AuthenticodeError::InvalidSignature,
            AuthenticodeError::InvalidChain,
            AuthenticodeError::UntrustedPublisher,
            AuthenticodeError::RevokedCertificate,
        ] {
            let verifier = FakeVerifier {
                result: Err(error.clone()),
            };
            assert_eq!(
                verifier.verify(Path::new("installer.exe"), policy()),
                Err(error)
            );
        }
    }

    #[test]
    fn artifact_integrity_rejects_mismatched_size_and_digest() {
        let path = std::env::temp_dir().join("fable-authenticode-integrity-test.bin");
        fs::write(&path, b"fixture").expect("write fixture");
        let base = AuthenticodePolicy {
            publisher_subject: Some("Example Publisher"),
            publisher_thumbprint: Some(
                "0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF",
            ),
            timestamp_policy: TimestampPolicy::AllowUntimestamped,
            check_revocation: false,
            expected_size: Some(999),
            expected_sha256: None,
        };
        assert_eq!(
            verify_installer(&path, base),
            Err(AuthenticodeError::ArtifactSizeMismatch)
        );

        let digest_policy = AuthenticodePolicy {
            expected_size: Some(7),
            expected_sha256: Some(
                "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            ),
            ..base
        };
        assert_eq!(
            verify_installer(&path, digest_policy),
            Err(AuthenticodeError::ArtifactHashMismatch)
        );
        fs::remove_file(path).expect("remove fixture");
    }

    #[cfg(windows)]
    #[test]
    fn windows_backend_rejects_real_unsigned_local_fixture() {
        let path = std::env::temp_dir().join(format!(
            "fable-authenticode-unsigned-{}.bin",
            std::process::id()
        ));
        fs::write(&path, b"not a signed PE").expect("write fixture");
        let result = verify_installer(
            &path,
            AuthenticodePolicy {
                publisher_subject: Some("Test Publisher"),
                publisher_thumbprint: Some(
                    "0000000000000000000000000000000000000000000000000000000000000000",
                ),
                timestamp_policy: TimestampPolicy::AllowUntimestamped,
                check_revocation: false,
                expected_size: None,
                expected_sha256: None,
            },
        );
        assert_eq!(result, Err(AuthenticodeError::MissingSignature));
        fs::remove_file(path).expect("remove fixture");
    }

    #[cfg(windows)]
    #[test]
    fn windows_backend_rejects_opt_in_untrusted_signed_fixture() {
        let Ok(fixture_text) = std::env::var("FABLE_AUTHENTICODE_SIGNED_FIXTURE") else {
            return;
        };
        let fixture = Path::new(&fixture_text);
        let policy = AuthenticodePolicy {
            publisher_subject: Some("Fable Launcher Phase 8A Test Publisher"),
            publisher_thumbprint: Some(
                "0000000000000000000000000000000000000000000000000000000000000000",
            ),
            timestamp_policy: TimestampPolicy::AllowUntimestamped,
            check_revocation: false,
            expected_size: None,
            expected_sha256: None,
        };
        let result = verify_installer(fixture, policy);
        println!("untrusted signed fixture result: {result:?}");
        assert!(matches!(
            result,
            Err(AuthenticodeError::InvalidSignature)
                | Err(AuthenticodeError::InvalidChain)
                | Err(AuthenticodeError::VerificationUnavailable)
                | Err(AuthenticodeError::UntrustedPublisher)
        ));

        let tampered = std::env::temp_dir().join(format!(
            "fable-authenticode-tampered-{}.exe",
            std::process::id()
        ));
        fs::copy(fixture, &tampered).expect("copy signed fixture");
        let mut bytes = fs::read(&tampered).expect("read signed fixture");
        let index = bytes.len() - 1;
        bytes[index] ^= 0x01;
        fs::write(&tampered, bytes).expect("write tampered fixture");
        let tampered_result = verify_installer(&tampered, policy);
        println!("tampered signed fixture result: {tampered_result:?}");
        assert!(matches!(
            tampered_result,
            Err(AuthenticodeError::InvalidSignature)
                | Err(AuthenticodeError::InvalidChain)
                | Err(AuthenticodeError::VerificationUnavailable)
                | Err(AuthenticodeError::MissingSignature)
        ));
        fs::remove_file(tampered).expect("remove tampered fixture");
    }
}
