# Inno Updater Migration Design

## Status

This document records the staged design for a possible migration from the official
Tauri/NSIS updater to an Inno Setup runtime updater. The runtime migration is **not
implemented or activated**. Phase 4 now uses a maintained JCS implementation in
the disconnected, non-executing manifest verification foundation. The official
signed Tauri updater remains the only runtime update path.

No private signing material, credentials, certificates, or production endpoints
are stored here.

## Phase 2 foundation status

The Rust module `src-tauri/src/inno_manifest.rs` implements a testable boundary for
future Inno metadata verification. It is not registered as a Tauri command and has
no download, Authenticode, process-launch, or installer-handoff capability.

The implemented order is:

1. Parse UTF-8 JSON while rejecting duplicate object keys.
2. Read the declared algorithm and key identifier.
3. Resolve the verification key only from the caller-provided trusted key set.
4. Remove the detached `signature` object and canonicalize the remaining JSON.
5. Verify an Ed25519 detached signature encoded as standard Base64.
6. Deserialize with unknown-field rejection.
7. Validate schema, product, channel, platform, architecture, SemVer ordering,
   HTTPS URL, approved host, size, and lowercase SHA-256 metadata.

The canonicalization implementation is `serde_json_canonicalizer = 0.4.1`,
licensed MIT and published at
https://crates.io/crates/serde_json_canonicalizer. It exposes JCS serialization
for `serde_json` values and is selected over the previous recursive
key-sorting serializer because its documented purpose is RFC 8785 compatibility.
The dependency is pinned exactly in `src-tauri/Cargo.toml` and recorded in
`Cargo.lock`.

The signed payload is the complete manifest object with the top-level
`signature` object removed. The canonicalizer emits UTF-8 bytes. Duplicate keys
are rejected before conversion to `serde_json::Value`; unknown fields are
rejected after signature verification. The implementation uses standard
`serde_json` numbers, so JSON values that require arbitrary precision beyond
ECMAScript/IEEE-754 semantics must be represented as strings. Non-finite JSON
values are rejected by parsing.

The Phase 4 tests include the RFC 8785 sample vector covering recursive
property ordering, Unicode/string escaping, literals, decimal values, exponent
formatting, nested arrays, and negative zero. They also retain duplicate-key,
invalid JSON, signature, key, schema, URL, and digest rejection tests. This is
evidence for the tested behavior, not a claim that every possible JCS
conformance vector has been independently reproduced. Full production
cross-language conformance remains a release gate.

Tests use a deterministic Ed25519 key created only inside Rust test fixtures. No
production key, manifest endpoint, installer, or certificate is used. The module
does not hash or Authenticode-verify an installer; those remain later phases.

## Phase 3 trust and Authenticode foundation status

Phase 3 does not activate Inno updates. The official signed Tauri/NSIS updater
remains the only runtime updater, and the manual Inno installer remains
unchanged.

### Manifest signature protocol decision

The current manifest foundation uses a detached Ed25519 signature encoded as
standard Base64. The signed payload is the complete manifest object with the
top-level `signature` object removed. Input is UTF-8 JSON. Duplicate object keys
are rejected before deserialization, unknown schema fields are rejected, and
unsupported algorithms and key identifiers are rejected.

At the time of the Phase 3 audit, the canonicalizer recursively sorted object
keys and serialized compact UTF-8 JSON with `serde_json`; that implementation
was not RFC 8785/JCS conformance evidence. Phase 4 replaces it with the pinned
`serde_json_canonicalizer` implementation and adds an RFC sample vector. Broader
conformance and cross-language agreement remain release gates.

No production key, key identifier, signature, endpoint, or certificate was
created in Phase 3.

### Key lifecycle policy proposal

Production metadata keys should be generated and held outside the repository in
offline or hardware-backed release infrastructure. Development/test keys must
remain separate from production keys. The application should embed only an
approved public-key set identified by stable key IDs; a manifest must never
provide or replace its own verification key.

Rotation should use an authenticated successor-key transition with an overlap
period in which both the old and successor keys are accepted. A revoked or
compromised key must be removed by a trusted application update or another
owner-approved recovery channel. Losing a private key requires retaining the
public trust anchor but replacing the signing key through a trusted application
update; it must not be recovered from downloaded metadata. Every signed release
should record the key ID, release ID, artifact digest, signer, review decision,
and publication audit record without storing private material in the repository.

The exact algorithm, public keys, key IDs, rotation schedule, revocation
mechanism, storage provider, and emergency recovery process require explicit
security-owner approval.

The testable `TrustedKeySet` interface now separates active keys from revoked
and test-only key identifiers. Verification rejects revoked and test-only IDs
before signature acceptance, while an active set can contain both the current
and successor key during an approved rotation overlap. The repository still
contains no production trust set; callers must supply the locally pinned set
through a reviewed application build. Downloaded metadata cannot add, replace,
or reactivate a key.

### Manifest policy decisions

Implemented safeguards require product `com.fablelauncher.app`, an explicit
Beta or Stable channel, Windows/x86_64 metadata, valid SemVer strictly newer
than the installed version, HTTPS URLs without credentials, query strings,
fragments, non-default ports, or root-only paths, caller-approved hosts,
nonzero installers no larger than 512 MiB, and exactly 64 lowercase hexadecimal
SHA-256 characters. Unknown fields, duplicate keys, unsupported schemas,
invalid algorithms, unknown/revoked/test-only keys, and invalid signatures fail
closed.

The legacy schema-1 parser remains available only for disconnected fixtures.
The separate production acceptance boundary accepts only schema 2 and requires
signed `issuedAt`, `expiresAt`, and `releaseSequence` fields before applying
freshness and replay checks. Redirect handling, approved production hosts,
downgrade policy beyond the installed-version comparison, and production
publisher identity remain unresolved owner decisions. Schema v2 acceptance is
still not connected to a downloader or runtime updater.

### Authenticode verification foundation

`src-tauri/src/authenticode.rs` defines a narrow non-executing verifier
interface. Its policy requires an approved publisher subject and thumbprint,
defines timestamp and revocation policy, and models failures for unsigned,
invalid, untrusted, revoked, malformed, or unavailable verification results.
The default platform verifier currently returns `UnsupportedPlatform` rather
than claiming success. It also fails closed when publisher policy is not
configured. The fake verifier in unit tests is test-only and cannot authorize
an installer in production.

A production Windows implementation still needs to use Windows trust facilities
(for example, the WinVerifyTrust/WinCrypt family of APIs or a reviewed
equivalent) to validate the PE signature, signed-file integrity, certificate
chain, code-signing EKU, validity period, configured publisher identity,
timestamp policy, and revocation behavior. It must run before any future
handoff and must reject unsigned, tampered, expired, revoked, or untrusted
files. SHA-256 from an authenticated manifest remains a separate artifact
integrity check and does not replace Authenticode verification.

This implementation has not been tested against a production-signed Windows
installer. The real Windows trust API has been exercised only with local
unsigned and intentionally untrusted test fixtures. No installer is downloaded
or executed.

## Phase 4A Authenticode verification status

The non-executing backend now uses the maintained `verifysign = 1.0.1`
library on Windows. Its Windows path invokes the operating system trust
facilities through WinTrust and supports certificate-chain verification,
strict certificate expiration, optional chain revocation checking, and leaf
certificate subject/thumbprint inspection. The dependency is Windows-targeted
and does not add a runtime updater path.

The interface also supports checking the expected byte size and SHA-256 of the
locally supplied file before signature inspection. This is a prerequisite for
binding Authenticode inspection to the file represented by authenticated
manifest metadata, but it does not by itself protect a later execution from
TOCTOU replacement. A future handoff must retain an exclusive/private file
handle or re-open, hash, and verify the same artifact immediately before any
approved execution; this phase does not execute files.

Publisher policy semantics are intentionally explicit: both a non-empty subject
and a 64-character hexadecimal SHA-256 thumbprint must be configured, and both
must match. The certificate common name must match the configured subject
exactly, while the certificate SHA-256 thumbprint matches
case-insensitively. Subject matching does not trim, case-fold, or perform
substring matching. Malformed or missing policy values fail closed. This
AND policy is an explicit tightening of the previously ambiguous test-only
semantics; it does not select a production identity or thumbprint.

`RequireValidTimestamp` currently fails closed with
`VerificationUnavailable`: the selected library exposes trust, expiration, and
revocation controls but does not expose a timestamp-presence/result contract
needed to claim that policy. `AllowUntimestamped` can use the real Windows
verification backend, subject to publisher policy. Certificate-chain trust and
an approved publisher identity are separate checks; a validly signed file from
an unapproved signer is rejected.

The wrapper preserves `MissingSignature` for the library's unsigned result,
maps a missing leaf certificate to `InvalidCertificate`, maps invalid paths and
OS errors to `InvalidSignature`, and maps other library errors to
`VerificationUnavailable`. It does not claim to distinguish every chain,
revocation, EKU, or timestamp outcome because `verifysign` does not expose
those details through this interface. A generic successful WinTrust result is
not treated as proof of a separately observable timestamp, EKU, or
revocation-status property.

