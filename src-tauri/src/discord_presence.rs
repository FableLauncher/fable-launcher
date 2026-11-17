// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use discord_rich_presence::{
    activity::{Activity, Assets, Timestamps},
    DiscordIpc, DiscordIpcClient,
};
use serde::Serialize;
use std::collections::HashMap;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};

pub const DISCORD_APPLICATION_ID: &str = "1560613234812264458";
pub const DISCORD_PRESENCE_STATUS_EVENT: &str = "discord-presence-status";
const RETRY_INITIAL_DELAY: Duration = Duration::from_secs(5);
const RETRY_MAX_DELAY: Duration = Duration::from_secs(60);
const CONNECTION_REFRESH_INTERVAL: Duration = Duration::from_secs(30);
const FABLE_ASSET_KEY: &str = "fable_flame";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PresenceStatus {
    Disabled,
    NotConfigured,
    Connecting,
    Connected,
    Unavailable,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct PresenceActivity {
    details: String,
    state: Option<String>,
    start_timestamp_ms: i64,
}

enum PresenceCommand {
    SetEnabled(bool),
    SetPreparing(String),
    SetPlaying {
        instance_id: String,
        minecraft_version: String,
        loader: String,
        loader_version: Option<String>,
    },
    LaunchFailed(String),
    GameFinished(String),
    Shutdown(Sender<()>),
}

#[derive(Debug, Clone)]
struct ActiveMinecraft {
    minecraft_version: String,
    loader: String,
    loader_version: Option<String>,
    started_at_ms: i64,
    sequence: u64,
}

pub struct PresenceManager {
    sender: Sender<PresenceCommand>,
    status: Arc<Mutex<PresenceStatus>>,
}

impl PresenceManager {
    pub fn new(app: AppHandle) -> Self {
        let (sender, receiver) = mpsc::channel();
        let status = Arc::new(Mutex::new(PresenceStatus::Disabled));
        let worker_status = status.clone();
        let worker = thread::Builder::new()
            .name("fable-discord-presence".to_string())
            .spawn(move || {
                run_worker(app, receiver, worker_status, Box::new(DiscordConnector));
            });
        if let Err(error) = worker {
            eprintln!("Unable to start Discord Rich Presence worker: {error}");
            if let Ok(mut current_status) = status.lock() {
                *current_status = PresenceStatus::Unavailable;
            }
        }
        Self { sender, status }
    }

    pub fn set_enabled(&self, enabled: bool) {
        self.send(PresenceCommand::SetEnabled(enabled));
    }

    pub fn set_preparing(&self, instance_id: String) {
        self.send(PresenceCommand::SetPreparing(instance_id));
    }

    pub fn set_playing(
        &self,
        instance_id: String,
        minecraft_version: String,
        loader: String,
        loader_version: Option<String>,
    ) {
        self.send(PresenceCommand::SetPlaying {
            instance_id,
            minecraft_version,
            loader,
            loader_version,
        });
    }

    pub fn game_finished(&self, instance_id: String) {
        self.send(PresenceCommand::GameFinished(instance_id));
    }

    pub fn launch_failed(&self, instance_id: String) {
        self.send(PresenceCommand::LaunchFailed(instance_id));
    }

    pub fn status(&self) -> PresenceStatus {
        self.status
            .lock()
            .map(|status| *status)
            .unwrap_or(PresenceStatus::Unavailable)
    }

    pub fn shutdown(&self) {
        let (sender, receiver) = mpsc::channel();
        if self.sender.send(PresenceCommand::Shutdown(sender)).is_ok()
            && receiver.recv_timeout(Duration::from_secs(2)).is_err()
        {
            eprintln!("Discord Rich Presence cleanup did not finish before the shutdown timeout.");
        }
    }

    fn send(&self, command: PresenceCommand) {
        if self.sender.send(command).is_err() {
            eprintln!("Discord Rich Presence worker is unavailable.");
        }
    }
}

trait PresenceConnection: Send {
    fn set_activity(&mut self, activity: &PresenceActivity) -> Result<(), ()>;
    fn clear_activity(&mut self);
    fn disconnect(&mut self);
}

trait PresenceConnector: Send {
    fn connect(&mut self, application_id: &str) -> Result<Box<dyn PresenceConnection>, ()>;
}

struct DiscordConnector;

struct DiscordConnection(DiscordIpcClient);

impl PresenceConnector for DiscordConnector {
    fn connect(&mut self, application_id: &str) -> Result<Box<dyn PresenceConnection>, ()> {
        let mut client = DiscordIpcClient::new(application_id);
        client.connect().map_err(|_| ())?;
        Ok(Box::new(DiscordConnection(client)))
    }
}

impl PresenceConnection for DiscordConnection {
    fn set_activity(&mut self, activity: &PresenceActivity) -> Result<(), ()> {
        let mut payload = Activity::new()
            .details(&activity.details)
            .timestamps(Timestamps::new().start(activity.start_timestamp_ms))
            .assets(
                Assets::new()
                    .large_image(FABLE_ASSET_KEY)
                    .large_text("Fable Launcher"),
            );
        if let Some(state) = activity.state.as_deref() {
            payload = payload.state(state);
        }
        self.0.set_activity(payload).map_err(|_| ())
    }

    fn clear_activity(&mut self) {
        let _ = self.0.clear_activity();
    }

    fn disconnect(&mut self) {
        let _ = self.0.close();
    }
}

struct PresenceController {
    enabled: bool,
    connection: Option<Box<dyn PresenceConnection>>,
    connector: Box<dyn PresenceConnector>,
    pending_launches: HashMap<String, u64>,
    running_games: HashMap<String, ActiveMinecraft>,
    activity_sequence: u64,
    launcher_started_at_ms: i64,
    next_refresh: Option<Instant>,
    next_retry: Option<Instant>,
    retry_delay: Duration,
    status: PresenceStatus,
}

impl PresenceController {
    fn new(connector: Box<dyn PresenceConnector>, launcher_started_at_ms: i64) -> Self {
        Self {
            enabled: false,
            connection: None,
            connector,
            pending_launches: HashMap::new(),
            running_games: HashMap::new(),
            activity_sequence: 0,
            launcher_started_at_ms,
            next_refresh: None,
            next_retry: None,
            retry_delay: RETRY_INITIAL_DELAY,
            status: PresenceStatus::Disabled,
        }
    }

    fn handle(&mut self, command: PresenceCommand, now: Instant, now_ms: i64) {
        match command {
            PresenceCommand::SetEnabled(enabled) => {
                if self.enabled == enabled && (enabled || self.status == PresenceStatus::Disabled) {
                    return;
                }
                self.enabled = enabled;
                if enabled {
                    if application_id_is_configured(DISCORD_APPLICATION_ID) {
                        self.next_retry = None;
                        self.connect_and_publish(now, now_ms);
                    } else {
                        self.set_status(PresenceStatus::NotConfigured);
                    }
                } else {
                    self.clear_and_disconnect();
                    self.next_retry = None;
                    self.next_refresh = None;
                    self.retry_delay = RETRY_INITIAL_DELAY;
                    self.set_status(PresenceStatus::Disabled);
                }
            }
            PresenceCommand::SetPreparing(instance_id) => {
                self.activity_sequence += 1;
                self.pending_launches
                    .insert(instance_id, self.activity_sequence);
                self.publish_or_retry(now, now_ms);
            }
            PresenceCommand::SetPlaying {
                instance_id,
                minecraft_version,
                loader,
                loader_version,
            } => {
                self.pending_launches.remove(&instance_id);
                self.activity_sequence += 1;
                self.running_games.insert(
                    instance_id,
                    ActiveMinecraft {
                        minecraft_version,
                        loader,
                        loader_version,
                        started_at_ms: now_ms,
                        sequence: self.activity_sequence,
                    },
                );
                self.publish_or_retry(now, now_ms);
            }
            PresenceCommand::LaunchFailed(instance_id) => {
                self.pending_launches.remove(&instance_id);
                self.publish_or_retry(now, now_ms);
            }
            PresenceCommand::GameFinished(instance_id) => {
                self.pending_launches.remove(&instance_id);
                self.running_games.remove(&instance_id);
                self.publish_or_retry(now, now_ms);
            }
            PresenceCommand::Shutdown(_) => {
                unreachable!("shutdown commands are handled by the worker")
            }
        }
    }

    fn shutdown(&mut self) {
        self.enabled = false;
        self.clear_and_disconnect();
        self.set_status(PresenceStatus::Disabled);
    }

    fn publish_or_retry(&mut self, now: Instant, now_ms: i64) {
        if self.enabled {
            if self.connection.is_some() {
                self.publish(now, now_ms);
            } else {
                self.retry_if_due(now, now_ms);
            }
        }
    }

    fn tick(&mut self, now: Instant, now_ms: i64) {
        if !self.enabled {
            return;
        }
        if self.connection.is_none() {
            self.retry_if_due(now, now_ms);
        } else if self.next_refresh.is_some_and(|deadline| now >= deadline) {
            self.publish(now, now_ms);
        }
    }

    fn retry_if_due(&mut self, now: Instant, now_ms: i64) {
        if self.next_retry.is_none_or(|deadline| now >= deadline) {
            self.next_retry = None;
            self.connect_and_publish(now, now_ms);
        }
    }

    fn connect_and_publish(&mut self, now: Instant, now_ms: i64) {
        self.set_status(PresenceStatus::Connecting);
        match self.connector.connect(DISCORD_APPLICATION_ID) {
            Ok(connection) => {
                self.connection = Some(connection);
                self.retry_delay = RETRY_INITIAL_DELAY;
                self.next_retry = None;
                self.next_refresh = None;
                if self.publish(now, now_ms) {
                    self.set_status(PresenceStatus::Connected);
                }
            }
            Err(()) => self.schedule_retry(now),
        }
    }

    fn publish(&mut self, now: Instant, now_ms: i64) -> bool {
        let activity = self.activity(now_ms);
        let result = self
            .connection
            .as_mut()
            .is_some_and(|connection| connection.set_activity(&activity).is_ok());
        if result {
            self.set_status(PresenceStatus::Connected);
            self.next_refresh = Some(now + CONNECTION_REFRESH_INTERVAL);
        } else {
            self.disconnect();
            self.schedule_retry(now);
        }
        result
    }

    fn activity(&self, _now_ms: i64) -> PresenceActivity {
        let latest_game = self.running_games.values().max_by_key(|game| game.sequence);
        if let Some(game) = latest_game {
            let loader = sanitize_activity_text(&game.loader);
            let loader_version = game
                .loader_version
                .as_deref()
                .map(sanitize_activity_text)
                .filter(|value| !value.is_empty());
            let state = match loader_version {
                Some(version) => format!("{loader} {version}"),
                None => loader,
            };
            return PresenceActivity {
                details: format!(
                    "Playing Minecraft {}",
                    sanitize_activity_text(&game.minecraft_version)
                ),
                state: (!state.is_empty()).then_some(state),
                start_timestamp_ms: game.started_at_ms,
            };
        }
        if !self.pending_launches.is_empty() {
            PresenceActivity {
                details: "Preparing Minecraft".to_string(),
                state: None,
                start_timestamp_ms: self.launcher_started_at_ms,
            }
        } else {
            PresenceActivity {
                details: "Browsing instances".to_string(),
                state: None,
                start_timestamp_ms: self.launcher_started_at_ms,
            }
        }
    }

    fn schedule_retry(&mut self, now: Instant) {
        self.set_status(PresenceStatus::Unavailable);
        self.next_refresh = None;
        self.next_retry = Some(now + self.retry_delay);
        self.retry_delay = self.retry_delay.saturating_mul(2).min(RETRY_MAX_DELAY);
    }

    fn clear_and_disconnect(&mut self) {
        if let Some(connection) = self.connection.as_mut() {
            connection.clear_activity();
        }
        self.disconnect();
    }

    fn disconnect(&mut self) {
        if let Some(mut connection) = self.connection.take() {
            connection.disconnect();
        }
        self.next_refresh = None;
    }

    fn set_status(&mut self, status: PresenceStatus) {
        self.status = status;
    }
}

fn run_worker(
    app: AppHandle,
    receiver: Receiver<PresenceCommand>,
    status: Arc<Mutex<PresenceStatus>>,
    connector: Box<dyn PresenceConnector>,
) {
    let mut controller = PresenceController::new(connector, unix_time_millis());
    loop {
        let now = Instant::now();
        let timeout = if controller.enabled {
            if controller.connection.is_none() {
                controller
                    .next_retry
                    .map(|deadline| deadline.saturating_duration_since(now))
                    .unwrap_or(Duration::ZERO)
            } else {
                controller
                    .next_refresh
                    .map(|deadline| deadline.saturating_duration_since(now))
                    .unwrap_or(CONNECTION_REFRESH_INTERVAL)
            }
        } else {
            Duration::from_secs(60 * 60)
        };
        let (received, disconnected) = match receiver.recv_timeout(timeout) {
            Ok(command) => (Some(command), false),
            Err(RecvTimeoutError::Timeout) => (None, false),
            Err(RecvTimeoutError::Disconnected) => {
                controller.shutdown();
                (None, true)
            }
        };
        let timed_out = received.is_none() && !disconnected;
        let (should_exit, shutdown_ack) = match received {
            Some(PresenceCommand::Shutdown(ack)) => {
                controller.shutdown();
                (true, Some(ack))
            }
            Some(command) => {
                controller.handle(command, Instant::now(), unix_time_millis());
                (false, None)
            }
            None => (false, None),
        };
        if let Ok(mut current_status) = status.lock() {
            if *current_status != controller.status {
                *current_status = controller.status;
                let _ = app.emit(DISCORD_PRESENCE_STATUS_EVENT, controller.status);
            }
        }
        if should_exit || disconnected {
            if let Some(ack) = shutdown_ack {
                let _ = ack.send(());
            }
            break;
        }
        if timed_out {
            controller.tick(Instant::now(), unix_time_millis());
            if let Ok(mut current_status) = status.lock() {
                if *current_status != controller.status {
                    *current_status = controller.status;
                    let _ = app.emit(DISCORD_PRESENCE_STATUS_EVENT, controller.status);
                }
            }
        }
    }
}

pub fn configure_from_app(app: &AppHandle, enabled: bool) {
    if let Some(manager) = app.try_state::<PresenceManager>() {
        manager.set_enabled(enabled);
    }
}

pub fn set_preparing_instance_from_app(app: &AppHandle, instance_id: String) {
    if let Some(manager) = app.try_state::<PresenceManager>() {
        manager.set_preparing(instance_id);
    }
}

pub fn set_playing_from_app(
    app: &AppHandle,
    instance_id: String,
    minecraft_version: String,
    loader: String,
    loader_version: Option<String>,
) {
    if let Some(manager) = app.try_state::<PresenceManager>() {
        manager.set_playing(instance_id, minecraft_version, loader, loader_version);
    }
}

pub fn game_finished_from_app(app: &AppHandle, instance_id: String) {
    if let Some(manager) = app.try_state::<PresenceManager>() {
        manager.game_finished(instance_id);
    }
}

pub fn launch_failed_from_app(app: &AppHandle, instance_id: String) {
    if let Some(manager) = app.try_state::<PresenceManager>() {
        manager.launch_failed(instance_id);
    }
}

pub fn get_status_from_app(app: &AppHandle) -> PresenceStatus {
    app.try_state::<PresenceManager>()
        .map(|manager| manager.status())
        .unwrap_or(PresenceStatus::Unavailable)
}

fn application_id_is_configured(application_id: &str) -> bool {
    let application_id = application_id.trim();
    !application_id.is_empty()
        && application_id.bytes().all(|byte| byte.is_ascii_digit())
        && application_id != "0"
}

fn sanitize_activity_text(value: &str) -> String {
    value
        .chars()
        .filter(|character| !character.is_control())
        .take(48)
        .collect::<String>()
        .trim()
        .to_string()
}

fn unix_time_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(i64::MAX as u128) as i64
}

