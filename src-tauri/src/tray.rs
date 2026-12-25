// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use crate::settings::LauncherPreferences;
use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::Duration;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow, WebviewWindowBuilder, Wry};

const OPEN_MENU_ID: &str = "fable-tray-open";
const HIDE_MENU_ID: &str = "fable-tray-hide";
const QUIT_MENU_ID: &str = "fable-tray-quit";

#[derive(Debug, Clone, Copy)]
struct TrayPreferences {
    minimize_to_tray_on_close: bool,
    tray_hibernation_enabled: bool,
    minimize_to_tray_on_minecraft_launch: bool,
    restore_launcher_when_minecraft_closes: bool,
}

impl Default for TrayPreferences {
    fn default() -> Self {
        Self {
            minimize_to_tray_on_close: true,
            tray_hibernation_enabled: false,
            minimize_to_tray_on_minecraft_launch: true,
            restore_launcher_when_minecraft_closes: true,
        }
    }
}

impl From<&LauncherPreferences> for TrayPreferences {
    fn from(preferences: &LauncherPreferences) -> Self {
        Self {
            minimize_to_tray_on_close: preferences.minimize_to_tray_on_close,
            tray_hibernation_enabled: preferences.tray_hibernation_enabled,
            minimize_to_tray_on_minecraft_launch: preferences.minimize_to_tray_on_minecraft_launch,
            restore_launcher_when_minecraft_closes: preferences
                .restore_launcher_when_minecraft_closes,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HiddenReason {
    Visible,
    Manual,
    CloseButton,
    Minecraft,
}

struct TrayLifecycle {
    preferences: TrayPreferences,
    active_games: HashMap<String, GameSessionPolicy>,
    launch_preparations: HashSet<String>,
    pending_hibernation: bool,
    hidden_reason: HiddenReason,
    tray_available: bool,
    quitting: bool,
}

struct GameSessionPolicy {
    instance_id: String,
    active: bool,
    restore_required: bool,
    terminal_processed: bool,
}

impl TrayLifecycle {
    fn new(tray_available: bool) -> Self {
        Self {
            preferences: TrayPreferences::default(),
            active_games: HashMap::new(),
            launch_preparations: HashSet::new(),
            pending_hibernation: false,
            hidden_reason: HiddenReason::Visible,
            tray_available,
            quitting: false,
        }
    }

    fn configure(&mut self, preferences: &LauncherPreferences) {
        self.preferences = TrayPreferences::from(preferences);
        if !self.preferences.tray_hibernation_enabled {
            self.pending_hibernation = false;
        }
    }

    fn should_hide_on_close(&self) -> bool {
        self.tray_available && !self.quitting && self.preferences.minimize_to_tray_on_close
    }

    fn mark_hidden_by_close(&mut self) {
        self.hidden_reason = HiddenReason::CloseButton;
        self.request_hibernation();
    }

    fn should_hibernate(&self) -> bool {
        self.tray_available && !self.quitting && self.preferences.tray_hibernation_enabled
    }

    fn mark_manually_hidden(&mut self) {
        self.hidden_reason = HiddenReason::Manual;
        self.request_hibernation();
    }

    fn request_hibernation(&mut self) {
        if self.should_hibernate() && self.hidden_reason != HiddenReason::Visible {
            self.pending_hibernation = true;
        }
    }

    fn defer_hibernation(&mut self) {
        self.request_hibernation();
    }

    fn begin_launch_preparation(&mut self, preparation_id: String) {
        self.launch_preparations.insert(preparation_id);
    }

    fn finish_launch_preparation(&mut self, preparation_id: &str) {
        self.launch_preparations.remove(preparation_id);
    }

    fn can_begin_hibernation(&self) -> bool {
        self.pending_hibernation
            && self.tray_available
            && !self.quitting
            && self.preferences.tray_hibernation_enabled
            && self.hidden_reason != HiddenReason::Visible
            && self.launch_preparations.is_empty()
    }

    fn take_pending_hibernation(&mut self) -> bool {
        if !self.can_begin_hibernation() {
            return false;
        }
        self.pending_hibernation = false;
        true
    }

    fn should_auto_hide_for_game(&self, instance_id: &str, window_visible: bool) -> bool {
        self.tray_available
            && !self.quitting
            && window_visible
            && self.hidden_reason == HiddenReason::Visible
            && self.preferences.minimize_to_tray_on_minecraft_launch
            && !self
                .active_games
                .values()
                .any(|session| session.active && session.instance_id == instance_id)
    }

    fn game_started(
        &mut self,
        session_id: String,
        instance_id: String,
        hidden_by_game: bool,
    ) {
        if self.active_games.contains_key(&session_id) {
            return;
        }
        if hidden_by_game {
            self.hidden_reason = HiddenReason::Minecraft;
            self.request_hibernation();
        }
        self.active_games.insert(
            session_id,
            GameSessionPolicy {
                instance_id,
                active: true,
                restore_required: hidden_by_game,
                terminal_processed: false,
            },
        );
    }

    fn game_exited(&mut self, session_id: &str, instance_id: &str) -> bool {
        let Some(session) = self.active_games.get_mut(session_id) else {
            return false;
        };
        if session.instance_id != instance_id || !session.active || session.terminal_processed {
            return false;
        }
        session.active = false;
        session.terminal_processed = true;
        if self.active_games.values().any(|session| session.active) {
            return false;
        }

        let restore_required = self
            .active_games
            .values()
            .any(|session| session.terminal_processed && session.restore_required);
        self.active_games.clear();
        if self.quitting || !restore_required {
            return false;
        }
        if self.tray_available && self.preferences.restore_launcher_when_minecraft_closes {
            self.pending_hibernation = false;
            self.hidden_reason = HiddenReason::Visible;
            true
        } else {
            self.hidden_reason = HiddenReason::Manual;
            self.pending_hibernation = false;
            false
        }
    }

    fn mark_window_visible(&mut self) {
        self.hidden_reason = HiddenReason::Visible;
        self.pending_hibernation = false;
    }

    fn cancel_pending_hibernation(&mut self) {
        self.pending_hibernation = false;
    }

    fn begin_quit(&mut self) {
        self.quitting = true;
        self.pending_hibernation = false;
    }
}

pub struct TrayManager {
    lifecycle: Mutex<TrayLifecycle>,
    _tray_icon: Option<TrayIcon<Wry>>,
}

impl TrayManager {
    pub fn initialize(app: &AppHandle) -> Self {
        let tray_icon = match create_tray_icon(app) {
            Ok(icon) => Some(icon),
            Err(error) => {
                eprintln!("Unable to initialize the Fable Launcher system tray: {error}");
                None
            }
        };
        Self {
            lifecycle: Mutex::new(TrayLifecycle::new(tray_icon.is_some())),
            _tray_icon: tray_icon,
        }
    }

    pub(crate) fn handle_close_request(&self, window: &tauri::Window<Wry>) -> bool {
        let Ok(mut lifecycle) = self.lifecycle.lock() else {
            eprintln!("Unable to access tray settings while handling the window close request.");
            return false;
        };
        if !lifecycle.should_hide_on_close() {
            return false;
        }
        let should_hibernate = lifecycle.should_hibernate();
        match window.hide() {
            Ok(()) => {
                lifecycle.mark_hidden_by_close();
                drop(lifecycle);
                if let Some(gameplay) = window
                    .app_handle()
                    .try_state::<crate::gameplay::lifecycle::LifecycleManager>()
                {
                    gameplay.hide(crate::gameplay::lifecycle::HideReason::CloseButton);
                    publish_visibility(window.app_handle());
                    if should_hibernate {
                        self.retry_pending_hibernation(window.app_handle());
                    }
                }
                true
            }
            Err(error) => {
                eprintln!("Unable to hide Fable Launcher to the system tray: {error}");
                false
            }
        }
    }

    fn hide_manually(&self, app: &AppHandle) {
        let Some(window) = app.get_webview_window("main") else {
            eprintln!("Unable to find the main window to hide to the system tray.");
            return;
        };
        let Ok(mut lifecycle) = self.lifecycle.lock() else {
            eprintln!("Unable to access tray state while hiding the main window.");
            return;
        };
        let should_hibernate = lifecycle.should_hibernate();
        match window.hide() {
            Ok(()) => {
                lifecycle.mark_manually_hidden();
                drop(lifecycle);
                if let Some(gameplay) =
                    app.try_state::<crate::gameplay::lifecycle::LifecycleManager>()
                {
                    gameplay.hide(crate::gameplay::lifecycle::HideReason::Manual);
                    publish_visibility(app);
                    if should_hibernate {
                        self.retry_pending_hibernation(app);
                    }
                }
            }
            Err(error) => eprintln!("Unable to hide Fable Launcher: {error}"),
        }
    }

    fn show_from_tray(&self, app: &AppHandle) {
        let Ok(mut lifecycle) = self.lifecycle.lock() else {
            eprintln!("Unable to access tray state while restoring the main window.");
            return;
        };
        if lifecycle.quitting {
            return;
        }
        lifecycle.cancel_pending_hibernation();
        drop(lifecycle);

        match app.try_state::<crate::gameplay::lifecycle::LifecycleManager>() {
            Some(gameplay) => match gameplay.request_open() {
                crate::gameplay::lifecycle::OpenDisposition::ShowExisting => {
                    let Some(window) = app.get_webview_window("main") else {
                        eprintln!("Lifecycle expected a main window, but none is registered.");
                        return;
                    };
                    let Ok(mut lifecycle) = self.lifecycle.lock() else {
                        eprintln!("Unable to access tray state while presenting the main window.");
                        return;
                    };
                    if Self::present_window(&window, &mut lifecycle) {
                        publish_visibility(app);
                    }
                }
                crate::gameplay::lifecycle::OpenDisposition::WaitForDestroy => {}
                crate::gameplay::lifecycle::OpenDisposition::Recreate => {
                    recreate_main_window(app, &gameplay);
                }
                crate::gameplay::lifecycle::OpenDisposition::Ignore => {}
            },
            None => {
                let Some(window) = app.get_webview_window("main") else {
                    eprintln!("Lifecycle manager unavailable; no main window can be recreated.");
                    return;
                };
                let Ok(mut lifecycle) = self.lifecycle.lock() else {
                    eprintln!("Unable to access tray state while presenting the main window.");
                    return;
                };
                let _ = Self::present_window(&window, &mut lifecycle);
            }
        }
    }

    fn present_window(window: &WebviewWindow, lifecycle: &mut TrayLifecycle) -> bool {
        if let Err(error) = window.unminimize() {
            eprintln!("Unable to restore the Fable Launcher window: {error}");
            return false;
        }
        if let Err(error) = window.show() {
            eprintln!("Unable to show the Fable Launcher window: {error}");
            return false;
        }
        lifecycle.mark_window_visible();
        if let Err(error) = window.set_focus() {
            eprintln!("Unable to focus the Fable Launcher window: {error}");
        }
        true
    }

    fn minecraft_started(&self, app: &AppHandle, session_id: String, instance_id: String) {
        let Ok(mut lifecycle) = self.lifecycle.lock() else {
            eprintln!("Unable to access tray state after Minecraft started.");
            return;
        };
        let window = app.get_webview_window("main");
        let window_visible = window
            .as_ref()
            .and_then(|window| match window.is_visible() {
                Ok(visible) => Some(visible),
                Err(error) => {
                    eprintln!("Unable to check Fable Launcher window visibility: {error}");
                    None
                }
            })
            .unwrap_or(false);
        let should_hide = lifecycle.should_auto_hide_for_game(&instance_id, window_visible);
        let hidden_by_game = if should_hide {
            match window.as_ref().map(|window| window.hide()) {
                Some(Ok(())) => {
                    if let Some(gameplay) =
                        app.try_state::<crate::gameplay::lifecycle::LifecycleManager>()
                    {
                        gameplay.hide(crate::gameplay::lifecycle::HideReason::Minecraft);
                        publish_visibility(app);
                    }
                    true
                }
                Some(Err(error)) => {
                    eprintln!("Unable to minimize Fable Launcher after Minecraft started: {error}");
                    false
                }
                None => {
                    eprintln!("Unable to find the main window after Minecraft started.");
                    false
                }
            }
        } else {
            false
        };
        let should_hibernate = lifecycle.should_hibernate();
        lifecycle.game_started(session_id, instance_id, hidden_by_game);
        if !hidden_by_game && should_hibernate && lifecycle.hidden_reason != HiddenReason::Visible {
            lifecycle.request_hibernation();
        }
        drop(lifecycle);
        self.retry_pending_hibernation(app);
    }

    fn launch_preparation_started(&self, preparation_id: String) {
        match self.lifecycle.lock() {
            Ok(mut lifecycle) => lifecycle.begin_launch_preparation(preparation_id),
            Err(_) => eprintln!("Unable to track Minecraft launch preparation."),
        }
    }

    fn launch_preparation_finished(&self, app: &AppHandle, preparation_id: &str) {
        match self.lifecycle.lock() {
            Ok(mut lifecycle) => lifecycle.finish_launch_preparation(preparation_id),
            Err(_) => {
                eprintln!("Unable to release Minecraft launch preparation.");
                return;
            }
        }
        self.retry_pending_hibernation(app);
    }

    fn hibernation_deferred(&self) {
        if let Ok(mut lifecycle) = self.lifecycle.lock() {
            lifecycle.defer_hibernation();
        } else {
            eprintln!("Unable to retain pending Tray Hibernation intent.");
        }
    }

    fn hibernation_committed(&self) {
        if let Ok(mut lifecycle) = self.lifecycle.lock() {
            lifecycle.cancel_pending_hibernation();
        } else {
            eprintln!("Unable to clear committed Tray Hibernation intent.");
        }
    }

    fn retry_pending_hibernation(&self, app: &AppHandle) {
        let Some(window) = app.get_webview_window("main") else {
            return;
        };
        match window.is_visible() {
            Ok(false) => {}
            Ok(true) => return,
            Err(error) => {
                eprintln!("Unable to check main window visibility before hibernation: {error}");
                return;
            }
        }
        let should_prepare = match self.lifecycle.lock() {
            Ok(mut lifecycle) => lifecycle.take_pending_hibernation(),
            Err(_) => {
                eprintln!("Unable to inspect pending Tray Hibernation state.");
                return;
            }
        };
        if !should_prepare {
            return;
        }
        let Some(gameplay) = app.try_state::<crate::gameplay::lifecycle::LifecycleManager>() else {
            self.hibernation_deferred();
            eprintln!("[v5] Hibernation deferred reason=lifecycle-unavailable");
            return;
        };
        if !begin_hibernation_prepare(app, &gameplay) {
            self.hibernation_deferred();
        }
    }

    fn minecraft_exited(&self, app: &AppHandle, session_id: &str, instance_id: &str) {
        let Ok(mut lifecycle) = self.lifecycle.lock() else {
            eprintln!("Unable to access tray state after Minecraft exited.");
            return;
        };
        if !lifecycle.game_exited(session_id, instance_id) {
            return;
        }
        drop(lifecycle);
        if app
            .get_webview_window("main")
            .and_then(|window| window.is_visible().ok())
            .unwrap_or(false)
        {
            return;
        }
        self.show_from_tray(app);
    }

    pub(crate) fn main_window_restored(&self) {
        if let Ok(mut lifecycle) = self.lifecycle.lock() {
            lifecycle.mark_window_visible();
        } else {
            eprintln!("Unable to update tray state after the main window was restored.");
        }
    }

    pub(crate) fn console_closed(&self, app: &AppHandle) {
        self.retry_pending_hibernation(app);
    }

    fn configure(&self, app: &AppHandle, preferences: &LauncherPreferences) -> Result<(), String> {
        let mut lifecycle = self
            .lifecycle
            .lock()
            .map_err(|_| "Unable to update system tray preferences.".to_string())?;
        let gameplay = app
            .try_state::<crate::gameplay::lifecycle::LifecycleManager>()
            .ok_or_else(|| "The native lifecycle coordinator is unavailable.".to_string())?;
        let mode = if preferences.tray_hibernation_enabled {
            crate::gameplay::lifecycle::TeardownMode::Qualified
        } else {
            crate::gameplay::lifecycle::TeardownMode::Off
        };
        gameplay.configure_teardown_mode(mode)?;
        lifecycle.configure(preferences);
        eprintln!(
            "[v5] Tray Hibernation preference changed enabled={}",
            preferences.tray_hibernation_enabled
        );
        Ok(())
    }

    fn quit(&self, app: &AppHandle) {
        if let Ok(mut lifecycle) = self.lifecycle.lock() {
            lifecycle.begin_quit();
        } else {
            eprintln!("Unable to update tray state before quitting.");
        }
        if let Some(gameplay) = app.try_state::<crate::gameplay::lifecycle::LifecycleManager>() {
            gameplay.quit();
            publish_visibility(app);
        }
        app.exit(0);
    }
}

pub(crate) struct LaunchPreparationGuard {
    app: AppHandle,
    preparation_id: String,
}

impl Drop for LaunchPreparationGuard {
    fn drop(&mut self) {
        if let Some(manager) = self.app.try_state::<TrayManager>() {
            manager.launch_preparation_finished(&self.app, &self.preparation_id);
        }
    }
}

pub(crate) fn track_launch_preparation(app: &AppHandle) -> LaunchPreparationGuard {
    let preparation_id = uuid::Uuid::new_v4().to_string();
    if let Some(manager) = app.try_state::<TrayManager>() {
        manager.launch_preparation_started(preparation_id.clone());
    }
    LaunchPreparationGuard {
        app: app.clone(),
        preparation_id,
    }
}

pub(crate) fn hibernation_deferred_from_app(app: &AppHandle) {
    if let Some(manager) = app.try_state::<TrayManager>() {
        manager.hibernation_deferred();
    }
}

pub(crate) fn hibernation_committed_from_app(app: &AppHandle) {
    if let Some(manager) = app.try_state::<TrayManager>() {
        manager.hibernation_committed();
    }
}

pub(crate) fn hibernation_eligibility_changed_from_app(app: &AppHandle) {
    if let Some(manager) = app.try_state::<TrayManager>() {
        manager.retry_pending_hibernation(app);
    }
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct HibernationTransition {
    generation: u64,
    ticket: u64,
}

fn begin_hibernation_prepare(
    app: &AppHandle,
    lifecycle: &crate::gameplay::lifecycle::LifecycleManager,
) -> bool {
    let (generation, ticket) = match lifecycle.begin_prepare() {
        Ok(transition) => transition,
        Err(error) => {
            eprintln!("[v5] Hibernation preparation was not started: {error}");
            return false;
        }
    };
    if let Err(error) = crate::gameplay::publish_lifecycle_event(app, "hibernation-prepare") {
        eprintln!("[v5] Unable to publish hibernation preparation: {error}");
    }
    if let Err(error) = app.emit(
        "hibernation-prepare",
        HibernationTransition { generation, ticket },
    ) {
        lifecycle.cancel_prepare(generation, ticket);
        eprintln!("[v5] Unable to notify the UI to prepare a snapshot: {error}");
        return false;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(1_800)).await;
        if let Some(lifecycle) = app.try_state::<crate::gameplay::lifecycle::LifecycleManager>() {
            if lifecycle.cancel_prepare(generation, ticket) {
                eprintln!(
                    "[v5] UI snapshot deadline elapsed; retaining hidden WebView: generation={generation} ticket={ticket}"
                );
            }
        }
    });
    true
}

fn recreate_main_window(app: &AppHandle, lifecycle: &crate::gameplay::lifecycle::LifecycleManager) {
    if app.get_webview_window("main").is_some() {
        return;
    }
    let transition = match lifecycle.begin_recreation() {
        Ok(Some(transition)) => transition,
        Ok(None) => return,
        Err(error) => {
            eprintln!("[v5] Unable to begin main-window recreation: {error}");
            return;
        }
    };
    if let Err(error) = crate::gameplay::publish_lifecycle_event(app, "window-recreation") {
        eprintln!("[v5] Unable to publish main-window recreation: {error}");
    }
    let Some(config) = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == "main")
    else {
        lifecycle.fail_restoration(transition.0, transition.1).ok();
        eprintln!("[v5] Main-window configuration is missing.");
        return;
    };
    match WebviewWindowBuilder::from_config(app, config)
        .map_err(|error| error.to_string())
        .and_then(|builder| {
            builder
                .visible(false)
                .build()
                .map_err(|error| error.to_string())
        }) {
        Ok(_) => eprintln!(
            "[v5] Main WebView recreation started: generation={} ticket={}",
            transition.0, transition.1
        ),
        Err(error) => {
            if let Err(state_error) = lifecycle.fail_restoration(transition.0, transition.1) {
                eprintln!("[v5] Unable to reset failed window recreation: {state_error}");
            }
            if let Err(state_error) =
                crate::gameplay::publish_lifecycle_event(app, "window-recreation-failed")
            {
                eprintln!("[v5] Unable to publish failed window recreation: {state_error}");
            }
            eprintln!("[v5] Unable to recreate the main window: {error}");
        }
    }
}

fn create_tray_icon(app: &AppHandle) -> Result<TrayIcon<Wry>, String> {
    let open = MenuItem::with_id(app, OPEN_MENU_ID, "Open Fable Launcher", true, None::<&str>)
        .map_err(|error| error.to_string())?;
    let hide = MenuItem::with_id(app, HIDE_MENU_ID, "Hide Fable Launcher", true, None::<&str>)
        .map_err(|error| error.to_string())?;
    let separator = PredefinedMenuItem::separator(app).map_err(|error| error.to_string())?;
    let quit_item = MenuItem::with_id(app, QUIT_MENU_ID, "Quit Fable Launcher", true, None::<&str>)
        .map_err(|error| error.to_string())?;
    let menu = Menu::with_items(app, &[&open, &hide, &separator, &quit_item])
        .map_err(|error| error.to_string())?;
    let icon = app
        .default_window_icon()
        .cloned()
        .ok_or_else(|| "The application has no configured window icon.".to_string())?;

    TrayIconBuilder::with_id("fable-launcher-tray")
        .icon(icon)
        .tooltip("Fable Launcher")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            OPEN_MENU_ID => show_from_tray(app),
            HIDE_MENU_ID => hide_manually(app),
            QUIT_MENU_ID => quit(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| match event {
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            }
            | TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } => show_from_tray(tray.app_handle()),
            _ => {}
        })
        .build(app)
        .map_err(|error| error.to_string())
}