Configured size and SHA-256 checks run before the Authenticode backend; a
mismatch returns immediately. This ordering is covered by deterministic tests
and is not TOCTOU protection for any future handoff.

Unit tests cover policy configuration, fail-closed unsupported platforms,
exact publisher matching semantics, malformed thumbprints, mocked failure
categories, artifact size mismatch, and artifact hash mismatch.
Real Windows coverage is limited to unsigned and intentionally untrusted
signed fixtures; no production publisher was used. Therefore trusted
publisher acceptance, publisher mismatch after a trusted chain, timestamp
coverage, and revocation coverage remain blockers. The interface never treats
an unavailable API or unknown publisher as success.

## Phase 4B real Windows integration-test report

The backend was compiled for and exercised on Windows. The available
environment contains `certutil.exe` and the Windows SDK `signtool.exe`
(installed but not on `PATH`). No `makecert.exe`, OpenSSL, timestamp
authority, or isolated certificate trust/revocation environment was available.
No trust-store changes, Defender changes, SmartScreen bypasses, production
certificates, or production installers were used.

The executed real-API fixture is a locally created unsigned file. The
Windows-only test `windows_backend_rejects_real_unsigned_local_fixture` calls
the production `verify_installer` path with `AllowUntimestamped`, reaches the
`verifysign` WinTrust backend, and receives `MissingSignature`. This is real
Windows rejection coverage, not a mock.

### Phase 8A Authenticode readiness evidence

The host has a Windows 10 SDK signing tool at
`C:\Program Files (x86)\Windows Kits\10\bin\10.0.26100.0\x64\signtool.exe`.
PowerShell's `New-SelfSignedCertificate` is available through the PKI module,
and `C:\Windows\System32\certutil.exe` is available. `signtool.exe` was not on
`PATH`; `makecert.exe`, OpenSSL, and `osslsigncode.exe` were not available.

A disposable two-day self-signed code-signing certificate named
`Fable Launcher Phase 8A Test Publisher` was generated in the current user's
certificate store only, exported to a temporary PFX, and used to sign a copy
of an existing non-production PE build. The certificate was never added to a
trusted root or other machine-wide trust store, and the certificate and
temporary PFX were removed after the test. The signed fixture was never
executed.

| Fixture | Expected result | Actual result | Evidence |
|---|---|---|---|
| Local unsigned fixture | `MissingSignature` | `MissingSignature` | `windows_backend_rejects_real_unsigned_local_fixture`; real `verify_installer`/WinTrust path |
| Self-signed test publisher, untrusted chain | reject closed | `InvalidSignature` | Opt-in `windows_backend_rejects_opt_in_untrusted_signed_fixture`; real `verify_installer` path |
| Modified signed fixture | reject closed | `InvalidSignature` | Same opt-in test after changing one byte; real `verify_installer` path |
| Approved production publisher | not run | blocked | No production identity or certificate is approved |
| Trusted signed publisher | accept only if all policy checks pass | not run | No trusted test root or isolated chain was configured |
| Expired certificate | reject | not run | Requires a controlled signed fixture and certificate validity setup |
| Missing/invalid timestamp | fail closed when required | not run | `verifysign` does not expose sufficient timestamp-result evidence |
| Valid timestamp | policy-dependent | not run | No timestamp authority or result evidence |
| Revoked certificate | reject or indeterminate | not run | No isolated revocation infrastructure or controlled fixture |
| Code-signing EKU failure | reject | not run | No dedicated certificate fixture |
| Size/digest mismatch | reject before WinTrust | covered by deterministic unit tests | No signed fixture is required to exercise the integrity gate |

The opt-in test requires `FABLE_AUTHENTICODE_SIGNED_FIXTURE` and is inert
without that explicitly supplied temporary path. It does not trust the test
certificate or change production policy. The signed-fixture results establish
real rejection behavior only; they do not establish successful publisher,
chain, timestamp, or revocation verification. Phase 8 remains partial and
automatic Inno updating remains disabled.

### Phase 8B isolated trusted-publisher verification

No disposable Windows VM or equivalent isolated trust environment was
available on this host. Hyper-V management cmdlets and Docker were not
available; WSL was present but no disposable Windows trust environment was
configured. The current user's certificate store contained no retained Phase
8A/8B test certificate. Because the normal machine trust store must not be
modified, a trusted-publisher success case was not run.

| Case | Expected policy | Actual result | Status |
|---|---|---|---|
| Trusted test chain inside isolated environment | Accept only with matching policy | Not run | Blocked: no isolated environment |
| Trusted chain, wrong configured publisher | Reject | Not run | Blocked: no trusted fixture |
| Modified trusted signed fixture | Reject | Not run in trusted environment | Blocked: no trusted fixture; untrusted tamper case was covered in Phase 8A |
| Expired certificate | Reject | Not run | Blocked: no isolated certificate fixture |
| Missing code-signing EKU | Reject | Not run | Blocked: no isolated certificate fixture |
| Missing/invalid timestamp | Fail closed when required | Not run against a signed timestamp fixture | `verifysign` lacks sufficient timestamp-result evidence; required policy returns `VerificationUnavailable` |
| Revocation success/failure | Distinguishable policy result | Not run | Blocked: no isolated revocation infrastructure |
| Corrupt/missing chain | Reject or explicit unavailable result | Not run with a controlled chain fixture | Blocked: no isolated chain fixture |

The minimum safe setup for future Phase 8B execution is a disposable Windows
VM or resettable equivalent, a test-only root and code-signing certificate
created inside that environment, a signed PE fixture, and controlled chain and
revocation fixtures. The test root must be installed only inside that
environment and removed by destroying or resetting it. The fixture must be
verified through `verify_installer` with `AllowUntimestamped` only unless a
replacement API exposes trustworthy timestamp evidence. No production
publisher identity or thumbprint may be substituted for the test identity.

The following fixture cases were not executed because safe signed test
material was unavailable:

- Valid signed test executable/installer with subject policy.
- Valid signed artifact with SHA-256 thumbprint policy.
- Modified artifact after signing.
- Valid signature from an unapproved publisher.
- Expired certificate.
- Valid timestamped signature.
- Invalid or untrusted timestamp.
- Revoked certificate.
- Real certificate-chain/EKU failure fixtures.

Consequently, no successful real signer acceptance, timestamp validation, or
revocation result is claimed. The `verifysign` documentation confirms that
chain revocation can be requested and network access can be controlled, but
this repository has not produced a controlled revoked-certificate fixture.
The current required-timestamp policy still fails closed because the library
does not expose sufficient timestamp-result information for this contract.

The artifact identity test verifies size and SHA-256 for the supplied path
before WinTrust inspection when those expectations are provided. This does
not bind a later execution to the same bytes. Any future handoff must use an
exclusive/private file-handle strategy or repeat hashing and signature
verification immediately before execution; no execution path exists here.

## Phase 4 canonicalization audit

The prior implementation recursively sorted `serde_json::Value` object keys
and called `serde_json::to_vec`. That output was deterministic for ordinary
values but did not define ECMAScript-compatible number serialization and was
not RFC 8785/JCS conformance evidence. The only production signature call site
now uses `serde_json_canonicalizer::to_vec` on the same detached payload; no
schema or signature-envelope fields were changed.

The crate was selected after checking its crates.io metadata, docs.rs API and
the cyberphone JCS implementation index. It has substantial download volume,
an MIT license, active upstream publication, and a documented `serde_json`
arbitrary-precision limitation. Version 0.4.1 is pinned; version 0.4.0 was
yanked and is not used. The crate's own claim of RFC 8785 compatibility is
supplemented here by the RFC sample byte-vector test, but a broader official
conformance corpus and independent non-Rust implementation test are still
required before production activation.

The Rust foundation retains the existing schema-1 test envelope, but this
canonicalization change is a signing-protocol change: manifests signed with
the previous non-JCS serializer do not verify under JCS. No production
manifests exist in this repository, so no migration was performed.

Before any production manifest is issued, the protocol must be versioned
explicitly. The proposed production contract is schema version 2 with a
required signed `canonicalization` value of `jcs-rfc8785` alongside the
existing `signature` object. Schema version 1 must not be interpreted as
either serializer; it is retained only for the disconnected test foundation.
The verifier must reject an unsupported schema or canonicalization identifier
before accepting a signature. Multiple canonicalization schemes must never be
accepted under one protocol version.

## Phase 5 conformance and interoperability status

The in-repository corpus now covers:

- The RFC 8785 Appendix A sample vector, whose expected UTF-8 bytes are
  asserted exactly.
- Recursive property ordering, nested objects and arrays, Unicode, escaping,
  literals, decimal formatting, exponent formatting, and negative zero.
- Invalid JSON, non-finite numeric input, and duplicate keys at both the
  top-level and nested installer object.
