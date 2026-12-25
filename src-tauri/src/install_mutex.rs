// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

pub struct InstallMutex {
    #[cfg(windows)]
    handle: usize,
}

const MUTEX_NAME: &str = "FableLauncherManual";

#[cfg(test)]
mod tests {
    use super::mutex_name;

    #[test]
    fn isolated_mutex_uses_a_valid_test_specific_identity() {
        assert_eq!(
            mutex_name(true, Some("7f2c90a1")).unwrap(),
            "FableLauncherManual-Test-7f2c90a1"
        );
        assert_eq!(mutex_name(false, None).unwrap(), "FableLauncherManual");
        assert!(mutex_name(true, None).is_err());
        assert!(mutex_name(true, Some("../production")).is_err());
    }
}

fn mutex_name(isolated_test: bool, test_id: Option<&str>) -> Result<String, String> {
    if !isolated_test {
        return Ok(MUTEX_NAME.to_string());
    }
    let test_id = test_id.ok_or_else(|| {
        "Isolated mode requires a test-specific installation mutex identity.".to_string()
    })?;
    if test_id.is_empty()
        || test_id.len() > 32
        || !test_id.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err("Isolated installation mutex identity is invalid.".to_string());
    }
    Ok(format!("{MUTEX_NAME}-Test-{test_id}"))
}

impl InstallMutex {
    pub fn acquire() -> Result<Self, String> {
        let isolated = crate::isolated_test_mode();
        let test_id = std::env::var("FABLE_V5_TEST_ID").ok();
        let name = mutex_name(isolated, test_id.as_deref())?;
        #[cfg(windows)]
        {
            use std::os::windows::ffi::OsStrExt;
            use windows_sys::Win32::Foundation::{GetLastError, ERROR_ALREADY_EXISTS};
            use windows_sys::Win32::System::Threading::CreateMutexW;
            let name: Vec<u16> = std::ffi::OsStr::new(&name)
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();
            let handle = unsafe { CreateMutexW(std::ptr::null(), 1, name.as_ptr()) };
            if handle.is_null() {
                return Err("Unable to create the Fable Launcher installation mutex.".to_string());
            }
            if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
                unsafe { windows_sys::Win32::Foundation::CloseHandle(handle) };
                return Err("Another Fable Launcher installation is already running.".to_string());
            }
            return Ok(Self {
                handle: handle as usize,
            });
        }
        #[cfg(not(windows))]
        {
            Ok(Self {})
        }
    }
}

impl Drop for InstallMutex {
    fn drop(&mut self) {
        #[cfg(windows)]
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(self.handle as _);
        }
    }
}
