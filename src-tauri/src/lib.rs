// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

// Learn more about Tauri commands at https://tauri.app/develop/calling-rust/
use tauri::Manager;

mod analytics;
mod auth;
mod discord_presence;
mod downloads;
pub mod github_updater;
mod gpu;
pub mod install_mutex;
mod instances;
mod java;
mod loaders;
pub mod manual_installation;
mod minecraft;
mod minecraft_rate_limit;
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
    let cancellation = downloads::register_install(&instance_id)?;
    let result = minecraft::install_minecraft(app, instance_id.clone(), cancellation).await;
    downloads::unregister_install(&instance_id);
    result
}

#[tauri::command]
async fn launch_minecraft(app: tauri::AppHandle, instance_id: String) -> Result<(), String> {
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
fn stop_minecraft(app: tauri::AppHandle, instance_id: String) -> Result<(), String> {
    minecraft::stop_process(&app, &instance_id)
}

#[tauri::command]
fn get_running_minecraft_instances() -> Vec<minecraft::RunningInstance> {
    minecraft::get_running_instances()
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
            app.manage(install_mutex::InstallMutex::acquire()?);
            app.manage(minecraft::ManifestRequestCoordinator::default());
            app.manage(discord_presence::PresenceManager::new(app.handle().clone()));
            app.manage(tray::TrayManager::initialize(app.handle()));
            let analytics_enabled = match settings::read_launcher_config(app.handle()) {
                Ok(config) => config.preferences.analytics_enabled,
                Err(_) => {
                    eprintln!("Analytics disabled because saved preferences could not be loaded.");
                    false
                }
            };
            app.manage(analytics::AnalyticsService::start(
                app.handle(),
                analytics_enabled,
            ));
            if updater::enabled() {
                app.handle()
                    .plugin(tauri_plugin_updater::Builder::new().build())?;
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label().starts_with("minecraft-console-")
                && matches!(event, tauri::WindowEvent::Destroyed)
            {
                eprintln!(
                    "Minecraft console: action=window_closed window_label={}",
                    window.label()
                );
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
        if matches!(event, tauri::RunEvent::Exit) {
            if let Some(presence) = app_handle.try_state::<discord_presence::PresenceManager>() {
                presence.shutdown();
            }
            if let Some(analytics) = app_handle.try_state::<analytics::AnalyticsService>() {
                analytics.shutdown();
            }
        }
    });
}
