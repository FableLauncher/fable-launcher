// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

pub struct InstallMutex {
    #[cfg(windows)]
    handle: usize,
}

const MUTEX_NAME: &str = "FableLauncherManual";

impl InstallMutex {
    pub fn acquire() -> Result<Self, String> {
        #[cfg(windows)]
        {
            use std::os::windows::ffi::OsStrExt;
            use windows_sys::Win32::Foundation::{GetLastError, ERROR_ALREADY_EXISTS};
            use windows_sys::Win32::System::Threading::CreateMutexW;
            let name: Vec<u16> = std::ffi::OsStr::new(MUTEX_NAME)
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