#[cfg(test)]
mod tests {
    use super::{
        application_id_is_configured, sanitize_activity_text, PresenceActivity, PresenceCommand,
        PresenceConnection, PresenceConnector, PresenceController, PresenceStatus,
        DISCORD_APPLICATION_ID, RETRY_INITIAL_DELAY, RETRY_MAX_DELAY,
    };
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    #[derive(Default)]
    struct MockState {
        connections: usize,
        activities: Vec<PresenceActivity>,
        clears: usize,
        disconnects: usize,
        fail_connect: bool,
        fail_activity: bool,
    }

    struct MockConnector(Arc<Mutex<MockState>>);
    struct MockConnection(Arc<Mutex<MockState>>);

    impl PresenceConnector for MockConnector {
        fn connect(&mut self, application_id: &str) -> Result<Box<dyn PresenceConnection>, ()> {
            assert_eq!(application_id, DISCORD_APPLICATION_ID);
            let mut state = self.0.lock().unwrap();
            state.connections += 1;
            if state.fail_connect {
                return Err(());
            }
            drop(state);
            Ok(Box::new(MockConnection(self.0.clone())))
        }
    }

    impl PresenceConnection for MockConnection {
        fn set_activity(&mut self, activity: &PresenceActivity) -> Result<(), ()> {
            let mut state = self.0.lock().unwrap();
            if state.fail_activity {
                return Err(());
            }
            state.activities.push(activity.clone());
            Ok(())
        }

