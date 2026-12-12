// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use serde::Serialize;
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

const MAX_MEMORY_LOG_LINES: usize = 500;
const MAX_PERSISTED_LOG_LINES: usize = 5000;
const MAX_RETAINED_SESSIONS: usize = 20;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MinecraftOutput {
    pub instance_id: String,
    pub session_id: String,
    pub sequence: u64,
    pub stream: String,
    pub line: String,
    pub timestamp: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsoleSession {
    pub session_id: String,
    pub instance_id: String,
    pub instance_name: String,
    pub minecraft_version: String,
    pub loader: String,
    pub loader_version: Option<String>,
    pub state: String,
    pub logs: Vec<MinecraftOutput>,
    pub captured_line_count: u64,
    pub exit_code: Option<i32>,
    pub success: Option<bool>,
    pub stopped_by_launcher: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MinecraftExited {
    pub instance_id: String,
    pub session_id: String,
    pub exit_code: Option<i32>,
    pub success: bool,
    pub stopped_by_launcher: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunningInstance {
    pub instance_id: String,
    pub session_id: Option<String>,
    pub state: String,
}

fn set_console_session_state(
    session_id: &str,
    state: &str,
    exit_code: Option<i32>,
    success: Option<bool>,
    stopped_by_launcher: Option<bool>,
) {
    if let Ok(mut registry) = session_registry().lock() {
        if let Some(session) = registry.sessions.get_mut(session_id) {
            session.state = state.to_string();
            if let Some(exit_code) = exit_code {
                session.exit_code = Some(exit_code);
            }
            if let Some(success) = success {
                session.success = Some(success);
            }
            if let Some(stopped) = stopped_by_launcher {
                session.stopped_by_launcher = stopped;
            }
        }
        if state != "starting" {
            let instance_id = registry
                .sessions
                .get(session_id)
                .map(|session| session.instance_id.clone());
            if let Some(instance_id) = instance_id {
                if registry
                    .starting_by_instance
                    .get(&instance_id)
                    .map(String::as_str)
                    == Some(session_id)
                {
                    registry.starting_by_instance.remove(&instance_id);
                }
            }
        }
    }
}

struct ProcessRecord {
    child: Arc<Mutex<Child>>,
    recent_logs: Arc<Mutex<VecDeque<String>>>,
    stop_requested: Arc<AtomicBool>,
    session_id: String,
}

struct MinecraftRuntime {
    started_at: Instant,
    exit_reported: bool,
}

impl MinecraftRuntime {
    fn start() -> Self {
        Self {
            started_at: Instant::now(),
            exit_reported: false,
        }
    }

    fn exit_duration(&mut self) -> Option<Duration> {
        if self.exit_reported {
            return None;
        }
        self.exit_reported = true;
        Some(self.started_at.elapsed())
    }
}

#[derive(Default)]
struct SessionRegistry {
    sessions: HashMap<String, ConsoleSession>,
    current_by_instance: HashMap<String, String>,
    starting_by_instance: HashMap<String, String>,
    order: VecDeque<String>,
    next_sequence: HashMap<String, u64>,
    logged_first_output: HashSet<String>,
}

static PROCESSES: OnceLock<Mutex<HashMap<String, ProcessRecord>>> = OnceLock::new();
static SESSIONS: OnceLock<Mutex<SessionRegistry>> = OnceLock::new();

fn process_map() -> &'static Mutex<HashMap<String, ProcessRecord>> {
    PROCESSES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn session_registry() -> &'static Mutex<SessionRegistry> {
    SESSIONS.get_or_init(|| Mutex::new(SessionRegistry::default()))
}

fn register_session(
    instance_id: &str,
    instance_name: &str,
    minecraft_version: &str,
    loader: &str,
    loader_version: Option<&str>,
) -> Result<String, String> {
    let session_id = uuid::Uuid::new_v4().to_string();
    let mut registry = session_registry()
        .lock()
        .map_err(|_| "Unable to register the Minecraft session.".to_string())?;
    if registry.starting_by_instance.contains_key(instance_id) {
        return Err("This instance is already launching.".to_string());
    }
    registry.sessions.insert(
        session_id.clone(),
        ConsoleSession {
            session_id: session_id.clone(),
            instance_id: instance_id.to_string(),
            instance_name: instance_name.to_string(),
            minecraft_version: minecraft_version.to_string(),
            loader: loader.to_string(),
            loader_version: loader_version.map(str::to_string),
            state: "starting".to_string(),
            logs: Vec::new(),
            captured_line_count: 0,
            exit_code: None,
            success: None,
            stopped_by_launcher: false,
        },
    );
    registry
        .current_by_instance
        .insert(instance_id.to_string(), session_id.clone());
    registry
        .starting_by_instance
        .insert(instance_id.to_string(), session_id.clone());
    registry.order.push_back(session_id.clone());
    while registry.order.len() > MAX_RETAINED_SESSIONS {
        if let Some(removed) = registry.order.pop_front() {
            if let Some(session) = registry.sessions.remove(&removed) {
                if registry.current_by_instance.get(&session.instance_id) == Some(&removed) {
                    registry.current_by_instance.remove(&session.instance_id);
                }
            }
            registry.next_sequence.remove(&removed);
            registry.logged_first_output.remove(&removed);
        }
    }
    Ok(session_id)
}

pub fn create_console_session(
    instance_id: &str,
    instance_name: &str,
    minecraft_version: &str,
    loader: &str,
    loader_version: Option<&str>,
) -> Result<String, String> {
    register_session(
        instance_id,
        instance_name,
        minecraft_version,
        loader,
        loader_version,
    )
}

fn is_unexpected_failure(success: bool, stopped_by_launcher: bool) -> bool {
    !success && !stopped_by_launcher
}

fn log_path(app: &AppHandle, instance_id: &str) -> Result<PathBuf, String> {
    let id = uuid::Uuid::parse_str(instance_id)
        .map_err(|_| "Invalid instance identifier.".to_string())?;
    let directory = app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?
        .join("logs");
    fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
    Ok(directory.join(format!("minecraft-{id}.log")))
}

fn append_log(
    app: &AppHandle,
    instance_id: &str,
    session_id: Option<&str>,
    stream: &str,
    line: String,
    recent_logs: &Arc<Mutex<VecDeque<String>>>,
) {
    if is_fatal_loader_error(stream, &line) {
        if let Err(error) = crate::instances::set_instance_status(
            app,
            instance_id,
            crate::instances::InstanceStatus::Failed,
        ) {
            eprintln!("Unable to mark failed loader launch for {instance_id}: {error}");
        }
        let _ = app.emit(
            "minecraft-error",
            serde_json::json!({
                "instanceId": instance_id,
                "message": line
            }),
        );
    }
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or_default();
    let persisted_line = format!("{timestamp} [{stream}] {line}");
    if let Ok(path) = log_path(app, instance_id) {
        if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&path) {
            let _ = writeln!(file, "{persisted_line}");
            let file_size = file.metadata().map(|metadata| metadata.len()).ok();
            drop(file);
            if file_size.is_some_and(|size| size > 4 * 1024 * 1024) {
                let _ = fs::write(path, format!("{persisted_line}\n"));
            }
        }
    }
    if let Ok(mut logs) = recent_logs.lock() {
        logs.push_back(persisted_line);
        while logs.len() > MAX_MEMORY_LOG_LINES {
            logs.pop_front();
        }
    }
    let mut first_output = false;
    let session_sequence = session_id.and_then(|session_id| {
        let mut registry = session_registry().lock().ok()?;
        first_output = registry.logged_first_output.insert(session_id.to_string());
        let next = registry
            .next_sequence
            .entry(session_id.to_string())
            .or_insert(0);
        *next += 1;
        let sequence = *next;
        if let Some(session) = registry.sessions.get_mut(session_id) {
            session.captured_line_count = sequence;
            session.logs.push(MinecraftOutput {
                instance_id: instance_id.to_string(),
                session_id: session_id.to_string(),
                sequence,
                stream: stream.to_string(),
                line: line.clone(),
                timestamp,
            });
            if session.logs.len() > MAX_MEMORY_LOG_LINES {
                session.logs.remove(0);
            }
            Some(sequence)
        } else {
            None
        }
    });
    if first_output {
        eprintln!(
            "Minecraft console: action=first_output instance_id={instance_id} session_id={}",
            session_id.unwrap_or_default()
        );
    }
    let _ = app.emit(
        "minecraft-output",
        MinecraftOutput {
            instance_id: instance_id.to_string(),
            session_id: session_id.unwrap_or_default().to_string(),
            sequence: session_sequence.unwrap_or_default(),
            stream: stream.to_string(),
            line,
            timestamp,
        },
    );
}

pub fn record_launch_failure(
    app: &AppHandle,
    instance_id: &str,
    session_id: Option<&str>,
    message: &str,
) {
    let recent_logs = Arc::new(Mutex::new(VecDeque::new()));
    append_log(
        app,
        instance_id,
        session_id,
        "launcher",
        format!("Minecraft launch failed: {message}"),
        &recent_logs,
    );
    if let Some(session_id) = session_id {
        set_console_session_state(session_id, "failed", None, Some(false), Some(false));
        let _ = app.emit(
            "minecraft-session-failed",
            serde_json::json!({
                "instanceId": instance_id,
                "sessionId": session_id,
                "message": message
            }),
        );
    }
}

fn is_fatal_loader_error(stream: &str, line: &str) -> bool {
    stream == "stdout"
        && (line.contains("Your NeoForge installation is corrupted")
            || line.contains("Failed to find required file")
            || line.contains("Failed to start FML:"))
}

fn redact_arguments(arguments: &[String]) -> Vec<String> {
    let mut result = Vec::with_capacity(arguments.len());
    let mut redact_next = false;
    for argument in arguments {
        if redact_next {
            result.push("<redacted>".to_string());
            redact_next = false;
            continue;
        }
        let lower = argument.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "--accesstoken" | "--refreshtoken" | "--clientid" | "--xuid" | "--userproperties"
        ) {
            result.push(argument.clone());
            redact_next = true;
        } else if let Some((key, _)) = argument.split_once('=') {
            let lower_key = key.to_ascii_lowercase();
            if lower_key.contains("token")
                || lower_key.contains("password")
                || lower_key.contains("secret")
            {
                result.push(format!("{key}=<redacted>"));
            } else {
                result.push(argument.clone());
            }
        } else {
            result.push(argument.clone());
        }
    }
    result
}

