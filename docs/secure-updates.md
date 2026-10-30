# Secure Tauri updater setup

Fable Launcher uses the official Tauri v2 updater plugin for updates. Windows updates use Tauri's NSIS updater bundle and signature verification. The legacy Inno Setup installer/helper flow is no longer part of the project. Existing Inno Setup installations are not eligible for an in-place NSIS update; users of those installations must first install a compatible NSIS release manually.

The updater is disabled by default. It is registered only when a build is explicitly enabled with a valid minisign public key and a generated per-build configuration. No signing key or release asset is included in this repository.

The frontend uses the official updater resource for both automatic and manual checks. Checks are shared so a periodic check cannot overlap a manual check. Installation uses Tauri's verified `downloadAndInstall` operation and reports its real `Started`, `Progress`, and `Finished` events; no fabricated percentage is shown. A failed check or download leaves the launcher usable and retryable. On Windows, the official updater launches the signed NSIS installer and exits the current process as part of the handoff, so the current process does not claim installation success before the next launcher start. Post-restart version reconciliation is still a release-process responsibility because no updater state store or restart verifier is currently present.

## Inno Setup migration status

The separate Inno Setup installer is manual-only and is not an automatic updater. A secure migration to an Inno runtime updater is currently blocked because this project has no approved production manifest key, Authenticode publisher policy, signed Inno release workflow, or disposable-environment NSIS-to-Inno migration procedure. A non-executing manifest foundation and limited Windows verification backend exist, but they are not production trust anchors. The existing Tauri `latest.json` contract and minisign signature authenticate Tauri NSIS updater bundles only; they must not be reused to authorize an Inno executable. Until the remaining trust and migration gates are established, the official signed Tauri/NSIS updater remains the only runtime update path and no downloaded Inno installer may be executed.

The historical interoperability work and Phase 5 audit recorded protocol
conformance evidence and a proposed production trust policy. Phase 6 is
limited to installation identity and NSIS-to-Inno migration design; freshness,
anti-replay, redirect enforcement, downloading, and installer handoff remain
future Phase 7 work. None of these phases add production trust anchors,
downloader, or installer handoff.
Automatic Inno updating remains disabled. The repository intentionally does not launch installer handoff from a background check or countdown; any future Inno update remains an explicit user-confirmed action before the installer is started.

## Inno update package format

The repository now defines, but does not activate, a separate Inno update
artifact contract. A future Windows x64 package is named
`FableLauncher-<version>-windows-x86_64.zip` and contains only the replaceable
application files `fable-launcher.exe` and `resources/icon.ico`. It does not
contain user data, the Inno installer, or `fable-launcher-updater.exe`.

The accompanying `FableLauncher-Inno-update.json` manifest contains
`schemaVersion`, product, channel, Windows platform and `x86_64` architecture,
version, `issuedAt`, `expiresAt`, `releaseSequence`, and a `package` object
with the exact filename, HTTPS URL, byte size, and lowercase SHA-256 digest.
Its detached `ed25519` signature has a separate key ID and trust contract from
the Tauri/NSIS updater. The Rust validator reuses the pinned JCS
canonicalization and Ed25519 primitives, but no production Inno public key,
signature, or Authenticode publisher identity is configured.

`fable-inno-package` creates the ZIP from the actual release executable and
icon, then derives the manifest size and digest from the resulting bytes. It
uses stable entry order and fixed ZIP timestamps, rejects non-regular or empty
inputs, validates the final archive's exact two-entry contract, and refuses to
overwrite an existing package or manifest. The final ZIP must not be modified
after its size and SHA-256 have been placed in the manifest.

The builder signs the schema-version-1 manifest with an explicitly supplied
Ed25519 raw 32-byte seed encoded as Base64 through
`FABLE_INNO_MANIFEST_SIGNING_KEY`, or through
`FABLE_INNO_MANIFEST_SIGNING_KEY_PATH` pointing to a protected text file with
that value. The selected key must match the compiled Stage 2 trust policy and
`FABLE_INNO_MANIFEST_KEY_ID`. `FABLE_INNO_MANIFEST_SIGNATURE` remains accepted
as an externally produced detached signature only when it verifies against the
same compiled trust policy; it is never an unsigned fallback. Missing or
invalid signing material fails closed. Package generation also requires the
release metadata variables `FABLE_INNO_RELEASE_SEQUENCE`,
`FABLE_INNO_ISSUED_AT`, `FABLE_INNO_EXPIRES_AT`, and
`FABLE_INNO_PACKAGE_BASE_URL`.

