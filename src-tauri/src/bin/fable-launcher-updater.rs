// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use fable_launcher_lib::manual_installation::{
    is_real_directory, normalize_windows_path, registered_manual_installation_directory,
    registered_nsis_installation_directory, same_path, same_windows_path, MANUAL_INSTALLATION_ID,
    PRODUCT_ID,
};
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

const LAUNCHER_EXIT_TIMEOUT: Duration = Duration::from_secs(120);
const INSTALLER_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const MAX_INSTALLER_SIZE: u64 = 512 * 1024 * 1024;
const RUNNER_DIRECTORY: &str = "inno-update\\runners";
const LEGACY_INSTALLATION_DIRECTORY: &str = "Fable Launcher Manual";
const CORRECT_INSTALLATION_DIRECTORY: &str = "Fable Launcher";

#[derive(Debug, Clone)]
struct UpdateRequest {
    installer_path: PathBuf,
    installer_sha256: String,
    installer_size: u64,
    version: String,
    channel: String,
    target_directory: PathBuf,
    launcher_pid: u32,
    launcher_creation_time: u64,
    launcher_ready_path: PathBuf,
    installer_log: PathBuf,
}

fn main() {
    if let Err(message) = run() {
        eprintln!("Inno update failed: {message}");
        notify_failure(&message);
        std::process::exit(1);
    }
}

fn run() -> Result<(), String> {
    let request = parse_request(env::args_os().skip(1))?;
    let target = validate_manual_installation(&request.target_directory)?;
    let helper = env::current_exe().map_err(io_message)?;
    validate_helper_location(&helper)?;
    validate_launcher_ready_path(&helper, &request.launcher_ready_path)?;
    let staging_root = updates_staging_directory(&request.version)?;
    validate_staged_installer(&request, &staging_root)?;
    validate_installer_log(&request.installer_log)?;
    let launcher = match open_launcher_process(
        request.launcher_pid,
        request.launcher_creation_time,
        &target,
    ) {
        Ok(launcher) => launcher,
        Err(error) => {
            write_launcher_ready_status(&request.launcher_ready_path, &format!("error:{error}"))?;
            return Err(error);
        }
    };
    write_launcher_ready_status(&request.launcher_ready_path, "ready")?;
    let mut host = SystemUpdateHost {
        original_target: target.clone(),
        target,
        request,
        launcher,
    };
    run_update_sequence(&mut host)
}

fn parse_request(
    mut arguments: impl Iterator<Item = std::ffi::OsString>,
) -> Result<UpdateRequest, String> {
    let mut values = std::collections::HashMap::new();
    while let Some(argument) = arguments.next() {
        let key = argument
            .to_str()
            .and_then(|value| value.strip_prefix("--"))
            .ok_or_else(|| "The updater received an invalid argument.".to_string())?;
        let value = arguments
            .next()
            .ok_or_else(|| "The updater received an incomplete argument.".to_string())?;
        if values.insert(key.to_string(), value).is_some() {
            return Err("The updater received a duplicate argument.".to_string());
        }
    }
    fn take(
        values: &mut std::collections::HashMap<String, std::ffi::OsString>,
        name: &str,
    ) -> Result<std::ffi::OsString, String> {
        values
            .remove(name)
            .ok_or_else(|| format!("The updater is missing its {name} argument."))
    }
    fn take_string(
        values: &mut std::collections::HashMap<String, std::ffi::OsString>,
        name: &str,
    ) -> Result<String, String> {
        take(values, name)?
            .into_string()
            .map_err(|_| format!("The updater's {name} argument is not valid text."))
    }
    fn take_path(
        values: &mut std::collections::HashMap<String, std::ffi::OsString>,
        name: &str,
    ) -> Result<PathBuf, String> {
        Ok(PathBuf::from(take(values, name)?))
    }
    let installer_path = take_path(&mut values, "installer")?;
    let installer_sha256 = take_string(&mut values, "sha256")?;
    let installer_size = take_string(&mut values, "size")?
        .parse::<u64>()
        .map_err(|_| "The installer size argument is invalid.".to_string())?;
    let version = take_string(&mut values, "version")?;
    let channel = take_string(&mut values, "channel")?;
    let target_directory = take_path(&mut values, "target")?;
    let launcher_pid = take_string(&mut values, "launcher-pid")?
        .parse::<u32>()
        .map_err(|_| "The launcher process ID is invalid.".to_string())?;
    let launcher_creation_time = take_string(&mut values, "launcher-created")?
        .parse::<u64>()
        .map_err(|_| "The launcher process identity is invalid.".to_string())?;
    let launcher_ready_path = take_path(&mut values, "launcher-ready")?;
    let installer_log = take_path(&mut values, "installer-log")?;
    if !values.is_empty() {
        return Err("The updater received an unexpected argument.".to_string());
    }
    Ok(UpdateRequest {
        installer_path,
        installer_sha256,
        installer_size,
        version,
        channel,
        target_directory,
        launcher_pid,
        launcher_creation_time,
        launcher_ready_path,
        installer_log,
    })
}

fn validate_helper_location(helper: &Path) -> Result<(), String> {
    let app_data = application_data_directory()?;
    let runner_root = app_data.join(RUNNER_DIRECTORY);
    let helper = fs::canonicalize(helper).map_err(io_message)?;
    let runner_root = fs::canonicalize(runner_root).map_err(io_message)?;
    if !helper.starts_with(runner_root)
        || helper.file_name().and_then(|value| value.to_str()) != Some("fable-launcher-updater.exe")
    {
        return Err(
            "The installer helper is not running from its protected staging directory.".to_string(),
        );
    }
    Ok(())
}

fn validate_launcher_ready_path(helper: &Path, ready_path: &Path) -> Result<(), String> {
    let helper_directory = helper
        .parent()
        .ok_or_else(|| "The installer helper directory is unavailable.".to_string())?;
    let ready_directory = ready_path
        .parent()
        .ok_or_else(|| "The launcher authentication status path is invalid.".to_string())?;
    if ready_path.file_name().and_then(|value| value.to_str())
        != Some("launcher-authenticated.status")
        || !same_path(helper_directory, ready_directory)
    {
        return Err(
            "The launcher authentication status path is outside the helper directory.".to_string(),
        );
    }
    Ok(())
}

