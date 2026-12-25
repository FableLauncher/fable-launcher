// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use std::future::Future;
use std::time::Duration;

use tauri::{AppHandle, Emitter};
use tokio::sync::watch;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

const ACCOUNT_REFRESH_INTERVAL: Duration = Duration::from_secs(120);
const MANAGED_VERSION_REFRESH_INTERVAL: Duration = Duration::from_secs(60 * 60 * 6);
const UPDATER_CHECK_INTERVAL: Duration = Duration::from_secs(60 * 60 * 6);

pub(crate) struct BackgroundServices {
    cancellation: CancellationToken,
    automatic_update_checks_enabled: watch::Sender<bool>,
}

impl BackgroundServices {
    pub(crate) fn start(app: AppHandle, automatic_update_checks_enabled: bool) -> Self {
        let cancellation = CancellationToken::new();
        let (updater_enabled, updater_enabled_receiver) =
            watch::channel(automatic_update_checks_enabled);

        let account_app = app.clone();
        let account_cancellation = cancellation.clone();
        tauri::async_runtime::spawn(async move {
            run_periodic_schedule(
                account_cancellation,
                ACCOUNT_REFRESH_INTERVAL,
                ACCOUNT_REFRESH_INTERVAL,
                move || {
                    let app = account_app.clone();
                    async move {
                        match crate::auth::get_account_state(app.clone()).await {
                            Ok(state) => {
                                if let Err(error) = app.emit("account-state-updated", state) {
                                    eprintln!("Unable to publish refreshed account state: {error}");
                                }
                            }
                            Err(error) => {
                                eprintln!("Background Microsoft account refresh failed: {error}");
                            }
                        }
                    }
                },
            )
            .await;
        });

        let managed_app = app.clone();
        let managed_cancellation = cancellation.clone();
        tauri::async_runtime::spawn(async move {
            run_periodic_schedule(
                managed_cancellation,
                MANAGED_VERSION_REFRESH_INTERVAL,
                MANAGED_VERSION_REFRESH_INTERVAL,
                move || {
                    let app = managed_app.clone();
                    async move {
                        match crate::instances::refresh_managed_minecraft_versions(app.clone())
                            .await
                        {
                            Ok(instances) => {
                                if let Err(error) =
                                    app.emit("managed-minecraft-versions-updated", instances)
                                {
                                    eprintln!(
                                        "Unable to publish refreshed managed Minecraft versions: {error}"
                                    );
                                }
                            }
                            Err(error) => {
                                eprintln!(
                                    "Background managed Minecraft version refresh failed: {error}"
                                );
                            }
                        }
                    }
                },
            )
            .await;
        });

        let updater_app = app;
        let updater_cancellation = cancellation.clone();
        tauri::async_runtime::spawn(async move {
            run_update_schedule(
                updater_cancellation,
                updater_enabled_receiver,
                UPDATER_CHECK_INTERVAL,
                move || {
                    let app = updater_app.clone();
                    async move {
                        let progress =
                            crate::github_updater::check_for_inno_updates(app.clone()).await;
                        if progress.status == "failed" {
                            eprintln!(
                                "Background launcher update check failed: {}",
                                progress.error_code.as_deref().unwrap_or("unknown")
                            );
                        }
                    }
                },
            )
            .await;
        });

        Self {
            cancellation,
            automatic_update_checks_enabled: updater_enabled,
        }
    }

    pub(crate) fn set_automatic_update_checks_enabled(&self, enabled: bool) {
        self.automatic_update_checks_enabled.send_replace(enabled);
    }

    pub(crate) fn shutdown(&self) {
        self.cancellation.cancel();
    }
}

fn next_deadline(completed_at: Instant, interval: Duration) -> Instant {
    completed_at + interval
}

fn initial_update_deadline(
    enabled: bool,
    started_at: Instant,
    interval: Duration,
) -> Option<Instant> {
    enabled.then(|| next_deadline(started_at, interval))
}

async fn run_periodic_schedule<F, Fut>(
    cancellation: CancellationToken,
    initial_delay: Duration,
    interval: Duration,
    mut operation: F,
) where
    F: FnMut() -> Fut,
    Fut: Future<Output = ()>,
{
    tokio::select! {
        _ = cancellation.cancelled() => return,
        _ = tokio::time::sleep(initial_delay) => {}
    }

    loop {
        if cancellation.is_cancelled() {
            return;
        }
        operation().await;
        if cancellation.is_cancelled() {
            return;
        }
        tokio::select! {
            _ = cancellation.cancelled() => return,
            _ = tokio::time::sleep_until(next_deadline(Instant::now(), interval)) => {}
        }
    }
}