fn show_from_tray(app: &AppHandle) {
    if let Some(manager) = app.try_state::<TrayManager>() {
        manager.show_from_tray(app);
    }
}

fn hide_manually(app: &AppHandle) {
    if let Some(manager) = app.try_state::<TrayManager>() {
        manager.hide_manually(app);
    }
}

fn quit(app: &AppHandle) {
    if let Some(manager) = app.try_state::<TrayManager>() {
        manager.quit(app);
    } else {
        app.exit(0);
    }
}

fn publish_visibility(app: &AppHandle) {
    let state = match crate::gameplay::publish_lifecycle_event(app, "main-visibility") {
        Ok(state) => state,
        Err(error) => {
            eprintln!("Unable to update native lifecycle projection: {error}");
            let Some(gameplay) = app.try_state::<crate::gameplay::lifecycle::LifecycleManager>()
            else {
                return;
            };
            gameplay.snapshot()
        }
    };
    if let Err(error) = app.emit("main-visibility", state) {
        eprintln!("Unable to publish main visibility state: {error}");
    }
}

pub fn configure_from_app(
    app: &AppHandle,
    preferences: &LauncherPreferences,
) -> Result<(), String> {
    let manager = app
        .try_state::<TrayManager>()
        .ok_or_else(|| "The system tray manager is unavailable.".to_string())?;
    manager.configure(app, preferences)
}