fn write_launcher_ready_status(path: &Path, status: &str) -> Result<(), String> {
    use std::io::Write;
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|error| {
            format!(
                "Unable to publish launcher authentication status: {}",
                io_message(error)
            )
        })?;
    file.write_all(status.as_bytes())
        .and_then(|()| file.sync_all())
        .map_err(|error| {
            format!(
                "Unable to flush launcher authentication status: {}",
                io_message(error)
            )
        })
}

fn validate_manual_installation(target: &Path) -> Result<PathBuf, String> {
    if !target.is_absolute() || !is_real_directory(target) {
        return Err(
            "The registered manual installation directory is unavailable or unsafe.".to_string(),
        );
    }
    let registered = registered_manual_installation_directory().ok_or_else(|| {
        "The registered manual Fable Launcher installation was not found.".to_string()
    })?;
    if !same_path(target, &registered)
        || registered_nsis_installation_directory()
            .is_some_and(|nsis| same_path(&registered, &nsis))
    {
        return Err(
            "The updater target is not the registered manual Fable Launcher installation."
                .to_string(),
        );
    }
    Ok(fs::canonicalize(target).map_err(io_message)?)
}

fn validate_staged_installer(
    request: &UpdateRequest,
    staging_root: &Path,
) -> Result<PathBuf, String> {
    if request.channel != env!("FABLE_UPDATE_CHANNEL")
        || !matches!(request.channel.as_str(), "beta" | "stable")
    {
        return Err("The installer channel does not match this launcher.".to_string());
    }
    let installed = semver::Version::parse(env!("CARGO_PKG_VERSION"))
        .map_err(|_| "The installed launcher version is invalid.".to_string())?;
    let requested = semver::Version::parse(&request.version)
        .map_err(|_| "The installer version is invalid.".to_string())?;
    if requested <= installed {
        return Err("The installer does not contain a newer launcher version.".to_string());
    }
    if request.installer_size == 0
        || request.installer_size > MAX_INSTALLER_SIZE
        || !valid_sha256(&request.installer_sha256)
    {
        return Err("The installer size or SHA-256 metadata is invalid.".to_string());
    }
    let expected_filename = expected_installer_filename(&request.version, &request.channel)
        .ok_or_else(|| "The installer channel is invalid.".to_string())?;
    let metadata = fs::symlink_metadata(&request.installer_path).map_err(io_message)?;
    if metadata.file_type().is_symlink()
        || !metadata.is_file()
        || metadata.len() != request.installer_size
    {
        return Err(
            "The staged installer is missing, unsafe, or has an unexpected size.".to_string(),
        );
    }
    if request
        .installer_path
        .file_name()
        .and_then(|value| value.to_str())
        != Some(expected_filename.as_str())
    {
        return Err(
            "The staged installer filename does not match its version and channel.".to_string(),
        );
    }
    let canonical_root = fs::canonicalize(staging_root).map_err(io_message)?;
    let canonical_installer = fs::canonicalize(&request.installer_path).map_err(io_message)?;
    if !canonical_installer.starts_with(&canonical_root)
        || canonical_installer
            .extension()
            .and_then(|value| value.to_str())
            != Some("exe")
    {
        return Err("The staged installer is outside the approved update directory.".to_string());
    }
    let bytes = fs::read(&canonical_installer).map_err(io_message)?;
    if bytes.len() as u64 != request.installer_size
        || hex::encode(Sha256::digest(&bytes)) != request.installer_sha256
    {
        return Err("The staged installer did not match its SHA-256 checksum.".to_string());
    }
    validate_pe_windows_executable(&bytes)
        .map_err(|_| "The staged installer is not a valid Windows executable.".to_string())?;
    Ok(canonical_installer)
}

fn validate_installer_log(path: &Path) -> Result<(), String> {
    let root = application_data_directory()?
        .join("inno-update")
        .join("logs");
    let canonical_root = fs::canonicalize(&root).map_err(io_message)?;
    let parent = path
        .parent()
        .ok_or_else(|| "The installer log path is invalid.".to_string())?;
    let canonical_parent = fs::canonicalize(parent).map_err(io_message)?;
    if !canonical_parent.starts_with(canonical_root)
        || path.extension().and_then(|value| value.to_str()) != Some("log")
    {
        return Err("The installer log path is outside protected updater storage.".to_string());
    }
    Ok(())
}

fn expected_installer_filename(version: &str, channel: &str) -> Option<String> {
    match channel {
        "beta" => Some(format!("FableLauncher-{version}-Beta.exe")),
        "stable" => Some(format!("FableLauncher-{version}.exe")),
        _ => None,
    }
}

fn updates_staging_directory(version: &str) -> Result<PathBuf, String> {
    if semver::Version::parse(version).is_err() || version.contains('/') || version.contains('\\') {
        return Err("The installer version cannot be used as a staging directory.".to_string());
    }
    let local_app_data = env::var_os("LOCALAPPDATA")
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "LOCALAPPDATA is unavailable.".to_string())?;
    Ok(PathBuf::from(local_app_data)
        .join("FableLauncher")
        .join("Updates")
        .join(version))
}

fn valid_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

fn validate_pe_windows_executable(bytes: &[u8]) -> Result<(), ()> {
    if bytes.len() < 0x40 || &bytes[..2] != b"MZ" {
        return Err(());
    }
    let pe_offset = u32::from_le_bytes(bytes[0x3c..0x40].try_into().map_err(|_| ())?) as usize;
    if pe_offset.checked_add(0x1a).is_none()
        || pe_offset + 0x1a > bytes.len()
        || &bytes[pe_offset..pe_offset + 4] != b"PE\0\0"
    {
        return Err(());
    }
    let machine = u16::from_le_bytes(
        bytes[pe_offset + 4..pe_offset + 6]
            .try_into()
            .map_err(|_| ())?,
    );
    let optional_magic = u16::from_le_bytes(
        bytes[pe_offset + 24..pe_offset + 26]
            .try_into()
            .map_err(|_| ())?,
    );
    if !matches!(
        (machine, optional_magic),
        (0x014c, 0x010b) | (0x8664, 0x020b)
    ) {
        return Err(());
    }
    Ok(())
}

