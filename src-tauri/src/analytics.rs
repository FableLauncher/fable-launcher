// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use posthog::Event;
use serde_json::Value;
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tauri::Manager;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const HEARTBEAT_EVENT: &str = "fable_app_heartbeat";
const SESSION_ENDED_EVENT: &str = "minecraft_session_ended";
const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(5 * 60);
const POSTHOG_HOST: &str = "https://eu.i.posthog.com";
const POSTHOG_PROJECT_TOKEN: &str = "phc_yJkhtAhL7KYUbzuMarAjAM6fvr7wpb2yKqhQGBnGbGVX";
const RELEASE_CHANNEL_PROPERTY: &str = "release_channel";
const GEOIP_DISABLE_PROPERTY: &str = "$geoip_disable";
const PROCESS_PERSON_PROFILE_OPTION: &str = "process_person_profile";

fn duration_seconds_from_runtime(runtime: Duration) -> Option<u64> {
    let seconds = runtime.as_secs();
    (seconds > 0).then_some(seconds)
}

async fn run_heartbeat_schedule(
    interval: Duration,
    shutdown: CancellationToken,
    mut capture: impl FnMut() + Send + 'static,
) {
    if shutdown.is_cancelled() {
        return;
    }
    capture();
    let mut heartbeat = tokio::time::interval_at(tokio::time::Instant::now() + interval, interval);
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            biased;
            _ = shutdown.cancelled() => break,
            _ = heartbeat.tick() => {
                if shutdown.is_cancelled() {
                    break;
                }
                capture();
            },
        }
    }
}

fn release_channel() -> &'static str {
    match env!("FABLE_UPDATE_CHANNEL") {
        "beta" => "beta",
        "stable" => "stable",
        _ => unreachable!("build.rs validates the update channel"),
    }
}