fn read_output<R: std::io::Read + Send + 'static>(
    app: AppHandle,
    instance_id: String,
    session_id: String,
    stream: &'static str,
    output: R,
    recent_logs: Arc<Mutex<VecDeque<String>>>,
) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        for line in BufReader::new(output).lines() {
            match line {
                Ok(line) => append_log(
                    &app,
                    &instance_id,
                    Some(&session_id),
                    stream,
                    line,
                    &recent_logs,
                ),
                Err(error) => {
                    append_log(
                        &app,
                        &instance_id,
                        Some(&session_id),
                        "launcher",
                        format!("Unable to read process output: {error}"),
                        &recent_logs,
                    );
                    break;
                }
            }
        }
    })
}

pub fn start_process(
    app: AppHandle,
    instance_id: String,
    session_id: String,
    instance_name: String,
    minecraft_version: String,
    loader: String,
    loader_version: Option<String>,
    java_executable: PathBuf,
    java_major: u32,
    memory_min: u32,
    memory_max: u32,
    arguments: Vec<String>,
    game_directory: PathBuf,
    appearance_server: Option<super::appearance::OfflineAppearanceServer>,
) -> Result<(), String> {
    if !java_executable.is_file() {
        return Err("The configured Java runtime could not be found.".to_string());
    }
    if !game_directory.is_dir() {
        return Err("Minecraft is not installed for this instance.".to_string());
    }
    let mut processes = process_map()
        .lock()
        .map_err(|_| "Unable to access Minecraft process state.".to_string())?;
    if processes.contains_key(&instance_id) {
        return Err("This instance is already running.".to_string());
    }

    let session_is_valid = session_registry()
        .lock()
        .map_err(|_| "Unable to access the Minecraft session.".to_string())?
        .sessions
        .get(&session_id)
        .is_some_and(|session| session.instance_id == instance_id && session.state == "starting");
    if !session_is_valid {
        return Err("The Minecraft launch session is no longer available.".to_string());
    }
    let recent_logs = Arc::new(Mutex::new(VecDeque::new()));
    append_log(
        &app,
        &instance_id,
        Some(&session_id),
        "launcher",
        format!("Launch requested: {instance_name} · Minecraft {minecraft_version}"),
        &recent_logs,
    );
    append_log(
        &app,
        &instance_id,
        Some(&session_id),
        "launcher",
        format!(
            "Java: {} (Java {java_major}) · RAM: {memory_min} MB to {memory_max} MB",
            java_executable.display()
        ),
        &recent_logs,
    );
    append_log(
        &app,
        &instance_id,
        Some(&session_id),
        "launcher",
        format!("Arguments: {}", redact_arguments(&arguments).join(" ")),
        &recent_logs,
    );
    let mut command = Command::new(&java_executable);
    command
        .args(&arguments)
        .current_dir(&game_directory)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        crate::system::configure_background_command(&mut command);
    }
    let process_arguments = redact_arguments(&arguments).join(" ");
    eprintln!(
        "Process start: operation=minecraft-game executable={:?} arguments=[{}] cwd={:?} source=minecraft::process::launch_instance timeout=not-applicable-user-controlled-lifetime retry=0",
        java_executable,
        process_arguments,
        game_directory
    );
    let mut child = command.spawn().map_err(|error| {
        eprintln!(
            "Process final failure: operation=minecraft-game executable={:?} source=minecraft::process::launch_instance retry=0 error={error}",
            java_executable
        );
        "The selected Java runtime could not start.".to_string()
    })?;
    let mut minecraft_runtime = MinecraftRuntime::start();
    let process_id = child.id();
    if let Err(error) = crate::playtime::start_session(&app, &instance_id, process_id) {
        eprintln!("Minecraft started, but playtime session could not be persisted for {instance_id}: {error}");
    }
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let child = Arc::new(Mutex::new(child));
    let stop_requested = Arc::new(AtomicBool::new(false));
    processes.insert(
        instance_id.clone(),
        ProcessRecord {
            child: child.clone(),
            recent_logs: recent_logs.clone(),
            stop_requested: stop_requested.clone(),
            session_id: session_id.clone(),
        },
    );
    drop(processes);

    append_log(
        &app,
        &instance_id,
        Some(&session_id),
        "launcher",
        "Minecraft process started".to_string(),
        &recent_logs,
    );
    set_console_session_state(&session_id, "running", None, None, None);
    let _ = app.emit(
        "minecraft-started",
        RunningInstance {
            instance_id: instance_id.clone(),
            session_id: Some(session_id.clone()),
            state: "running".to_string(),
        },
    );
    crate::tray::minecraft_started_from_app(&app, instance_id.clone());
    crate::discord_presence::set_playing_from_app(
        &app,
        instance_id.clone(),
        minecraft_version,
        loader,
        loader_version,
    );
    let mut stdout_reader = stdout.map(|stdout| {
        read_output(
            app.clone(),
            instance_id.clone(),
            session_id.clone(),
            "stdout",
            stdout,
            recent_logs.clone(),
        )
    });
    let mut stderr_reader = stderr.map(|stderr| {
        read_output(
            app.clone(),
            instance_id.clone(),
            session_id.clone(),
            "stderr",
            stderr,
            recent_logs.clone(),
        )
    });
    let auto_open_console = match crate::settings::read_launcher_config(&app) {
        Ok(config) => config.preferences.automatically_open_instance_console,
        Err(error) => {
            eprintln!("Unable to read the console auto-open preference: {error}");
            false
        }
    };
    if auto_open_console {
        let app = app.clone();
        let instance_id = instance_id.clone();
        let session_id = session_id.clone();
        tauri::async_runtime::spawn(async move {
            if let Err(error) =
                open_console_window(app.clone(), instance_id.clone(), Some(session_id.clone()))
                    .await
            {
                eprintln!(
                    "Minecraft console: action=auto_open_failed instance_id={instance_id} session_id={session_id} error={error}"
                );
                let _ = app.emit(
                    "minecraft-console-open-failed",
                    serde_json::json!({
                        "instanceId": instance_id,
                        "sessionId": session_id,
                        "message": error
                    }),
                );
            }
        });
    }

    thread::spawn(move || {
        let _appearance_server = appearance_server;
        loop {
            let exit_status = match child.lock() {
                Ok(mut child) => match child.try_wait() {
                    Ok(Some(status)) => Some(status),
                    Ok(None) => None,
                    Err(error) => {
                        append_log(
                            &app,
                            &instance_id,
                            Some(&session_id),
                            "launcher",
                            format!("Unable to monitor Minecraft process: {error}"),
                            &recent_logs,
                        );
                        None
                    }
                },
                Err(_) => None,
            };
            if let Some(status) = exit_status {
                if let Some(runtime) = minecraft_runtime.exit_duration() {
                    if let Some(analytics) = app.try_state::<crate::analytics::AnalyticsService>() {
                        analytics.capture_minecraft_session_ended(runtime);
                    }
                }
                if let Some(reader) = stdout_reader.take() {
                    let _ = reader.join();
                }
                if let Some(reader) = stderr_reader.take() {
                    let _ = reader.join();
                }
                let exit_code = status.code();
                if let Err(error) = crate::playtime::finish_session(&app, &instance_id) {
                    eprintln!("Unable to finalize playtime session for {instance_id}: {error}");
                }
                append_log(
                    &app,
                    &instance_id,
                    Some(&session_id),
                    "launcher",
                    format!("Minecraft process exited with code {exit_code:?}"),
                    &recent_logs,
                );
                eprintln!(
                "Process exit: operation=minecraft-game executable={:?} source=minecraft::process::launch_instance exit_code={exit_code:?} success={} retry=0",
                java_executable,
                status.success()
            );
                let stopped_by_launcher = stop_requested.load(Ordering::Acquire);
                eprintln!(
                    "Minecraft console: action=process_exit instance_id={instance_id} session_id={session_id} exit_code={exit_code:?}"
                );
                if is_unexpected_failure(status.success(), stopped_by_launcher) {
                    let _ = crate::instances::set_instance_status(
                        &app,
                        &instance_id,
                        crate::instances::InstanceStatus::Failed,
                    );
                }
                if let Ok(mut processes) = process_map().lock() {
                    processes.remove(&instance_id);
                }
                set_console_session_state(
                    &session_id,
                    if is_unexpected_failure(status.success(), stopped_by_launcher) {
                        "failed"
                    } else {
                        "exited"
                    },
                    exit_code,
                    Some(status.success()),
                    Some(stopped_by_launcher),
                );
                let _ = app.emit(
                    "minecraft-exited",
                    MinecraftExited {
                        instance_id: instance_id.clone(),
                        session_id: session_id.clone(),
                        exit_code,
                        success: status.success(),
                        stopped_by_launcher,
                    },
                );
                crate::tray::minecraft_exited_from_app(&app, &instance_id);
                crate::discord_presence::game_finished_from_app(&app, instance_id);
                break;
            }
            thread::sleep(Duration::from_millis(500));
        }
    });
    Ok(())
}

