// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

pub(crate) mod detection;
mod manager;

pub use detection::JavaRuntime;
pub(crate) use manager::ensure_java_runtime;
pub use manager::{
    get_managed_java_runtimes, install_java_runtime, remove_java_runtime, JavaRuntimeInstallResult,
    JavaSource,
};

pub fn get_java_runtimes(app: &tauri::AppHandle) -> Vec<JavaRuntime> {
    let mut runtimes = get_managed_java_runtimes(app);
    let managed_paths = runtimes
        .iter()
        .map(|runtime| runtime.path.to_ascii_lowercase())
        .collect();
    runtimes.extend(detection::detect_java_runtimes_excluding(managed_paths));
    runtimes.sort_by(|left, right| right.major_version.cmp(&left.major_version));
    let mut seen_paths = std::collections::HashSet::new();
    runtimes.retain(|runtime| seen_paths.insert(runtime.path.to_ascii_lowercase()));
    runtimes
}
