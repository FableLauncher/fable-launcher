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
pub use launch::launch_instance;
pub(crate) use manifest::get_latest_managed_versions;
pub use manifest::{get_versions, MinecraftVersion};
pub use process::{
    get_console_session_for_window, get_instance_logs, get_running_instances, open_console_window,
    stop_console_session, stop_process, ConsoleSession, RunningInstance,
};
pub(crate) use version::safe_version_identifier;
pub use version::{get_version_details, MinecraftVersionDetails};
