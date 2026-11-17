// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use serde::Serialize;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tauri::{AppHandle, Emitter, Manager};

pub fn report_install_stage(
    app: &AppHandle,
    instance_id: &str,
    stage: &str,
    status: &str,
    detail: &str,
) {
    let timestamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or_default();
    let detail = detail
        .replace('\r', "\\r")
        .replace('\n', "\\n")
        .replace('\t', "\\t");
    let line = format!("{timestamp}\t{stage}\t{status}\t{detail}\n");
    eprintln!(
        "[modpack-install] instance={instance_id} stage={stage} status={status} detail={detail}"
    );
    let result = (|| {
        let directory = app
            .path()
            .app_local_data_dir()
            .map_err(|error| error.to_string())?
            .join("logs");
        std::fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
        let path = directory.join(format!("modpack-install-{instance_id}.log"));
        use std::io::Write;
        let mut log = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .map_err(|error| error.to_string())?;
        log.write_all(line.as_bytes())
            .map_err(|error| error.to_string())
    })();
    if let Err(error) = result {
        eprintln!("[modpack-install] instance={instance_id} unable to persist stage log: {error}");
    }
    emit_install_stage(app, instance_id, &format!("{stage}: {status}"), &detail);
}

pub async fn run_install_stage<T, F>(
    app: &AppHandle,
    instance_id: &str,
    stage: &str,
    detail: &str,
    operation: F,
) -> Result<T, String>
where
    F: std::future::Future<Output = Result<T, String>>,
{
    report_install_stage(app, instance_id, stage, "started", detail);
    match operation.await {
        Ok(result) => {
            report_install_stage(app, instance_id, stage, "completed", detail);
            Ok(result)
        }
        Err(error) => {
            report_install_stage(app, instance_id, stage, "failed", &error);
            Err(format!("{stage} failed: {error}"))
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MinecraftInstallProgress {
    pub instance_id: String,
    pub phase: String,
    pub current_file: String,
    pub downloaded: u64,
    pub total: u64,
    pub speed: u64,
    pub percentage: f64,
}

pub(super) struct ProgressReporter {
    app: AppHandle,
    instance_id: String,
    total: u64,
    downloaded: AtomicU64,
    started_at: Instant,
    last_emitted_at: Mutex<Instant>,
}

impl ProgressReporter {
    pub fn new(app: AppHandle, instance_id: String, total: u64) -> Arc<Self> {
        Arc::new(Self {
            app,
            instance_id,
            total,
            downloaded: AtomicU64::new(0),
            started_at: Instant::now(),
            last_emitted_at: Mutex::new(Instant::now()),
        })
    }

    pub fn advance(&self, amount: u64, phase: &str, current_file: &str) {
        let downloaded = self.downloaded.fetch_add(amount, Ordering::Relaxed) + amount;
        let now = Instant::now();
        if let Ok(mut last_emitted_at) = self.last_emitted_at.lock() {
            if now.duration_since(*last_emitted_at).as_millis() < 120 && downloaded < self.total {
                return;
            }
            *last_emitted_at = now;
        }
        let elapsed = self.started_at.elapsed().as_secs_f64().max(0.001);
        let payload = MinecraftInstallProgress {
            instance_id: self.instance_id.clone(),
            phase: phase.to_string(),
            current_file: current_file.to_string(),
            downloaded,
            total: self.total,
            speed: (downloaded as f64 / elapsed) as u64,
            percentage: if self.total == 0 {
                100.0
            } else {
                downloaded as f64 * 100.0 / self.total as f64
            },
        };
        let _ = self.app.emit("minecraft-install-progress", payload);
    }

    pub fn rewind(&self, amount: u64) {
        self.downloaded.fetch_sub(amount, Ordering::Relaxed);
    }
}

pub fn emit_install_stage(app: &AppHandle, instance_id: &str, phase: &str, current_file: &str) {
    let _ = app.emit(
        "minecraft-install-progress",
        MinecraftInstallProgress {
            instance_id: instance_id.to_string(),
            phase: phase.to_string(),
            current_file: current_file.to_string(),
            downloaded: 0,
            total: 0,
            speed: 0,
            percentage: 0.0,
        },
    );
}