- Signature rejection after changing every signed top-level field and every
  signed installer field.
- Altered signatures, unknown key IDs, unsupported algorithms, unknown schema
  fields, URL restrictions, digest restrictions, and size restrictions.

The primary vector source is RFC 8785, Appendix A:
https://www.rfc-editor.org/rfc/rfc8785#appendix-A

The test is intentionally labeled as one official vector, not complete RFC
conformance. The full RFC test material and an independently maintained corpus
should be vendored only after their exact upstream paths, licenses, and expected
outputs are reviewed. Until then, complete conformance remains a release gate.

The Phase 6 forward direction was executed in an isolated Node.js environment.
The reverse direction is reproducible with the checked-in
`scripts/jcs-interoperability.mjs` harness:

1. Generate the canonical bytes for the synthetic manifest payload with the
   independent implementation.
2. Sign those exact bytes with a deterministic test-only Ed25519 key.
3. Pass the JSON fixture and trusted public key to a Rust integration harness
   that calls `verify_and_validate`.
4. Repeat with one changed field, signature, key ID, and algorithm, expecting
   rejection.
5. Run the checked-in harness against the Rust-produced canonical-byte and
   signature constants; it verifies the signature with the independent
   implementation and rejects altered payloads, signatures, and public keys.

This manual procedure must be completed and archived as a release artifact
before production activation. It must not use production keys or endpoints.

## Proposed production trust policy

The following are design requirements pending explicit security-owner approval:

- Embed an approved allowlist of manifest-signing public keys in a reviewed
  application release. Key IDs are stable opaque identifiers and are never
  accepted from downloaded metadata as trust anchors.
- Rotate keys through an authenticated application release. During a defined
  overlap window, the old and successor keys may both verify manifests; the
  old key is removed only by a trusted update or an owner-approved recovery
  release.
- Revoke a compromised key by shipping a trusted trust-anchor update and
  immediately stopping publication under the compromised ID. Downloaded
  revocation metadata cannot expand or replace the embedded trust set.
- Keep production and test keys, manifests, hosts, and certificates separate.
  Deterministic test keys are never valid in production builds.
- Restrict metadata and artifact URLs to approved HTTPS origins, fixed ports,
  no credentials/query/fragment, and a reviewed redirect policy. A future
  downloader must reject redirects to unapproved origins rather than inheriting
  trust from the first URL.
- Require authenticated channel/version metadata, reject equal or older
  versions, and define an authenticated freshness/expiry field before
  publication. Clock failure or stale metadata must fail closed for automatic
  installation while leaving the launcher usable.
- Require the final installer size and SHA-256 from the authenticated manifest,
  then independently validate Authenticode chain trust, code-signing EKU,
  approved publisher identity, certificate renewal, timestamp, and revocation
  policy. No real publisher, thumbprint, endpoint, or public key is specified
  here.
- If trust metadata is unavailable, preserve the current installation and
  continue without automatic Inno installation. Manual recovery may remain
  available only through a separately approved, verified release process.

These are proposed controls, not implemented production trust anchors.

## Historical cross-language interoperability report

The independent implementation used for interoperability testing was the
JavaScript package `canonicalize` version 5.1.0 from
https://github.com/erdtman/canonicalize, licensed Apache-2.0. It was installed
only in a disposable directory with:

```powershell
npm install --no-save --ignore-scripts canonicalize@5.1.0 @noble/ed25519@3.0.0
```

The synthetic manifest used the existing test-only seed consisting of 32 bytes
of `0x07`, key ID `test-key-1`, and the approved synthetic host
`updates.example.test`. The independent implementation produced these exact
canonical bytes for the detached payload:

```text
{"architecture":"x86_64","channel":"beta","installer":{"sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","size":1234,"url":"https://updates.example.test/FableLauncher-Setup.exe"},"platform":"windows","product":"com.fablelauncher.app","schemaVersion":1,"version":"0.1.11"}
```

It produced the detached Ed25519 signature:

```text
l+Jp6yUioN4xvcbahSPAW/+EXVhM4CVeBw0k54r/AyBHvH3h3FcRKVDod2hbssk2NdGhfibpreNWYKOmwLMNBw==
```

The Rust test `accepts_manifest_canonicalized_and_signed_by_independent_javascript_fixture`
asserts the exact bytes and accepts the independently generated signature
through the full manifest verifier. A separate independent JavaScript fixture
also covered nested objects/arrays, Unicode, escaping, numeric formatting,
exponents, and negative zero; its canonical output was compared during the
isolated run. Altered fields, signatures, key IDs, and algorithms remain
covered by Rust rejection tests.

This is an executed cross-language interoperability result, not a claim of
complete RFC conformance. The independent package is a different
implementation from the Rust crate, but the complete official corpus has not
been vendored because its exact corpus paths and licensing require review.
The RFC Appendix A vector and the reviewed local edge-case tests are executed
in Rust. Full corpus review and execution remain a release gate.

An earlier planning note classified decisions as follows; the authoritative
roadmap and current phase assignments are defined below.

- **Owner approval required:** production public key and key ID, rotation and
  compromise response, production/test separation, approved hosts, freshness
  window, Authenticode publisher identity, certificate renewal/revocation
  policy, and NSIS/Inno migration behavior.
- **Engineering implementation:** strict redirect handling, authenticated
  expiry parsing, embedded trust-set lookup, artifact size/hash checks,
  Windows trust API integration, atomic pending state, and post-restart
  reconciliation.
- **Current safe behavior:** trust metadata failure leaves the existing
  installation usable and does not install an Inno artifact.

No production key, endpoint, publisher identity, certificate thumbprint,
release artifact, downloader, installer handoff, or runtime command was added.

## Phase 5 production trust-policy audit and approval record

This phase is policy design and audit only. It does not activate or connect an
Inno runtime updater. The official signed Tauri/NSIS updater remains the only
active runtime updater.

### Current implementation audit

| Control | Status | Evidence or gap |
|---|---|---|
| Detached Ed25519 manifest signature | Implemented and verified | `inno_manifest.rs` removes only the top-level `signature` object, canonicalizes the remaining UTF-8 JSON with pinned JCS, and verifies the caller-supplied key. |
| Duplicate-key rejection | Implemented and verified | Duplicate keys are rejected before `serde_json::Value` conversion. |
| Unknown-field and schema rejection | Implemented and verified | `deny_unknown_fields` and schema validation reject unsupported structures. |
| Active/revoked/test-only manifest keys | Implemented and verified | `TrustedKeySet` rejects revoked and test-only IDs and supports active overlap. |
| Production manifest trust anchors | Not implemented | No production public key or key ID is embedded or provisioned. |
| Product/channel/platform/architecture policy | Implemented and verified | Product, selected channel, Windows, and x86_64 are checked. |
| Version downgrade prevention | Implemented and verified | Candidate SemVer must be strictly newer than the installed version. |
| Manifest freshness/expiry | Not implemented | The schema has no expiry field and no authenticated clock policy. |
| Replay protection across reinstalls/state loss | Not implemented | No authenticated sequence/release counter or persistent anti-replay state exists. |
| URL scheme/host/port restrictions | Implemented and verified | HTTPS, no credentials/query/fragment, default port, non-root path, and caller-approved host are required. |
| Redirect enforcement | Not implemented | No downloader exists; every future redirect target must be revalidated. |
| Installer size/SHA-256 metadata | Implemented and verified | Manifest validation and the Authenticode interface support size/hash checks for a supplied file. |
| Authenticode cryptographic/chain verification | Implemented but not verified | Windows backend uses WinTrust through `verifysign`; only real unsigned-file rejection has been exercised. |
| Approved publisher identity | Implemented but not verified | Subject/thumbprint policy is required, but no approved production identity exists. |
| Timestamp verification | Blocked by current backend | Required timestamp policy fails closed because `verifysign` does not expose sufficient timestamp-result evidence. |
| Revocation verification | Implemented but not verified | Chain revocation can be requested, but no controlled revoked-certificate fixture was run. |
| Artifact-to-installation binding | Blocked by architecture | Path-based checks do not prevent later TOCTOU replacement; no handoff exists. |

### Proposed production publisher policy

Both cryptographic signature/chain validation and explicit publisher identity
must pass. A thumbprint alone is never sufficient. The production policy
should require:

1. A valid Authenticode signature and Windows-trusted certificate chain.
2. Code-signing EKU and certificate validity according to the selected
   timestamp policy.
3. An owner-approved signer identity. Subject matching and SHA-256 leaf
   thumbprint matching should both be supported, but the owner must decide
   whether both are mandatory or whether a controlled renewal set is allowed.
4. Rejection when publisher fields are missing, malformed, conflicting, or
   unrelated to the verified leaf certificate.
5. A separately approved renewal set so certificate renewal does not require
   accepting arbitrary certificates from the same display name.

No publisher subject, thumbprint, certificate, or renewal identity is selected
in this repository.

### Manifest-key rotation and recovery

