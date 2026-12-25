// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

// Learn more about Tauri commands at https://tauri.app/develop/calling-rust/
use tauri::{Emitter, Manager, WebviewWindow};

mod analytics;
mod auth;
mod background_services;
mod discord_presence;
mod downloads;
mod gameplay;
pub mod github_updater;
mod gpu;
pub mod install_mutex;
mod instances;
mod java;
mod jobs;
mod loaders;
pub mod manual_installation;
mod minecraft;
mod minecraft_rate_limit;
mod moderation;
mod notifications;
mod offline;
mod playtime;
mod settings;
mod skins;
mod startup;
pub mod structured_error;
mod system;
mod tray;
mod updater;

pub use system::atomic_replace;

pub(crate) fn isolated_test_mode() -> bool {
    std::env::var("FABLE_V5_ISOLATED_TEST").as_deref() == Ok("1")
}

fn validate_isolated_test_paths(app: &tauri::AppHandle) -> Result<(), String> {
    if !isolated_test_mode() {
        return Ok(());
    }
    let configured_root = std::env::var_os("FABLE_V5_TEST_ROOT")
        .map(std::path::PathBuf::from)
        .ok_or_else(|| "Isolated test mode requires FABLE_V5_TEST_ROOT.".to_string())?;
    if !configured_root.is_absolute() {
        return Err("FABLE_V5_TEST_ROOT must be an absolute path.".to_string());
    }
    let root_metadata = std::fs::symlink_metadata(&configured_root)
        .map_err(|error| format!("Unable to inspect isolated test root: {error}"))?;
    if !root_metadata.is_dir() || is_reparse_point(&root_metadata) {
        return Err("Isolated test root must be a regular directory, not a link.".to_string());
    }
    let root = std::fs::canonicalize(&configured_root)
        .map_err(|error| format!("Unable to validate isolated test root: {error}"))?;
    let temp = std::fs::canonicalize(std::env::temp_dir())
        .map_err(|error| format!("Unable to validate the Windows temporary directory: {error}"))?;
    if !root.starts_with(&temp) {
        return Err(
            "Isolated test root must be inside the Windows temporary directory.".to_string(),
        );
    }
    let protected_path = std::path::Path::new(r"C:\MinecraftLauncher");
    if configured_root.starts_with(protected_path) {
        return Err("Isolated test root may not be inside C:\\MinecraftLauncher.".to_string());
    }
    let protected = std::fs::canonicalize(protected_path)
        .map_err(|error| format!("Unable to validate the protected repository path: {error}"))?;
    if root.starts_with(&protected) {
        return Err("Isolated test root may not resolve inside C:\\MinecraftLauncher.".to_string());
    }
    let directories = [
        app.path().app_config_dir(),
        app.path().app_data_dir(),
        app.path().app_local_data_dir(),
        app.path().app_cache_dir(),
        app.path().app_log_dir(),
    ];
    for directory in directories {
        let directory = directory.map_err(|error| {
            format!("Unable to resolve an isolated application directory: {error}")
        })?;
        validate_isolated_directory(&configured_root, &root, &directory)?;
    }
    Ok(())
}

