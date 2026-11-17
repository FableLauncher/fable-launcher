// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use std::io::Read;
use std::process::{Command, Output, Stdio};
use std::thread;
use std::time::{Duration, Instant};

const MAX_CAPTURE_BYTES: usize = 256 * 1024;
const LOG_OUTPUT_CHARS: usize = 2048;

pub(crate) fn configure_background_command(command: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    #[cfg(not(windows))]
    let _ = command;
}

pub(crate) fn run_command_with_timeout(
    command: &mut Command,
    operation: &str,
    caller: &str,
    timeout: Duration,
) -> std::io::Result<Output> {
    configure_background_command(command);
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let program = command.get_program().to_string_lossy().into_owned();
    let arguments = command
        .get_args()
        .map(|argument| format!("{:?}", argument.to_string_lossy()))
        .collect::<Vec<_>>()
        .join(" ");
    let working_directory = command
        .get_current_dir()
        .map(|path| path.to_string_lossy().into_owned())
        .unwrap_or_else(|| "<inherited>".to_string());
    eprintln!(
        "Process start: operation={operation} executable={program:?} arguments=[{arguments}] cwd={working_directory:?} source={caller} timeout={}s retry=0",
        timeout.as_secs()
    );

    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            eprintln!(
                "Process final failure: operation={operation} executable={program:?} source={caller} retry=0 error={error}"
            );
            return Err(error);
        }
    };
    let stdout = child.stdout.take().expect("stdout was piped");
    let stderr = child.stderr.take().expect("stderr was piped");
    let stdout_reader = thread::spawn(move || read_capped(stdout));
    let stderr_reader = thread::spawn(move || read_capped(stderr));
    let deadline = Instant::now() + timeout;
    let mut timed_out = false;
    let mut wait_error = None;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if Instant::now() >= deadline => {
                timed_out = true;
                if let Err(error) = child.kill() {
                    eprintln!(
                        "Process timeout kill failed: operation={operation} executable={program:?} source={caller} error={error}"
                    );
                }
                break wait_for_exit_bounded(&mut child, Duration::from_secs(5));
            }
            Ok(None) => thread::sleep(Duration::from_millis(25)),
            Err(error) => {
                wait_error = Some(error);
                if let Err(kill_error) = child.kill() {
                    eprintln!(
                        "Process wait-error termination failed: operation={operation} executable={program:?} source={caller} error={kill_error}"
                    );
                }
                break wait_for_exit_bounded(&mut child, Duration::from_secs(5));
            }
        }
    };
    if status.is_none() {
        let error = wait_error.unwrap_or_else(|| {
            std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "The subprocess did not exit after termination was requested.",
            )
        });
        eprintln!(
            "Process final failure: operation={operation} executable={program:?} source={caller} retry=0 timeout={}s exit_code=<unavailable> error={error}",
            timeout.as_secs()
        );
        return Err(error);
    }
    if let Some(error) = wait_error {
        eprintln!(
            "Process final failure: operation={operation} executable={program:?} source={caller} retry=0 wait_error={error}"
        );
        return Err(error);
    }
    let status = status.expect("subprocess status was checked");
    let stdout = match stdout_reader.join() {
        Ok(stdout) => stdout,
        Err(_) => {
            eprintln!(
                "Process final failure: operation={operation} executable={program:?} source={caller} retry=0 error=stdout reader panicked"
            );
            return Err(std::io::Error::other(
                "The subprocess stdout reader failed unexpectedly.",
            ));
        }
    };
    let stderr = match stderr_reader.join() {
        Ok(stderr) => stderr,
        Err(_) => {
            eprintln!(
                "Process final failure: operation={operation} executable={program:?} source={caller} retry=0 error=stderr reader panicked"
            );
            return Err(std::io::Error::other(
                "The subprocess stderr reader failed unexpectedly.",
            ));
        }
    };
    let output = Output {
        status,
        stdout,
        stderr,
    };
    let stdout_log = bounded_log_text(&output.stdout);
    let stderr_log = bounded_log_text(&output.stderr);

    if timed_out {
        eprintln!(
            "Process final failure: operation={operation} executable={program:?} source={caller} retry=0 timeout={}s exit_code={:?} stdout={stdout_log:?} stderr={stderr_log:?}",
            timeout.as_secs(),
            output.status.code()
        );
        return Err(std::io::Error::new(
            std::io::ErrorKind::TimedOut,
            format!(
                "{operation} exceeded its {} second timeout",
                timeout.as_secs()
            ),
        ));
    }

    eprintln!(
        "Process exit: operation={operation} executable={program:?} source={caller} retry=0 exit_code={:?} success={} stdout={stdout_log:?} stderr={stderr_log:?}",
        output.status.code(),
        output.status.success()
    );
    if !output.status.success() {
        eprintln!(
            "Process final failure: operation={operation} executable={program:?} source={caller} retry=0"
        );
    } else {
        eprintln!(
            "Process final success: operation={operation} executable={program:?} source={caller} retry=0"
        );
    }
    Ok(output)
}