For a two-step signing ceremony, set
`FABLE_INNO_MANIFEST_UNSIGNED_OUTPUT_PATH` to write the fully populated,
unsigned manifest beside the package while the builder still requires a
detached signature before it completes. The resulting unsigned file is an
intermediate only: it is not accepted by the launcher or helper and must not
be published. A signing service may canonicalize that manifest after removing
only its top-level `signature` field, sign the resulting JCS bytes with the
Ed25519 seed, Base64-encode the 64-byte signature, and rerun the builder with
`FABLE_INNO_MANIFEST_SIGNATURE`. If a signing key is also supplied, the
builder requires the externally supplied signature to match the locally
computed signature. The final manifest is always verified before any output is
written.

The one-step test-only workflow is, conceptually:

```text
FABLE_INNO_TRUST_MODE=test
FABLE_INNO_TEST_TRUSTED_PUBLIC_KEY=<Base64 32-byte public key>
FABLE_INNO_TEST_TRUSTED_KEY_ID=<test key id>
FABLE_INNO_TEST_KEY_IDS=<same test key id>
FABLE_INNO_MANIFEST_KEY_ID=<same test key id>
FABLE_INNO_MANIFEST_SIGNING_KEY=<Base64 raw 32-byte Ed25519 seed>
FABLE_PROJECT_ROOT=<repository root>
FABLE_INNO_PACKAGE_OUTPUT_DIR=<dedicated output directory>
FABLE_INNO_PACKAGE_VERSION=<release version>
FABLE_INNO_PACKAGE_CHANNEL=beta
FABLE_INNO_RELEASE_SEQUENCE=<positive sequence>
FABLE_INNO_ISSUED_AT=<RFC3339 UTC time>
FABLE_INNO_EXPIRES_AT=<RFC3339 UTC time within seven days>
FABLE_INNO_PACKAGE_BASE_URL=https://github.com/FableLauncher/Installer/releases/download/Beta
cargo run --release --manifest-path src-tauri/Cargo.toml --bin fable-inno-package
```

The production workflow uses `FABLE_INNO_TRUST_MODE=production` and the
production trust variables from the Stage 2 build policy; test-only trust
variables are rejected in that mode. Never put a private seed in a release
directory, ZIP, repository, or command transcript.

The package builder verifies the completed manifest using the same active
schema-version-1 canonical JSON and Ed25519 verifier used by the launcher and
helper. It does not download, install, execute, or hand off an update.

## Inno channel and download policy

The compiled application channel is derived from `APP_VERSION.beta` in
`src-tauri/build.rs`. Beta builds use only:

`https://github.com/FableLauncher/Installer/releases/download/Beta/FableLauncher-Inno-update.json`

Stable builds use only:

`https://github.com/FableLauncher/Installer/releases/download/Release/FableLauncher-Inno-update.json`

`FABLE_INNO_CHANNEL` may not disagree with the compiled channel, and a
non-empty `FABLE_INNO_MANIFEST_URL` must exactly equal the corresponding
endpoint. Unknown channels, missing endpoints, malformed endpoints, and
cross-channel endpoint combinations fail closed. The signed manifest channel
is checked against the compiled channel; manifest contents cannot select a new
channel at runtime.

The launcher uses one restricted reqwest client for both manifest and package
downloads. It never uses reqwest's unrestricted default redirect policy. Every
initial and redirected URL must use HTTPS, have no credentials, use the default
HTTPS port, avoid IP literals, and contain no fragment. Redirects are limited
to five hops. Manifest requests begin at the exact channel endpoint and may
only redirect within the GitHub release infrastructure allowlist. Package
URLs must begin at the exact channel/tag and version-specific GitHub release
asset path, then may redirect only to these exact hosts:

- `github.com` — the signed release download URL.
- `release-assets.githubusercontent.com` — GitHub's release asset delivery host.
- `objects.githubusercontent.com` — GitHub's approved object delivery host.