fn validate_pe_x64(bytes: &[u8]) -> Result<(), ()> {
    validate_pe_windows_executable(bytes)?;
    let pe_offset = u32::from_le_bytes(bytes[0x3c..0x40].try_into().map_err(|_| ())?) as usize;
    let machine = u16::from_le_bytes(
        bytes[pe_offset + 4..pe_offset + 6]
            .try_into()
            .map_err(|_| ())?,
    );
    let optional_magic = u16::from_le_bytes(
        bytes[pe_offset + 24..pe_offset + 26]
            .try_into()
            .map_err(|_| ())?,
    );
    if machine != 0x8664 || optional_magic != 0x020b {
        return Err(());
    }
    Ok(())
}

struct AuthenticatedLauncherProcess {
    #[cfg(windows)]
    handle: isize,
}

#[cfg(windows)]
impl Drop for AuthenticatedLauncherProcess {
    fn drop(&mut self) {
        unsafe { windows_sys::Win32::Foundation::CloseHandle(self.handle as _) };
    }
}

fn open_launcher_process(
    pid: u32,
    expected_creation_time: u64,
    target: &Path,
) -> Result<AuthenticatedLauncherProcess, String> {
    #[cfg(windows)]
    {
        use std::ffi::OsString;
        use std::os::windows::ffi::OsStringExt;
        use windows_sys::Win32::Foundation::{GetLastError, ERROR_INVALID_PARAMETER, FILETIME};
        use windows_sys::Win32::System::Threading::{
            GetProcessTimes, OpenProcess, QueryFullProcessImageNameW, WaitForSingleObject,
            PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
        };
        let handle = unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                0,
                pid,
            )
        };
        if handle.is_null() {
            let error = unsafe { GetLastError() };
            return if error == ERROR_INVALID_PARAMETER {
                Err(format!(
                    "The launcher process {pid} exited before image authentication."
                ))
            } else {
                Err(format!(
                    "Unable to open the launcher process (Windows error {error})."
                ))
            };
        }
        let mut created = FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        };
        let mut exited = FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        };
        let mut kernel = FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        };
        let mut user = FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        };
        let times_ok = unsafe {
            GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user) != 0
        };
        if !times_ok {
            let error = unsafe { GetLastError() };
            unsafe { windows_sys::Win32::Foundation::CloseHandle(handle) };
            return Err(format!(
                "Unable to read launcher process identity (Windows error {error})."
            ));
        }
        let actual_creation_time =
            (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime);
        if actual_creation_time != expected_creation_time {
            unsafe { windows_sys::Win32::Foundation::CloseHandle(handle) };
            return Err(
                "The launcher PID belongs to a different process than the update request."
                    .to_string(),
            );
        }
        let mut buffer = vec![0u16; 1024];
        let mut length = buffer.len() as u32;
        let path_ok =
            unsafe { QueryFullProcessImageNameW(handle, 0, buffer.as_mut_ptr(), &mut length) != 0 };
        if !path_ok {
            let query_error = unsafe { GetLastError() };
            let process_exited = unsafe { WaitForSingleObject(handle, 0) }
                == windows_sys::Win32::Foundation::WAIT_OBJECT_0;
            unsafe { windows_sys::Win32::Foundation::CloseHandle(handle) };
            return Err(process_image_query_failure_message(
                query_error,
                process_exited,
            ));
        }
        let actual_image = OsString::from_wide(&buffer[..length as usize]);
        if let Err(error) = validate_launcher_image(Path::new(&actual_image), target) {
            unsafe { windows_sys::Win32::Foundation::CloseHandle(handle) };
            return Err(error);
        }
        return Ok(AuthenticatedLauncherProcess {
            handle: handle as isize,
        });
    }
    #[cfg(not(windows))]
    {
        let _ = (pid, expected_creation_time, target);
        Err("Installer handoff is supported only on Windows.".to_string())
    }
}

fn validate_launcher_image(actual_image: &Path, target: &Path) -> Result<(), String> {
    let expected_image = target.join("fable-launcher.exe");
    if same_windows_path(actual_image, &expected_image) {
        Ok(())
    } else {
        Err(format!(
            "The launcher process image does not match the manual installation (actual: {}, expected: {}).",
            actual_image.display(),
            expected_image.display()
        ))
    }
}

fn process_image_query_failure_message(error: u32, process_exited: bool) -> String {
    if process_exited {
        format!(
            "The launcher exited before its image could be authenticated (QueryFullProcessImageNameW error {error})."
        )
    } else {
        format!(
            "Unable to verify the launcher process image (QueryFullProcessImageNameW error {error})."
        )
    }
}

trait UpdateHost {
    fn wait_for_launcher_exit(&mut self) -> Result<(), String>;
    fn prepare_installation_directory(&mut self) -> Result<(), String>;
    fn run_installer(&mut self) -> Result<(), String>;
    fn rollback_installation_directory(&mut self) -> Result<(), String>;
    fn verify_installation(&mut self) -> Result<(), String>;
    fn restart_launcher(&mut self) -> Result<(), String>;
}

fn run_update_sequence(host: &mut impl UpdateHost) -> Result<(), String> {
    host.wait_for_launcher_exit()?;
    if let Err(error) = host.prepare_installation_directory() {
        eprintln!("Skipping legacy installation directory rename: {error}");
    }
    if let Err(error) = host.run_installer() {
        if let Err(rollback_error) = host.rollback_installation_directory() {
            return Err(format!(
                "{error} The installation directory could not be restored: {rollback_error}"
            ));
        }
        return Err(error);
    }
    host.verify_installation()?;
    host.restart_launcher()
}

struct SystemUpdateHost {
    target: PathBuf,
    original_target: PathBuf,
    request: UpdateRequest,
    launcher: AuthenticatedLauncherProcess,
}

impl UpdateHost for SystemUpdateHost {
    fn wait_for_launcher_exit(&mut self) -> Result<(), String> {
        wait_for_launcher_exit(&self.launcher, LAUNCHER_EXIT_TIMEOUT)
    }

    fn prepare_installation_directory(&mut self) -> Result<(), String> {
        match maybe_rename_legacy_installation_directory(&self.target) {
            Ok(Some(destination)) => {
                eprintln!(
                    "Renamed legacy installation directory to {}.",
                    destination.display()
                );
                self.target = destination;
                Ok(())
            }
            Ok(None) => Ok(()),
            Err(error) => Err(format!("continuing at {}: {error}", self.target.display())),
        }
    }