pub async fn open_console_window(
    app: AppHandle,
    instance_id: String,
    requested_session_id: Option<String>,
) -> Result<(), String> {
    let app_for_lookup = app.clone();
    let (label, title) = tauri::async_runtime::spawn_blocking(move || {
        resolve_console_window(
            &app_for_lookup,
            &instance_id,
            requested_session_id.as_deref(),
        )
    })
    .await
    .map_err(|error| format!("Unable to prepare the Minecraft console window: {error}"))??;
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let app_for_create = app.clone();
    app.run_on_main_thread(move || {
        let _ = sender.send(create_console_window(&app_for_create, &label, &title));
    })
    .map_err(|error| format!("Unable to schedule the Minecraft console window: {error}"))?;
    receiver
        .await
        .map_err(|_| "The Minecraft console window creation was interrupted.".to_string())?
}

fn resolve_console_window(
    app: &AppHandle,
    instance_id: &str,
    requested_session_id: Option<&str>,
) -> Result<(String, String), String> {
    let instance_uuid = uuid::Uuid::parse_str(instance_id)
        .map_err(|_| "Invalid instance identifier.".to_string())?;
    let instance = crate::instances::get_instances(app.clone())?
        .into_iter()
        .find(|instance| instance.id == instance_uuid.to_string())
        .ok_or_else(|| "Minecraft instance was not found.".to_string())?;
    let session_id = {
        let registry = session_registry()
            .lock()
            .map_err(|_| "Unable to access retained Minecraft sessions.".to_string())?;
        let session_id = requested_session_id
            .map(str::to_string)
            .or_else(|| registry.current_by_instance.get(instance_id).cloned());
        if let Some(session_id) = session_id {
            let session = registry.sessions.get(&session_id).ok_or_else(|| {
                "The Minecraft console session is no longer available.".to_string()
            })?;
            if session.instance_id != instance_id {
                return Err("The console session does not belong to this instance.".to_string());
            }
            Some(session_id)
        } else {
            None
        }
    };
    eprintln!(
        "Minecraft console: action=resolve instance_id={instance_id} session_id={}",
        session_id.as_deref().unwrap_or("none")
    );
    let label = match session_id.as_deref() {
        Some(session_id) => {
            let session_uuid = uuid::Uuid::parse_str(session_id)
                .map_err(|_| "Invalid Minecraft session identifier.".to_string())?;
            format!("minecraft-console-{}", session_uuid.simple())
        }
        None => format!("minecraft-console-instance-{}", instance_uuid.simple()),
    };
    let title = match session_id.as_deref() {
        Some(session_id) => session_registry()
            .lock()
            .map_err(|_| "Unable to access retained Minecraft sessions.".to_string())?
            .sessions
            .get(session_id)
            .map(|session| format!("Console — {}", session.instance_name))
            .unwrap_or_else(|| format!("Console — {}", instance.name)),
        None => format!("Console — {}", instance.name),
    };
    Ok((label, title))
}