Signed asset URLs may contain delivery query parameters only after redirecting
to an approved asset host; the initial signed package URL cannot contain a
query or fragment. HTTP downgrade, unrelated domains, lookalike domains,
userinfo tricks, unsupported ports, redirect loops, malformed locations, and
excessive chains are rejected. There is no unrestricted fallback client.

The standalone helper does not perform network requests. It independently
verifies the signed schema-v1 manifest, channel, product, platform,
architecture, freshness, package filename, package URL, ZIP contents, size, and
SHA-256 before replacement. It then loads the same replay state used by the
launcher from `%APPDATA%\\com.fablelauncher.app\\inno-update` and requires the
staged package to match the exact authenticated product, channel, release
sequence, version, and digest recorded there. Missing or corrupt state,
replayed or older sequences, mismatched versions, and mismatched artifacts
fail closed. The helper uses the same compiled trust policy independently and
still requires the manual installation identity.

The non-activating detection/staging boundary is exposed through internal
Tauri commands for status, checking, downloading, and cancellation. It is
compiled disabled unless all of `FABLE_INNO_MANIFEST_URL`,
`FABLE_INNO_TRUSTED_PUBLIC_KEY`, `FABLE_INNO_TRUSTED_KEY_ID`, and channel
configuration are supplied at build time. The endpoint must be an HTTPS
`github.com` Releases URL. Manifest signatures are checked against the
configured key, never a downloaded key. Downloads are streamed to a unique
temporary file, bounded by the signed size and global package limit, checked
for SHA-256 and exact ZIP contents, and atomically promoted only after
validation. No installer is executed and no updater handoff exists.

The Step 4 notification layer consumes only the backend's `staged` status. It
does not offer an update while checking or downloading, keeps `Later`
session-scoped, and redisplays a still-valid staged package on the next launch.
The `Update` button and the 15-second countdown share one guarded
`request_inno_update_installation` command. The command accepts a request only
from the manual Inno installation, starts the bundled updater helper with the
verified staged paths and current process ID, and exits the launcher. The
helper independently revalidates the signed manifest and package before
replacement. It never targets the NSIS installation.

## Inno installation and recovery boundary

The bundled helper is a separate Rust process. It requires its own executable
to be located at `%LOCALAPPDATA%\\Fable Launcher Manual\\fable-launcher-updater.exe`
and derives the only permitted target from that installation identity. It
rejects arbitrary target paths, missing trusted Inno configuration, malformed
manifests, invalid signatures, stale manifests, replay failures, size or digest
mismatches, unsafe ZIP contents, duplicate entries, and missing required files.

Installation uses a journal under the manual installation's
`.fable-inno-update` directory. The helper extracts into a transaction-specific
directory, backs up only `fable-launcher.exe` and `resources/icon.ico`, records
each state atomically, replaces only those files, and verifies their hashes.
The helper launches the updated executable with a transaction identifier. The
launcher confirms startup only when its journal is in the expected launching
state and the identifier matches. Backups remain until confirmation.

Replacement or startup-confirmation failure triggers rollback from the
transaction backup. An incomplete journal is recovered on the next helper
start; corrupt or unsafe journals fail closed and preserve recovery material.
This implementation has not been exercised against a real disposable manual
installation or power-loss scenario. Windows process, file-locking, and
recovery integration testing remain required before production activation.

Phase 4A adds a non-executing Windows Authenticode verification backend behind
the internal Rust interface. It uses WinTrust through the pinned
`verifysign` dependency, requires explicit publisher policy, and separately
checks authenticated artifact size/hash when supplied. No production
publisher policy or signed fixture is configured, and the backend is not
connected to the updater.

Phase 5 formalizes the proposed trust-policy decision matrix, publisher and
manifest-key approval workflow, host/redirect rules, freshness/replay gaps,
and production-readiness checklist. It does not add expiry enforcement,
redirect following, installer execution, or runtime activation.

Phase 6 documents installation identity, NSIS discovery, staged migration,
rollback/recovery invariants, and dependencies for Phases 7 and 8. It does not
generate installation IDs, migrate an installation, or change the active
updater.

