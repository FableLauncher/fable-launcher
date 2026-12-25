// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::sync::Mutex;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InboxEvent {
    pub revision: u64,
    pub occurrence_id: String,
    pub kind: String,
    pub payload: serde_json::Value,
}

pub struct EventInbox {
    capacity: usize,
    revision: Mutex<u64>,
    events: Mutex<VecDeque<InboxEvent>>,
}

impl EventInbox {
    pub fn new(capacity: usize) -> Self {
        Self {
            capacity: capacity.max(1),
            revision: Mutex::new(0),
            events: Mutex::new(VecDeque::new()),
        }
    }

    pub fn push(
        &self,
        occurrence_id: String,
        kind: String,
        payload: serde_json::Value,
    ) -> Option<InboxEvent> {
        let Ok(mut events) = self.events.lock() else {
            return None;
        };
        let Ok(mut revision) = self.revision.lock() else {
            return None;
        };
        *revision = revision.saturating_add(1);
        let revision = *revision;
        let event = InboxEvent {
            revision,
            occurrence_id,
            kind,
            payload,
        };
        events.push_back(event.clone());
        while events.len() > self.capacity {
            events.pop_front();
        }
        Some(event)
    }

    pub fn since(&self, revision: u64) -> Vec<InboxEvent> {
        self.events
            .lock()
            .map(|events| {
                events
                    .iter()
                    .filter(|event| event.revision > revision)
                    .cloned()
                    .collect()
            })
            .unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn push_assigns_revisions_and_keeps_only_the_bounded_history() {
        let inbox = EventInbox::new(2);
        for occurrence_id in ["first", "second", "third"] {
            assert!(inbox
                .push(
                    occurrence_id.to_string(),
                    "lifecycle".to_string(),
                    serde_json::Value::Null,
                )
                .is_some());
        }

        let events = inbox.since(1);
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].revision, 2);
        assert_eq!(events[1].revision, 3);
        assert_eq!(events[1].occurrence_id, "third");
    }
}