fn create_console_window(app: &AppHandle, label: &str, title: &str) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(label) {
        eprintln!("Minecraft console: action=focus window_label={label}");
        window.show().map_err(|error| error.to_string())?;
        window.set_focus().map_err(|error| error.to_string())?;
        return Ok(());
    }
    WebviewWindowBuilder::new(app, label, WebviewUrl::App("index.html".into()))
        .title(title)
        .inner_size(1000.0, 700.0)
        .min_inner_size(640.0, 420.0)
        .resizable(true)
        .decorations(true)
        .on_page_load(|window, payload| {
            eprintln!(
                "Minecraft console: action=webview_navigation window_label={} event={:?} url={}",
                window.label(),
                payload.event(),
                payload.url()
            );
        })
        .build()
        .map_err(|error| {
            eprintln!("Minecraft console: action=create_failed window_label={label} error={error}");
            format!("Unable to open the Minecraft console window: {error}")
        })?;
    eprintln!("Minecraft console: action=created window_label={label}");
    Ok(())
}

pub fn get_console_session_for_window(
    window_label: &str,
) -> Result<Option<ConsoleSession>, String> {
    let registry = session_registry()
        .lock()
        .map_err(|_| "Unable to access retained Minecraft sessions.".to_string())?;
    let session = resolve_console_session_for_window(&registry, window_label)?;
    match &session {
        Some(session) => eprintln!(
            "Minecraft console: action=history_retrieved window_label={window_label} session_id={} lines={}",
            session.session_id,
            session.logs.len()
        ),
        None => eprintln!("Minecraft console: action=history_empty window_label={window_label}"),
    }
    Ok(session)
}