        fn clear_activity(&mut self) {
            self.0.lock().unwrap().clears += 1;
        }

        fn disconnect(&mut self) {
            self.0.lock().unwrap().disconnects += 1;
        }
    }

    fn controller(state: Arc<Mutex<MockState>>, started_at_ms: i64) -> PresenceController {
        PresenceController::new(Box::new(MockConnector(state)), started_at_ms)
    }

    #[test]
    fn missing_application_ids_are_not_treated_as_configured() {
        assert!(!application_id_is_configured(""));
        assert!(!application_id_is_configured("  "));
        assert!(!application_id_is_configured("YOUR_DISCORD_APPLICATION_ID"));
        assert!(!application_id_is_configured("abc123"));
        assert!(application_id_is_configured(DISCORD_APPLICATION_ID));
    }

    #[test]
    fn launcher_and_minecraft_activity_transitions_keep_distinct_session_timers() {
        let mock = Arc::new(Mutex::new(MockState::default()));
        let now = Instant::now();
        let mut controller = controller(mock.clone(), 10_000);
        controller.handle(PresenceCommand::SetEnabled(true), now, 20_000);
        let launcher = mock.lock().unwrap().activities[0].clone();
        assert_eq!(launcher.details, "Browsing instances");
        assert_eq!(launcher.start_timestamp_ms, 10_000);

        controller.handle(
            PresenceCommand::SetPreparing("first".to_string()),
            now,
            21_000,
        );
        controller.handle(
            PresenceCommand::SetPlaying {
                instance_id: "first".to_string(),
                minecraft_version: "1.21.8".to_string(),
                loader: "Fabric".to_string(),
                loader_version: Some("0.16.14".to_string()),
            },
            now,
            22_000,
        );
        let playing = mock.lock().unwrap().activities.last().unwrap().clone();
        assert_eq!(playing.details, "Playing Minecraft 1.21.8");
        assert_eq!(playing.state.as_deref(), Some("Fabric 0.16.14"));
        assert_eq!(playing.start_timestamp_ms, 22_000);

        controller.handle(
            PresenceCommand::GameFinished("first".to_string()),
            now,
            23_000,
        );
        let restored = mock.lock().unwrap().activities.last().unwrap().clone();
        assert_eq!(restored.details, "Browsing instances");
        assert_eq!(restored.start_timestamp_ms, 10_000);
    }