pub fn restore_from_app(app: &AppHandle) {
    if let Some(manager) = app.try_state::<TrayManager>() {
        manager.show_from_tray(app);
        return;
    }
    if let Some(window) = app.get_webview_window("main") {
        if let Err(error) = window.unminimize() {
            eprintln!("Unable to restore the Fable Launcher window: {error}");
            return;
        }
        if let Err(error) = window.show() {
            eprintln!("Unable to show the Fable Launcher window: {error}");
            return;
        }
        if let Err(error) = window.set_focus() {
            eprintln!("Unable to focus the Fable Launcher window: {error}");
        }
    }
}

pub fn minecraft_started_from_app(app: &AppHandle, session_id: String, instance_id: String) {
    if let Some(manager) = app.try_state::<TrayManager>() {
        manager.minecraft_started(app, session_id, instance_id);
    }
}

pub fn minecraft_exited_from_app(app: &AppHandle, session_id: &str, instance_id: &str) {
    if let Some(manager) = app.try_state::<TrayManager>() {
        manager.minecraft_exited(app, session_id, instance_id);
    }
}

pub(crate) fn main_window_restored_from_app(app: &AppHandle) {
    if let Some(manager) = app.try_state::<TrayManager>() {
        manager.main_window_restored();
    }
}

#[cfg(test)]
mod tests {
    use super::{HiddenReason, TrayLifecycle};
    use crate::settings::LauncherPreferences;