fn resolve_console_session_for_window(
    registry: &SessionRegistry,
    window_label: &str,
) -> Result<Option<ConsoleSession>, String> {
    if let Some(session_suffix) = window_label.strip_prefix("minecraft-console-") {
        if let Ok(session_uuid) = uuid::Uuid::parse_str(session_suffix) {
            return Ok(registry.sessions.get(&session_uuid.to_string()).cloned());
        }
    }
    if let Some(instance_suffix) = window_label.strip_prefix("minecraft-console-instance-") {
        if let Ok(instance_uuid) = uuid::Uuid::parse_str(instance_suffix) {
            return Ok(registry
                .current_by_instance
                .get(&instance_uuid.to_string())
                .and_then(|session_id| registry.sessions.get(session_id))
                .cloned());
        }
    }
    Err("Invalid Minecraft console window.".to_string())
}

pub fn stop_console_session(app: &AppHandle, session_id: &str) -> Result<(), String> {
    let processes = process_map()
        .lock()
        .map_err(|_| "Unable to access Minecraft process state.".to_string())?;
    let (instance_id, process) = processes
        .iter()
        .find(|(_, process)| process.session_id == session_id)
        .ok_or_else(|| "This Minecraft console session is no longer running.".to_string())?;
    let mut child = process
        .child
        .lock()
        .map_err(|_| "Unable to access the Minecraft process.".to_string())?;
    process.stop_requested.store(true, Ordering::Release);
    if let Err(error) = child.kill() {
        process.stop_requested.store(false, Ordering::Release);
        eprintln!("Failed to stop Minecraft process {instance_id}: {error}");
        return Err("Unable to stop this Minecraft process.".to_string());
    }
    set_console_session_state(session_id, "stopping", None, None, None);
    let _ = app.emit(
        "minecraft-stopping",
        RunningInstance {
            instance_id: instance_id.clone(),
            session_id: Some(session_id.to_string()),
            state: "stopping".to_string(),
        },
    );
    Ok(())
}

