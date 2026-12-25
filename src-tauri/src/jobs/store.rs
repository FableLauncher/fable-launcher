// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use super::model::OwnerEpoch;
use rusqlite::{Connection, OpenFlags, OptionalExtension, Transaction};
use std::path::{Path, PathBuf};

pub struct JobStore {
    path: PathBuf,
}

impl JobStore {
    pub fn open(root: &Path) -> Result<Self, String> {
        std::fs::create_dir_all(root)
            .map_err(|error| format!("Unable to prepare native job storage: {error}"))?;
        let path = root.join("gameplay-v1.sqlite3");
        let connection = Connection::open_with_flags(
            &path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE,
        )
        .map_err(|error| format!("Unable to open native job storage: {error}"))?;
        connection
            .execute_batch(
                "PRAGMA foreign_keys = ON;
                 PRAGMA journal_mode = WAL;
                 CREATE TABLE IF NOT EXISTS meta (
                   key TEXT PRIMARY KEY,
                   value TEXT NOT NULL
                 );
                 CREATE TABLE IF NOT EXISTS jobs (
                   job_id TEXT PRIMARY KEY,
                   idempotency_key TEXT NOT NULL UNIQUE,
                   dedupe_key TEXT NOT NULL,
                   kind TEXT NOT NULL,
                   state TEXT NOT NULL,
                   stage TEXT,
                   attempt INTEGER NOT NULL DEFAULT 0,
                   raw_legacy TEXT,
                   source_digest TEXT,
                   created_at TEXT NOT NULL,
                   completed_at TEXT
                 );",
            )
            .map_err(|error| format!("Unable to initialize native job storage: {error}"))?;
        drop(connection);
        Ok(Self { path })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn transition_owner(
        &self,
        expected_owner: Option<OwnerEpoch>,
        expected_epoch: u64,
        next_owner: OwnerEpoch,
        cutover_id: &str,
        source_digest: &str,
    ) -> Result<u64, String> {
        validate_transition_metadata(cutover_id, source_digest)?;
        let mut connection =
            Connection::open_with_flags(&self.path, OpenFlags::SQLITE_OPEN_READ_WRITE)
                .map_err(|error| format!("Unable to open native job storage: {error}"))?;
        let transaction = connection
            .transaction()
            .map_err(|error| format!("Unable to start job owner transaction: {error}"))?;
        let next_epoch = transition_owner_in_transaction(
            &transaction,
            expected_owner,
            expected_epoch,
            next_owner,
            cutover_id,
            source_digest,
        )?;
        transaction
            .commit()
            .map_err(|error| format!("Unable to commit owner epoch: {error}"))?;
        Ok(next_epoch)
    }

    pub fn owner(&self) -> Result<Option<OwnerEpoch>, String> {
        let connection = Connection::open_with_flags(&self.path, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|error| format!("Unable to open native job storage: {error}"))?;
        read_owner(&connection)
    }

    pub fn owner_epoch(&self) -> Result<u64, String> {
        let connection = Connection::open_with_flags(&self.path, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|error| format!("Unable to open native job storage: {error}"))?;
        read_owner_epoch(&connection)
    }

    pub fn import_legacy_snapshot(
        &self,
        expected_owner: Option<OwnerEpoch>,
        expected_epoch: u64,
        raw: &str,
        source_digest: &str,
        cutover_id: &str,
    ) -> Result<u64, String> {
        validate_transition_metadata(cutover_id, source_digest)?;
        let snapshot = super::legacy::parse_legacy_queue(raw)?;
        if snapshot.sha256 != source_digest {
            return Err("Legacy queue digest mismatch.".to_string());
        }

        let mut connection =
            Connection::open_with_flags(&self.path, OpenFlags::SQLITE_OPEN_READ_WRITE)
                .map_err(|error| format!("Unable to open native job storage: {error}"))?;
        let transaction = connection
            .transaction()
            .map_err(|error| format!("Unable to start legacy bridge transaction: {error}"))?;
        let next_epoch = transition_owner_in_transaction(
            &transaction,
            expected_owner,
            expected_epoch,
            OwnerEpoch::Importing,
            cutover_id,
            source_digest,
        )?;
        transaction
            .execute(
                "INSERT INTO meta(key, value) VALUES('legacySnapshotV1', ?1)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (raw,),
            )
            .map_err(|error| format!("Unable to preserve legacy queue snapshot: {error}"))?;
        transaction
            .commit()
            .map_err(|error| format!("Unable to commit legacy queue snapshot: {error}"))?;
        Ok(next_epoch)
    }

    pub fn export_legacy_snapshot(&self) -> Result<Option<String>, String> {
        let mut connection =
            Connection::open_with_flags(&self.path, OpenFlags::SQLITE_OPEN_READ_ONLY)
                .map_err(|error| format!("Unable to open native job storage: {error}"))?;
        let transaction = connection
            .transaction()
            .map_err(|error| format!("Unable to read legacy snapshot transaction: {error}"))?;
        if read_owner(&transaction)? != Some(OwnerEpoch::Exporting) {
            return Err("Legacy queue export requires the Exporting owner epoch.".to_string());
        }
        let Some(raw) = read_meta(&transaction, "legacySnapshotV1")? else {
            return Ok(None);
        };
        let digest = read_meta(&transaction, "sourceDigest")?
            .ok_or_else(|| "Legacy queue source digest is missing.".to_string())?;
        let snapshot = super::legacy::parse_legacy_queue(&raw)?;
        if snapshot.sha256 != digest {
            return Err("Legacy queue source digest does not match its snapshot.".to_string());
        }
        let exported = super::legacy::export_legacy_queue(&snapshot)?;
        transaction
            .commit()
            .map_err(|error| format!("Unable to finish legacy snapshot read: {error}"))?;
        Ok(Some(exported))
    }
}

fn validate_transition_metadata(cutover_id: &str, source_digest: &str) -> Result<(), String> {
    if cutover_id.is_empty() || cutover_id.len() > 128 {
        return Err("Invalid queue cutover identity.".to_string());
    }
    if source_digest.len() != 64 || !source_digest.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("Invalid legacy queue source digest.".to_string());
    }
    Ok(())
}