Phase 7 adds only isolated, non-executing Rust security primitives for a future
Inno pipeline: authenticated freshness and release-sequence validation,
durable replay-state serialization with exclusive read-modify-write locking and
orphan-temp recovery, redirect-origin policy, staged size/digest records, and
a fail-closed update state machine. The module is not reachable from the active
updater and does not download, hand off, or execute an installer. Its
path-based artifact record is not complete TOCTOU protection. Power-loss,
filesystem rollback, and migration recovery remain unverified. A valid older
replay-state file can be deliberately restored and is not detectable with the
current local-only design; atomic replacement, locking, checksums, and JSON
validation do not prevent that rollback.
Production schema v2 acceptance now has an explicit non-executing boundary:
the production verifier requires schema v2 and authenticated `issuedAt`,
`expiresAt`, and `releaseSequence`; the legacy schema-1 parser is not a
production acceptance path. Approved trust anchors, real download tests,
exact-artifact handoff, restart reconciliation, and recovery remain gated by
Phase 8 evidence and Phase 9 owner approval.

Phase 7 validation completed with 317 Rust library tests, 234 frontend tests,
15 updater regression tests, Rust formatting, and the TypeScript/Vite
production build passing. Clippy remains blocked by pre-existing warnings;
the failure was not concealed or fixed as unrelated cleanup.

Phase 8 verification is partially complete on the host Windows environment.
The Windows SDK `signtool.exe` and PowerShell PKI tooling are available, but
there is no disposable Windows VM or isolated trusted test root. A temporary
self-signed code-signing certificate was used outside the repository to sign a
copy of a non-production PE fixture; the real `verify_installer`/WinTrust path
rejected it as `InvalidSignature` because its chain was untrusted. A modified
copy was also rejected as `InvalidSignature`, and the unsigned fixture was
rejected as `MissingSignature`. No trust store was modified and no fixture was
executed. Trusted-publisher success, wrong-publisher-after-trust, expiry, EKU,
timestamp, and revocation cases remain skipped blockers and do not establish
production readiness. A disposable VM/resettable trust environment is required
before adding a test root.

Authenticode publisher policy requires both a non-empty subject and a
64-character hexadecimal SHA-256 thumbprint configuration, and requires both
checks to pass: the certificate common name must match the configured subject
exactly and the certificate SHA-256 thumbprint must match case-insensitively.
Subject values are not normalized or substring-matched. Malformed or missing
values fail closed. The selected backend does not expose
independent code-signing-EKU, timestamp-result, or revocation-indeterminate
evidence. Required timestamps therefore remain unavailable rather than being
treated as valid, and generic trust/API failures remain rejected or
`VerificationUnavailable`.

Artifact size and SHA-256 checks execute before Authenticode verification and
stop processing on failure; this is integrity gating, not protection against
later path substitution. The wrapper preserves `MissingSignature` for unsigned
files, maps known invalid-path/OS failures to `InvalidSignature`, and uses
`VerificationUnavailable` when the library cannot establish the required
property. It does not claim finer chain, EKU, timestamp, or revocation
diagnostics than the backend provides.

## Fixed release pointers

The build channel is selected only by the explicit `APP_VERSION.beta` boolean in `src/config/appVersion.ts`:

- `beta: true` requests only `https://github.com/FableLauncher/Installer/releases/download/Beta/latest.json`.
- `beta: false` requests only `https://github.com/FableLauncher/Installer/releases/download/Release/latest.json`.

The build wrapper generates one endpoint, never a fallback list. The release pointer must contain a `latest.json` static manifest in Tauri's format. Do not use the GitHub `latest` endpoint.

For the configured Windows NSIS target, the static manifest needs a valid SemVer `version` and a `platforms.windows-x86_64` entry containing:

- `url`: HTTPS URL to the matching Tauri-generated NSIS setup executable.
- `signature`: the exact text content generated in the corresponding `.sig` file.

Optional fields include `notes` and RFC 3339 `pub_date`. Signatures must be generated by Tauri for the same final update bundle. The updater verifies them before installation. Do not point the manifest at `FableLauncher-Setup.exe` from the existing Inno Setup release.