Production clients should embed a reviewed set of public keys with stable key
IDs. The manifest cannot add or replace trust anchors. Rotation should publish
under both the current and successor keys during an owner-approved overlap
period, then remove the retired key in a trusted application update.

A compromised key requires stopping publication under that ID and shipping a
trusted trust-anchor update that revokes it. Clients offline during the overlap
continue to accept the old key only until the approved retirement policy says
otherwise; emergency recovery must use a separately trusted application
release, not downloaded metadata. Loss of a private key requires replacement
through that trusted channel and must not expose or reconstruct the private key.

The production key IDs, overlap duration, revocation mechanism, offline-client
policy, and emergency recovery owner require explicit approval.

### Host and redirect policy

Production metadata and artifact origins must be an owner-approved HTTPS
allowlist. Entries must be concrete DNS origins, not arbitrary suffix matches.
The client should reject credentials, IP literals unless explicitly approved,
unexpected ports, internationalized-name ambiguity, and HTTP downgrade.
Every redirect target must be parsed and checked against the same allowlist
before following it. Excessive redirects, loops, unapproved hosts, and
redirects to a different scheme fail closed. A manifest or server response
must never expand the allowlist.

No production host is selected here. The downloader and redirect enforcement
are not implemented.

### Freshness, replay, and rollback design

Timestamps alone are insufficient. The proposed production schema should add
authenticated issuance and expiry plus a monotonic release sequence or
equivalent channel counter. Clients should reject stale/expired metadata,
equal or older versions, sequence rollback, and channel changes. Invalid or
uncertain local clock state must fail closed for automatic installation while
leaving the current launcher usable.

Persistent anti-replay state must survive normal restarts and define behavior
for reinstall, state loss, and offline clients. This requires a schema
versioning decision and durable state design; neither is implemented. The
current version comparison is only downgrade protection relative to the
running version and must not be described as complete replay protection.

### Trust-policy decision matrix

| Condition | Required outcome | Enforcing component | Status | Test requirement |
|---|---|---|---|---|
| Unknown/unapproved publisher | Reject | Authenticode policy | Implemented, not verified | Real signed approved/unapproved fixtures |
| Invalid Authenticode signature | Reject | WinTrust backend | Implemented, not verified | Corrupted signed fixture |
| Untrusted certificate chain | Reject | WinTrust backend | Implemented, not verified | Isolated chain fixture |
| Missing/malformed publisher policy | Reject | Authenticode boundary | Implemented and unit-tested | Policy-validation tests |
| Missing/invalid manifest signature | Reject | Manifest verifier | Implemented and tested | Signature-negative tests |
| Unknown/revoked/test-only manifest key | Reject | `TrustedKeySet` | Implemented and tested | Key-state tests |
| Expired/stale manifest | Reject | Future freshness policy | Not implemented | Clock and expiry tests |
| Replay or downgrade | Reject | Future sequence/state policy | Partially implemented | Persistent-state tests |
| Unapproved host or redirect | Reject | Manifest/future downloader | Host check implemented; redirect not implemented | Redirect matrix |
| Artifact size/hash mismatch | Reject | Artifact integrity boundary | Implemented and tested | Mismatch fixtures |
| Missing artifact | Reject | Future downloader/verifier | Interface models failure | Missing-file test |
| Required timestamp unavailable/invalid | Reject | Authenticode boundary | Required policy fails closed; evidence unavailable | Timestamp fixtures |
| Revoked/indeterminate certificate | Reject when mandatory | WinTrust policy | Revocation unverified | Controlled revocation fixtures |
| Mandatory verification network failure | Reject | Future trust backend | Proposed | Offline/revocation-failure tests |

Unknown or indeterminate trust decisions must never become success-shaped
fallbacks.

### Approval workflow and required phases

**Owner/security approval required before implementation:**

- Production publisher identity, renewal set, and certificate policy.
- Production manifest public keys, IDs, rotation overlap, revocation, and
  compromise recovery.
- Approved metadata/artifact origins and redirect policy.
- Freshness, sequence, replay, offline, reinstall, and rollback policy.
- Timestamp and revocation risk acceptance.
- NSIS/Inno installation identity, migration consent, and recovery behavior.

**Required engineering phases:**

1. **Phase 6:** complete identity and NSIS-to-Inno migration design and obtain
   the required owner decisions.
2. **Phase 7:** implement freshness, sequence/replay, redirect, download,
   exact-artifact, handoff, restart, and recovery controls.
3. **Phase 8:** execute signed Authenticode, trust-policy, download, handoff,
   and disposable-Windows migration/recovery fixtures.
4. **Phase 9:** record explicit owner activation approval.

### Production-readiness checklist

The Inno updater must remain disabled until all items are complete:

- [ ] Production publisher and renewal identities approved and independently verified.
- [ ] Production manifest keys provisioned through reviewed secure infrastructure.
- [ ] Rotation, revocation, compromise, and offline-client policy approved.
- [ ] Authenticated freshness and monotonic replay protection implemented.
- [ ] Approved host allowlist and redirect enforcement implemented.
- [ ] Real signed Windows fixtures pass all required Authenticode policies.
- [ ] Timestamp and revocation behavior is evidenced or explicitly risk-accepted.
- [ ] Final size/SHA-256 and exact-artifact binding are protected against TOCTOU.
- [ ] NSIS/Inno migration, interruption, rollback, and restart reconciliation pass.
- [ ] Release pipeline signs and independently validates manifests and installers.
- [ ] Security review and owner activation approval are recorded.

Phase 5 completion does not authorize activation. Phase 6 may complete its
design work using placeholders; it must not generate production identities or
perform migration. The exact conditions before Phase 7 are approved policy
decisions and an implementation plan. Until then, the current Tauri/NSIS
updater remains the sole runtime updater.

## Historical Phase 7 standards and trust verification report

The reverse-direction harness uses the same reviewed independent packages in
an isolated environment:

```powershell
npm install --no-save --ignore-scripts canonicalize@5.1.0 @noble/ed25519@3.0.0
node scripts/jcs-interoperability.mjs
```

`canonicalize` 5.1.0 is the independently maintained JavaScript
implementation from https://github.com/erdtman/canonicalize (Apache-2.0).
`@noble/ed25519` 3.0.0 is used only by the isolated test harness to verify the
Rust-produced deterministic signature; neither package is a production
dependency. The harness asserts exact canonical UTF-8 text, the public key,
and the Rust-produced signature, then rejects an altered payload, altered
signature, and mismatched public key. It was executed successfully during
Phase 7.

The RFC 8785 provenance currently used by repository tests is Appendix A of
the RFC itself:
https://www.rfc-editor.org/rfc/rfc8785#appendix-A

The RFC is an IETF informational specification. Its Appendix A sample vector
is reproduced as a small local assertion rather than vendored wholesale.
The complete Cyberphone corpus has not been redistributed because its exact
revision, corpus paths, and licensing terms still require a release review.
Therefore the implementation is not labeled fully RFC 8785 conformant. The
Rust tests distinguish RFC/JCS behavior from Fable restrictions such as
approved hosts, HTTPS-only URLs, maximum installer size, lowercase digest
format, and strictly newer SemVer.

### Signature-boundary audit

The audit found no defect. Duplicate keys are rejected before signature
processing; the algorithm and key ID are resolved from the parsed signature,
unknown keys and algorithms fail closed, and only caller-supplied public keys
can authorize verification. The top-level signature object is removed before
JCS canonicalization, and manifest deserialization plus policy validation occur
only after signature verification. The module remains disconnected from
installer download and execution.

### Phase 7 decision register

**Product/security-owner approval required:**

- Production manifest public key and stable key ID.
- Rotation overlap, revocation, compromise recovery, and lost-key recovery.
- Strict separation of production and test trust anchors.
- Approved metadata/artifact hosts and redirect policy.
- Authenticated expiry field and freshness window.
- Rollback and downgrade policy.
- Authenticode publisher identity, certificate chain, timestamp, renewal, and
  revocation requirements.
- NSIS-to-Inno installation identity, migration consent, interruption recovery,
  rollback, and post-restart behavior.

**Engineering implementation work:**

- Embed and review the approved trust set.
- Enforce redirect-origin restrictions and authenticated expiry.
- Validate final installer size and SHA-256 before any future handoff.
- Implement Windows trust APIs for Authenticode and test signed fixtures.
- Add atomic pending state and post-restart reconciliation.
- Execute disposable-Windows migration, interruption, recovery, and rollback
  tests.

The Authenticode interface remains fail-closed and non-executing. It models
publisher, chain, timestamp, revocation, and signature failures, but no real
Windows artifact or certificate has been verified in this phase.

## Current architecture

- Tauri CLI: `2.12.0`.
- Rust updater plugin: `tauri-plugin-updater = 2.14.1`.
- Frontend updater package: `@tauri-apps/plugin-updater = 2.14.1`.
- Runtime artifact: Tauri-generated signed Windows NSIS installer.
- Signature policy: `requireSignedVersion: true`.
- Beta endpoint:
  `https://github.com/FableLauncher/Installer/releases/download/Beta/latest.json`.