    fn lifecycle() -> TrayLifecycle {
        TrayLifecycle::new(true)
    }

    #[test]
    fn close_request_hides_by_default_and_explicit_quit_bypasses_it() {
        let state = lifecycle();
        assert!(state.should_hide_on_close());
        let mut quitting = lifecycle();
        quitting.begin_quit();
        assert!(!quitting.should_hide_on_close());
    }

    #[test]
    fn close_request_can_be_disabled_and_tray_failure_keeps_normal_close() {
        let mut state = lifecycle();
        let mut preferences = LauncherPreferences::default();
        preferences.minimize_to_tray_on_close = false;
        state.configure(&preferences);
        assert!(!state.should_hide_on_close());
        assert!(!TrayLifecycle::new(false).should_hide_on_close());
    }

    #[test]
    fn hibernation_preference_changes_close_strategy_without_changing_tray_behavior() {
        let mut state = lifecycle();
        assert!(!state.should_hibernate());
        let preferences = LauncherPreferences::default();
        state.configure(&preferences);
        assert!(state.should_hide_on_close());
        assert!(state.should_hibernate());

        let mut disabled = preferences;
        disabled.tray_hibernation_enabled = false;
        state.configure(&disabled);
        assert!(state.should_hide_on_close());
        assert!(!state.should_hibernate());
    }