fn wait_for_exit_bounded(
    child: &mut std::process::Child,
    grace_period: Duration,
) -> Option<std::process::ExitStatus> {
    let deadline = Instant::now() + grace_period;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Some(status),
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(25)),
            Ok(None) | Err(_) => return None,
        }
    }
}

fn read_capped(mut reader: impl Read) -> Vec<u8> {
    let mut captured = Vec::new();
    let mut buffer = [0u8; 8192];
    loop {
        match reader.read(&mut buffer) {
            Ok(0) | Err(_) => break,
            Ok(count) => {
                let remaining = MAX_CAPTURE_BYTES.saturating_sub(captured.len());
                captured.extend_from_slice(&buffer[..count.min(remaining)]);
            }
        }
    }
    captured
}

fn bounded_log_text(bytes: &[u8]) -> String {
    let mut text = String::from_utf8_lossy(bytes).into_owned();
    if text.len() > LOG_OUTPUT_CHARS {
        let mut boundary = LOG_OUTPUT_CHARS;
        while !text.is_char_boundary(boundary) {
            boundary -= 1;
        }
        text.truncate(boundary);
        text.push_str("...<truncated>");
    }
    text
}

#[cfg(test)]
mod tests {
    use super::run_command_with_timeout;
    use std::time::Duration;
    use std::{process::Command, thread};

    #[test]
    fn subprocess_test_child() {
        match std::env::var("FABLE_PROCESS_TEST_MODE").as_deref() {
            Ok("sleep") => thread::sleep(Duration::from_secs(2)),
            Ok("output") => {
                println!("captured child stdout");
                eprintln!("captured child stderr");
            }
            _ => {}
        }
    }

    #[test]
    fn captures_output_and_enforces_a_finite_timeout() {
        let test_binary =
            std::env::current_exe().expect("test executable path should be available");
        let mut successful_child = Command::new(&test_binary);
        successful_child
            .args([
                "--exact",
                "system::process::tests::subprocess_test_child",
                "--nocapture",
            ])
            .env("FABLE_PROCESS_TEST_MODE", "output");
        let output = run_command_with_timeout(
            &mut successful_child,
            "process-output-test",
            "system::process::tests::captures_output_and_enforces_a_finite_timeout",
            Duration::from_secs(5),
        )
        .expect("successful test child should exit normally");
        assert!(output.status.success());
        assert!(String::from_utf8_lossy(&output.stdout).contains("captured child stdout"));
        assert!(String::from_utf8_lossy(&output.stderr).contains("captured child stderr"));

        let mut hanging_child = Command::new(test_binary);
        hanging_child
            .args([
                "--exact",
                "system::process::tests::subprocess_test_child",
                "--nocapture",
            ])
            .env("FABLE_PROCESS_TEST_MODE", "sleep");
        let error = run_command_with_timeout(
            &mut hanging_child,
            "process-timeout-test",
            "system::process::tests::captures_output_and_enforces_a_finite_timeout",
            Duration::from_millis(250),
        )
        .expect_err("hanging test child must be stopped at its timeout");
        assert_eq!(error.kind(), std::io::ErrorKind::TimedOut);
    }
}