The generated updater configuration also requires the signed package version (`requireSignedVersion: true`), binding the advertised manifest version to the artifact's signature. Release automation must generate signatures that include the package version; an absent or mismatched signed version will be rejected.

As inspected on 2026-10-28, the exact `Beta` release only contains the legacy `FableLauncher-Setup.exe`; exact `Release` has no assets. Neither tag currently contains `latest.json` or a Tauri-generated NSIS updater artifact and signature, so runtime updating must remain disabled.

## Provisioning keys

The installed Tauri CLI is `2.12.0`. Its verified `signer generate` syntax is `signer generate [OPTIONS]`, with `-w, --write-keys <WRITE_KEYS>` for the private-key output path and `-p, --password <PASSWORD>` for an optional key passphrase. Generate the dedicated key pair locally in a directory outside the repository:

```powershell
$keyDirectory = Join-Path $env:LOCALAPPDATA 'FableUpdateKeys'
New-Item -ItemType Directory -Force $keyDirectory | Out-Null
npm run tauri signer generate -- -w "$keyDirectory\fable-updater.key"
```

Tauri writes the public key alongside the private key as `fable-updater.key.pub`. Never commit or distribute the private key. Preserve a protected backup: losing the private key prevents signing updates trusted by already-installed launchers. The public key is safe to embed in an application build. The optional CLI `-p` argument sets a passphrase; do not put a real passphrase in shell history or a process command line. If the private key has a passphrase, provide it to the build only through the protected `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` environment variable or an approved secret manager.

The wrapper reads the public key file named by `FABLE_TAURI_UPDATER_PUBLIC_KEY_PATH` and writes its contents into the generated Tauri `plugins.updater.pubkey` configuration. It is the public key value—not a path—that is embedded in the packaged application configuration. `requireSignedVersion: true` remains enabled, and the official updater verifies the artifact signature against this public key before installation.

## Building signed Windows updater artifacts

The project is configured for the `x86_64-pc-windows-msvc` Windows target and the NSIS bundle. A release build requires the Windows MSVC C++ Build Tools and Rust's matching target; the Tauri Windows development/runtime prerequisites include WebView2. This checkout has the x86_64 MSVC Rust target and existing NSIS output under `src-tauri/target/release/bundle/nsis/`. A prior unsigned or non-updater bundle is not evidence that signing has succeeded.

The installed Tauri CLI `2.12.0` accepts `--bundles nsis`. The project wrapper adds a temporary config overlay with `createUpdaterArtifacts: true`, the exact selected channel endpoint, the public key, and signed-version enforcement. The base [tauri.conf.json](../src-tauri/tauri.conf.json) deliberately keeps updater artifact generation false. The root-level [build-release.cmd](../build-release.cmd) can run the signed Beta 0.1.10 Windows release build after the signing variables are configured in the launching PowerShell session:

```powershell
$env:FABLE_TAURI_UPDATER_PUBLIC_KEY_PATH = "$keyDirectory\fable-updater.key.pub"
$env:TAURI_SIGNING_PRIVATE_KEY = "$keyDirectory\fable-updater.key"
# Set from a protected secret only when the private key was generated with a passphrase:
# $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = <secret>
.\build-release.cmd
```