fn transition_owner_in_transaction(
    transaction: &Transaction<'_>,
    expected_owner: Option<OwnerEpoch>,
    expected_epoch: u64,
    next_owner: OwnerEpoch,
    cutover_id: &str,
    source_digest: &str,
) -> Result<u64, String> {
    let current_owner = read_owner(transaction)?;
    let current_epoch = read_owner_epoch(transaction)?;
    if current_owner != expected_owner || current_epoch != expected_epoch {
        return Err(format!(
            "Stale queue owner transition: expected {:?} at epoch {}, found {:?} at epoch {}.",
            expected_owner, expected_epoch, current_owner, current_epoch
        ));
    }
    if !valid_owner_transition(current_owner, next_owner) {
        return Err(format!(
            "Unsupported queue owner transition from {:?} to {:?}.",
            current_owner, next_owner
        ));
    }
    if next_owner == OwnerEpoch::Native {
        let raw = read_meta(transaction, "legacySnapshotV1")?.ok_or_else(|| {
            "Legacy queue snapshot is missing before native ownership.".to_string()
        })?;
        let snapshot = super::legacy::parse_legacy_queue(&raw)?;
        if snapshot.sha256 != source_digest {
            return Err(
                "Legacy queue snapshot digest does not match the native ownership request."
                    .to_string(),
            );
        }
    }
    let next_epoch = current_epoch
        .checked_add(1)
        .ok_or_else(|| "Queue owner epoch is exhausted.".to_string())?;
    let next_name = owner_name(next_owner);
    for (key, value) in [
        ("ownerEpoch", next_name.to_string()),
        ("ownerRevision", next_epoch.to_string()),
        ("cutoverId", cutover_id.to_string()),
        ("sourceDigest", source_digest.to_string()),
    ] {
        transaction
            .execute(
                "INSERT INTO meta(key, value) VALUES(?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (key, value),
            )
            .map_err(|error| format!("Unable to record {key}: {error}"))?;
    }
    Ok(next_epoch)
}

fn valid_owner_transition(current: Option<OwnerEpoch>, next: OwnerEpoch) -> bool {
    matches!(
        (current, next),
        (None, OwnerEpoch::Importing)
            | (Some(OwnerEpoch::Legacy), OwnerEpoch::Importing)
            | (Some(OwnerEpoch::Importing), OwnerEpoch::Native)
            | (Some(OwnerEpoch::Importing), OwnerEpoch::Legacy)
            | (Some(OwnerEpoch::Native), OwnerEpoch::Exporting)
            | (Some(OwnerEpoch::Exporting), OwnerEpoch::Legacy)
    )
}