- Stable endpoint:
  `https://github.com/FableLauncher/Installer/releases/download/Release/latest.json`.
- Updater artifacts are disabled in the base configuration and enabled only for
  explicitly configured signed builds.
- The frontend uses Tauri's `check()` and `downloadAndInstall()` APIs. It does
  not launch downloaded executables directly.
- Automatic and manual checks share an in-flight promise. Download state uses
  Tauri `Started`, `Progress`, and `Finished` events.

The current release endpoints are not production-ready: the public Beta and
Stable `latest.json` URLs currently return HTTP 404. Beta contains only a legacy
Inno asset, and Stable contains no assets.

## Current Inno installer

The separate manual installer is
[FableLauncher-Inno.iss](../installer/FableLauncher-Inno.iss).

- AppId: `com.fablelauncher.app-manual`.
- Install directory: `%LOCALAPPDATA%\Fable Launcher Manual`.
- Privilege mode: per-user (`PrivilegesRequired=lowest`).
- It installs the launcher executable and icon resource only.
- It has no broad uninstall-delete directives.
- It asks for confirmation when an existing legacy or NSIS installation is
  detected.
- It does not uninstall, migrate, or replace another installation.

The manual installer must retain this identity until an explicit migration
design is approved and tested.

## Active schema-version-1 trust separation

The active launcher and standalone updater helper use the shared compiled
`ActiveInnoTrust` policy in `inno_update.rs`; the dormant schema-version-2
verifier is not used as a substitute. `FABLE_INNO_TRUST_MODE` must be exactly
`production` or `test` at build time.

Production mode selects the existing `FABLE_INNO_TRUSTED_PUBLIC_KEY` and
`FABLE_INNO_TRUSTED_KEY_ID` pair and, when trust material is supplied, requires
the active ID in `FABLE_INNO_PRODUCTION_KEY_IDS`. Test mode requires the separate
`FABLE_INNO_TEST_TRUSTED_PUBLIC_KEY` and `FABLE_INNO_TEST_TRUSTED_KEY_ID` pair,
requires its ID in `FABLE_INNO_TEST_KEY_IDS`, and rejects production trust
variables. There is no fallback between modes. `FABLE_INNO_TEST_KEY_IDS` and
`FABLE_INNO_REVOKED_KEY_IDS` compile explicit rejection sets for production
builds. Unknown, revoked, test-only, malformed, or missing trust configuration
fails closed. The selected mode and source are compiled into both binaries,
and both call the same active schema-version-1 canonical signature verifier.

This change does not generate keys, provision production trust, enable automatic
Inno updates, change endpoints, or migrate the manifest to schema version 2.
The package builder can create a test-only signed package when the explicit test
trust variables and a disposable signing seed are supplied; it never generates
or embeds a private key. Production release readiness remains blocked until
reviewed production trust material and the other documented release gates exist.

## Proposed Inno updater architecture

The proposed runtime path would be implemented in stages:

1. Select the existing Beta or Stable channel without fallback or silent channel
   switching.
2. Fetch a channel-specific authenticated manifest over HTTPS.
3. Verify the manifest signature against a public verification key embedded in
   the application.
4. Validate product, channel, SemVer, platform, architecture, URL, size, and
   digest fields.
5. Download the installer to a private temporary directory using a temporary
   filename.
6. Verify final size and SHA-256 against the authenticated manifest.
7. Verify the Windows Authenticode signature and approved publisher policy.
8. Re-check that the verified file has not changed before handoff.
9. Record a minimal pending-update state.
10. Request explicit user confirmation and hand off to Inno using safe process
    APIs and fixed arguments.
11. Exit the launcher without claiming success.
12. On the next launch, compare the running version with the pending target and
    reconcile the state.

The handoff must accept only an internally tracked verified artifact. The
frontend must never provide an arbitrary executable path, URL, command, or
installer arguments.

## Proposed manifest contract

The eventual Inno manifest should be a versioned, signed document. The
canonical bytes and detached-signature encoding must be specified before
implementation. The logical fields are:

```json
{
  "schemaVersion": 1,
  "product": "com.fablelauncher.app",
  "channel": "beta",
  "version": "0.1.10",
  "platform": "windows",
  "architecture": "x86_64",
  "installer": {
    "url": "https://approved-host.example/path/FableLauncher-Setup.exe",
    "size": 0,
    "sha256": "64-lowercase-hex-characters"
  },
  "keyId": "approved-key-id",
  "publishedAt": "2026-01-01T00:00:00Z"
}
```

The example host and key identifier are placeholders only and are not configured
production values. The actual host, schema bytes, signature algorithm, key
rotation policy, and public key require owner approval. A checksum from an
unauthenticated manifest is not sufficient authentication.

Required rejection cases include malformed JSON, unsupported schema, wrong
product/channel/platform/architecture, invalid SemVer, non-HTTPS URL, unsafe
redirect, invalid digest, unreasonable size, unknown key, invalid signature,
equal/older version, and channel downgrade.

## Trust and verification design

### Manifest

Use a maintained Rust cryptographic implementation compatible with the current
toolchain. Sign the exact canonical manifest bytes. Embed only the approved
public verification key. Private metadata-signing keys remain in protected
release infrastructure.

Key rotation must support an explicitly pinned successor key, with a documented
overlap period and revocation response. The application must never trust a
public key delivered by the manifest itself.

### Installer

The installer must be signed with an approved Windows Authenticode publisher
certificate. Verification must use Windows trust facilities or a reviewed
library that invokes equivalent trust validation. The policy must define:

- Expected publisher identity.
- Certificate-chain and revocation behavior.
- Timestamp handling.
- Certificate renewal and rotation.
- Response to certificate or signing-key compromise.

No publisher identity, certificate thumbprint, signing key, or trust result is
currently configured in this repository.

## State machine and recovery

The planned states are:

```text
Idle
  -> Checking
  -> Available
  -> Downloading
  -> Verifying
  -> ReadyToInstall
  -> Installing
  -> RestartRequired
  -> Completed
```

Any active state can transition to `Failed` or `Cancelled` where safe.

Pending state should contain only the current application version, target
version, verified temporary installer path, state, and timestamp. It must be
written atomically and treated as invalid if malformed or stale. It must never
contain tokens, authentication data, or signing secrets.

The launcher must report success only after a later launch verifies the expected
version. A failed installation must not trigger an automatic retry loop. The
current installation and user data must remain available for manual recovery.
Automatic rollback is not promised until it is demonstrated for the selected
Inno configuration.

## Installation identity and migration

The current NSIS installation and manual Inno installation have different
identities and directories. They cannot be assumed to be safe in-place
interchanges.

Migration cases requiring isolated Windows tests:

1. Fresh manual Inno installation.
2. Update of an existing same-identity Inno installation.
3. Existing NSIS installation.
4. Existing manual Inno installation.
5. Both NSIS and manual Inno installations.
6. Interrupted update.
7. Failed installation or failed first launch.
8. User-data preservation and recovery.

Until these cases are tested, the project must not silently overwrite or
uninstall either installation. The existing manual installer continues to use
its separate directory and explicit detection prompt.

## Phase 5 approval reconciliation and Phase 6 identity/migration design

### Inno update release-artifact format

The non-executing release foundation defines a dedicated Windows x64 ZIP and
manifest, separate from Tauri `latest.json` and its minisign key. The ZIP
filename is `FableLauncher-<version>-windows-x86_64.zip`; its permitted
entries are exactly `fable-launcher.exe` and `resources/icon.ico`. User data,
the manual Inno installer, and `fable-launcher-updater.exe` are excluded.

`FableLauncher-Inno-update.json` uses schema version 1 and includes the product,
channel, platform, architecture, version, authenticated `issuedAt`,
`expiresAt`, `releaseSequence`, and package filename, HTTPS URL, size, and
lowercase SHA-256 digest. The detached signature is Ed25519 and is verified
over the canonical JSON payload without the signature object. This is a
separate trust contract; the Tauri/NSIS public key and `latest.json` must not
authorize it.

The release packager derives the ZIP size and digest after writing the actual
artifact. It requires externally supplied Inno key ID, detached signature,
release sequence, timestamps, and package base URL. No production Inno key,
publisher identity, or signed manifest is present in this repository, so
automatic downloading and installation remain disabled.

The current non-executing detection/staging implementation exposes typed
internal Tauri commands for checking, downloading, cancellation, and status.
Build-time configuration requires a dedicated manifest endpoint, Ed25519 public
key, key ID, and channel. It rejects non-GitHub HTTPS endpoints, unsupported
targets, stale or invalid timestamps, replay regressions, invalid signatures,
size/digest mismatches, oversized responses, unsafe ZIP contents, and partial
downloads. A failed download removes its temporary file; a verified package is
atomically staged under application data. This boundary does not execute the
ZIP, launch Inno Setup, or restart the launcher.