    #[test]
    fn failed_relaunch_does_not_clear_an_existing_running_game() {
        let mock = Arc::new(Mutex::new(MockState::default()));
        let now = Instant::now();
        let mut controller = controller(mock.clone(), 10_000);
        controller.handle(PresenceCommand::SetEnabled(true), now, 20_000);
        controller.handle(
            PresenceCommand::SetPlaying {
                instance_id: "first".to_string(),
                minecraft_version: "1.21.8".to_string(),
                loader: "Fabric".to_string(),
                loader_version: None,
            },
            now,
            22_000,
        );
        controller.handle(
            PresenceCommand::SetPreparing("first".to_string()),
            now,
            23_000,
        );
        controller.handle(
            PresenceCommand::LaunchFailed("first".to_string()),
            now,
            24_000,
        );

        let activity = mock.lock().unwrap().activities.last().unwrap().clone();
        assert_eq!(activity.details, "Playing Minecraft 1.21.8");
        assert_eq!(activity.start_timestamp_ms, 22_000);
        assert!(controller.running_games.contains_key("first"));
        assert!(controller.pending_launches.is_empty());
    }

    #[test]
    fn disabling_clears_presence_and_disconnects_the_single_connection() {
        let mock = Arc::new(Mutex::new(MockState::default()));
        let now = Instant::now();
        let mut controller = controller(mock.clone(), 10_000);
        controller.handle(PresenceCommand::SetEnabled(true), now, 20_000);
        controller.handle(PresenceCommand::SetEnabled(false), now, 21_000);
        let state = mock.lock().unwrap();
        assert_eq!(state.connections, 1);
        assert_eq!(state.clears, 1);
        assert_eq!(state.disconnects, 1);
        assert_eq!(controller.status, PresenceStatus::Disabled);
    }

