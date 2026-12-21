// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

mod manager;
mod progress;
mod url_policy;

pub use progress::{emit_install_stage, report_install_stage, run_install_stage};

pub use manager::{
    cancel_install, claim_instance_operation, download_files, is_install_active,
    missing_download_bytes, register_install, unregister_install, DownloadSpec, DownloadUrlPolicy,
};
pub use url_policy::{
    get_download_response, get_modrinth_download, head_download_response, validate_download_url,
    validate_modrinth_download_url,
};