## Step 4 notification boundary

Startup begins the existing Inno manifest check while the normal launcher
startup work is completing. A newer verified manifest starts the existing
background download; the launcher does not wait for the ZIP download before
showing the main interface. Only a package that has passed signature, freshness,
replay, size, digest, and exact-content checks is marked `staged`.

The staged package and its verified manifest are retained under the existing
Inno staging directory. On the next launch, the manifest and package are
revalidated before the notification is shown, so an already staged update is
not downloaded again. The notification is session-scoped: it shows the actual
version, starts a 15-second countdown, and offers `Update` and `Later`.
`Later` keeps the staged package and suppresses the notification only until the
process exits. A later launch starts a fresh countdown.

Both `Update` and countdown expiry use the single
`request_inno_update_installation` Tauri command. It accepts only the manual
Inno installation, starts the bundled helper with the current launcher PID and
verified staged paths, and exits the launcher. The helper independently
validates the manifest and package, writes a transaction journal, extracts to a
private directory, backs up the two permitted application files, replaces and
hash-verifies them, and launches the updated executable.

The new launcher confirms startup through the transaction identifier only after
the helper records the `launching` state. The helper commits and removes
backups only after confirmation. Replacement, verification, launch, or
confirmation failure rolls back from the verified backup; incomplete journals
are recovered on the next helper start. Corrupt or unsafe journals fail closed.

The helper is not allowed to update the NSIS installation or overwrite itself.
The implementation is covered by deterministic unit checks, but real Windows
manual-installation, process-identity, power-loss, and startup-timeout
integration tests remain outstanding. Production use remains blocked until the
dedicated Inno trust configuration and those integration tests are approved.

### Authoritative roadmap

The original roadmap is preserved:

1. **Phase 4B:** real Windows Authenticode integration tests.
2. **Phase 5:** production trust-policy audit, owner approval, and resolution
   of policy requirements.
3. **Phase 6:** installation identity and NSIS-to-Inno migration strategy.
4. **Phase 7:** download integrity, exact-artifact protection, installer
   handoff, restart reconciliation, and recovery.
5. **Phase 8:** end-to-end testing in a disposable Windows environment.
6. **Phase 9:** explicit owner approval to activate automatic Inno updating.

Freshness, authenticated release sequencing, replay protection, redirect
enforcement, and secure downloading are prerequisites for the future update
pipeline, but are not silently reclassified as Phase 6 implementation. They
belong primarily to Phase 7, with their end-to-end evidence in Phase 8.

### Phase 5 decision reconciliation

| Decision or control | Classification | Current status and consequence |
|---|---|---|
| Authenticode publisher identity and approved renewal identities | Owner decision required | No identity or thumbprint is selected. The verifier must reject missing or conflicting policy. |
| Subject/thumbprint matching semantics | Implemented policy; production identity still owner-controlled | Both configured values must match; no production subject or thumbprint is selected. |
| Manifest public keys and key IDs | Owner decision required | `TrustedKeySet` is testable, but no production trust set is embedded. |
| Key rotation and emergency revocation | Owner decision required; implementation required | Overlap is modeled; trusted application recovery and offline-client behavior are not implemented. |
| Metadata and artifact origins | Owner decision required | URL validation accepts caller-approved hosts; no production host is approved. |
| Redirect policy | Engineering requirement; implementation required in Phase 7 | No downloader exists. Future redirects must be revalidated against the approved origin policy. |
| Freshness and expiry | Engineering requirement; implementation required in Phase 7 | Current schema has no expiry or authenticated issuance field. |
| Replay and monotonic release sequence | Owner decision required; implementation required in Phase 7 | Installed-version comparison is not complete replay protection. |
| Downgrade and rollback behavior | Owner decision required | Equal/older versions are rejected by the manifest foundation; installer rollback is not implemented. |
| Timestamp verification | Blocked by current backend; explicit risk acceptance required | Required timestamps fail closed because `verifysign` does not expose enough evidence. |
| Revocation and indeterminate results | Engineering requirement; blocked by evidence | Revocation can be requested through WinTrust, but controlled fixtures have not been run. |
| Persistent trust and anti-replay state | Implementation required in Phase 7 | No updater state store exists. |
| Offline-client recovery | Owner decision required | The launcher must remain usable, but automatic installation must not proceed on stale or indeterminate trust data. |
| Installation identity and migration compatibility | Design required in Phase 6 | No persistent installation identifier or migration marker exists today. |

The Phase 5 audit is not approval. Production activation requires a recorded
decision for every owner-controlled item and evidence for every verification
control.

### Current identity findings

| Identity | Repository evidence | Finding |
|---|---|---|
| Product identity | Tauri `productName` is `Fable Launcher`; manifest product ID is `com.fablelauncher.app` | Product identity is distinct from installation location. |
| Application identity | `src-tauri/tauri.conf.json` identifier is `com.fablelauncher.app` | This is the Tauri/runtime identity, not a unique installed-copy ID. |
| NSIS installation identity | Generated NSIS configuration uses current-user mode, HKCU uninstall metadata under `Software\Microsoft\Windows\CurrentVersion\Uninstall\Fable Launcher`, and stores `InstallLocation`/`UninstallString` | Existing installations can be discovered through installer metadata, but the exact path is user-selectable and must be read rather than guessed. |
| Manual Inno identity | AppId is `com.fablelauncher.app-manual`; directory is `%LOCALAPPDATA%\Fable Launcher Manual` | Deliberately separate manual installation; it is not an in-place NSIS upgrade. |
| User-data identity | `app_local_data_dir` contains `launcher.json` and managed `instances`; configured Minecraft directories may be elsewhere | User data is not the installation directory and must never be deleted as migration fallback. |
| Update-artifact identity | Future manifest fields include version, size, URL, and SHA-256; Authenticode is a separate check | A version or path alone does not identify the exact bytes later installed. |
| Persistent installation ID | No installation ID, marker, or migration record was found | Must not be invented or generated in this design phase. |

No hardware fingerprinting or personal identifier is appropriate. If a future
implementation needs an installation ID, it should be a random opaque value
generated per installed copy, stored in a protected application-owned file
separate from launcher accounts, and preserved only for a verified same-copy
upgrade. Missing, corrupt, moved, or conflicting state must produce an
ambiguous-installation result requiring explicit user action, not destructive
replacement. Reinstall behavior must define whether it creates a new ID; it
must not use the ID to identify a person or machine.

### Proposed NSIS-to-Inno migration strategy

The safe strategy is staged coexistence, not silent replacement:

1. Continue updating an existing NSIS installation with the official signed
   Tauri/NSIS updater.
2. Offer a future Inno migration only through an explicitly approved,
   user-confirmed flow after all Phase 7 trust gates pass.
3. Discover NSIS installations from per-user uninstall metadata and verify the
   recorded executable, product identity, version, and install path. A path,
   display name, or directory heuristic alone is insufficient.
4. Detect the separate manual Inno installation independently by its distinct
   AppId and directory. Never treat it as an NSIS upgrade.
5. If exactly one compatible installation is identified, preserve its selected
   path and user-data locations. If identity is missing, conflicting, or
   multiple installations are present, stop and request explicit selection.
6. Do not remove the old installation or user data as part of detection,
   failure, interruption, or ambiguity handling.
7. Prefer installing the new package into the verified existing application
   directory only after the Inno package explicitly supports that identity.
   Otherwise use a separately approved new directory and leave the old
   installation available for rollback.

The current manual Inno script does not implement this strategy: it always
uses a separate directory, asks before coexisting with another installation,
and does not migrate or uninstall it. That behavior remains unchanged.

### Migration state and recovery

| State | Allowed transition | Recovery invariant |
|---|---|---|
| `DetectedNone` | `InstallFresh` | Do not alter unrelated installations or data. |
| `DetectedSingleNsis` | `AwaitingConsent` | Preserve recorded NSIS path and user-data roots. |
| `DetectedManualInno` | `AwaitingConsent` | Do not classify as NSIS or silently overwrite it. |
| `DetectedAmbiguous` | `Blocked` | Require user selection; no destructive action. |
| `AwaitingConsent` | `Installing` or `Cancelled` | Cancellation leaves the current installation usable. |
| `Installing` | `Completed`, `Interrupted`, or `Failed` | Never report success before a later launch verifies the result. |
| `Interrupted`/`Failed` | `Retry`, `Rollback`, or `ManualRecovery` | Preserve the prior installation and all user data. |
| `Completed` | `Reconciled` | Verify executable identity, version, paths, and persisted data after restart. |

Rollback is a design requirement, not a current guarantee. A future installer
must define file-lock handling, running-process shutdown, elevation, shortcut
and uninstall registration, interrupted replacement, and whether the prior
NSIS installation remains available. Automatic uninstall, directory deletion,
or data migration must not be used as a fallback.

### Phase 6 acceptance checklist