    #[test]
    fn game_start_hides_only_after_a_successful_visible_launch() {
        let mut state = lifecycle();
        assert!(state.should_auto_hide_for_game("instance-a", true));
        state.game_started("session-a".to_string(), "instance-a".to_string(), true);
        assert_eq!(state.hidden_reason, HiddenReason::Minecraft);
        assert!(!state.should_auto_hide_for_game("instance-b", false));
        assert!(!state.should_auto_hide_for_game("instance-a", true));
    }

    #[test]
    fn native_game_session_does_not_block_hibernation_after_launch_preparation() {
        let mut state = lifecycle();
        state.configure(&LauncherPreferences::default());
        state.begin_launch_preparation("launch-1".to_string());
        state.game_started("session-a".to_string(), "instance-a".to_string(), true);

        assert!(!state.can_begin_hibernation());

        state.finish_launch_preparation("launch-1");

        assert!(state.active_games.contains_key("session-a"));
        assert!(state.can_begin_hibernation());
    }

    #[test]
    fn gameplay_minimize_and_hibernation_preferences_remain_independent() {
        for (minimize_on_launch, hibernation_enabled, expected_hidden, expected_hibernated) in [
            (true, true, true, true),
            (true, false, true, false),
            (false, true, false, false),
            (false, false, false, false),
        ] {
            let mut preferences = LauncherPreferences::default();
            preferences.minimize_to_tray_on_minecraft_launch = minimize_on_launch;
            preferences.tray_hibernation_enabled = hibernation_enabled;
            let mut state = lifecycle();
            state.configure(&preferences);
            state.begin_launch_preparation("launch-1".to_string());

            let hidden = state.should_auto_hide_for_game("instance-a", true);
            state.game_started("session-a".to_string(), "instance-a".to_string(), hidden);
            assert_eq!(hidden, expected_hidden);
            assert!(!state.can_begin_hibernation());

            state.finish_launch_preparation("launch-1");
            assert_eq!(state.can_begin_hibernation(), expected_hibernated);
            assert_eq!(
                state.hidden_reason == HiddenReason::Minecraft,
                expected_hidden
            );
        }
    }