    fn run_installer(&mut self) -> Result<(), String> {
        let installer = validate_staged_installer(
            &self.request,
            &updates_staging_directory(&self.request.version)?,
        )?;
        let mut command = Command::new(installer);
        command
            .args(["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", "/SP-"])
            .arg(inno_directory_argument(&self.target)?)
            .arg(format!("/LOG={}", self.request.installer_log.display()))
            .current_dir(&self.target)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000);
        }
        let mut installer = command.spawn().map_err(|error| {
            format!(
                "Unable to start the verified update installer (Windows error {:?}).",
                error.raw_os_error()
            )
        })?;
        wait_for_installer_process(&mut installer, INSTALLER_TIMEOUT)
    }

    fn rollback_installation_directory(&mut self) -> Result<(), String> {
        if same_path(&self.target, &self.original_target) {
            return Ok(());
        }
        rename_directory_without_replacing(&self.target, &self.original_target).map_err(
            |error| {
                format!(
                    "Unable to restore {}: {}",
                    self.original_target.display(),
                    io_message(error)
                )
            },
        )?;
        self.target.clone_from(&self.original_target);
        Ok(())
    }

    fn verify_installation(&mut self) -> Result<(), String> {
        postflight(&self.target, &self.request.version)
    }

    fn restart_launcher(&mut self) -> Result<(), String> {
        let executable = self.target.join("fable-launcher.exe");
        Command::new(&executable)
            .current_dir(&self.target)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map(|_| ())
            .map_err(|error| {
                format!(
                    "The verified launcher could not be restarted (Windows error {:?}).",
                    error.raw_os_error()
                )
            })
    }
}

fn inno_directory_argument(target: &Path) -> Result<String, String> {
    let normal_path = normalize_windows_path(target)?;
    let normal_path = normal_path.to_str().ok_or_else(|| {
        "The installation path cannot be passed to the update installer.".to_string()
    })?;
    Ok(format!("/DIR={normal_path}"))
}

fn maybe_rename_legacy_installation_directory(target: &Path) -> Result<Option<PathBuf>, String> {
    if target.file_name().and_then(|name| name.to_str()) != Some(LEGACY_INSTALLATION_DIRECTORY) {
        return Ok(None);
    }
    if !is_real_directory(target) {
        return Err("The legacy installation path is not a regular directory.".to_string());
    }
    let parent = target
        .parent()
        .ok_or_else(|| "The legacy installation directory has no parent.".to_string())?;
    let destination = parent.join(CORRECT_INSTALLATION_DIRECTORY);
    match fs::symlink_metadata(&destination) {
        Ok(_) => {
            return Err(format!(
                "The destination directory already exists: {}",
                destination.display()
            ));
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(format!(
                "Unable to inspect the destination directory: {}",
                io_message(error)
            ));
        }
    }
    rename_directory_without_replacing(target, &destination).map_err(|error| {
        format!(
            "Unable to rename the legacy installation directory: {}",
            io_message(error)
        )
    })?;
    Ok(Some(destination))
}

#[cfg(windows)]
fn rename_directory_without_replacing(source: &Path, destination: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::MoveFileW;

    let source = source
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect::<Vec<_>>();
    let destination = destination
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect::<Vec<_>>();
    if unsafe { MoveFileW(source.as_ptr(), destination.as_ptr()) } == 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(not(windows))]
fn rename_directory_without_replacing(source: &Path, destination: &Path) -> std::io::Result<()> {
    fs::rename(source, destination)
}

fn wait_for_launcher_exit(
    launcher: &AuthenticatedLauncherProcess,
    timeout: Duration,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{WAIT_OBJECT_0, WAIT_TIMEOUT};
        use windows_sys::Win32::System::Threading::WaitForSingleObject;
        let timeout_ms = timeout.as_millis().min(u32::MAX as u128) as u32;
        match unsafe { WaitForSingleObject(launcher.handle as _, timeout_ms) } {
            WAIT_OBJECT_0 => Ok(()),
            WAIT_TIMEOUT => Err(format!(
                "Fable Launcher did not exit within {} seconds. The installer was not started.",
                timeout.as_secs()
            )),
            _ => Err(format!(
                "Unable to wait for Fable Launcher to close (Windows error {:?}).",
                std::io::Error::last_os_error().raw_os_error()
            )),
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (launcher, timeout);
        Err("Installer handoff is supported only on Windows.".to_string())
    }
}

fn wait_for_installer_process(
    installer: &mut std::process::Child,
    timeout: Duration,
) -> Result<(), String> {
    let deadline = Instant::now() + timeout;
    loop {
        let status = match installer.try_wait() {
            Ok(status) => status,
            Err(error) => {
                let _ = installer.kill();
                let _ = installer.wait();
                return Err(format!(
                    "Unable to inspect the update installer process: {}",
                    io_message(error)
                ));
            }
        };
        match status {
            Some(status) if status.success() => return Ok(()),
            Some(status) => {
                return Err(format!(
                    "The update installer failed with exit code {:?}.",
                    status.code()
                ));
            }
            None if Instant::now() >= deadline => {
                let _ = installer.kill();
                let _ = installer.wait();
                return Err(format!(
                    "The update installer timed out after {} seconds.",
                    timeout.as_secs()
                ));
            }
            None => std::thread::sleep(Duration::from_millis(50)),
        }
    }
}

fn postflight(target: &Path, expected_version: &str) -> Result<(), String> {
    if !registered_manual_installation_directory().is_some_and(|path| same_path(&path, target))
        || registered_nsis_installation_directory().is_some_and(|path| same_path(&path, target))
    {
        return Err(
            "The installed launcher is no longer registered at the manual installation path."
                .to_string(),
        );
    }
    if registry_value("DisplayName").as_deref() != Some("Fable Launcher")
        || registry_value("DisplayVersion").as_deref() != Some(expected_version)
    {
        return Err("The installed launcher registration does not report the expected identity and version.".to_string());
    }
    verify_launcher_binary(target, expected_version, read_installed_version)
}