pub fn stop_process(app: &AppHandle, instance_id: &str) -> Result<(), String> {
    let processes = process_map()
        .lock()
        .map_err(|_| "Unable to access Minecraft process state.".to_string())?;
    let process = processes
        .get(instance_id)
        .ok_or_else(|| "This instance is not running.".to_string())?;
    let mut child = process
        .child
        .lock()
        .map_err(|_| "Unable to access the Minecraft process.".to_string())?;
    process.stop_requested.store(true, Ordering::Release);
    if let Err(error) = child.kill() {
        process.stop_requested.store(false, Ordering::Release);
        eprintln!("Failed to stop Minecraft process {instance_id}: {error}");
        return Err("Unable to stop this Minecraft process.".to_string());
    }
    let _ = app.emit(
        "minecraft-stopping",
        RunningInstance {
            instance_id: instance_id.to_string(),
            session_id: Some(process.session_id.clone()),
            state: "stopping".to_string(),
        },
    );
    set_console_session_state(&process.session_id, "stopping", None, None, None);
    Ok(())
}

pub fn get_running_instances() -> Vec<RunningInstance> {
    process_map()
        .lock()
        .map(|processes| {
            processes
                .keys()
                .map(|instance_id| RunningInstance {
                    instance_id: instance_id.clone(),
                    session_id: Some(processes[instance_id].session_id.clone()),
                    state: "running".to_string(),
                })
                .collect()
        })
        .unwrap_or_default()
}

