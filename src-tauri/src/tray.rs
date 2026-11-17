// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use crate::settings::LauncherPreferences;
use std::collections::HashSet;
use std::sync::Mutex;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, WebviewWindow, Wry};

const OPEN_MENU_ID: &str = "fable-tray-open";
const HIDE_MENU_ID: &str = "fable-tray-hide";
const QUIT_MENU_ID: &str = "fable-tray-quit";

#[derive(Debug, Clone, Copy)]
struct TrayPreferences {
    minimize_to_tray_on_close: bool,
    minimize_to_tray_on_minecraft_launch: bool,
    restore_launcher_when_minecraft_closes: bool,
}

impl Default for TrayPreferences {
    fn default() -> Self {
        Self {
            minimize_to_tray_on_close: true,
            minimize_to_tray_on_minecraft_launch: true,
            restore_launcher_when_minecraft_closes: true,
        }
    }
}

impl From<&LauncherPreferences> for TrayPreferences {
    fn from(preferences: &LauncherPreferences) -> Self {
        Self {
            minimize_to_tray_on_close: preferences.minimize_to_tray_on_close,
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
    active_games: HashSet<String>,
    hidden_reason: HiddenReason,
    tray_available: bool,
    quitting: bool,
}

impl TrayLifecycle {
    fn new(tray_available: bool) -> Self {
        Self {
            preferences: TrayPreferences::default(),
            active_games: HashSet::new(),
            hidden_reason: HiddenReason::Visible,
            tray_available,
            quitting: false,
        }
    }

    fn configure(&mut self, preferences: &LauncherPreferences) {
        self.preferences = TrayPreferences::from(preferences);
    }

    fn should_hide_on_close(&self) -> bool {
        self.tray_available && !self.quitting && self.preferences.minimize_to_tray_on_close
    }

    fn mark_hidden_by_close(&mut self) {
        self.hidden_reason = HiddenReason::CloseButton;
    }

    fn mark_manually_hidden(&mut self) {
        self.hidden_reason = HiddenReason::Manual;
    }

    fn should_auto_hide_for_game(&self, instance_id: &str, window_visible: bool) -> bool {
        self.tray_available
            && !self.quitting
            && window_visible
            && self.hidden_reason == HiddenReason::Visible
            && self.preferences.minimize_to_tray_on_minecraft_launch
            && !self.active_games.contains(instance_id)
    }

    fn game_started(&mut self, instance_id: String, hidden_by_game: bool) {
        if self.active_games.insert(instance_id) && hidden_by_game {
            self.hidden_reason = HiddenReason::Minecraft;
        }
    }

    fn game_exited(&mut self, instance_id: &str) -> bool {
        if !self.active_games.remove(instance_id) || !self.active_games.is_empty() {
            return false;
        }
        if self.hidden_reason != HiddenReason::Minecraft {
            return false;
        }
        if self.tray_available && self.preferences.restore_launcher_when_minecraft_closes {
            true
        } else {
            self.hidden_reason = HiddenReason::Manual;
            false
        }
    }

    fn mark_window_visible(&mut self) {
        self.hidden_reason = HiddenReason::Visible;
    }

    fn begin_quit(&mut self) {
        self.quitting = true;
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
        match window.hide() {
            Ok(()) => {
                lifecycle.mark_hidden_by_close();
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
        match window.hide() {
            Ok(()) => lifecycle.mark_manually_hidden(),
            Err(error) => eprintln!("Unable to hide Fable Launcher: {error}"),
        }
    }

    fn show_from_tray(&self, app: &AppHandle) {
        let Some(window) = app.get_webview_window("main") else {
            eprintln!("Unable to find the main window to restore from the system tray.");
            return;
        };
        let Ok(mut lifecycle) = self.lifecycle.lock() else {
            eprintln!("Unable to access tray state while restoring the main window.");
            return;
        };
        Self::present_window(&window, &mut lifecycle);
    }

    fn present_window(window: &WebviewWindow, lifecycle: &mut TrayLifecycle) {
        if let Err(error) = window.unminimize() {
            eprintln!("Unable to restore the Fable Launcher window: {error}");
            return;
        }
        if let Err(error) = window.show() {
            eprintln!("Unable to show the Fable Launcher window: {error}");
            return;
        }
        lifecycle.mark_window_visible();
        if let Err(error) = window.set_focus() {
            eprintln!("Unable to focus the Fable Launcher window: {error}");
        }
    }

    fn minecraft_started(&self, app: &AppHandle, instance_id: String) {
        let Some(window) = app.get_webview_window("main") else {
            eprintln!("Unable to find the main window after Minecraft started.");
            return;
        };
        let Ok(mut lifecycle) = self.lifecycle.lock() else {
            eprintln!("Unable to access tray state after Minecraft started.");
            return;
        };
        let should_hide = lifecycle.should_auto_hide_for_game(
            &instance_id,
            window.is_visible().unwrap_or_else(|error| {
                eprintln!("Unable to check Fable Launcher window visibility: {error}");
                false
            }),
        );
        let hidden_by_game = if should_hide {
            match window.hide() {
                Ok(()) => true,
                Err(error) => {
                    eprintln!("Unable to minimize Fable Launcher after Minecraft started: {error}");
                    false
                }
            }
        } else {
            false
        };
        lifecycle.game_started(instance_id, hidden_by_game);
    }

    fn minecraft_exited(&self, app: &AppHandle, instance_id: &str) {
        let Ok(mut lifecycle) = self.lifecycle.lock() else {
            eprintln!("Unable to access tray state after Minecraft exited.");
            return;
        };
        if !lifecycle.game_exited(instance_id) {
            return;
        }
        let Some(window) = app.get_webview_window("main") else {
            eprintln!("Unable to find the main window after Minecraft exited.");
            return;
        };
        Self::present_window(&window, &mut lifecycle);
    }

    fn configure(&self, preferences: &LauncherPreferences) {
        match self.lifecycle.lock() {
            Ok(mut lifecycle) => lifecycle.configure(preferences),
            Err(_) => eprintln!("Unable to update system tray preferences."),
        }
    }

    fn quit(&self, app: &AppHandle) {
        if let Ok(mut lifecycle) = self.lifecycle.lock() {
            lifecycle.begin_quit();
        } else {
            eprintln!("Unable to update tray state before quitting.");
        }
        app.exit(0);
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

pub fn configure_from_app(app: &AppHandle, preferences: &LauncherPreferences) {
    if let Some(manager) = app.try_state::<TrayManager>() {
        manager.configure(preferences);
    }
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

pub fn minecraft_started_from_app(app: &AppHandle, instance_id: String) {
    if let Some(manager) = app.try_state::<TrayManager>() {
        manager.minecraft_started(app, instance_id);
    }
}

pub fn minecraft_exited_from_app(app: &AppHandle, instance_id: &str) {
    if let Some(manager) = app.try_state::<TrayManager>() {
        manager.minecraft_exited(app, instance_id);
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
    fn game_start_hides_only_after_a_successful_visible_launch() {
        let mut state = lifecycle();
        assert!(state.should_auto_hide_for_game("instance-a", true));
        state.game_started("instance-a".to_string(), true);
        assert_eq!(state.hidden_reason, HiddenReason::Minecraft);
        assert!(!state.should_auto_hide_for_game("instance-b", false));
        assert!(!state.should_auto_hide_for_game("instance-a", true));
    }

    #[test]
    fn failed_auto_hide_does_not_claim_the_window_was_hidden_by_a_game() {
        let mut state = lifecycle();
        assert!(state.should_auto_hide_for_game("instance-a", true));
        state.game_started("instance-a".to_string(), false);
        assert_eq!(state.hidden_reason, HiddenReason::Visible);
        assert!(!state.game_exited("instance-a"));
    }

    #[test]
    fn game_exit_restores_once_after_all_tracked_games_finish() {
        let mut state = lifecycle();
        state.game_started("one".to_string(), true);
        state.game_started("two".to_string(), false);
        assert!(!state.game_exited("one"));
        assert!(state.game_exited("two"));
        assert!(!state.game_exited("two"));
    }

    #[test]
    fn manual_hiding_and_close_button_hiding_do_not_trigger_game_restoration() {
        let mut manual = lifecycle();
        manual.mark_manually_hidden();
        manual.game_started("instance-a".to_string(), false);
        assert!(!manual.game_exited("instance-a"));

        let mut closed = lifecycle();
        closed.mark_hidden_by_close();
        closed.game_started("instance-a".to_string(), false);
        assert!(!closed.game_exited("instance-a"));
    }

    #[test]
    fn restore_setting_is_independent_of_minimize_on_launch() {
        let mut state = lifecycle();
        let mut preferences = LauncherPreferences::default();
        preferences.minimize_to_tray_on_minecraft_launch = false;
        state.configure(&preferences);
        assert!(!state.should_auto_hide_for_game("instance-a", true));
        state.game_started("instance-a".to_string(), false);
        assert!(!state.game_exited("instance-a"));

        let mut state = lifecycle();
        let mut preferences = LauncherPreferences::default();
        preferences.restore_launcher_when_minecraft_closes = false;
        state.configure(&preferences);
        state.game_started("instance-a".to_string(), true);
        assert!(!state.game_exited("instance-a"));
        assert_eq!(state.hidden_reason, HiddenReason::Manual);
    }
}
