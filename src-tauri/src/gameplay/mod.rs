// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

pub mod inbox;
pub mod lifecycle;
pub mod operations;
pub mod projection;

pub(crate) fn publish_lifecycle_event(
    app: &tauri::AppHandle,
    event_kind: &str,
) -> Result<lifecycle::LifecycleState, String> {
    use tauri::Manager;

    let lifecycle = app
        .try_state::<lifecycle::LifecycleManager>()
        .ok_or_else(|| "Lifecycle manager is unavailable.".to_string())?;
    let projection = app
        .try_state::<projection::ProjectionStore<lifecycle::LifecycleState>>()
        .ok_or_else(|| "Lifecycle projection store is unavailable.".to_string())?;
    let inbox = app
        .try_state::<inbox::EventInbox>()
        .ok_or_else(|| "Lifecycle event inbox is unavailable.".to_string())?;
    let state = lifecycle.snapshot();
    let payload = serde_json::to_value(&state)
        .map_err(|error| format!("Unable to serialize lifecycle event: {error}"))?;

    if projection.publish(state.clone()).is_none() {
        return Err("Lifecycle projection store is unavailable.".to_string());
    }
    let occurrence_id = format!(
        "lifecycle:{}:{}:{}",
        state.generation, state.revision, event_kind
    );
    if inbox
        .push(occurrence_id, event_kind.to_string(), payload)
        .is_none()
    {
        return Err("Lifecycle event inbox is unavailable.".to_string());
    }
    Ok(state)
}