fn validate_isolated_directory(
    configured_root: &std::path::Path,
    canonical_root: &std::path::Path,
    directory: &std::path::Path,
) -> Result<(), String> {
    let relative = directory.strip_prefix(configured_root).map_err(|_| {
        format!(
            "Resolved application directory is outside the isolated test root: {}",
            directory.display()
        )
    })?;
    let mut current = canonical_root.to_path_buf();
    for component in relative.components() {
        let std::path::Component::Normal(name) = component else {
            return Err(format!(
                "Resolved application directory contains an unsafe path component: {}",
                directory.display()
            ));
        };
        current.push(name);
        match std::fs::symlink_metadata(&current) {
            Ok(metadata) => {
                if is_reparse_point(&metadata) || !metadata.is_dir() {
                    return Err(format!(
                        "Resolved application directory traverses a link or non-directory: {}",
                        current.display()
                    ));
                }
                current = std::fs::canonicalize(&current).map_err(|error| {
                    format!(
                        "Unable to validate isolated application directory {}: {error}",
                        current.display()
                    )
                })?;
                if !current.starts_with(canonical_root) {
                    return Err(format!(
                        "Resolved application directory is outside the isolated test root: {}",
                        current.display()
                    ));
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => break,
            Err(error) => {
                return Err(format!(
                    "Unable to inspect isolated application directory {}: {error}",
                    current.display()
                ));
            }
        }
    }
    Ok(())
}

#[cfg(windows)]
fn is_reparse_point(metadata: &std::fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;

    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(not(windows))]
fn is_reparse_point(metadata: &std::fs::Metadata) -> bool {
    metadata.file_type().is_symlink()
}

#[tauri::command]
fn gameplay_context(
    lifecycle: tauri::State<'_, gameplay::lifecycle::LifecycleManager>,
) -> gameplay::lifecycle::LifecycleState {
    lifecycle.snapshot()
}

#[tauri::command]
fn main_visibility(
    lifecycle: tauri::State<'_, gameplay::lifecycle::LifecycleManager>,
) -> gameplay::lifecycle::LifecycleState {
    lifecycle.snapshot()
}

#[tauri::command]
fn hibernation_eligibility_changed(window: WebviewWindow) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Only the main Fable window may report hibernation eligibility.".to_string());
    }
    tray::hibernation_eligibility_changed_from_app(window.app_handle());
    Ok(())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct QueueHandoffStatus {
    owner: Option<jobs::model::OwnerEpoch>,
    owner_epoch: u64,
    native_store_present: bool,
}

#[tauri::command]
fn queue_handoff_status(app: tauri::AppHandle) -> Result<QueueHandoffStatus, String> {
    let root = app
        .path()
        .app_local_data_dir()
        .map_err(|error| format!("Unable to resolve Fable application data directory: {error}"))?;
    let store = jobs::store::JobStore::open(&root)?;
    let owner = store.owner()?;
    Ok(QueueHandoffStatus {
        owner,
        owner_epoch: store.owner_epoch()?,
        native_store_present: store.path().exists(),
    })
}

#[tauri::command]
fn queue_handoff_commit(
    app: tauri::AppHandle,
    expected_owner: Option<jobs::model::OwnerEpoch>,
    expected_epoch: u64,
    owner: jobs::model::OwnerEpoch,
    cutover_id: String,
    source_digest: String,
) -> Result<u64, String> {
    let root = app
        .path()
        .app_local_data_dir()
        .map_err(|error| format!("Unable to resolve Fable application data directory: {error}"))?;
    let store = jobs::store::JobStore::open(&root)?;
    store.transition_owner(
        expected_owner,
        expected_epoch,
        owner,
        &cutover_id,
        &source_digest,
    )
}

#[tauri::command]
fn queue_handoff_import_legacy(
    app: tauri::AppHandle,
    expected_owner: Option<jobs::model::OwnerEpoch>,
    expected_epoch: u64,
    raw: String,
    cutover_id: String,
) -> Result<jobs::model::LegacyQueueSnapshot, String> {
    if raw.len() > 16 * 1024 * 1024 {
        return Err("Legacy queue snapshot exceeds the bounded import size.".to_string());
    }
    let snapshot = jobs::legacy::parse_legacy_queue(&raw)?;
    let root = app
        .path()
        .app_local_data_dir()
        .map_err(|error| format!("Unable to resolve Fable application data directory: {error}"))?;
    let store = jobs::store::JobStore::open(&root)?;
    store.import_legacy_snapshot(
        expected_owner,
        expected_epoch,
        &raw,
        &snapshot.sha256,
        &cutover_id,
    )?;
    Ok(snapshot)
}

#[tauri::command]
fn queue_handoff_export_legacy(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let root = app
        .path()
        .app_local_data_dir()
        .map_err(|error| format!("Unable to resolve Fable application data directory: {error}"))?;
    let store = jobs::store::JobStore::open(&root)?;
    store.export_legacy_snapshot()
}

#[tauri::command]
fn operation_begin(
    window: tauri::Window,
    operations: tauri::State<'_, gameplay::operations::OperationRegistry>,
    lifecycle: tauri::State<'_, gameplay::lifecycle::LifecycleManager>,
    record: gameplay::operations::OperationRecord,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Only the main Fable window may begin a gameplay operation.".to_string());
    }
    lifecycle.begin_operation(&operations, record)?;
    if let Err(error) = gameplay::publish_lifecycle_event(window.app_handle(), "operation-begin") {
        eprintln!("Unable to publish gameplay operation start: {error}");
    }
    Ok(())
}