    #[test]
    fn failed_auto_hide_does_not_claim_the_window_was_hidden_by_a_game() {
        let mut state = lifecycle();
        assert!(state.should_auto_hide_for_game("instance-a", true));
        state.game_started("session-a".to_string(), "instance-a".to_string(), false);
        assert_eq!(state.hidden_reason, HiddenReason::Visible);
        assert!(!state.game_exited("session-a", "instance-a"));
    }

    #[test]
    fn game_exit_restores_once_after_all_tracked_games_finish() {
        let mut state = lifecycle();
        state.game_started("session-a".to_string(), "one".to_string(), true);
        state.game_started("session-b".to_string(), "two".to_string(), false);
        assert!(!state.game_exited("session-a", "one"));
        assert!(state.game_exited("session-b", "two"));
        assert!(!state.game_exited("session-b", "two"));
    }

    #[test]
    fn game_exit_restoration_survives_repeated_manual_window_cycles() {
        let mut state = lifecycle();
        state.game_started("session-a".to_string(), "instance-a".to_string(), true);

        for _ in 0..10 {
            state.mark_window_visible();
            state.mark_hidden_by_close();
        }

        assert!(state.game_exited("session-a", "instance-a"));
    }

    #[test]
    fn restored_game_exit_allows_automatic_minimization_on_the_next_launch() {
        let mut state = lifecycle();
        state.game_started("session-a".to_string(), "instance-a".to_string(), true);

        assert!(state.game_exited("session-a", "instance-a"));
        assert!(state.should_auto_hide_for_game("instance-a", true));
        state.game_started("session-b".to_string(), "instance-a".to_string(), true);
        assert!(state.active_games.contains_key("session-b"));
        assert!(state.game_exited("session-b", "instance-a"));
    }