fn load_or_create_installation_id(path: &Path) -> Result<Uuid, String> {
    match fs::read_to_string(path) {
        Ok(contents) => {
            if let Some(identity) = Uuid::parse_str(contents.trim())
                .ok()
                .filter(|identity| identity.get_version_num() == 4)
            {
                return Ok(identity);
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(format!(
                "Unable to read the anonymous analytics installation ID: {}",
                error.kind()
            ));
        }
    }

    if let Some(parent) = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
    {
        fs::create_dir_all(parent).map_err(|error| {
            format!(
                "Unable to prepare anonymous analytics identity storage: {}",
                error.kind()
            )
        })?;
    }

    let identity = Uuid::new_v4();
    let temporary_path = path.with_extension(format!("tmp-{}", Uuid::new_v4()));
    fs::write(&temporary_path, identity.to_string()).map_err(|error| {
        format!(
            "Unable to persist the anonymous analytics installation ID: {}",
            error.kind()
        )
    })?;
    if let Err(error) = crate::atomic_replace(&temporary_path, path) {
        let _ = fs::remove_file(&temporary_path);
        return Err(format!(
            "Unable to replace the anonymous analytics installation ID: {error}"
        ));
    }
    Ok(identity)
}

#[derive(Clone)]
pub(crate) struct AnalyticsService {
    consent: Arc<AtomicBool>,
    shutdown: CancellationToken,
    client: Arc<OnceLock<Arc<posthog::Client>>>,
    installation_id: Arc<OnceLock<String>>,
}

impl AnalyticsService {
    pub(crate) fn start(app: &tauri::AppHandle, analytics_enabled: bool) -> Self {
        let service = Self {
            consent: Arc::new(AtomicBool::new(analytics_enabled)),
            shutdown: CancellationToken::new(),
            client: Arc::new(OnceLock::new()),
            installation_id: Arc::new(OnceLock::new()),
        };
        let worker_service = service.clone();
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let identity_path = match app.path().app_local_data_dir() {
                Ok(directory) => directory.join("analytics-installation-id"),
                Err(_) => {
                    eprintln!("Analytics unavailable: unable to resolve application data storage.");
                    return;
                }
            };
            let identity = match tauri::async_runtime::spawn_blocking(move || {
                load_or_create_installation_id(&identity_path)
            })
            .await
            {
                Ok(Ok(identity)) => identity.to_string(),
                Ok(Err(_)) => {
                    eprintln!(
                        "Analytics unavailable: unable to load anonymous installation identity."
                    );
                    return;
                }
                Err(_) => {
                    eprintln!("Analytics unavailable: identity loading task failed.");
                    return;
                }
            };
            let _ = worker_service.installation_id.set(identity);

            let consent = Arc::clone(&worker_service.consent);
            let options = posthog::ClientOptionsBuilder::default()
                .api_key(POSTHOG_PROJECT_TOKEN.to_string())
                .host(POSTHOG_HOST)
                .disable_geoip(true)
                .is_server(false)
                .before_send(move |event| sanitize_event(event, &consent))
                .build();
            let options = match options {
                Ok(options) => options,
                Err(error) => {
                    eprintln!(
                        "Analytics unavailable: PostHog client configuration failed: {error}"
                    );
                    return;
                }
            };
            let client = posthog::client(options).await;
            if worker_service.client.set(Arc::new(client)).is_err() {
                return;
            }

            let scheduled_service = worker_service.clone();
            run_heartbeat_schedule(
                HEARTBEAT_INTERVAL,
                worker_service.shutdown.clone(),
                move || scheduled_service.capture_heartbeat(),
            )
            .await;
        });
        service
    }

    pub(crate) fn set_consent(&self, enabled: bool) {
        let enabled = enabled && !crate::isolated_test_mode();
        let was_enabled = self.consent.swap(enabled, Ordering::AcqRel);
        if enabled && !was_enabled {
            self.capture_heartbeat();
        }
    }

    pub(crate) fn capture_heartbeat(&self) {
        if self.shutdown.is_cancelled() || !self.consent.load(Ordering::Acquire) {
            return;
        }
        let (Some(client), Some(installation_id)) = (self.client.get(), self.installation_id.get())
        else {
            return;
        };
        let mut event = Event::new(HEARTBEAT_EVENT, installation_id);
        if let Err(error) = event.insert_prop(RELEASE_CHANNEL_PROPERTY, release_channel()) {
            eprintln!(
                "Analytics heartbeat was dropped: unable to serialize its release channel: {error}"
            );
            return;
        }
        client.capture(event);
    }

    pub(crate) fn capture_minecraft_session_ended(&self, runtime: Duration) {
        if self.shutdown.is_cancelled() || !self.consent.load(Ordering::Acquire) {
            return;
        }
        let Some(duration_seconds) = duration_seconds_from_runtime(runtime) else {
            return;
        };
        let (Some(client), Some(installation_id)) = (self.client.get(), self.installation_id.get())
        else {
            return;
        };
        let mut event = Event::new(SESSION_ENDED_EVENT, installation_id);
        if let Err(error) = event.insert_prop("duration_seconds", duration_seconds) {
            eprintln!("Analytics Minecraft session was dropped: unable to serialize its duration: {error}");
            return;
        }
        if let Err(error) = event.insert_prop(RELEASE_CHANNEL_PROPERTY, release_channel()) {
            eprintln!("Analytics Minecraft session was dropped: unable to serialize its release channel: {error}");
            return;
        }
        client.capture(event);
    }

    pub(crate) fn shutdown(&self) {
        self.shutdown.cancel();
        if let Some(client) = self.client.get() {
            let client = Arc::clone(client);
            tauri::async_runtime::spawn(async move {
                client.shutdown().await;
            });
        }
    }
}