- [ ] Product, application, installation, artifact, and user-data identities are separately defined.
- [ ] Existing NSIS registry/path discovery is specified and ambiguity fails closed.
- [ ] Manual Inno identity remains separate and unchanged.
- [ ] Custom installation paths and per-user behavior are covered.
- [ ] Same-directory upgrade versus side-by-side installation is an approved choice.
- [ ] Running-process, file-lock, elevation, shortcut, uninstall, and restart behavior are specified.
- [ ] Interrupted migration and manual recovery preserve the prior installation and user data.
- [ ] Migration acceptance cases are ready for a disposable Windows test environment.
- [ ] No installation identity is generated or migrated in Phase 6.

### Phase 7 and Phase 8 dependency matrix

| Requirement | Phase | Status |
|---|---|---|
| Freshness/expiry and authenticated release sequence | Phase 7 | Design exists; implementation required. |
| Persistent anti-replay and rollback state | Phase 7 | Not implemented; owner policy required. |
| Redirect-target validation | Phase 7 | Not implemented. |
| Secure download, final size, and SHA-256 | Phase 7 | Interface-level checks exist; downloader absent. |
| Exact artifact binding and TOCTOU protection | Phase 7 | Blocked by current path-based architecture. |
| Installer handoff and restart reconciliation | Phase 7 | Not implemented. |
| Approved trust anchors and publisher policy | Phase 7 | Owner approval and real evidence required. |
| Signed/unsigned/tampered/publisher/chain/EKU fixtures | Phase 8 | Blocked by unavailable controlled signing fixtures. |
| Timestamp, revocation, and indeterminate trust fixtures | Phase 8 | Not verified. |
| Key rotation, retired-key, stale/replayed-manifest tests | Phase 8 | Not implemented/tested. |
| Download interruption and digest mismatch | Phase 8 | Requires Phase 7 downloader. |
| NSIS-to-Inno migration and data-preservation tests | Phase 8 | Requires disposable Windows environment. |
| Activation decision | Phase 9 | Explicit owner approval required after all evidence. |

### Safety invariants

All future work must preserve these invariants:

1. The signed Tauri/NSIS updater remains the only active runtime updater until
   Phase 9 approval.
2. Automatic Inno updating remains disabled throughout Phase 6.
3. Minecraft instances, saves, mods, settings, accounts, and other user data
   are never deleted as migration fallback.
4. Unknown installation identity never authorizes destructive replacement.
5. A valid manifest never by itself authorizes installer execution.
6. Digest and Authenticode checks must refer to the same intended artifact.
7. Path-based verification is not complete TOCTOU protection.
8. Interrupted migration has a documented recovery path.
9. Unapproved publishers, keys, hosts, and redirects fail closed.
10. Missing timestamp or revocation evidence is not silently treated as success.
11. Production private keys and credentials never enter the application or repository.
12. No trust-store change, release publication, migration, or installer execution
    occurs in Phase 6.

### Phase 9 activation gate

Phase 9 requires an explicit owner decision after Phase 7 implementation and
Phase 8 disposable-environment evidence. Passing tests, completing an Inno
installer, or completing a migration does not activate the runtime path.
Until that decision is recorded, the official signed Tauri/NSIS updater remains
the only active updater and the manual Inno installer remains manual-only.

## Stage 4 channel, redirect, and helper protections

The active schema-v1 Inno path now pins the compiled channel to one static
manifest endpoint. Beta uses the `Beta` release tag and Stable uses the
`Release` release tag. The build script rejects a configured channel or
manifest URL that disagrees with the channel derived from `APP_VERSION.beta`;
there is no GitHub API discovery or runtime channel override.

Manifest and package downloads use a shared restricted redirect policy. HTTPS,
credential-free URLs, default HTTPS ports, non-IP hosts, exact host allowlists,
and a maximum of five redirects are required. The approved GitHub hosts are
`github.com`, `release-assets.githubusercontent.com`, and
`objects.githubusercontent.com`; the latter two are permitted for GitHub
release asset delivery redirects. Package initial URLs remain pinned to the
version-specific Beta or Release tag path. HTTP downgrades, lookalike domains,
userinfo tricks, unrelated hosts, loops, malformed destinations, and excessive
redirects fail closed.

The standalone helper performs no network download. It independently verifies
the authenticated manifest and staged ZIP, then requires the staged release to
match the launcher's replay state at `%APPDATA%\\com.fablelauncher.app\\inno-update`.
The state must contain the same product, channel, release sequence, version,
and package digest. Missing or corrupt state and any sequence/version/digest
mismatch prevent direct helper invocation from proceeding. The helper retains
the manual installation identity and transaction recovery protections.

Stage 4 tests cover exact channel endpoints, cross-channel rejection, unknown
and missing endpoints, package tag and filename binding, HTTPS-only redirect
handling, approved GitHub asset redirects with delivery queries, lookalike and
userinfo hosts, redirect limits, and exact replay-state handoff matching.

## Phase 7 secure pipeline primitives

Phase 7 adds isolated, non-executing Rust primitives in
`src-tauri/src/inno_pipeline.rs`. The module is compiled for regression
coverage but is not exposed as a Tauri command, frontend action, startup hook,
scheduler, downloader, or process-launch path. It cannot activate an Inno
update.

### Implemented and tested

- **Authenticated freshness validation:** schema fields `issuedAt`,
  `expiresAt`, and `releaseSequence` are optional for compatibility with the
  existing disconnected schema-1 fixtures, but are included in the signed
  canonical object when present. `validate_freshness` requires them under an
  explicit `FreshnessPolicy`, rejects malformed or contradictory timestamps,
  future issuance outside skew, expiry, and maximum lifetime violations. The
  caller supplies `SystemTime`, so boundary tests are deterministic.
- **Sequence and downgrade checks:** `ReplayState::accept` requires the same
  product/channel, a strictly increasing authenticated sequence, and a
  candidate version newer than both the installed and previously accepted
  versions. Semantic version comparison is not used as a substitute for the
  sequence.
- **Persistent replay state:** `ReplayState` is JSON-serialized to a private
  caller-selected path. Writes use a flushed temporary file and replacement
  (`ReplaceFileW` on Windows, rename semantics elsewhere). Corrupt, missing, or
  failed state returns an explicit error; it never disables checks. The
  `accept_and_save_replay_state` operation holds an exclusive standard-library
  file lock across load, monotonic acceptance, and replacement, preventing
  concurrent writers from losing a higher sequence.
- **Crash recovery:** A restart may find a synchronized orphan temporary file
  left by an interrupted write. `recover_replay_state` validates the primary
  state while holding the same lock and removes only matching orphan
  temporary files. It never promotes an orphan over the primary state and
  leaves orphan files in place when the primary state is corrupt.
- **Origin policy:** `RedirectPolicy` requires HTTPS, rejects credentials,
  non-default ports, IP literals, query/fragment URLs, unapproved hosts, and
  redirect-count overflow. It does not follow redirects or expand the
  allowlist. No production host is configured.
- **Staged artifact record:** `verify_staged_artifact` rejects missing files,
  symlinks, size mismatches, oversized artifacts, digest mismatches, and empty
  policy identifiers. It records product, version, digest, size, staged path,
  verification policy, publisher-policy reference, and verification time.
- **Non-executing state machine:** `PipelineStateMachine` rejects illegal
  transitions and requires manifest acceptance, download/staging, integrity,
  Authenticode, and handoff-preparation states in order. `prepare_handoff`
  always returns `HandoffDisabled`.

The tests cover current/expired/future/overlong freshness, sequence
regression/version downgrade, state round trips and corruption, redirect
scheme/host/limit failures, staged artifact verification, illegal state
skips, and the disabled handoff boundary.

### Compatibility and limitations

The new manifest fields are optional to preserve existing signed test
fixtures. This is not a production compatibility decision: production
metadata must use an explicitly versioned schema that requires authenticated
freshness and sequence fields before activation. Existing schema-1 manifests
remain a disconnected foundation and must not be accepted by a future
production pipeline without an owner-approved migration.

The current module does not perform HTTP requests, download bytes, follow
redirects, invoke Authenticode, or bind an artifact to an installer process.
The artifact record stores a path plus observed size/digest; repeated
path-based checks are not complete TOCTOU protection. A future Phase 7
implementation must use an exact-artifact handoff design, revalidate the
artifact immediately before any approved handoff, and address reparse-point
and file-sharing semantics. Until that is demonstrated, the record is not
handoff-eligible.

Offline behavior is fail-closed for freshness and replay state: no stale
metadata or missing required state is accepted. Recovery from interrupted
updates must be separately authenticated and must not clear or lower replay
state. The current primitives do not implement automatic recovery, migration,
or installer execution.

### Phase 7 evidence classification