fn verify_launcher_binary(
    target: &Path,
    expected_version: &str,
    read_version: impl FnOnce(&Path) -> Result<String, String>,
) -> Result<(), String> {
    let executable = target.join("fable-launcher.exe");
    let metadata = fs::symlink_metadata(&executable)
        .map_err(|_| "The installed launcher executable is missing.".to_string())?;
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err("The installed launcher executable is not a regular file.".to_string());
    }
    let bytes = fs::read(&executable)
        .map_err(|_| "The installed launcher executable could not be read.".to_string())?;
    if validate_pe_x64(&bytes).is_err() {
        return Err("The installed launcher executable is not x64.".to_string());
    }
    let actual_version = read_version(&executable)?;
    if normalize_version(&actual_version) != normalize_version(expected_version) {
        return Err(format!(
            "The installed launcher reports version {actual_version}, expected {expected_version}."
        ));
    }
    Ok(())
}

fn read_installed_version(executable: &Path) -> Result<String, String> {
    #[cfg(windows)]
    {
        use std::ffi::c_void;
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW, VS_FIXEDFILEINFO,
        };
        let path = executable
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect::<Vec<_>>();
        let size = unsafe { GetFileVersionInfoSizeW(path.as_ptr(), std::ptr::null_mut()) };
        if size == 0 {
            return Err("The installed launcher has no version resource.".to_string());
        }
        let mut buffer = vec![0u8; size as usize];
        if unsafe {
            GetFileVersionInfoW(path.as_ptr(), 0, size, buffer.as_mut_ptr().cast::<c_void>())
        } == 0
        {
            return Err("The installed launcher version resource could not be read.".to_string());
        }
        let query = wide_string("\\");
        let mut value: *mut c_void = std::ptr::null_mut();
        let mut length = 0u32;
        if unsafe {
            VerQueryValueW(
                buffer.as_ptr().cast::<c_void>(),
                query.as_ptr(),
                &mut value,
                &mut length,
            )
        } == 0
            || value.is_null()
            || length < std::mem::size_of::<VS_FIXEDFILEINFO>() as u32
        {
            return Err("The installed launcher version resource is invalid.".to_string());
        }
        let info = unsafe { &*(value as *const VS_FIXEDFILEINFO) };
        Ok(format!(
            "{}.{}.{}.{}",
            (info.dwProductVersionMS >> 16) & 0xffff,
            info.dwProductVersionMS & 0xffff,
            (info.dwProductVersionLS >> 16) & 0xffff,
            info.dwProductVersionLS & 0xffff
        ))
    }
    #[cfg(not(windows))]
    {
        let _ = executable;
        Err("Installed launcher version resources can be read only on Windows.".to_string())
    }
}

fn normalize_version(value: &str) -> String {
    let mut parts = value
        .trim()
        .strip_prefix('v')
        .unwrap_or(value.trim())
        .split('.')
        .map(str::trim)
        .collect::<Vec<_>>();
    while parts.len() > 1 && parts.last() == Some(&"0") {
        parts.pop();
    }
    parts.join(".")
}

fn registry_value(value: &str) -> Option<String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let key = format!(
            r"HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\{}_is1",
            MANUAL_INSTALLATION_ID
        );
        let windir = env::var_os("WINDIR").unwrap_or_else(|| "C:\\Windows".into());
        let reg = PathBuf::from(windir).join("System32").join("reg.exe");
        let output = Command::new(reg)
            .args(["query", &key, "/v", value])
            .creation_flags(0x08000000)
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        return stdout
            .lines()
            .find(|line| line.trim_start().starts_with(value))
            .and_then(|line| {
                line.split_once("REG_SZ")
                    .map(|(_, item)| item.trim().to_string())
            });
    }
    #[cfg(not(windows))]
    {
        let _ = value;
        None
    }
}

fn application_data_directory() -> Result<PathBuf, String> {
    let app_data = env::var_os("APPDATA")
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "APPDATA is unavailable.".to_string())?;
    Ok(PathBuf::from(app_data).join(PRODUCT_ID))
}

fn notify_failure(message: &str) {
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            MessageBoxW, MB_ICONERROR, MB_OK, MB_SETFOREGROUND,
        };
        let body = wide_string(message);
        let title = wide_string("Fable Launcher update failed");
        unsafe {
            MessageBoxW(
                std::ptr::null_mut(),
                body.as_ptr(),
                title.as_ptr(),
                MB_ICONERROR | MB_OK | MB_SETFOREGROUND,
            );
        }
    }
    #[cfg(not(windows))]
    eprintln!("Fable Launcher update failed: {message}");
}