#[tauri::command]
fn operation_end(
    window: tauri::Window,
    operations: tauri::State<'_, gameplay::operations::OperationRegistry>,
    operation_id: String,
    generation: u64,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Only the main Fable window may end a gameplay operation.".to_string());
    }
    if operations.end(&operation_id, generation) {
        if let Err(error) = gameplay::publish_lifecycle_event(window.app_handle(), "operation-end")
        {
            eprintln!("Unable to publish gameplay operation end: {error}");
        }
        tray::hibernation_eligibility_changed_from_app(window.app_handle());
        Ok(())
    } else {
        Err("Operation was not active or belongs to a stale generation.".to_string())
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct RestorationBootstrap {
    generation: u64,
    ticket: u64,
    snapshot: gameplay::lifecycle::UiSessionSnapshot,
}

#[tauri::command]
fn hibernation_hold(
    window: WebviewWindow,
    lifecycle: tauri::State<'_, gameplay::lifecycle::LifecycleManager>,
    generation: u64,
    ticket: u64,
    reason: String,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Only the main Fable window may hold hibernation.".to_string());
    }
    if !matches!(
        reason.as_str(),
        "unsupported-route"
            | "launch-preparation"
            | "frontend-installation"
            | "pending-queue-completion"
            | "authentication-in-progress"
            | "open-dialog"
            | "auxiliary-window"
            | "native-operation"
            | "page-state-unavailable"
            | "snapshot-unavailable"
            | "unsafe-draft"
            | "unknown-operation"
    ) {
        return Err("Hibernation hold reason is unsupported.".to_string());
    }
    if !lifecycle.cancel_prepare(generation, ticket) {
        return Err("Hibernation hold belongs to a stale transition.".to_string());
    }
    tray::hibernation_deferred_from_app(window.app_handle());
    if let Err(error) = gameplay::publish_lifecycle_event(window.app_handle(), "hibernation-hold") {
        eprintln!("Unable to publish hibernation hold: {error}");
    }
    eprintln!("[v5] Hibernation deferred reason={reason}");
    Ok(())
}

fn has_hibernation_blocking_auxiliary_window<'a>(
    labels: impl IntoIterator<Item = &'a str>,
) -> bool {
    labels
        .into_iter()
        .any(|label| label != "main" && !label.starts_with("minecraft-console-"))
}

#[tauri::command]
fn hibernation_commit(
    app: tauri::AppHandle,
    window: WebviewWindow,
    lifecycle: tauri::State<'_, gameplay::lifecycle::LifecycleManager>,
    operations: tauri::State<'_, gameplay::operations::OperationRegistry>,
    generation: u64,
    ticket: u64,
    snapshot: String,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Only the main Fable window may commit hibernation.".to_string());
    }
    let parsed = match gameplay::lifecycle::UiSessionSnapshot::parse(&snapshot, generation, ticket)
    {
        Ok(snapshot) => snapshot,
        Err(error) => {
            lifecycle.cancel_prepare(generation, ticket);
            return Err(error);
        }
    };
    if let Err(error) = lifecycle.store_snapshot(parsed) {
        lifecycle.cancel_prepare(generation, ticket);
        return Err(error);
    }
    if has_hibernation_blocking_auxiliary_window(
        app.webview_windows().keys().map(String::as_str),
    ) {
        if lifecycle.cancel_prepare(generation, ticket) {
            tray::hibernation_deferred_from_app(&app);
        }
        return Err("An auxiliary WebView window prevents hibernation.".to_string());
    }
    match lifecycle.commit_destruction(generation, ticket, &operations) {
        Ok(true) => {}
        Ok(false) => {
            if lifecycle.cancel_prepare(generation, ticket) {
                tray::hibernation_deferred_from_app(&app);
            }
            return Err(
                "Native lifecycle state or active operations prevent hibernation.".to_string(),
            );
        }
        Err(error) => {
            if lifecycle.cancel_prepare(generation, ticket) {
                tray::hibernation_deferred_from_app(&app);
            }
            return Err(error);
        }
    }
    tray::hibernation_committed_from_app(&app);
    if let Err(error) = gameplay::publish_lifecycle_event(&app, "hibernation-commit") {
        eprintln!("Unable to publish hibernation commitment: {error}");
    }
    match window.destroy() {
        Ok(()) => {
            eprintln!(
                "[v5] Main WebView destruction requested: generation={generation} ticket={ticket}"
            );
            Ok(())
        }
        Err(error) => {
            lifecycle.abort_destruction(generation, ticket);
            if let Err(state_error) = gameplay::publish_lifecycle_event(&app, "hibernation-aborted")
            {
                eprintln!("Unable to publish aborted hibernation: {state_error}");
            }
            if lifecycle.snapshot().desired_visible {
                tray::restore_from_app(&app);
            }
            Err(format!(
                "Unable to destroy the main WebView window: {error}"
            ))
        }
    }
}

