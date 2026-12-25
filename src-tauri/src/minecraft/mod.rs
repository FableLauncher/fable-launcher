// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

mod appearance;
mod installer;
mod launch;
mod manifest;
mod offline_appearance;
mod process;
mod version;

pub(crate) use installer::library_is_allowed;
pub use installer::{finish_modpack_install, install_minecraft, install_minecraft_for_modpack};
pub(crate) use installer::{
    install_managed_version_update, verify_managed_installation, verify_managed_installation_sync,
};
pub use launch::launch_instance;
pub(crate) use manifest::{
    get_latest_managed_versions, get_latest_managed_versions_at_startup,
    managed_version_for_policy, ManifestRequestCoordinator,
};
pub use manifest::{get_versions, get_versions_with_refresh, MinecraftVersion};
pub use process::{
    get_console_session_for_window, get_game_state_snapshot, get_instance_logs,
    get_running_instances, open_console_window, stop_console_session, stop_process, ConsoleSession,
    GameStateSnapshot, RunningInstance,
};
pub(crate) use version::safe_version_identifier;
pub use version::{get_version_details, MinecraftVersionDetails};