#[cfg(windows)]
fn wide_string(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

fn io_message(error: std::io::Error) -> String {
    format!(
        "File operation failed (kind={:?}, Windows error {:?}).",
        error.kind(),
        error.raw_os_error()
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use fable_launcher_lib::manual_installation::process_creation_time;

    #[derive(Default)]
    struct FakeHost {
        events: Vec<&'static str>,
        launcher_exited: bool,
        launcher_error: Option<String>,
        prepare_error: Option<String>,
        installer_error: Option<String>,
        rollback_error: Option<String>,
        verify_error: Option<String>,
    }

    impl UpdateHost for FakeHost {
        fn wait_for_launcher_exit(&mut self) -> Result<(), String> {
            self.events.push("wait_for_launcher_exit");
            if let Some(error) = self.launcher_error.clone() {
                return Err(error);
            }
            self.launcher_exited = true;
            Ok(())
        }

        fn prepare_installation_directory(&mut self) -> Result<(), String> {
            assert!(
                self.launcher_exited,
                "installation directory cannot move before launcher exit"
            );
            self.events.push("prepare_installation_directory");
            self.prepare_error.clone().map_or(Ok(()), Err)
        }

        fn run_installer(&mut self) -> Result<(), String> {
            assert!(
                self.launcher_exited,
                "installer cannot run before launcher exit"
            );
            self.events.push("run_installer");
            self.installer_error.clone().map_or(Ok(()), Err)
        }

        fn rollback_installation_directory(&mut self) -> Result<(), String> {
            self.events.push("rollback_installation_directory");
            self.rollback_error.clone().map_or(Ok(()), Err)
        }

        fn verify_installation(&mut self) -> Result<(), String> {
            self.events.push("verify_installation");
            self.verify_error.clone().map_or(Ok(()), Err)
        }

        fn restart_launcher(&mut self) -> Result<(), String> {
            self.events.push("restart_launcher");
            Ok(())
        }
    }

    fn pe_file(x64: bool) -> Vec<u8> {
        let mut bytes = vec![0u8; 0x200];
        bytes[..2].copy_from_slice(b"MZ");
        bytes[0x3c..0x40].copy_from_slice(&(0x80u32).to_le_bytes());
        bytes[0x80..0x84].copy_from_slice(b"PE\0\0");
        let (machine, magic) = if x64 {
            (0x8664u16, 0x020bu16)
        } else {
            (0x014cu16, 0x010bu16)
        };
        bytes[0x84..0x86].copy_from_slice(&machine.to_le_bytes());
        bytes[0x98..0x9a].copy_from_slice(&magic.to_le_bytes());
        bytes
    }

    fn next_version() -> String {
        let mut version = semver::Version::parse(env!("CARGO_PKG_VERSION")).unwrap();
        version.patch += 1;
        version.to_string()
    }

    #[test]
    fn legacy_installation_directory_is_renamed_without_moving_its_parent_or_files() {
        let parent =
            std::env::temp_dir().join(format!("fable-legacy-install-{}", uuid::Uuid::new_v4()));
        let legacy = parent.join(LEGACY_INSTALLATION_DIRECTORY);
        let destination = parent.join(CORRECT_INSTALLATION_DIRECTORY);
        fs::create_dir_all(&legacy).unwrap();
        fs::write(legacy.join("fable-launcher.exe"), b"launcher").unwrap();

        let result = maybe_rename_legacy_installation_directory(&legacy).unwrap();

        assert_eq!(result, Some(destination.clone()));
        assert!(!legacy.exists());
        assert_eq!(
            fs::read(destination.join("fable-launcher.exe")).unwrap(),
            b"launcher"
        );
        fs::remove_dir_all(parent).unwrap();
    }

    #[test]
    fn correctly_named_and_custom_installation_directories_are_unchanged() {
        let parent =
            std::env::temp_dir().join(format!("fable-correct-install-{}", uuid::Uuid::new_v4()));
        let correct = parent.join(CORRECT_INSTALLATION_DIRECTORY);
        let custom = parent.join("My Fable Install");
        let near_match = parent.join("Fable Launcher Manual Backup");
        fs::create_dir_all(&correct).unwrap();
        fs::create_dir_all(&custom).unwrap();
        fs::create_dir_all(&near_match).unwrap();
        assert_eq!(
            maybe_rename_legacy_installation_directory(&correct).unwrap(),
            None
        );
        assert_eq!(
            maybe_rename_legacy_installation_directory(&custom).unwrap(),
            None
        );
        assert_eq!(
            maybe_rename_legacy_installation_directory(&near_match).unwrap(),
            None
        );
        fs::remove_dir_all(parent).unwrap();
    }

    #[test]
    fn legacy_installation_directory_is_not_renamed_over_an_existing_destination() {
        let parent =
            std::env::temp_dir().join(format!("fable-install-conflict-{}", uuid::Uuid::new_v4()));
        let legacy = parent.join(LEGACY_INSTALLATION_DIRECTORY);
        let destination = parent.join(CORRECT_INSTALLATION_DIRECTORY);
        fs::create_dir_all(&legacy).unwrap();
        fs::create_dir_all(&destination).unwrap();
        fs::write(legacy.join("legacy.txt"), b"legacy").unwrap();
        fs::write(destination.join("unrelated.txt"), b"unrelated").unwrap();

        assert!(maybe_rename_legacy_installation_directory(&legacy)
            .unwrap_err()
            .contains("destination directory already exists"));
        assert!(rename_directory_without_replacing(&legacy, &destination).is_err());
        assert_eq!(fs::read(legacy.join("legacy.txt")).unwrap(), b"legacy");
        assert_eq!(
            fs::read(destination.join("unrelated.txt")).unwrap(),
            b"unrelated"
        );
        fs::remove_dir_all(parent).unwrap();
    }

    #[test]
    fn successful_handoff_waits_installs_verifies_then_restarts() {
        let mut host = FakeHost::default();
        run_update_sequence(&mut host).unwrap();
        assert_eq!(
            host.events,
            [
                "wait_for_launcher_exit",
                "prepare_installation_directory",
                "run_installer",
                "verify_installation",
                "restart_launcher"
            ]
        );
    }

    #[test]
    fn launcher_exit_is_required_before_installer_launch() {
        let mut host = FakeHost::default();
        run_update_sequence(&mut host).unwrap();
        assert_eq!(
            host.events
                .iter()
                .position(|event| *event == "wait_for_launcher_exit"),
            Some(0)
        );
        assert_eq!(
            host.events
                .iter()
                .position(|event| *event == "run_installer"),
            Some(2)
        );
    }

    #[test]
    fn launcher_timeout_prevents_installer_launch() {
        let mut host = FakeHost {
            launcher_error: Some("launcher timed out".into()),
            ..FakeHost::default()
        };
        assert!(run_update_sequence(&mut host)
            .unwrap_err()
            .contains("timed out"));
        assert_eq!(host.events, ["wait_for_launcher_exit"]);
    }

    #[test]
    fn installer_failure_prevents_verification_and_restart() {
        let mut host = FakeHost {
            installer_error: Some("installer failed".into()),
            ..FakeHost::default()
        };
        assert_eq!(
            run_update_sequence(&mut host).unwrap_err(),
            "installer failed"
        );
        assert_eq!(
            host.events,
            [
                "wait_for_launcher_exit",
                "prepare_installation_directory",
                "run_installer",
                "rollback_installation_directory"
            ]
        );
    }

    #[test]
    fn rename_failure_does_not_prevent_the_update() {
        let mut host = FakeHost {
            prepare_error: Some("destination already exists".into()),
            ..FakeHost::default()
        };
        run_update_sequence(&mut host).unwrap();
        assert_eq!(
            host.events,
            [
                "wait_for_launcher_exit",
                "prepare_installation_directory",
                "run_installer",
                "verify_installation",
                "restart_launcher"
            ]
        );
    }

    #[test]
    fn installer_failure_rolls_back_the_legacy_directory_rename() {
        let mut host = FakeHost {
            installer_error: Some("installer failed".into()),
            ..FakeHost::default()
        };
        assert_eq!(
            run_update_sequence(&mut host).unwrap_err(),
            "installer failed"
        );
        assert_eq!(
            host.events,
            [
                "wait_for_launcher_exit",
                "prepare_installation_directory",
                "run_installer",
                "rollback_installation_directory"
            ]
        );
    }

    #[test]
    fn rollback_failure_is_reported_with_the_installer_failure() {
        let mut host = FakeHost {
            installer_error: Some("installer failed".into()),
            rollback_error: Some("destination occupied".into()),
            ..FakeHost::default()
        };
        let error = run_update_sequence(&mut host).unwrap_err();
        assert!(error.contains("installer failed"));
        assert!(error.contains("directory could not be restored"));
        assert!(error.contains("destination occupied"));
    }

    #[test]
    fn installer_timeout_prevents_restart() {
        let mut host = FakeHost {
            installer_error: Some("installer timed out".into()),
            ..FakeHost::default()
        };
        assert!(run_update_sequence(&mut host)
            .unwrap_err()
            .contains("timed out"));
        assert!(!host.events.contains(&"restart_launcher"));
    }

    #[test]
    fn installer_timeout_kills_process() {
        if std::env::var_os("FABLE_SLOW_INSTALLER_TEST_CHILD").is_some() {
            std::thread::sleep(Duration::from_secs(30));
            return;
        }
        let mut child = Command::new(env::current_exe().unwrap())
            .args(["--exact", "tests::slow_installer_test_child", "--nocapture"])
            .env("FABLE_SLOW_INSTALLER_TEST_CHILD", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let result = wait_for_installer_process(&mut child, Duration::from_millis(100));
        assert!(result.unwrap_err().contains("timed out"));
        assert!(child.try_wait().unwrap().is_some());
    }

    #[test]
    fn slow_installer_test_child() {
        if std::env::var_os("FABLE_SLOW_INSTALLER_TEST_CHILD").is_some() {
            std::thread::sleep(Duration::from_secs(30));
        }
    }

    #[test]
    fn postflight_failure_prevents_restart() {
        let mut host = FakeHost {
            verify_error: Some("unexpected installed version".into()),
            ..FakeHost::default()
        };
        assert!(run_update_sequence(&mut host)
            .unwrap_err()
            .contains("unexpected"));
        assert!(!host.events.contains(&"restart_launcher"));
    }

    #[test]
    fn invalid_installer_path_is_rejected() {
        let directory =
            std::env::temp_dir().join(format!("fable-updater-path-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        let approved = directory.join("approved");
        fs::create_dir_all(&approved).unwrap();
        let version = next_version();
        let channel = env!("FABLE_UPDATE_CHANNEL");
        let filename = expected_installer_filename(&version, channel).unwrap();
        let file = directory.join(filename);
        let bytes = pe_file(true);
        fs::write(&file, &bytes).unwrap();
        let request = UpdateRequest {
            installer_path: file,
            installer_sha256: hex::encode(Sha256::digest(&bytes)),
            installer_size: bytes.len() as u64,
            version,
            channel: channel.into(),
            target_directory: directory.clone(),
            launcher_pid: 1,
            launcher_creation_time: 1,
            launcher_ready_path: directory.join("launcher-authenticated.status"),
            installer_log: directory.join("installer.log"),
        };
        assert!(validate_staged_installer(&request, &approved)
            .unwrap_err()
            .contains("outside the approved"));
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn incorrect_installer_sha256_is_rejected() {
        let root =
            std::env::temp_dir().join(format!("fable-updater-hash-{}", uuid::Uuid::new_v4()));
        let version = next_version();
        let channel = env!("FABLE_UPDATE_CHANNEL");
        let staging = root.join(&version);
        fs::create_dir_all(&staging).unwrap();
        let path = staging.join(expected_installer_filename(&version, channel).unwrap());
        let bytes = pe_file(true);
        fs::write(&path, &bytes).unwrap();
        let request = UpdateRequest {
            installer_path: path,
            installer_sha256: "b".repeat(64),
            installer_size: bytes.len() as u64,
            version,
            channel: channel.into(),
            target_directory: root.clone(),
            launcher_pid: 1,
            launcher_creation_time: 1,
            launcher_ready_path: root.join("launcher-authenticated.status"),
            installer_log: root.join("installer.log"),
        };
        assert!(validate_staged_installer(&request, &staging)
            .unwrap_err()
            .contains("SHA-256 checksum"));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn invalid_sha256_is_rejected_before_installer_execution() {
        assert!(!valid_sha256(&"A".repeat(64)));
        assert!(!valid_sha256("not-a-checksum"));
        assert!(valid_sha256(&"a".repeat(64)));
    }

    #[test]
    fn missing_installed_executable_fails_postflight() {
        let directory =
            std::env::temp_dir().join(format!("fable-updater-missing-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        let result = verify_launcher_binary(&directory, "0.2.5", |_| Ok("0.2.5".into()));
        assert!(result.unwrap_err().contains("missing"));
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn unexpected_installed_version_fails_postflight() {
        let directory =
            std::env::temp_dir().join(format!("fable-updater-version-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        fs::write(directory.join("fable-launcher.exe"), pe_file(true)).unwrap();
        let result = verify_launcher_binary(&directory, "0.2.5", |_| Ok("0.2.4".into()));
        assert!(result.unwrap_err().contains("expected 0.2.5"));
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn non_x64_launcher_fails_postflight() {
        let directory =
            std::env::temp_dir().join(format!("fable-updater-arch-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        fs::write(directory.join("fable-launcher.exe"), pe_file(false)).unwrap();
        assert!(verify_launcher_binary(&directory, "0.2.5", |_| Ok("0.2.5".into())).is_err());
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn version_normalization_accepts_implicit_windows_build_component() {
        assert_eq!(normalize_version("0.2.5.0"), "0.2.5");
        assert_eq!(normalize_version("0.2.5"), "0.2.5");
    }

    #[test]
    fn direct_arguments_preserve_paths_with_spaces() {
        let arguments = [
            "--installer".into(),
            r"C:\Users\Fable User\Updates\0.2.5\FableLauncher-0.2.5-Beta.exe".into(),
            "--sha256".into(),
            "a".repeat(64).into(),
            "--size".into(),
            "123".into(),
            "--version".into(),
            "0.2.5".into(),
            "--channel".into(),
            "beta".into(),
            "--target".into(),
            r"C:\Users\Fable User\AppData\Local\Fable Launcher".into(),
            "--launcher-pid".into(),
            "42".into(),
            "--launcher-created".into(),
            "99".into(),
            "--launcher-ready".into(),
            r"C:\Users\Fable User\AppData\Roaming\Fable\launcher-authenticated.status".into(),
            "--installer-log".into(),
            r"C:\Users\Fable User\AppData\Roaming\Fable\update.log".into(),
        ];
        let request = parse_request(arguments.into_iter()).unwrap();
        assert_eq!(
            request.target_directory,
            PathBuf::from(r"C:\Users\Fable User\AppData\Local\Fable Launcher")
        );
        assert_eq!(
            request.installer_path.file_name().unwrap(),
            "FableLauncher-0.2.5-Beta.exe"
        );
    }

    #[test]
    fn inno_directory_argument_normalizes_extended_drive_path_as_one_argument() {
        let target = PathBuf::from(r"\\?\C:\Users\Fable User\AppData\Local\Fable Launcher");
        let argument = inno_directory_argument(&target).unwrap();
        assert_eq!(
            argument,
            r"/DIR=C:\Users\Fable User\AppData\Local\Fable Launcher"
        );

        let mut command = Command::new("setup.exe");
        command.arg(&argument);
        let arguments = command.get_args().collect::<Vec<_>>();
        assert_eq!(arguments.len(), 1);
        assert_eq!(arguments[0].to_str(), Some(argument.as_str()));
        assert_eq!(
            target,
            PathBuf::from(r"\\?\C:\Users\Fable User\AppData\Local\Fable Launcher")
        );
    }

    #[test]
    fn inno_directory_argument_normalizes_extended_unc_path() {
        let target = PathBuf::from(r"\\?\UNC\server\share\Fable Launcher");
        assert_eq!(
            inno_directory_argument(&target).unwrap(),
            r"/DIR=\\server\share\Fable Launcher"
        );
    }

    #[test]
    fn inno_directory_argument_rejects_device_and_relative_paths() {
        for target in [
            r"\\.\PhysicalDrive0",
            r"\\?\GLOBALROOT\Device\HarddiskVolume1",
            r"relative\Fable Launcher",
            r"C:relative\Fable Launcher",
        ] {
            assert!(
                inno_directory_argument(Path::new(target)).is_err(),
                "{target}"
            );
        }
    }

    #[test]
    fn launcher_image_verification_accepts_normal_and_extended_paths() {
        let target = Path::new(r"C:\Users\Fable User\AppData\Local\Fable Launcher");
        assert!(validate_launcher_image(
            Path::new(r"C:\Users\Fable User\AppData\Local\Fable Launcher\fable-launcher.exe"),
            target
        )
        .is_ok());
        assert!(validate_launcher_image(
            Path::new(r"\\?\C:\Users\Fable User\AppData\Local\Fable Launcher\fable-launcher.exe"),
            target
        )
        .is_ok());
    }

    #[test]
    fn launcher_image_verification_rejects_another_executable() {
        assert!(validate_launcher_image(
            Path::new(r"C:\Other\fable-launcher.exe"),
            Path::new(r"C:\Users\Fable User\AppData\Local\Fable Launcher")
        )
        .unwrap_err()
        .contains("does not match"));
    }

    #[test]
    fn process_image_query_error_reports_win32_code_and_exit_state() {
        assert!(process_image_query_failure_message(5, false).contains("error 5"));
        assert!(process_image_query_failure_message(87, true).contains("exited before"));
    }

    #[cfg(windows)]
    #[test]
    fn launcher_process_test_child() {
        if std::env::var_os("FABLE_LAUNCHER_PROCESS_TEST_CHILD").is_some() {
            std::thread::sleep(Duration::from_secs(30));
        }
    }

    #[cfg(windows)]
    fn spawn_launcher_test_child() -> (PathBuf, std::process::Child) {
        let directory =
            std::env::temp_dir().join(format!("fable-launcher-process-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        let launcher_image = directory.join("fable-launcher.exe");
        fs::copy(env::current_exe().unwrap(), &launcher_image).unwrap();
        let child = Command::new(&launcher_image)
            .args([
                "--exact",
                "tests::launcher_process_test_child",
                "--nocapture",
            ])
            .env("FABLE_LAUNCHER_PROCESS_TEST_CHILD", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        (directory, child)
    }

    #[cfg(windows)]
    #[test]
    fn launcher_process_handle_waits_for_full_process_exit() {
        let (directory, mut child) = spawn_launcher_test_child();
        let created = process_creation_time(child.id()).unwrap();
        let launcher = open_launcher_process(child.id(), created, &directory)
            .expect("running launcher should be held by a process handle");
        assert!(
            wait_for_launcher_exit(&launcher, Duration::from_millis(100))
                .unwrap_err()
                .contains("installer was not started")
        );
        assert!(child.try_wait().unwrap().is_none());
        child.kill().unwrap();
        child.wait().unwrap();
        wait_for_launcher_exit(&launcher, Duration::from_secs(5)).unwrap();
        fs::remove_dir_all(directory).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn launcher_process_wait_timeout_prevents_installation() {
        let (directory, mut child) = spawn_launcher_test_child();
        let created = process_creation_time(child.id()).unwrap();
        let launcher = open_launcher_process(child.id(), created, &directory).unwrap();
        let result = wait_for_launcher_exit(&launcher, Duration::from_millis(100));
        assert!(result.unwrap_err().contains("installer was not started"));
        assert!(child.try_wait().unwrap().is_none());
        child.kill().unwrap();
        child.wait().unwrap();
        drop(launcher);
        fs::remove_dir_all(directory).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn wrong_process_image_and_stale_pid_are_rejected() {
        let directory = std::env::temp_dir().join(format!(
            "fable-launcher-wrong-image-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&directory).unwrap();
        let current_created = process_creation_time(std::process::id()).unwrap();
        assert!(open_launcher_process(std::process::id(), current_created, &directory).is_err());

        let (child_directory, mut child) = spawn_launcher_test_child();
        let stale_pid = child.id();
        let stale_created = process_creation_time(stale_pid).unwrap();
        assert!(
            open_launcher_process(stale_pid, stale_created + 1, &child_directory)
                .err()
                .unwrap()
                .contains("different process")
        );
        child.kill().unwrap();
        child.wait().unwrap();
        assert!(open_launcher_process(stale_pid, stale_created, &child_directory).is_err());
        fs::remove_dir_all(child_directory).unwrap();
        fs::remove_dir_all(directory).unwrap();
    }
}