The cmd file inherits environment variables from the PowerShell process that launches it; invoke it in the same session in which the public-key path and private signing key were configured. It fails before building if either is missing or the public key file cannot be found, sets `FABLE_TAURI_UPDATER_ENABLED=1` only after those checks, and never invokes an unsigned fallback. An optional private-key passphrase is inherited through `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. If required values are missing, the script prints variable names and secure setup guidance, never their values. The same script also requires Inno Setup 6 (`ISCC.exe`) and fails clearly if the compiler is unavailable.

For build and bundle commands, this CLI accepts `TAURI_SIGNING_PRIVATE_KEY` as either the private-key contents or a path to the key file; the example uses the path form. The CLI uses that key to sign the updater artifact and writes the matching `.sig` file beside the NSIS setup executable. Expected output is under `src-tauri/target/release/bundle/nsis/`, using the project product/version/architecture name (currently `Fable Launcher_<version>_x64-setup.exe`) and its `.sig`. The release script validates version/channel selection, refuses to overwrite an existing destination or stale same-version bundle output, compares staged NSIS files byte-for-byte, compiles the separate manual Inno installer, and copies the NSIS installer/signature plus `FableLauncher-Setup-Inno-0.1.10.exe` to `release\0.1.10\`. The Inno installer is not signed as a Tauri update and is never placed in updater metadata. The private key and passphrase must not be put in `.env` files, committed, printed, or passed as command-line literals. Clear session environment values when finished. Do not distribute an updater-enabled build until the signature, version, manifest, and release assets have been verified.

## Release prerequisites

The repository does not currently contain a release workflow that builds, signs, or publishes Tauri updater releases. Before enabling the updater, release automation must perform these steps separately for each channel:

1. Increase the application version above the version already installed by the target users. The current launcher is `0.1.9`, so a release at `0.1.9` is not a newer update for those users.
2. Build the Windows NSIS bundle with the matching public verification key and protected private signing key. Keep the generated setup executable and its Tauri-generated `.sig` together; do not rename, rebuild, or modify the signed artifact after signing.
3. Create or update only the selected fixed channel release: `Beta` for beta builds or `Release` for stable builds. Upload the NSIS updater setup executable as a release asset. The `.sig` must be preserved exactly for the manifest; it may also be uploaded as an asset for release auditing, but the updater consumes the signature value embedded in `latest.json`.
4. Publish that same release's `latest.json` asset. It must use the exact signed package version and include `platforms.windows-x86_64.url` pointing to the matching HTTPS setup asset and `platforms.windows-x86_64.signature` containing the exact text from the corresponding `.sig` file. Add `notes` and RFC 3339 `pub_date` only as appropriate. The `version` must match the version bound into the signature by Tauri.
5. Verify the manifest URL, asset availability, signature, signed version, and configured public key before distributing an updater-enabled application build. Do not publish an endpoint or enable a channel while any of these values are missing or inconsistent.

The `Beta` and `Release` tags are fixed channel pointers; publish the manifest and assets to the corresponding tag only. Do not use the GitHub general-latest endpoint or fall back to another release. The current legacy Beta setup executable and empty Release tag do not satisfy these prerequisites.

As checked on 2026-10-28 using the GitHub release API, exact tag `Beta` is a prerelease named `v0.1.9 Beta` and has only `FableLauncher-Setup.exe` (12,775,496 bytes; SHA-256 `de58bec9f8fd596d22705337816ebbfb41110eab513e28b2d6dd1cccfd548453`). Exact tag `Release` is a prerelease named `Test` with no assets. Neither tag currently contains `latest.json`, a Tauri NSIS updater bundle, or its signature.

Existing installations were made with Inno Setup, while this updater is configured for Tauri's NSIS updater bundle. They must not be assumed to be compatible with an in-place NSIS update. The manual installer uses a separate `{localappdata}\Fable Launcher Manual` directory and a distinct uninstall identity. Its startup check detects the observed legacy Inno and NSIS registry identities/locations and asks for explicit confirmation before installing alongside one. It does not uninstall, migrate, or delete an existing installation. Standard Inno uninstallation removes only files installed into its own application directory; it has no uninstall-delete entries for Minecraft instances, worlds, mods, accounts, settings, or other user data. Users should migrate manually and uninstall the old installation separately only after confirming the new installation works.

Do not set the enable flag until the signing key, channel pointer manifest, artifact URL, NSIS bundle, and signature have all been prepared and independently verified. Without the explicit flag and public key, the ordinary application build leaves updater artifacts disabled and does not register the updater plugin. No release workflow exists in this repository yet, and no signed updater build or install has been performed; publishing and end-to-end installation remain release-owner steps.

## Runtime behavior

The frontend checks the native updater capability before calling Tauri's updater API. A disabled updater never makes a network request. Manual or automatic check failures are non-fatal. The Update action rechecks the fixed channel and calls Tauri's `downloadAndInstall`; there is no direct installer execution, custom helper, custom manifest parser, or unsigned fallback.

Startup and saved-account validation do not wait for update network access or downloads. The splash remains on `Starting Fable Launcher...` unless its actual startup-stage input is `checkingUpdates`. This phase does not implement background downloads, deferred installation, or countdown reminders.