#[tauri::command]
fn lifecycle_restoration_bootstrap(
    window: WebviewWindow,
    lifecycle: tauri::State<'_, gameplay::lifecycle::LifecycleManager>,
) -> Result<Option<RestorationBootstrap>, String> {
    if window.label() != "main" {
        return Err("Only the main Fable window may request restoration state.".to_string());
    }
    let bootstrap = lifecycle
        .restoration_bootstrap()?
        .map(|(generation, ticket, snapshot)| RestorationBootstrap {
            generation,
            ticket,
            snapshot,
        });
    if bootstrap.is_some() {
        if let Err(error) =
            gameplay::publish_lifecycle_event(window.app_handle(), "restoration-bootstrap")
        {
            eprintln!("Unable to publish restoration bootstrap: {error}");
        }
    }
    Ok(bootstrap)
}

#[tauri::command]
fn lifecycle_restoration_complete(
    window: WebviewWindow,
    lifecycle: tauri::State<'_, gameplay::lifecycle::LifecycleManager>,
    generation: u64,
    ticket: u64,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Only the main Fable window may complete restoration.".to_string());
    }
    window
        .show()
        .map_err(|error| format!("Unable to show the restored Fable window: {error}"))?;
    if let Err(error) = window.set_focus() {
        let _ = window.hide();
        return Err(format!(
            "Unable to focus the restored Fable window: {error}"
        ));
    }
    if lifecycle.complete_restoration(generation, ticket)? {
        tray::main_window_restored_from_app(window.app_handle());
        if let Err(error) =
            gameplay::publish_lifecycle_event(window.app_handle(), "restoration-complete")
        {
            eprintln!("Unable to publish restoration completion: {error}");
        }
        eprintln!("[v5] UI restoration completed: generation={generation} ticket={ticket}");
        Ok(())
    } else {
        let _ = window.hide();
        Err("Restoration acknowledgement belongs to a stale window generation.".to_string())
    }
}

#[tauri::command]
fn lifecycle_restoration_failed(
    window: WebviewWindow,
    lifecycle: tauri::State<'_, gameplay::lifecycle::LifecycleManager>,
    generation: u64,
    ticket: u64,
    reason: String,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Only the main Fable window may report restoration failure.".to_string());
    }
    if reason.len() > 256 {
        return Err("Restoration failure reason is too long.".to_string());
    }
    lifecycle.fail_restoration(generation, ticket)?;
    if let Err(error) = gameplay::publish_lifecycle_event(window.app_handle(), "restoration-failed")
    {
        eprintln!("Unable to publish restoration failure: {error}");
    }
    eprintln!("[v5] UI restoration failed: reason={reason}");
    window
        .destroy()
        .map_err(|error| format!("Unable to close the failed restoration window: {error}"))
}

#[tauri::command]
async fn restore_startup(
    app: tauri::AppHandle,
    legacy_beta_warning_dismissal: bool,
) -> Result<startup::StartupReport, String> {
    startup::restore_startup(app, legacy_beta_warning_dismissal).await
}

#[tauri::command]
fn host_snapshot(
    projection: tauri::State<
        '_,
        gameplay::projection::ProjectionStore<gameplay::lifecycle::LifecycleState>,
    >,
) -> gameplay::projection::Projection<gameplay::lifecycle::LifecycleState> {
    projection.snapshot()
}

#[tauri::command]
fn host_delta(
    inbox: tauri::State<'_, gameplay::inbox::EventInbox>,
    cursor: u64,
) -> Vec<gameplay::inbox::InboxEvent> {
    inbox.since(cursor)
}

#[tauri::command]
async fn get_java_runtimes(app: tauri::AppHandle) -> Result<Vec<java::JavaRuntime>, String> {
    tauri::async_runtime::spawn_blocking(move || java::get_java_runtimes(&app))
        .await
        .map_err(|error| format!("Java discovery task failed: {error}"))
}

#[tauri::command]
fn get_gpu_adapters() -> Result<Vec<gpu::GpuAdapterInfo>, String> {
    gpu::enumerate_gpu_adapters()
}