fn owner_name(owner: OwnerEpoch) -> &'static str {
    match owner {
        OwnerEpoch::Legacy => "Legacy",
        OwnerEpoch::Importing => "Importing",
        OwnerEpoch::Native => "Native",
        OwnerEpoch::Exporting => "Exporting",
    }
}

fn read_meta(connection: &Connection, key: &str) -> Result<Option<String>, String> {
    connection
        .query_row("SELECT value FROM meta WHERE key = ?1", (key,), |row| {
            row.get(0)
        })
        .optional()
        .map_err(|error| format!("Unable to read queue metadata {key}: {error}"))
}

fn read_owner(connection: &Connection) -> Result<Option<OwnerEpoch>, String> {
    match read_meta(connection, "ownerEpoch")?.as_deref() {
        None => Ok(None),
        Some("Legacy") => Ok(Some(OwnerEpoch::Legacy)),
        Some("Importing") => Ok(Some(OwnerEpoch::Importing)),
        Some("Native") => Ok(Some(OwnerEpoch::Native)),
        Some("Exporting") => Ok(Some(OwnerEpoch::Exporting)),
        Some(other) => Err(format!("Unknown native job owner epoch: {other}")),
    }
}

fn read_owner_epoch(connection: &Connection) -> Result<u64, String> {
    read_meta(connection, "ownerRevision")?
        .map(|value| {
            value
                .parse::<u64>()
                .map_err(|error| format!("Invalid native job owner epoch: {error}"))
        })
        .unwrap_or(Ok(0))
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_root() -> PathBuf {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        std::env::temp_dir().join(format!("fable-v4-job-store-{nonce}"))
    }

    #[test]
    fn owner_cutover_is_transactional_and_round_trips() {
        let root = temp_root();
        let store = JobStore::open(&root).unwrap();
        assert_eq!(store.owner().unwrap(), None);
        store
            .transition_owner(None, 0, OwnerEpoch::Importing, "cutover-1", &"a".repeat(64))
            .unwrap();
        assert_eq!(store.owner().unwrap(), Some(OwnerEpoch::Importing));
        assert_eq!(store.owner_epoch().unwrap(), 1);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn stale_owner_epoch_cannot_advance_or_replace_the_current_owner() {
        let root = temp_root();
        let store = JobStore::open(&root).unwrap();
        let digest = "a".repeat(64);
        store
            .transition_owner(None, 0, OwnerEpoch::Importing, "cutover-1", &digest)
            .unwrap();

        assert!(store
            .transition_owner(
                Some(OwnerEpoch::Importing),
                0,
                OwnerEpoch::Native,
                "cutover-1",
                &digest
            )
            .is_err());
        assert_eq!(store.owner().unwrap(), Some(OwnerEpoch::Importing));
        assert_eq!(store.owner_epoch().unwrap(), 1);

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn failed_owner_write_rolls_back_owner_and_epoch() {
        let root = temp_root();
        let store = JobStore::open(&root).unwrap();
        let connection =
            Connection::open_with_flags(&store.path, OpenFlags::SQLITE_OPEN_READ_WRITE).unwrap();
        connection
            .execute_batch(
                "CREATE TRIGGER reject_source_digest
                 BEFORE INSERT ON meta
                 WHEN NEW.key = 'sourceDigest'
                 BEGIN
                   SELECT RAISE(FAIL, 'injected write failure');
                 END;",
            )
            .unwrap();
        drop(connection);

        assert!(store
            .transition_owner(None, 0, OwnerEpoch::Importing, "cutover-1", &"a".repeat(64))
            .is_err());
        assert_eq!(store.owner().unwrap(), None);
        assert_eq!(store.owner_epoch().unwrap(), 0);

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn failed_snapshot_write_rolls_back_the_import_epoch() {
        let root = temp_root();
        let store = JobStore::open(&root).unwrap();
        let raw = r#"[{"id":"legacy-1","dedupeKey":"same","status":"Queued"}]"#;
        let digest = format!("{:x}", Sha256::digest(raw.as_bytes()));
        let connection =
            Connection::open_with_flags(&store.path, OpenFlags::SQLITE_OPEN_READ_WRITE).unwrap();
        connection
            .execute_batch(
                "CREATE TRIGGER reject_legacy_snapshot
                 BEFORE INSERT ON meta
                 WHEN NEW.key = 'legacySnapshotV1'
                 BEGIN
                   SELECT RAISE(FAIL, 'injected snapshot failure');
                 END;",
            )
            .unwrap();
        drop(connection);

        assert!(store
            .import_legacy_snapshot(None, 0, raw, &digest, "bridge-1")
            .is_err());
        assert_eq!(store.owner().unwrap(), None);
        assert_eq!(store.owner_epoch().unwrap(), 0);

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn native_owner_requires_a_validated_legacy_snapshot() {
        let root = temp_root();
        let store = JobStore::open(&root).unwrap();

        assert!(store
            .transition_owner(None, 0, OwnerEpoch::Native, "cutover-1", &"a".repeat(64))
            .is_err());
        assert_eq!(store.owner().unwrap(), None);
        assert_eq!(store.owner_epoch().unwrap(), 0);

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn legacy_snapshot_round_trips_across_store_restart() {
        let root = temp_root();
        let store = JobStore::open(&root).unwrap();
        let raw =
            "[\n  {\"id\":\"legacy-1\", \"dedupeKey\":\"same\", \"status\":\"Queued\", \"custom\":{\"keep\":true}}\n]";
        let digest = format!("{:x}", Sha256::digest(raw.as_bytes()));
        store
            .import_legacy_snapshot(None, 0, raw, &digest, "bridge-1")
            .unwrap();
        assert_eq!(store.owner().unwrap(), Some(OwnerEpoch::Importing));
        store
            .transition_owner(
                Some(OwnerEpoch::Importing),
                1,
                OwnerEpoch::Native,
                "bridge-1",
                &digest,
            )
            .unwrap();
        store
            .transition_owner(
                Some(OwnerEpoch::Native),
                2,
                OwnerEpoch::Exporting,
                "bridge-1",
                &digest,
            )
            .unwrap();
        drop(store);

        let reopened = JobStore::open(&root).unwrap();
        assert_eq!(
            reopened.export_legacy_snapshot().unwrap().as_deref(),
            Some(raw)
        );
        assert_eq!(reopened.owner().unwrap(), Some(OwnerEpoch::Exporting));
        assert_eq!(reopened.owner_epoch().unwrap(), 3);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn unknown_persisted_owner_is_not_overwritten() {
        let root = temp_root();
        let store = JobStore::open(&root).unwrap();
        let connection =
            Connection::open_with_flags(&store.path, OpenFlags::SQLITE_OPEN_READ_WRITE).unwrap();
        connection
            .execute(
                "INSERT INTO meta(key, value) VALUES('ownerEpoch', 'Unknown')",
                (),
            )
            .unwrap();
        drop(connection);

        assert!(store
            .transition_owner(None, 0, OwnerEpoch::Importing, "cutover", &"a".repeat(64))
            .is_err());
        let raw = r#"[{"id":"old","dedupeKey":"d","status":"Queued"}]"#;
        let digest = format!("{:x}", Sha256::digest(raw.as_bytes()));
        assert!(store
            .import_legacy_snapshot(None, 0, raw, &digest, "bridge")
            .is_err());
        assert_eq!(
            store.owner().unwrap_err(),
            "Unknown native job owner epoch: Unknown"
        );
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn legacy_snapshot_requires_the_current_owner_epoch() {
        let root = temp_root();
        let store = JobStore::open(&root).unwrap();
        let raw = r#"[{"id":"legacy-1","dedupeKey":"same","status":"Queued"}]"#;
        let digest = format!("{:x}", Sha256::digest(raw.as_bytes()));
        store
            .import_legacy_snapshot(None, 0, raw, &digest, "bridge-1")
            .unwrap();

        assert!(store
            .import_legacy_snapshot(None, 0, raw, &digest, "bridge-1")
            .is_err());
        assert_eq!(store.owner().unwrap(), Some(OwnerEpoch::Importing));
        assert_eq!(store.owner_epoch().unwrap(), 1);

        let _ = std::fs::remove_dir_all(root);
    }
}