    #[test]
    fn shutdown_clears_presence_and_disconnects() {
        let mock = Arc::new(Mutex::new(MockState::default()));
        let now = Instant::now();
        let mut controller = controller(mock.clone(), 10_000);
        controller.handle(PresenceCommand::SetEnabled(true), now, 20_000);
        controller.shutdown();

        let state = mock.lock().unwrap();
        assert_eq!(state.clears, 1);
        assert_eq!(state.disconnects, 1);
        assert_eq!(controller.status, PresenceStatus::Disabled);
    }

    #[test]
    fn unavailable_discord_uses_capped_backoff_and_never_opens_duplicate_connections() {
        let mock = Arc::new(Mutex::new(MockState {
            fail_connect: true,
            ..MockState::default()
        }));
        let now = Instant::now();
        let mut controller = controller(mock.clone(), 10_000);
        controller.handle(PresenceCommand::SetEnabled(true), now, 20_000);
        controller.handle(PresenceCommand::SetEnabled(true), now, 20_000);
        controller.handle(
            PresenceCommand::SetPreparing("first".to_string()),
            now + Duration::from_secs(1),
            21_000,
        );
        assert_eq!(mock.lock().unwrap().connections, 1);
        assert_eq!(controller.status, PresenceStatus::Unavailable);
        assert_eq!(controller.next_retry, Some(now + RETRY_INITIAL_DELAY));
        assert!(RETRY_MAX_DELAY >= RETRY_INITIAL_DELAY);

        let retry_at = now + RETRY_INITIAL_DELAY;
        controller.tick(retry_at - Duration::from_millis(1), 25_000);
        assert_eq!(mock.lock().unwrap().connections, 1);
        controller.tick(retry_at, 25_000);
        assert_eq!(mock.lock().unwrap().connections, 2);
    }