#[tauri::command]
async fn install_java_runtime(
    app: tauri::AppHandle,
    operation_id: String,
    major: u32,
    source: java::JavaSource,
) -> Result<java::JavaRuntimeInstallResult, String> {
    let install_id = format!("java-runtime-{operation_id}");
    let cancellation = downloads::register_install(&install_id)?;
    let result = java::install_java_runtime(&app, &install_id, major, source, cancellation).await;
    downloads::unregister_install(&install_id);
    result
}

#[tauri::command]
async fn remove_java_runtime(app: tauri::AppHandle, java_path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || java::remove_java_runtime(&app, &java_path))
        .await
        .map_err(|error| format!("Java runtime removal task failed: {error}"))?
}

#[tauri::command]
async fn get_minecraft_versions(
    app: tauri::AppHandle,
    include_snapshots: bool,
) -> Result<Vec<minecraft::MinecraftVersion>, String> {
    minecraft::get_versions(&app, include_snapshots).await
}

#[tauri::command]
async fn get_neoforge_minecraft_versions(
    app: tauri::AppHandle,
    include_snapshots: bool,
) -> Result<Vec<String>, String> {
    let minecraft_versions = minecraft::get_versions(&app, include_snapshots).await?;
    loaders::LoaderService::compatible_minecraft_version_ids(&minecraft_versions).await
}

#[tauri::command]
async fn get_loader_minecraft_versions(
    app: tauri::AppHandle,
    loader: instances::MinecraftLoader,
    include_snapshots: bool,
    refresh: Option<bool>,
) -> Result<Vec<minecraft::MinecraftVersion>, String> {
    let force_refresh = refresh.unwrap_or(false);
    let minecraft_versions =
        minecraft::get_versions_with_refresh(&app, include_snapshots, force_refresh).await?;
    loaders::LoaderService::compatible_minecraft_versions(
        &minecraft_versions,
        loader,
        force_refresh,
    )
    .await
}

#[tauri::command]
async fn get_minecraft_version(
    app: tauri::AppHandle,
    version_id: String,
) -> Result<minecraft::MinecraftVersionDetails, String> {
    minecraft::get_version_details(&app, &version_id).await
}

#[tauri::command]
async fn get_loader_versions(
    minecraft_version: String,
    loader: instances::MinecraftLoader,
    refresh: Option<bool>,
) -> Result<Vec<instances::LoaderVersion>, String> {
    loaders::LoaderService::compatible_versions_with_refresh(
        &minecraft_version,
        loader,
        refresh.unwrap_or(false),
    )
    .await
}

#[tauri::command]
async fn install_minecraft(app: tauri::AppHandle, instance_id: String) -> Result<(), String> {
    if isolated_test_mode() {
        return Err(
            "Minecraft installation is disabled in isolated hibernation testing.".to_string(),
        );
    }
    let cancellation = downloads::register_install(&instance_id)?;
    let result = minecraft::install_minecraft(app, instance_id.clone(), cancellation).await;
    downloads::unregister_install(&instance_id);
    result
}

#[tauri::command]
async fn launch_minecraft(app: tauri::AppHandle, instance_id: String) -> Result<(), String> {
    if isolated_test_mode() {
        return Err("Minecraft launching is disabled in isolated hibernation testing.".to_string());
    }
    let _launch_preparation = tray::track_launch_preparation(&app);
    let profile = auth::active_minecraft_launch_profile(&app).await?;
    tauri::async_runtime::spawn_blocking(move || {
        minecraft::launch_instance(app, instance_id, profile)
    })
    .await
    .map_err(|error| {
        eprintln!("Minecraft launch task failed: {error}");
        "Unable to prepare Minecraft launch.".to_string()
    })?
}

#[tauri::command]
fn stop_minecraft(
    app: tauri::AppHandle,
    instance_id: String,
    session_id: String,
) -> Result<(), String> {
    minecraft::stop_process(&app, &instance_id, &session_id)
}

#[tauri::command]
fn get_running_minecraft_instances() -> Vec<minecraft::RunningInstance> {
    minecraft::get_running_instances()
}

#[tauri::command]
fn get_minecraft_game_state() -> Result<minecraft::GameStateSnapshot, String> {
    minecraft::get_game_state_snapshot()
}

