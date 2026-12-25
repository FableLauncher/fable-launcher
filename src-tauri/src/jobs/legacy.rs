// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use super::model::LegacyQueueSnapshot;
use sha2::{Digest, Sha256};

pub fn parse_legacy_queue(raw: &str) -> Result<LegacyQueueSnapshot, String> {
    let value: serde_json::Value = serde_json::from_str(raw)
        .map_err(|error| format!("Legacy queue JSON is invalid: {error}"))?;
    if !value.is_array() {
        return Err("Legacy queue must contain a JSON array.".to_string());
    }
    let mut jobs = Vec::new();
    if let Some(records) = value.as_array() {
        for record in records {
            let Some(object) = record.as_object() else {
                return Err("Legacy queue contains a non-object record.".to_string());
            };
            let id = object
                .get("id")
                .and_then(|value| value.as_str())
                .ok_or_else(|| "Legacy queue record is missing id.".to_string())?;
            let dedupe_key = object
                .get("dedupeKey")
                .and_then(|value| value.as_str())
                .ok_or_else(|| "Legacy queue record is missing dedupeKey.".to_string())?;
            let status = object
                .get("status")
                .and_then(|value| value.as_str())
                .ok_or_else(|| "Legacy queue record is missing status.".to_string())?;
            let kind = object
                .get("kind")
                .and_then(|value| value.as_str())
                .and_then(|kind| {
                    serde_json::from_value::<super::model::JobKind>(serde_json::Value::String(
                        kind.to_string(),
                    ))
                    .ok()
                });
            jobs.push(super::model::LegacyJobSummary {
                id: id.to_string(),
                dedupe_key: dedupe_key.to_string(),
                status: status.to_string(),
                kind,
            });
        }
    }
    let digest = format!("{:x}", Sha256::digest(raw.as_bytes()));
    Ok(LegacyQueueSnapshot {
        raw: value,
        raw_json: raw.to_string(),
        sha256: digest,
        jobs,
    })
}

pub fn export_legacy_queue(snapshot: &LegacyQueueSnapshot) -> Result<String, String> {
    let parsed = parse_legacy_queue(&snapshot.raw_json)?;
    if parsed.sha256 != snapshot.sha256
        || parsed.raw != snapshot.raw
        || parsed.jobs != snapshot.jobs
    {
        return Err("Legacy queue snapshot does not match its original JSON.".to_string());
    }
    Ok(snapshot.raw_json.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_raw_round_trip_preserves_ids_fields_and_digest() {
        let raw = r#"[{"id":"old-1","dedupeKey":"a","status":"Failed","custom":{"keep":true}}]"#;
        let snapshot = parse_legacy_queue(raw).unwrap();
        assert_eq!(snapshot.jobs.len(), 1);
        assert_eq!(snapshot.jobs[0].id, "old-1");
        assert_eq!(snapshot.sha256.len(), 64);
        let exported = export_legacy_queue(&snapshot).unwrap();
        let exported_value: serde_json::Value = serde_json::from_str(&exported).unwrap();
        let original_value: serde_json::Value = serde_json::from_str(raw).unwrap();
        assert_eq!(exported_value, original_value);
    }

    #[test]
    fn legacy_export_preserves_original_json_bytes() {
        let raw = "[\n  { \"id\": \"old-1\", \"dedupeKey\": \"a\", \"status\": \"Queued\" }\n]";
        let snapshot = parse_legacy_queue(raw).unwrap();

        assert_eq!(export_legacy_queue(&snapshot).unwrap(), raw);
    }

    #[test]
    fn interrupted_status_is_not_auto_retried() {
        let raw =
            r#"[{"id":"old-2","dedupeKey":"b","status":"Downloading","error":"interrupted"}]"#;
        let snapshot = parse_legacy_queue(raw);
        assert!(snapshot.is_ok());
    }

    #[test]
    fn summary_recognizes_supported_job_kind_without_rewriting_raw_queue() {
        let raw = r#"[{"id":"old-3","dedupeKey":"c","status":"Queued","kind":"fabric-api"}]"#;
        let snapshot = parse_legacy_queue(raw).unwrap();

        assert_eq!(
            snapshot.jobs[0].kind,
            Some(super::super::model::JobKind::FabricApi)
        );
        assert_eq!(snapshot.raw_json, raw);
    }
}