    #[test]
    fn disconnected_activity_update_reconnects_and_publishes_latest_mode_once() {
        let mock = Arc::new(Mutex::new(MockState {
            fail_connect: true,
            ..MockState::default()
        }));
        let now = Instant::now();
        let mut controller = controller(mock.clone(), 10_000);
        controller.handle(PresenceCommand::SetEnabled(true), now, 20_000);
        controller.handle(
            PresenceCommand::SetPlaying {
                instance_id: "first".to_string(),
                minecraft_version: "1.21.8".to_string(),
                loader: "Vanilla".to_string(),
                loader_version: None,
            },
            now + Duration::from_secs(1),
            25_000,
        );
        mock.lock().unwrap().fail_connect = false;
        controller.tick(now + RETRY_INITIAL_DELAY, 25_000);
        let state = mock.lock().unwrap();
        assert_eq!(state.connections, 2);
        assert_eq!(state.activities.len(), 1);
        assert_eq!(state.activities[0].details, "Playing Minecraft 1.21.8");
    }

    #[test]
    fn one_game_exit_restores_another_running_game_before_the_launcher_state() {
        let mock = Arc::new(Mutex::new(MockState::default()));
        let now = Instant::now();
        let mut controller = controller(mock.clone(), 10_000);
        controller.handle(PresenceCommand::SetEnabled(true), now, 20_000);
        controller.handle(
            PresenceCommand::SetPlaying {
                instance_id: "first".to_string(),
                minecraft_version: "1.20.4".to_string(),
                loader: "Vanilla".to_string(),
                loader_version: None,
            },
            now,
            21_000,
        );
        controller.handle(
            PresenceCommand::SetPlaying {
                instance_id: "second".to_string(),
                minecraft_version: "1.21.8".to_string(),
                loader: "Fabric".to_string(),
                loader_version: None,
            },
            now,
            22_000,
        );
        controller.handle(
            PresenceCommand::GameFinished("second".to_string()),
            now,
            23_000,
        );
        let restored_game = mock.lock().unwrap().activities.last().unwrap().clone();
        assert_eq!(restored_game.details, "Playing Minecraft 1.20.4");
        assert_eq!(restored_game.start_timestamp_ms, 21_000);

        controller.handle(
            PresenceCommand::GameFinished("first".to_string()),
            now,
            24_000,
        );
        let launcher = mock.lock().unwrap().activities.last().unwrap().clone();
        assert_eq!(launcher.details, "Browsing instances");
        assert_eq!(launcher.start_timestamp_ms, 10_000);
    }

    #[test]
    fn presence_text_is_control_stripped_and_bounded() {
        let text = sanitize_activity_text(&format!("Fabric\n{}", "x".repeat(80)));
        assert!(!text.contains('\n'));
        assert_eq!(text.chars().count(), 48);
    }
}