#[tauri::command]
fn get_discord_presence_status(app: tauri::AppHandle) -> discord_presence::PresenceStatus {
    discord_presence::get_status_from_app(&app)
}

#[tauri::command]
fn get_playtime(app: tauri::AppHandle) -> Result<Vec<playtime::PlaytimeEntry>, String> {
    playtime::get_playtime(app)
}

#[tauri::command]
fn get_minecraft_logs(app: tauri::AppHandle, instance_id: String) -> Result<Vec<String>, String> {
    minecraft::get_instance_logs(&app, &instance_id)
}

#[tauri::command]
async fn open_minecraft_console(
    app: tauri::AppHandle,
    instance_id: String,
    session_id: Option<String>,
) -> Result<(), String> {
    minecraft::open_console_window(app, instance_id, session_id).await
}

#[tauri::command]
fn get_minecraft_console_session(
    window_label: String,
) -> Result<Option<minecraft::ConsoleSession>, String> {
    minecraft::get_console_session_for_window(&window_label)
}

#[tauri::command]
fn stop_minecraft_console_session(app: tauri::AppHandle, session_id: String) -> Result<(), String> {
    minecraft::stop_console_session(&app, &session_id)
}

#[tauri::command]
fn cancel_minecraft_install(instance_id: String) -> bool {
    downloads::cancel_install(&instance_id)
}

