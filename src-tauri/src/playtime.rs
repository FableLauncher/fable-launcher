// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use sysinfo::{Pid, ProcessesToUpdate, System};
use tauri::{AppHandle, Emitter, Manager};

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct InstancePlaytime {
    total_seconds: u64,
    active_session: Option<ActiveSession>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ActiveSession {
    started_at: u64,
    last_seen_at: u64,
    process_id: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaytimeEntry {
    pub instance_id: String,
    pub total_seconds: u64,
    pub active_since: Option<u64>,
}

type PlaytimeStore = HashMap<String, InstancePlaytime>;

static MONITORED_PROCESSES: OnceLock<Mutex<HashSet<(String, u32)>>> = OnceLock::new();
static STORE_LOCK: Mutex<()> = Mutex::new(());

fn store_lock() -> Result<std::sync::MutexGuard<'static, ()>, String> {
    STORE_LOCK
        .lock()
        .map_err(|_| "Unable to access persisted playtime state.".to_string())
}

fn monitored_processes() -> &'static Mutex<HashSet<(String, u32)>> {
    MONITORED_PROCESSES.get_or_init(|| Mutex::new(HashSet::new()))
}

fn now_seconds() -> Result<u64, String> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|time| time.as_secs())
        .map_err(|error| format!("System clock is before Unix epoch: {error}"))
}

fn elapsed_session_seconds(started_at: u64, ended_at: u64) -> u64 {
    ended_at.saturating_sub(started_at)
}

fn store_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_local_data_dir()
        .map(|directory| directory.join("playtime.json"))
        .map_err(|error| error.to_string())
}

fn read_store(app: &AppHandle) -> Result<PlaytimeStore, String> {
    let path = store_path(app)?;
    if !path.exists() {
        return Ok(PlaytimeStore::new());
    }
    let contents =
        fs::read(&path).map_err(|error| format!("Unable to read playtime data: {error}"))?;
    serde_json::from_slice(&contents)
        .map_err(|error| format!("Unable to parse playtime data: {error}"))
}

fn write_store(app: &AppHandle, store: &PlaytimeStore) -> Result<(), String> {
    let path = store_path(app)?;
    let parent = path
        .parent()
        .ok_or_else(|| "Playtime storage location is invalid.".to_string())?;
    fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    let temporary = parent.join(format!("playtime-{}.tmp", uuid::Uuid::new_v4()));
    let bytes = serde_json::to_vec_pretty(store).map_err(|error| error.to_string())?;
    fs::write(&temporary, bytes).map_err(|error| error.to_string())?;
    crate::system::atomic_replace(&temporary, &path).map_err(|error| {
        let _ = fs::remove_file(&temporary);
        error.to_string()
    })
}

fn emit_update(app: &AppHandle, store: &PlaytimeStore) {
    let entries = store
        .iter()
        .map(|(instance_id, record)| PlaytimeEntry {
            instance_id: instance_id.clone(),
            total_seconds: record.total_seconds,
            active_since: record
                .active_session
                .as_ref()
                .map(|session| session.started_at),
        })
        .collect::<Vec<_>>();
    let _ = app.emit("playtime-updated", entries);
}

pub fn start_session(app: &AppHandle, instance_id: &str, process_id: u32) -> Result<(), String> {
    let now = now_seconds()?;
    let _guard = store_lock()?;
    let mut store = read_store(app)?;
    let record = store.entry(instance_id.to_string()).or_default();
    if let Some(previous) = record.active_session.take() {
        record.total_seconds = record.total_seconds.saturating_add(elapsed_session_seconds(
            previous.started_at,
            previous.last_seen_at,
        ));
    }
    record.active_session = Some(ActiveSession {
        started_at: now,
        last_seen_at: now,
        process_id,
    });
    write_store(app, &store)?;
    emit_update(app, &store);
    monitor_process(app.clone(), instance_id.to_string(), process_id);
    Ok(())
}

pub fn finish_session(app: &AppHandle, instance_id: &str) -> Result<(), String> {
    let now = now_seconds()?;
    let _guard = store_lock()?;
    let mut store = read_store(app)?;
    let Some(record) = store.get_mut(instance_id) else {
        return Ok(());
    };
    if let Some(session) = record.active_session.take() {
        record.total_seconds = record
            .total_seconds
            .saturating_add(elapsed_session_seconds(session.started_at, now));
    } else {
        return Ok(());
    }
    write_store(app, &store)?;
    emit_update(app, &store);
    Ok(())
}