| Capability | Status | Evidence |
|---|---|---|
| Freshness parsing and policy checks | Implemented but not connected to production flow | Deterministic Rust unit tests |
| Authenticated freshness fields | Implemented in signed model; production schema migration pending | Manifest serialization and tests |
| Sequence/downgrade validation | Implemented but not connected to production flow | Replay unit tests |
| Durable replay-state replacement | Implemented as isolated helper | Round-trip, replacement, and corruption tests |
| Replay-state concurrency control | Implemented as isolated helper | Exclusive lock spans read-modify-write; deterministic concurrent-writer test |
| Replay-state crash recovery | Implemented as isolated helper | Orphan cleanup after interrupted write; corrupt-primary fail-closed test |
| Redirect target validation | Implemented as policy interface | Deterministic URL tests; no HTTP client |
| Secure download/staging | Not implemented | No downloader or staging allocator |
| SHA-256/size record | Implemented for supplied staged path | Local fixture test |
| Authenticode/publisher integration | Existing backend remains separate and limited | Real unsigned fixture only |
| Exact artifact identity/TOCTOU protection | Blocked by architecture | No handoff or immutable object |
| Handoff | Explicitly disabled | `HandoffDisabled` test |
| Restart reconciliation/recovery | State vocabulary only | No persisted pipeline state or runtime integration |

Phase 8 still requires disposable Windows tests for signed publishers,
certificate-chain/EKU behavior, timestamp/revocation outcomes, real redirect
and download interruption behavior, exact-artifact protection, handoff
simulation, restart reconciliation, and NSIS-to-Inno migration recovery.
Phase 9 still requires explicit owner activation approval.

### Phase 7 validation record

The following checks were executed after the Phase 7 changes:

- `cargo test --manifest-path src-tauri/Cargo.toml inno_pipeline --lib`:
  **7 passed, 0 failed**.
- `cargo test --manifest-path src-tauri/Cargo.toml inno_manifest --lib`:
  **13 passed, 0 failed**.
- `cargo test --manifest-path src-tauri/Cargo.toml --lib`:
  **317 passed, 0 failed**.
- `cargo fmt --manifest-path src-tauri/Cargo.toml -- --check`: **passed**.
- `node --test tests/update-flow.test.mjs`: **15 passed, 0 failed**.
- `npm test`: **234 passed, 0 failed**.
- `npm run build`: **passed** (TypeScript and Vite production build).
- `cargo clippy --manifest-path src-tauri/Cargo.toml --lib -- -D warnings`:
  **failed on pre-existing lint debt**, including
  `src-tauri/src/instances/content.rs:3100` redundant field names and other
  existing warnings. No unrelated lint was changed.

The new direct dependency `time` is used only to parse authenticated RFC3339
freshness timestamps with a deterministic caller-supplied clock. No network,
installer, or production trust dependency was added. The Windows
`Win32_Foundation` feature was enabled for the existing `ReplaceFileW` durable
state replacement helper.

## Phase 8 disposable Windows verification report

Phase 8 was executed only to the extent safe in the current host environment.
This checkout is running on Windows 10 build `10.0.26300.0`, AMD64, with Rust
`1.98.1` and Cargo `1.98.1`. It is not a disposable VM or isolated Windows
test machine. No VM snapshot/reset procedure, test certificate, private
signing key, `signtool.exe`, `makecert.exe`, or OpenSSL toolchain was available.
Only `certutil.exe` was present. No trust store, Defender, SmartScreen,
production endpoint, production installer, credential, or signing secret was
used.

### Evidence obtained

- Focused Phase 7 pipeline tests: **9 passed, 0 failed**.
- Full Rust library tests after Phase 8 coverage additions:
  **319 passed, 0 failed**.
- Real Windows unsigned-fixture WinTrust test:
  `cargo test --manifest-path src-tauri/Cargo.toml authenticode::tests::windows_backend_rejects_real_unsigned_local_fixture --lib`:
  **1 passed, 0 failed**.
- The real backend returned `MissingSignature` for the temporary unsigned
  local fixture.
- Local filesystem tests covered valid staged bytes, missing files, wrong
  size, wrong digest, replay-state replacement, corruption, and state-machine
  ordering.
- No local networking integration was run because there is no redirect-following
  downloader or HTTP pipeline in the Phase 7 module.
- No actual installer migration, restart of an installed update, or migration
  registry manipulation was performed. Migration behavior remains simulation
  and documentation only.

### Unavailable real fixtures and blockers

The following cases remain unverified because safe dedicated signing material
and an isolated trust environment were unavailable:

- Valid signed approved publisher.
- Valid signed unapproved publisher.
- Modified signed artifact.
- Untrusted chain.
- Missing code-signing EKU.
- Expired certificate.
- Valid or invalid timestamp.
- Revoked certificate.
- Real signed fixture with incorrect expected size or digest.

The `verifysign` backend still does not expose sufficient timestamp-result
evidence for the required timestamp policy, so required timestamps continue to
fail closed. Revocation behavior has not been demonstrated with a controlled
certificate. These are not treated as passing results.

### Persistence, recovery, and TOCTOU findings

The isolated replay-state tests demonstrate round-trip serialization,
replacement of an existing state file, corruption rejection, deterministic
concurrent read-modify-write serialization, and cleanup of an orphan
temporary file after an interrupted write. The lock protects cooperating
processes using this helper, and the primary file remains protected by
flush-plus-replace semantics. These tests do not prove behavior under power
loss, filesystem-controller failure, or local storage rollback. Restoring an
older local state cannot currently be detected without a trusted platform or
server-side anchor. Reinstall, disk rollback, and migration anti-replay
behavior remain unverified.

The rollback test is intentionally negative evidence: after sequence 4 has
been persisted, replacing the primary file with an older but valid sequence-1
state allows sequence 2 to pass the local monotonic check again. Atomic
replacement, file locking, checksums, and JSON validity do not detect a
deliberate restoration of a previously valid file. A safe future solution
requires an owner-approved rollback-resistant anchor outside the replaceable
state file, such as a trusted platform-protected monotonic value or an
authenticated server-side release record. Hardware fingerprints and invented
external services are not solutions implemented here.

The artifact record checks a path's observed bytes and rejects symlinks, but
does not provide immutable-handle execution binding. Repeated path checks do
not eliminate TOCTOU substitution. No handoff is possible because
`prepare_handoff` is explicitly disabled.

### Phase 8 status

Phase 8 is **partially complete**. Unit and local filesystem evidence is
available, and real unsigned WinTrust rejection is confirmed. Disposable
Windows end-to-end testing, real signed Authenticode coverage, timestamp and
revocation evidence, real network redirect/download coverage, restart
reconciliation, and migration recovery remain blocked. Phase 9 owner approval
cannot be requested on this evidence.

## Release infrastructure required

For each fixed channel, release automation must:

1. Build the intended Inno installer.
2. Authenticode-sign it with the approved publisher certificate.
3. Compute final size and SHA-256.
4. Canonicalize and sign the manifest after the artifact is final.
5. Publish the manifest, signature, and installer through the approved channel.
6. Verify public metadata and artifacts without installing them.
7. Fail the release if any signature, version, channel, size, or digest is
   missing or inconsistent.

The current repository has no authenticated Inno manifest publisher, no
Authenticode policy, and no release workflow producing this contract. The
existing Tauri `latest.json` and minisign signature must not be reused for Inno.

## Staged activation plan

1. **Design:** this document and owner approval of identity and trust policy.
2. **Non-executing foundation:** manifest schema/parser, signature verification,
   publisher-policy checks, and tests with test-only fixtures.
3. **Verified downloader:** bounded download and digest validation with execution
   disabled by default.
4. **Test artifacts:** signed test Inno packages and authenticated test metadata.
5. **Disposable Windows testing:** fresh install, same-identity update, migration,
   interruption, failure recovery, and post-restart verification.
6. **Security review:** inspect the full verification-to-execution boundary and
   release pipeline.
7. **Owner approval:** approve keys, publisher policy, installation identity,
   migration behavior, and rollback limitations.
8. **Activation:** switch runtime channels only after all gates pass.
9. **Removal:** remove the Tauri updater only after the Inno path is operational,
   verified, and a rollback plan is approved.

## Decisions requiring owner approval

- Authenticated manifest format and canonicalization.
- Metadata signature algorithm and protected key-management process.
- Approved Authenticode publisher and certificate policy.
- Beta and Stable hosting locations and immutable-release policy.
- Same-identity Inno installation directory for runtime updates.
- NSIS-to-Inno migration behavior and user-consent flow.
- Pending-state location, retention, and recovery policy.
- Whether rollback is supported or manual recovery only.
- Criteria for removing the official Tauri updater.

## Current blockers

- Beta and Stable Tauri metadata endpoints return 404.
- No authenticated Inno manifest exists.
- No approved Inno metadata public key exists.
- No approved Authenticode publisher policy exists; the non-executing backend
  has only limited real-fixture evidence.
- No signed Inno release pair or disposable test environment is available.
- NSIS-to-Inno migration compatibility is unproven.

Until these blockers are resolved, the safe implementation boundary is
documentation and non-executing testable components. The official signed
Tauri/NSIS updater remains active and no downloaded Inno installer may be
executed.
