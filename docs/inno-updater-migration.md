# Inno Updater Migration

## Phase 1 Status

Phase 1 removed the old Inno automatic updater, including signed manifest verification, JCS/Ed25519 trust configuration, release-sequence allocation, replay state, automatic checks, and manifest-based downloads. The Inno Setup installer remains independently buildable with the existing installation identity and default directory.

The installer coordination helper and its process identity, installation-path, integrity, transaction, postflight, restart, and recovery safeguards are retained for future work. They are not invoked by an update check in this phase.

## Phase 2

A replacement GitHub Releases updater is planned for Phase 2 but has not been implemented. Do not treat this document as instructions for generating or publishing update metadata. Historical release assets and local sequence data are retained and are not modified by the Phase 1 source cleanup.
