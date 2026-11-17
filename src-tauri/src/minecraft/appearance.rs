// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use crate::auth::MinecraftLaunchProfile;
use crate::instances::Instance;

pub(crate) use super::offline_appearance::{OfflineAppearanceServer, PreparedOfflineAppearance};

pub(crate) fn prepare_instance_appearance(
    app: &tauri::AppHandle,
    _instance: &Instance,
    profile: &MinecraftLaunchProfile,
) -> Result<Option<PreparedOfflineAppearance>, String> {
    super::offline_appearance::prepare_offline_appearance(app, profile)
}