pub fn get_instance_logs(app: &AppHandle, instance_id: &str) -> Result<Vec<String>, String> {
    let processes = process_map()
        .lock()
        .map_err(|_| "Unable to access Minecraft process logs.".to_string())?;
    if let Some(process) = processes.get(instance_id) {
        if let Ok(logs) = process.recent_logs.lock() {
            return Ok(logs.iter().cloned().collect());
        }
    }
    let path = log_path(app, instance_id)?;
    if !path.exists() {
        return Ok(Vec::new());
    }
    let contents = fs::read_to_string(path).map_err(|error| error.to_string())?;
    Ok(contents
        .lines()
        .rev()
        .take(MAX_PERSISTED_LOG_LINES)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .map(str::to_string)
        .collect())
}

#[cfg(test)]
mod tests {
    use super::{
        is_fatal_loader_error, is_unexpected_failure, redact_arguments,
        resolve_console_session_for_window, ConsoleSession, MinecraftOutput, MinecraftRuntime,
        SessionRegistry,
    };
    use std::collections::HashMap;
    use std::time::Duration;

    #[test]
    fn launch_logs_redact_authentication_and_password_arguments() {
        let token = "real-minecraft-access-token";
        let arguments = vec![
            "--accessToken".to_string(),
            token.to_string(),
            "--uuid".to_string(),
            "offline-uuid".to_string(),
            "-Dpassword=hidden".to_string(),
            format!("-DaccessToken={token}"),
        ];
        let redacted = redact_arguments(&arguments);
        assert_eq!(redacted[1], "<redacted>");
        assert_eq!(redacted[3], "offline-uuid");
        assert_eq!(redacted[4], "-Dpassword=<redacted>");
        assert_eq!(redacted[5], "-DaccessToken=<redacted>");
        assert!(!redacted.join(" ").contains(token));
    }

    #[test]
    fn only_unrequested_nonzero_exits_are_launch_failures() {
        assert!(is_unexpected_failure(false, false));
        assert!(!is_unexpected_failure(false, true));
        assert!(!is_unexpected_failure(true, false));
    }

    #[test]
    fn minecraft_runtime_uses_monotonic_time_and_reports_only_once_per_child() {
        let mut first_session = MinecraftRuntime::start();
        let mut second_session = MinecraftRuntime::start();
        std::thread::sleep(Duration::from_millis(2));

        assert!(first_session.exit_duration().unwrap() >= Duration::from_millis(2));
        assert!(first_session.exit_duration().is_none());
        assert!(second_session.exit_duration().is_some());
    }

    #[test]
    fn fatal_neoforge_bootstrap_errors_are_not_treated_as_a_ready_launch() {
        assert!(is_fatal_loader_error(
            "stdout",
            "[main/ERROR]: Your NeoForge installation is corrupted."
        ));
        assert!(is_fatal_loader_error(
            "stdout",
            "Failed to find required file client-26.2-2-srg.jar"
        ));
        assert!(!is_fatal_loader_error(
            "stderr",
            "Your NeoForge installation is corrupted."
        ));
        assert!(!is_fatal_loader_error("stdout", "Minecraft started"));
    }

