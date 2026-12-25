// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Mutex;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OperationRecord {
    pub operation_id: String,
    pub owner_id: String,
    pub kind: String,
    pub instance_id: Option<String>,
    pub session_id: Option<String>,
    pub generation: u64,
    pub released: bool,
}

#[derive(Default)]
pub struct OperationRegistry {
    records: Mutex<HashMap<String, OperationRecord>>,
}

impl OperationRegistry {
    pub fn begin(&self, record: OperationRecord) -> Result<(), String> {
        if record.operation_id.is_empty() || record.owner_id.is_empty() || record.kind.is_empty() {
            return Err("Operation identity fields are required.".to_string());
        }
        let mut records = self
            .records
            .lock()
            .map_err(|_| "Operation registry is unavailable.".to_string())?;
        if let Some(existing) = records.get(&record.operation_id) {
            if existing == &record {
                return Ok(());
            }
            return Err("Operation request conflicts with an existing operation.".to_string());
        }
        records.insert(record.operation_id.clone(), record);
        Ok(())
    }

    pub fn end(&self, operation_id: &str, generation: u64) -> bool {
        let Ok(mut records) = self.records.lock() else {
            return false;
        };
        let Some(record) = records.get_mut(operation_id) else {
            return false;
        };
        if record.generation != generation {
            return false;
        }
        if record.released {
            return false;
        }
        record.released = true;
        true
    }

    #[cfg(test)]
    pub fn active_count(&self) -> usize {
        self.records
            .lock()
            .map(|records| records.values().filter(|record| !record.released).count())
            .unwrap_or(0)
    }

    pub fn try_active_count(&self) -> Result<usize, String> {
        self.records
            .lock()
            .map(|records| records.values().filter(|record| !record.released).count())
            .map_err(|_| "Operation registry is unavailable.".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(operation_id: &str) -> OperationRecord {
        OperationRecord {
            operation_id: operation_id.to_string(),
            owner_id: "rust-host".to_string(),
            kind: "download".to_string(),
            instance_id: Some("instance-1".to_string()),
            session_id: None,
            generation: 4,
            released: false,
        }
    }

    #[test]
    fn duplicate_request_is_idempotent_and_conflict_is_rejected() {
        let registry = OperationRegistry::default();
        assert!(registry.begin(record("op-1")).is_ok());
        assert!(registry.begin(record("op-1")).is_ok());

        let mut conflicting = record("op-1");
        conflicting.kind = "repair".to_string();
        assert!(registry.begin(conflicting).is_err());
        assert_eq!(registry.active_count(), 1);
    }

    #[test]
    fn stale_generation_cannot_release_an_operation() {
        let registry = OperationRegistry::default();
        assert!(registry.begin(record("op-2")).is_ok());
        assert!(!registry.end("op-2", 3));
        assert_eq!(registry.active_count(), 1);
        assert!(registry.end("op-2", 4));
        assert_eq!(registry.active_count(), 0);
    }

    #[test]
    fn repeated_end_is_not_a_successful_release() {
        let registry = OperationRegistry::default();
        assert!(registry.begin(record("op-3")).is_ok());
        assert!(registry.end("op-3", 4));
        assert!(!registry.end("op-3", 4));
        assert_eq!(registry.active_count(), 0);
    }
}
