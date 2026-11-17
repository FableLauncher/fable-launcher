// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCapability {
    pub enabled: bool,
    pub channel: &'static str,
}

pub fn enabled() -> bool {
    env!("FABLE_TAURI_UPDATER_ENABLED") == "true"
}

fn channel() -> &'static str {
    match env!("FABLE_UPDATE_CHANNEL") {
        "beta" => "beta",
        "stable" => "stable",
        _ => unreachable!("build.rs validates the update channel"),
    }
}

#[tauri::command]
pub fn get_update_channel() -> String {
    channel().to_string()
}

#[tauri::command]
pub fn get_update_capability() -> UpdateCapability {
    UpdateCapability {
        enabled: enabled(),
        channel: channel(),
    }
}