    #[test]
    fn console_window_labels_resolve_only_their_stable_instance_or_session() {
        let first_instance = "00000000-0000-4000-8000-000000000001";
        let second_instance = "00000000-0000-4000-8000-000000000002";
        let first_session = "10000000-0000-4000-8000-000000000001";
        let second_session = "20000000-0000-4000-8000-000000000002";
        let make_session = |session_id: &str, instance_id: &str| ConsoleSession {
            session_id: session_id.to_string(),
            instance_id: instance_id.to_string(),
            instance_name: instance_id.to_string(),
            minecraft_version: "1.21.1".to_string(),
            loader: "fabric".to_string(),
            loader_version: Some("0.17.0".to_string()),
            state: "running".to_string(),
            logs: Vec::new(),
            captured_line_count: 0,
            exit_code: None,
            success: None,
            stopped_by_launcher: false,
        };
        let mut registry = SessionRegistry {
            sessions: HashMap::from([
                (
                    first_session.to_string(),
                    make_session(first_session, first_instance),
                ),
                (
                    second_session.to_string(),
                    make_session(second_session, second_instance),
                ),
            ]),
            current_by_instance: HashMap::from([
                (first_instance.to_string(), first_session.to_string()),
                (second_instance.to_string(), second_session.to_string()),
            ]),
            ..SessionRegistry::default()
        };

        let first_by_session = resolve_console_session_for_window(
            &registry,
            &format!(
                "minecraft-console-{}",
                uuid::Uuid::parse_str(first_session).unwrap().simple()
            ),
        )
        .unwrap()
        .unwrap();
        assert_eq!(first_by_session.session_id, first_session);
        assert_eq!(first_by_session.instance_id, first_instance);

        let second_by_instance = resolve_console_session_for_window(
            &registry,
            &format!(
                "minecraft-console-instance-{}",
                uuid::Uuid::parse_str(second_instance).unwrap().simple()
            ),
        )
        .unwrap()
        .unwrap();
        assert_eq!(second_by_instance.session_id, second_session);
        assert_eq!(second_by_instance.instance_id, second_instance);
        assert!(
            resolve_console_session_for_window(&registry, "minecraft-console-not-a-uuid").is_err()
        );

        registry.current_by_instance.remove(first_instance);
        assert!(resolve_console_session_for_window(
            &registry,
            &format!(
                "minecraft-console-instance-{}",
                uuid::Uuid::parse_str(first_instance).unwrap().simple()
            )
        )
        .unwrap()
        .is_none());
    }

    #[test]
    fn console_session_resolution_returns_the_retained_history_snapshot() {
        let instance_id = "00000000-0000-4000-8000-000000000001";
        let session_id = "10000000-0000-4000-8000-000000000001";
        let retained_line = MinecraftOutput {
            instance_id: instance_id.to_string(),
            session_id: session_id.to_string(),
            sequence: 1,
            stream: "stderr".to_string(),
            line: "startup diagnostic".to_string(),
            timestamp: 123,
        };
        let session = ConsoleSession {
            session_id: session_id.to_string(),
            instance_id: instance_id.to_string(),
            instance_name: "Test".to_string(),
            minecraft_version: "1.21.1".to_string(),
            loader: "vanilla".to_string(),
            loader_version: None,
            state: "running".to_string(),
            logs: vec![retained_line.clone()],
            captured_line_count: 1,
            exit_code: None,
            success: None,
            stopped_by_launcher: false,
        };
        let registry = SessionRegistry {
            sessions: HashMap::from([(session_id.to_string(), session)]),
            current_by_instance: HashMap::from([(instance_id.to_string(), session_id.to_string())]),
            ..SessionRegistry::default()
        };
        let label = format!(
            "minecraft-console-{}",
            uuid::Uuid::parse_str(session_id).unwrap().simple()
        );

        let resolved = resolve_console_session_for_window(&registry, &label)
            .unwrap()
            .expect("session label should resolve");

        assert_eq!(resolved.session_id, session_id);
        assert_eq!(resolved.captured_line_count, 1);
        assert_eq!(resolved.logs.len(), 1);
        assert_eq!(resolved.logs[0].stream, "stderr");
        assert_eq!(resolved.logs[0].line, "startup diagnostic");
        assert_eq!(resolved.logs[0].sequence, 1);
    }
}