fn heartbeat(app: &AppHandle, instance_id: &str, process_id: u32) -> Result<(), String> {
    let now = now_seconds()?;
    let _guard = store_lock()?;
    let mut store = read_store(app)?;
    let Some(session) = store
        .get_mut(instance_id)
        .and_then(|record| record.active_session.as_mut())
        .filter(|session| session.process_id == process_id)
    else {
        return Ok(());
    };
    session.last_seen_at = now;
    write_store(app, &store)?;
    emit_update(app, &store);
    Ok(())
}

fn finish_reconciled_session(app: &AppHandle, instance_id: &str, process_id: u32) {
    let Ok(_guard) = store_lock() else {
        return;
    };
    let Ok(mut store) = read_store(app) else {
        return;
    };
    let Some(record) = store.get_mut(instance_id) else {
        return;
    };
    let Some(session) = record
        .active_session
        .take()
        .filter(|session| session.process_id == process_id)
    else {
        return;
    };
    record.total_seconds = record.total_seconds.saturating_add(elapsed_session_seconds(
        session.started_at,
        session.last_seen_at,
    ));
    if let Err(error) = write_store(app, &store) {
        eprintln!("Unable to finalize recovered playtime for {instance_id}: {error}");
        return;
    }
    emit_update(app, &store);
}

fn monitor_process(app: AppHandle, instance_id: String, process_id: u32) {
    let key = (instance_id.clone(), process_id);
    let Ok(mut monitored) = monitored_processes().lock() else {
        return;
    };
    if !monitored.insert(key.clone()) {
        return;
    }
    drop(monitored);

    thread::spawn(move || {
        let pid = Pid::from_u32(process_id);
        let mut system = System::new();
        loop {
            system.refresh_processes(ProcessesToUpdate::Some(&[pid]), true);
            if system.process(pid).is_none() {
                finish_reconciled_session(&app, &instance_id, process_id);
                break;
            }
            if let Err(error) = heartbeat(&app, &instance_id, process_id) {
                eprintln!("Unable to persist playtime heartbeat for {instance_id}: {error}");
            }
            thread::sleep(Duration::from_secs(10));
        }
        if let Ok(mut monitored) = monitored_processes().lock() {
            monitored.remove(&key);
        }
    });
}

pub fn reconcile_sessions(app: &AppHandle) -> Result<(), String> {
    let store = {
        let _guard = store_lock()?;
        read_store(app)?
    };
    for (instance_id, record) in store {
        let Some(session) = record.active_session else {
            continue;
        };
        let pid = Pid::from_u32(session.process_id);
        let mut system = System::new();
        system.refresh_processes(ProcessesToUpdate::Some(&[pid]), true);
        if system.process(pid).is_some() {
            monitor_process(app.clone(), instance_id, session.process_id);
        } else {
            finish_reconciled_session(app, &instance_id, session.process_id);
        }
    }
    Ok(())
}

pub fn get_playtime(app: AppHandle) -> Result<Vec<PlaytimeEntry>, String> {
    reconcile_sessions(&app)?;
    let _guard = store_lock()?;
    let store = read_store(&app)?;
    Ok(store
        .into_iter()
        .map(|(instance_id, record)| PlaytimeEntry {
            instance_id,
            total_seconds: record.total_seconds,
            active_since: record.active_session.map(|session| session.started_at),
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::{elapsed_session_seconds, ActiveSession, InstancePlaytime};

    #[test]
    fn active_sessions_preserve_timestamps_and_process_identity() {
        let record = InstancePlaytime {
            total_seconds: 120,
            active_session: Some(ActiveSession {
                started_at: 1000,
                last_seen_at: 1030,
                process_id: 42,
            }),
        };
        let value = serde_json::to_value(record).unwrap();
        assert_eq!(value["totalSeconds"], 120);
        assert_eq!(value["activeSession"]["startedAt"], 1000);
        assert_eq!(value["activeSession"]["processId"], 42);
    }

    #[test]
    fn elapsed_session_time_uses_process_timestamps() {
        assert_eq!(elapsed_session_seconds(1_000, 1_367), 367);
        assert_eq!(elapsed_session_seconds(1_367, 1_000), 0);
    }
}
