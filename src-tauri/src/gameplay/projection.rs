// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use serde::{Deserialize, Serialize};
use std::sync::Mutex;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Projection<T> {
    pub revision: u64,
    pub value: T,
}

pub struct ProjectionStore<T>
where
    T: Clone,
{
    inner: Mutex<Projection<T>>,
}

impl<T> Default for ProjectionStore<T>
where
    T: Clone + Default,
{
    fn default() -> Self {
        Self::new(T::default())
    }
}

impl<T> ProjectionStore<T>
where
    T: Clone + Default,
{
    pub fn new(initial: T) -> Self {
        Self {
            inner: Mutex::new(Projection {
                revision: 0,
                value: initial,
            }),
        }
    }

    pub fn snapshot(&self) -> Projection<T> {
        self.inner
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_else(|_| Projection {
                revision: 0,
                value: T::default(),
            })
    }

    pub fn publish(&self, value: T) -> Option<Projection<T>> {
        let Ok(mut guard) = self.inner.lock() else {
            return None;
        };
        guard.revision = guard.revision.saturating_add(1);
        guard.value = value;
        Some(guard.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn publish_advances_revision_and_replaces_the_snapshot() {
        let store = ProjectionStore::new(String::from("initial"));

        let published = store.publish(String::from("updated")).unwrap();
        let current = store.snapshot();

        assert_eq!(published.revision, 1);
        assert_eq!(published.value, "updated");
        assert_eq!(current, published);
    }
}