fn sanitize_event(mut event: Event, consent: &AtomicBool) -> Option<Event> {
    if !consent.load(Ordering::Acquire) || event.distinct_id().trim().is_empty() {
        return None;
    }

    let allowed_properties: &[&str] = match event.event_name() {
        HEARTBEAT_EVENT => &[RELEASE_CHANNEL_PROPERTY, GEOIP_DISABLE_PROPERTY],
        SESSION_ENDED_EVENT => &[
            "duration_seconds",
            RELEASE_CHANNEL_PROPERTY,
            GEOIP_DISABLE_PROPERTY,
        ],
        _ => return None,
    };

    let channel = event
        .properties()
        .get(RELEASE_CHANNEL_PROPERTY)
        .and_then(Value::as_str);
    if !matches!(channel, Some("beta" | "stable")) {
        return None;
    }

    if event.event_name() == SESSION_ENDED_EVENT
        && !event
            .properties()
            .get("duration_seconds")
            .and_then(Value::as_u64)
            .is_some_and(|duration| duration > 0)
    {
        return None;
    }

    for property in event.properties().keys().cloned().collect::<Vec<_>>() {
        if !allowed_properties.contains(&property.as_str()) {
            event.remove_prop(&property);
        }
    }
    event.insert_prop(GEOIP_DISABLE_PROPERTY, true).ok()?;
    event
        .insert_option(PROCESS_PERSON_PROFILE_OPTION, false)
        .ok()?;
    Some(event)
}

#[cfg(test)]
mod tests {
    use super::{
        duration_seconds_from_runtime, load_or_create_installation_id, release_channel,
        run_heartbeat_schedule, sanitize_event,
    };
    use posthog::{client, ClientOptionsBuilder, Event};
    use serde_json::json;
    use std::collections::BTreeSet;
    use std::fs;
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::path::PathBuf;
    use std::sync::atomic::AtomicUsize;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{mpsc, Arc};
    use std::thread;
    use std::time::Duration;
    use uuid::Uuid;

    fn read_capture_request(stream: &mut TcpStream) -> (String, serde_json::Value) {
        stream
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let mut bytes = Vec::new();
        let mut buffer = [0; 4096];
        let (header_end, content_length) = loop {
            let count = stream.read(&mut buffer).unwrap();
            bytes.extend_from_slice(&buffer[..count]);
            if let Some(header_end) = bytes.windows(4).position(|window| window == b"\r\n\r\n") {
                let headers = String::from_utf8_lossy(&bytes[..header_end]);
                let content_length = headers
                    .lines()
                    .find_map(|line| {
                        let (name, value) = line.split_once(':')?;
                        name.eq_ignore_ascii_case("content-length")
                            .then(|| value.trim().parse::<usize>().unwrap())
                    })
                    .unwrap();
                break (header_end + 4, content_length);
            }
        };
        while bytes.len() < header_end + content_length {
            let count = stream.read(&mut buffer).unwrap();
            bytes.extend_from_slice(&buffer[..count]);
        }

        let request_line = String::from_utf8_lossy(&bytes)
            .lines()
            .next()
            .unwrap()
            .to_string();
        let path = request_line.split_whitespace().nth(1).unwrap().to_string();
        let payload =
            serde_json::from_slice(&bytes[header_end..header_end + content_length]).unwrap();
        (path, payload)
    }