    #[test]
    fn duplicate_or_mismatched_terminal_events_do_not_consume_another_session_policy() {
        let mut state = lifecycle();
        state.game_started("session-a".to_string(), "instance-a".to_string(), true);
        state.game_started("session-a".to_string(), "instance-a".to_string(), false);

        assert!(!state.game_exited("session-a", "instance-b"));
        assert!(state.game_exited("session-a", "instance-a"));
        assert!(!state.game_exited("session-a", "instance-a"));
    }

    #[test]
    fn manual_hiding_and_close_button_hiding_do_not_trigger_game_restoration() {
        let mut manual = lifecycle();
        manual.mark_manually_hidden();
        manual.game_started("session-a".to_string(), "instance-a".to_string(), false);
        assert!(!manual.game_exited("session-a", "instance-a"));

        let mut closed = lifecycle();
        closed.mark_hidden_by_close();
        closed.game_started("session-a".to_string(), "instance-a".to_string(), false);
        assert!(!closed.game_exited("session-a", "instance-a"));
    }

    #[test]
    fn restore_setting_is_independent_of_minimize_on_launch() {
        let mut state = lifecycle();
        let mut preferences = LauncherPreferences::default();
        preferences.minimize_to_tray_on_minecraft_launch = false;
        state.configure(&preferences);
        assert!(!state.should_auto_hide_for_game("instance-a", true));
        state.game_started("session-a".to_string(), "instance-a".to_string(), false);
        assert!(!state.game_exited("session-a", "instance-a"));

        let mut state = lifecycle();
        let mut preferences = LauncherPreferences::default();
        preferences.restore_launcher_when_minecraft_closes = false;
        state.configure(&preferences);
        state.game_started("session-a".to_string(), "instance-a".to_string(), true);
        assert!(!state.game_exited("session-a", "instance-a"));
        assert_eq!(state.hidden_reason, HiddenReason::Manual);
    }
}