async fn run_update_schedule<F, Fut>(
    cancellation: CancellationToken,
    mut enabled: watch::Receiver<bool>,
    interval: Duration,
    mut check: F,
) where
    F: FnMut() -> Fut,
    Fut: Future<Output = ()>,
{
    let mut deadline = initial_update_deadline(*enabled.borrow(), Instant::now(), interval);
    loop {
        if cancellation.is_cancelled() {
            return;
        }
        if !*enabled.borrow() {
            deadline = None;
            tokio::select! {
                _ = cancellation.cancelled() => return,
                changed = enabled.changed() => {
                    if changed.is_err() {
                        return;
                    }
                    if *enabled.borrow_and_update() {
                        deadline = Some(Instant::now());
                    }
                }
            }
            continue;
        }

        let due = deadline.unwrap_or_else(Instant::now);
        tokio::select! {
            _ = cancellation.cancelled() => return,
            changed = enabled.changed() => {
                if changed.is_err() {
                    return;
                }
                let was_enabled = deadline.is_some();
                if *enabled.borrow_and_update() {
                    if !was_enabled {
                        deadline = Some(Instant::now());
                    }
                } else {
                    deadline = None;
                }
            }
            _ = tokio::time::sleep_until(due) => {
                if !*enabled.borrow() {
                    deadline = None;
                    continue;
                }
                check().await;
                deadline = Some(next_deadline(Instant::now(), interval));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        initial_update_deadline, next_deadline, run_periodic_schedule, run_update_schedule,
    };
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };
    use std::time::Duration;
    use tokio::sync::watch;
    use tokio::time::Instant;
    use tokio_util::sync::CancellationToken;

    #[test]
    fn resuming_after_a_missed_deadline_schedules_from_completion() {
        let interval = Duration::from_secs(6 * 60 * 60);
        let completed = Instant::now() + Duration::from_secs(24 * 60 * 60);

        assert_eq!(next_deadline(completed, interval), completed + interval);
    }

    #[test]
    fn enabled_updater_waits_for_the_first_periodic_deadline() {
        let interval = Duration::from_secs(6 * 60 * 60);
        let started = Instant::now();

        assert_eq!(
            initial_update_deadline(true, started, interval),
            Some(started + interval)
        );
        assert_eq!(initial_update_deadline(false, started, interval), None);
    }

    #[tokio::test]
    async fn periodic_work_waits_until_its_deadline_and_stops_on_shutdown() {
        let cancellation = CancellationToken::new();
        let calls = Arc::new(AtomicUsize::new(0));
        let task_calls = Arc::clone(&calls);
        let task_cancellation = cancellation.clone();
        let task = tokio::spawn(async move {
            run_periodic_schedule(
                task_cancellation,
                Duration::from_millis(30),
                Duration::from_millis(30),
                move || {
                    let calls = Arc::clone(&task_calls);
                    async move {
                        calls.fetch_add(1, Ordering::SeqCst);
                    }
                },
            )
            .await;
        });

        tokio::time::sleep(Duration::from_millis(10)).await;
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        tokio::time::timeout(Duration::from_millis(100), async {
            while calls.load(Ordering::SeqCst) == 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("the first scheduled operation should run");

        cancellation.cancel();
        tokio::time::timeout(Duration::from_millis(100), task)
            .await
            .expect("cancellation should stop the schedule")
            .expect("the scheduler task should not panic");
    }

    #[tokio::test]
    async fn updater_schedule_runs_on_enable_and_stops_when_disabled() {
        let cancellation = CancellationToken::new();
        let task_cancellation = cancellation.clone();
        let (enabled, receiver) = watch::channel(false);
        let calls = Arc::new(AtomicUsize::new(0));
        let task_calls = Arc::clone(&calls);
        let task = tokio::spawn(async move {
            run_update_schedule(
                task_cancellation,
                receiver,
                Duration::from_millis(20),
                move || {
                    let calls = Arc::clone(&task_calls);
                    async move {
                        calls.fetch_add(1, Ordering::SeqCst);
                    }
                },
            )
            .await;
        });

        tokio::time::sleep(Duration::from_millis(10)).await;
        assert_eq!(calls.load(Ordering::SeqCst), 0);

        enabled
            .send(true)
            .expect("the scheduler should be listening");
        tokio::time::timeout(Duration::from_millis(100), async {
            while calls.load(Ordering::SeqCst) == 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("enabling automatic checks should wake the scheduler");

        enabled
            .send(false)
            .expect("the scheduler should still be listening");
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        enabled
            .send(true)
            .expect("the scheduler should still be listening");
        tokio::time::timeout(Duration::from_millis(100), async {
            while calls.load(Ordering::SeqCst) == 1 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("re-enabling automatic checks should run a fresh check");

        cancellation.cancel();
        tokio::time::timeout(Duration::from_millis(100), task)
            .await
            .expect("cancellation should stop the schedule")
            .expect("the scheduler task should not panic");
    }
}