    fn mock_capture_server() -> (
        String,
        mpsc::Receiver<(String, serde_json::Value)>,
        Arc<AtomicBool>,
        thread::JoinHandle<()>,
    ) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let address = listener.local_addr().unwrap();
        let (sender, receiver) = mpsc::channel();
        let stop = Arc::new(AtomicBool::new(false));
        let server_stop = Arc::clone(&stop);
        let server = thread::spawn(move || {
            while !server_stop.load(Ordering::Acquire) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        stream.set_nonblocking(false).unwrap();
                        let request = read_capture_request(&mut stream);
                        let _ = sender.send(request);
                        let response = b"{\"status\":\"ok\"}";
                        let header = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            response.len()
                        );
                        stream.write_all(header.as_bytes()).unwrap();
                        stream.write_all(response).unwrap();
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });
        (format!("http://{address}"), receiver, stop, server)
    }

    async fn test_client(host: String, consent: Arc<AtomicBool>) -> posthog::Client {
        let live_consent = Arc::clone(&consent);
        let options = ClientOptionsBuilder::default()
            .api_key("phc_local_fake".to_string())
            .host(host)
            .disable_geoip(true)
            .is_server(false)
            .flush_interval_ms(60_000u64)
            .shutdown_timeout_ms(100u64)
            .before_send(move |event| sanitize_event(event, &live_consent))
            .build()
            .unwrap();
        client(options).await
    }

    fn temporary_directory() -> PathBuf {
        std::env::temp_dir().join(format!("fable-analytics-test-{}", Uuid::new_v4()))
    }

    fn assert_wire_event_has_only_sdk_fields(event: &serde_json::Value) {
        let actual = event
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect::<BTreeSet<_>>();
        let expected = [
            "distinct_id",
            "event",
            "options",
            "properties",
            "timestamp",
            "uuid",
        ]
        .into_iter()
        .collect::<BTreeSet<_>>();
        assert_eq!(actual, expected);
    }

    #[test]
    fn installation_identity_is_created_once_and_reused() {
        let directory = temporary_directory();
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("installation-id");

        let first = load_or_create_installation_id(&path).unwrap();
        let after_restart = load_or_create_installation_id(&path).unwrap();

        assert_eq!(first, after_restart);
        assert_eq!(first.get_version_num(), 4);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn malformed_identity_is_replaced_with_a_persisted_v4_uuid() {
        let directory = temporary_directory();
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("installation-id");
        fs::write(&path, "not a UUID").unwrap();

        let regenerated = load_or_create_installation_id(&path).unwrap();

        assert_eq!(regenerated.get_version_num(), 4);
        assert_eq!(fs::read_to_string(&path).unwrap(), regenerated.to_string());
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn heartbeat_allowlist_removes_enriched_properties_and_keeps_geoip_disabled() {
        let mut event = Event::new("fable_app_heartbeat", "installation-id");
        event.insert_prop("release_channel", "beta").unwrap();
        event.insert_prop("$geoip_disable", false).unwrap();
        event.insert_prop("$os", "Windows").unwrap();
        event.insert_prop("$os_version", "test").unwrap();
        event.insert_prop("$is_server", true).unwrap();
        event.insert_prop("$device_id", "device").unwrap();

        let sanitized = sanitize_event(event, &AtomicBool::new(true)).unwrap();

        assert_eq!(
            sanitized.properties(),
            &[
                ("$geoip_disable".to_string(), json!(true)),
                ("release_channel".to_string(), json!("beta")),
            ]
            .into_iter()
            .collect()
        );
        assert_eq!(sanitized.options()["process_person_profile"], json!(false));
    }

    #[test]
    fn disabled_consent_drops_events_at_the_send_gate() {
        let event = Event::new("fable_app_heartbeat", "installation-id");

        assert!(sanitize_event(event, &AtomicBool::new(false)).is_none());
    }

    #[test]
    fn minecraft_runtime_is_reported_as_positive_whole_seconds_only() {
        assert_eq!(
            duration_seconds_from_runtime(Duration::from_secs(90)),
            Some(90)
        );
        assert_eq!(
            duration_seconds_from_runtime(Duration::from_millis(999)),
            None
        );
        assert_eq!(duration_seconds_from_runtime(Duration::ZERO), None);
    }

    #[tokio::test]
    async fn heartbeat_schedule_starts_immediately_repeats_and_stops_cleanly() {
        let count = Arc::new(AtomicUsize::new(0));
        let schedule_count = Arc::clone(&count);
        let shutdown = tokio_util::sync::CancellationToken::new();
        let schedule_shutdown = shutdown.clone();
        let schedule = tokio::spawn(async move {
            run_heartbeat_schedule(Duration::from_millis(25), schedule_shutdown, move || {
                schedule_count.fetch_add(1, Ordering::SeqCst);
            })
            .await;
        });

        tokio::time::timeout(Duration::from_millis(100), async {
            while count.load(Ordering::SeqCst) == 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert_eq!(count.load(Ordering::SeqCst), 1);
        tokio::time::timeout(Duration::from_millis(250), async {
            while count.load(Ordering::SeqCst) < 2 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("heartbeat should repeat before shutdown");
        let before_shutdown = count.load(Ordering::SeqCst);
        assert!(before_shutdown >= 2);
        shutdown.cancel();
        schedule.await.unwrap();
        tokio::time::sleep(Duration::from_millis(35)).await;
        assert_eq!(count.load(Ordering::SeqCst), before_shutdown);
    }

    #[test]
    fn unknown_events_and_invalid_channels_are_rejected() {
        let unknown = Event::new("unexpected_event", "installation-id");
        assert!(sanitize_event(unknown, &AtomicBool::new(true)).is_none());

        let mut invalid_channel = Event::new("fable_app_heartbeat", "installation-id");
        invalid_channel
            .insert_prop("release_channel", "preview")
            .unwrap();
        assert!(sanitize_event(invalid_channel, &AtomicBool::new(true)).is_none());
    }

    #[tokio::test]
    async fn queued_events_are_dropped_on_opt_out_and_do_not_return_after_re_enable() {
        let (host, received, stop, server) = mock_capture_server();
        let consent = Arc::new(AtomicBool::new(true));
        let installation_id = Uuid::new_v4().to_string();
        let client = test_client(host, Arc::clone(&consent)).await;

        let mut queued = Event::new("fable_app_heartbeat", installation_id.as_str());
        queued.insert_prop("release_channel", "beta").unwrap();
        client.capture(queued);
        consent.store(false, Ordering::Release);
        client.flush().await;
        assert!(received.try_recv().is_err());

        consent.store(true, Ordering::Release);
        let mut new_event = Event::new("fable_app_heartbeat", installation_id.as_str());
        new_event.insert_prop("release_channel", "stable").unwrap();
        new_event.insert_prop("$os", "must-not-ship").unwrap();
        new_event
            .insert_prop("$os_version", "must-not-ship")
            .unwrap();
        new_event
            .insert_prop("$is_server", "must-not-ship")
            .unwrap();
        new_event
            .insert_prop("$device_id", "must-not-ship")
            .unwrap();
        new_event.insert_prop("$ip", "must-not-ship").unwrap();
        new_event
            .insert_prop("$geoip_city_name", "must-not-ship")
            .unwrap();
        new_event.insert_prop("username", "must-not-ship").unwrap();
        client.capture(new_event);
        client.flush().await;

        let (path, payload) = received.recv_timeout(Duration::from_secs(2)).unwrap();
        assert_eq!(path, "/i/v1/analytics/events");
        let events = payload["batch"].as_array().unwrap();
        assert_eq!(events.len(), 1);
        assert_wire_event_has_only_sdk_fields(&events[0]);
        assert_eq!(events[0]["event"], "fable_app_heartbeat");
        assert_eq!(events[0]["distinct_id"], installation_id);
        assert!(events[0]["timestamp"]
            .as_str()
            .is_some_and(|value| { value.contains('T') && value.ends_with('Z') }));
        assert_eq!(
            events[0]["properties"],
            json!({
                "release_channel": "stable",
                "$geoip_disable": true
            })
        );
        assert_eq!(
            events[0]["options"],
            json!({"process_person_profile": false})
        );
        assert!(received.try_recv().is_err());

        let mut session = Event::new("minecraft_session_ended", installation_id.as_str());
        session.insert_prop("duration_seconds", 5400).unwrap();
        session
            .insert_prop("release_channel", release_channel())
            .unwrap();
        client.capture(session);
        client.flush().await;
        let (path, payload) = received.recv_timeout(Duration::from_secs(2)).unwrap();
        assert_eq!(path, "/i/v1/analytics/events");
        let events = payload["batch"].as_array().unwrap();
        assert_eq!(events.len(), 1);
        assert_wire_event_has_only_sdk_fields(&events[0]);
        assert_eq!(events[0]["event"], "minecraft_session_ended");
        assert_eq!(events[0]["distinct_id"], installation_id);
        assert!(events[0]["timestamp"]
            .as_str()
            .is_some_and(|value| { value.contains('T') && value.ends_with('Z') }));
        assert_eq!(
            events[0]["properties"],
            json!({
                "duration_seconds": 5400,
                "release_channel": release_channel(),
                "$geoip_disable": true
            })
        );
        assert_eq!(
            events[0]["options"],
            json!({"process_person_profile": false})
        );
        assert!(received.try_recv().is_err());

        client.shutdown().await;
        stop.store(true, Ordering::Release);
        server.join().unwrap();
    }
}