#[tauri::command]
fn greet(name: &str) -> String {
    format!("Hello, {}! You've been greeted from Rust!", name)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let application = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            tray::restore_from_app(app);
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            validate_isolated_test_paths(app.handle())?;
            app.manage(settings::BetaWarningSession::default());
            if isolated_test_mode() {
                offline::seed_isolated_test_account(app.handle())?;
            }
            app.manage(install_mutex::InstallMutex::acquire()?);
            app.manage(minecraft::ManifestRequestCoordinator::default());
            if !isolated_test_mode() {
                app.manage(discord_presence::PresenceManager::new(app.handle().clone()));
            }
            let lifecycle = gameplay::lifecycle::LifecycleManager::new();
            lifecycle.configure_teardown_mode(gameplay::lifecycle::TeardownMode::Off)?;
            let initial_lifecycle = lifecycle.snapshot();
            app.manage(lifecycle);
            app.manage(tray::TrayManager::initialize(app.handle()));
            app.manage(gameplay::operations::OperationRegistry::default());
            app.manage(gameplay::projection::ProjectionStore::new(
                initial_lifecycle,
            ));
            app.manage(gameplay::inbox::EventInbox::new(256));
            gameplay::publish_lifecycle_event(app.handle(), "startup")?;
            let (analytics_enabled, automatic_update_checks_enabled) =
                match settings::read_launcher_config(app.handle()) {
                Ok(config) => (
                    config.preferences.analytics_enabled,
                    config.preferences.automatic_update_checks_enabled,
                ),
                Err(_) => {
                    eprintln!("Saved preferences could not be loaded; analytics and automatic update checks are disabled.");
                    (false, false)
                }
            };
            app.manage(analytics::AnalyticsService::start(
                app.handle(),
                analytics_enabled && !isolated_test_mode(),
            ));
            if !isolated_test_mode() {
                app.manage(background_services::BackgroundServices::start(
                    app.handle().clone(),
                    automatic_update_checks_enabled,
                ));
            }
            if updater::enabled() && !isolated_test_mode() {
                app.handle()
                    .plugin(tauri_plugin_updater::Builder::new().build())?;
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" && matches!(event, tauri::WindowEvent::Destroyed) {
                let should_recreate = window
                    .app_handle()
                    .try_state::<gameplay::lifecycle::LifecycleManager>()
                    .map(|manager| {
                        let state = manager.snapshot();
                        state
                            .ticket
                            .map_or(Ok(false), |ticket| -> Result<bool, String> {
                                let should_recreate =
                                    manager.confirm_destroyed(state.generation, ticket)?;
                                if let Err(error) = gameplay::publish_lifecycle_event(
                                    window.app_handle(),
                                    "window-destroyed",
                                ) {
                                    eprintln!("Unable to publish main-window destruction: {error}");
                                }
                                Ok(should_recreate)
                            })
                    })
                    .transpose()
                    .unwrap_or_else(|error| {
                        eprintln!("Unable to confirm main-window destruction: {error}");
                        None
                    })
                    .unwrap_or(false);
                if should_recreate {
                    tray::restore_from_app(window.app_handle());
                }
                return;
            }
            if window.label() == "main" {
                if matches!(
                    event,
                    tauri::WindowEvent::Resized(_) | tauri::WindowEvent::Moved(_)
                ) {
                    if let Ok(minimized) = window.is_minimized() {
                        if let Some(manager) = window
                            .app_handle()
                            .try_state::<gameplay::lifecycle::LifecycleManager>()
                        {
                            if manager.set_minimized(minimized).is_some() {
                                let state = manager.snapshot();
                                if let Err(error) = gameplay::publish_lifecycle_event(
                                    window.app_handle(),
                                    "window-minimized",
                                ) {
                                    eprintln!("Unable to publish taskbar minimize state: {error}");
                                }
                                if let Err(error) =
                                    window.app_handle().emit("main-visibility", state)
                                {
                                    eprintln!("Unable to publish taskbar minimize state: {error}");
                                }
                            }
                        }
                    }
                }
            }
            if window.label().starts_with("minecraft-console-")
                && matches!(event, tauri::WindowEvent::Destroyed)
            {
                eprintln!(
                    "Minecraft console: action=window_closed window_label={}",
                    window.label()
                );
                if let Some(manager) = window.app_handle().try_state::<tray::TrayManager>() {
                    manager.console_closed(window.app_handle());
                }
            }
            if window.label() != "main" {
                return;
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if let Some(manager) = window.app_handle().try_state::<tray::TrayManager>() {
                    if manager.handle_close_request(window) {
                        api.prevent_close();
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            greet,
            gameplay_context,
            main_visibility,
            hibernation_eligibility_changed,
            hibernation_hold,
            hibernation_commit,
            lifecycle_restoration_bootstrap,
            lifecycle_restoration_complete,
            lifecycle_restoration_failed,
            restore_startup,
            queue_handoff_status,
            queue_handoff_commit,
            queue_handoff_import_legacy,
            queue_handoff_export_legacy,
            operation_begin,
            operation_end,
            host_snapshot,
            host_delta,
            updater::get_update_channel,
            updater::get_update_capability,
            github_updater::get_inno_update_state,
            github_updater::check_for_inno_updates,
            github_updater::start_inno_update,
            instances::get_instances,
            instances::get_storage_report,
            instances::refresh_managed_minecraft_versions,
            instances::create_instance,
            instances::rename_instance,
            instances::delete_instance,
            instances::duplicate_instance,
            instances::export_instance,
            instances::get_instance_export_entries,
            instances::inspect_instance_export_icon,
            instances::inspect_instance_archive,
            instances::import_instance,
            instances::import::detect_launcher_import_source,
            instances::import::discover_launcher_profiles,
            instances::import::import_launcher_profiles,
            instances::content::inspect_local_modpack,
            instances::content::import_local_modpack,
            instances::update_instance_settings,
            instances::list_instance_files,
            instances::worlds::delete_instance_world,
            instances::worlds::export_instance_world,
            instances::worlds::get_snapshot_world_backup_directory,
            instances::worlds::import_instance_world,
            instances::remove_instance_mod,
            instances::install_local_mods,
            instances::content::install_content,
            instances::content::ensure_fabric_api,
            instances::content::create_modpack_instance,
            instances::content::install_modpack_into_instance,
            instances::content::update_instance_content,
            instances::content::get_compatible_content_versions,
            instances::content::sync_instance_content_icons,
            instances::content::check_instance_content_updates,
            instances::content::remove_instance_content,
            instances::content::set_instance_content_enabled,
            instances::open_instance_folder,
            get_minecraft_versions,
            get_neoforge_minecraft_versions,
            get_loader_minecraft_versions,
            get_minecraft_version,
            get_loader_versions,
            install_minecraft,
            launch_minecraft,
            stop_minecraft,
            get_running_minecraft_instances,
            get_minecraft_game_state,
            get_discord_presence_status,
            get_playtime,
            get_minecraft_logs,
            open_minecraft_console,
            get_minecraft_console_session,
            stop_minecraft_console_session,
            cancel_minecraft_install,
            get_java_runtimes,
            install_java_runtime,
            remove_java_runtime,
            settings::get_launcher_config,
            settings::set_tray_hibernation_enabled,
            settings::dismiss_beta_warning_for_session,
            settings::dismiss_beta_warning_permanently,
            startup::validate_startup,
            settings::set_preferred_java,
            settings::set_preferred_java_source,
            settings::set_preferred_minecraft_version,
            settings::set_launcher_preferences,
            settings::save_launcher_settings,
            settings::save_library_groups,
            settings::set_instance_organization,
            settings::reset_launcher_settings,
            notifications::get_notifications,
            notifications::create_notification,
            notifications::mark_notification_read,
            notifications::mark_all_notifications_read,
            notifications::dismiss_notification,
            notifications::clear_notifications,
            offline::get_offline_profile,
            offline::validate_offline_username,
            offline::get_offline_skin_source,
            offline::save_offline_profile,
            offline::update_offline_profile,
            auth::microsoft_sign_in,
            auth::cancel_microsoft_sign_in,
            auth::get_account_state,
            auth::select_account,
            auth::remove_account,
            system::get_system_memory,
            system::get_disk_space,
            system::get_application_info,
            system::get_application_info,
            get_gpu_adapters,
            skins::list_skins,
            skins::pick_skin_file,
            skins::prepare_skin_import_path,
            skins::lookup_minecraft_skin,
            skins::prepare_mosaicary_skin_import,
            skins::discard_skin_import,
            skins::import_skin,
            skins::get_skin_texture,
            skins::select_skin,
            skins::select_default_skin,
            skins::set_skin_model,
            skins::apply_offline_skin,
            skins::rename_skin,
            skins::remove_skin,
            skins::get_minecraft_profile_skin,
            skins::get_minecraft_profile_avatar,
            skins::apply_minecraft_skin,
            skins::apply_minecraft_default_skin,
            skins::list_capes,
            skins::get_default_elytra_texture,
            skins::select_cape,
            skins::apply_cape,
            skins::sync_minecraft_capes
        ])
        .build(tauri::generate_context!())
        .expect("error while running tauri application");
    application.run(|app_handle, event| {
        if let tauri::RunEvent::ExitRequested {
            code: None, api, ..
        } = &event
        {
            if app_handle
                .try_state::<gameplay::lifecycle::LifecycleManager>()
                .is_some_and(|lifecycle| lifecycle.should_keep_process_alive())
            {
                api.prevent_exit();
                return;
            }
        }
        if matches!(event, tauri::RunEvent::Exit) {
            if let Some(services) =
                app_handle.try_state::<background_services::BackgroundServices>()
            {
                services.shutdown();
            }
            if let Some(presence) = app_handle.try_state::<discord_presence::PresenceManager>() {
                presence.shutdown();
            }
            if let Some(analytics) = app_handle.try_state::<analytics::AnalyticsService>() {
                analytics.shutdown();
            }
        }
    });
}

#[cfg(test)]
mod hibernation_window_tests {
    use super::has_hibernation_blocking_auxiliary_window;

    #[test]
    fn standalone_console_windows_do_not_block_main_webview_hibernation() {
        assert!(!has_hibernation_blocking_auxiliary_window([
            "main",
            "minecraft-console-10000000000040008000000000000001",
            "minecraft-console-instance-00000000000040008000000000000001",
        ]));
        assert!(has_hibernation_blocking_auxiliary_window([
            "main",
            "settings-dialog",
        ]));
        assert!(!has_hibernation_blocking_auxiliary_window(["main"]));
    }
}

#[cfg(test)]
mod isolated_path_tests {
    use super::*;
    use std::path::PathBuf;

    struct TempDirectory(PathBuf);

    impl TempDirectory {
        fn new() -> Self {
            let path = std::env::temp_dir()
                .join(format!("fable-isolated-path-test-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TempDirectory {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn canonicalized_root_and_tauri_override_root_are_the_same_location() {
        let directory = TempDirectory::new();
        let canonical_root = std::fs::canonicalize(&directory.0).unwrap();

        assert!(
            validate_isolated_directory(&directory.0, &canonical_root, &directory.0).is_ok(),
            "Tauri app-directory override root must be accepted after canonicalization"
        );
        assert!(validate_isolated_directory(
            &directory.0,
            &canonical_root,
            &directory.0.join("caches")
        )
        .is_ok());
    }

    #[test]
    fn isolated_application_directory_rejects_parent_traversal() {
        let directory = TempDirectory::new();
        let canonical_root = std::fs::canonicalize(&directory.0).unwrap();
        let escaped = directory.0.join("..").join("outside");

        assert!(validate_isolated_directory(&directory.0, &canonical_root, &escaped).is_err());
    }
}
