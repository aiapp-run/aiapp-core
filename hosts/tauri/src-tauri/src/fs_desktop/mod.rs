#[cfg(target_os = "linux")]
pub mod linux;

use crate::platform_fs::{AuthorizedTarget, NativeFileSelection, NativeFsError, PlatformFsAdapter};
#[cfg(not(target_os = "linux"))]
use crate::platform_fs::NativeFsErrorCode;

/// Desktop file system adapter.
/// On Linux, delegates to `linux` (zenity / kdialog + `std::fs`).
/// On non-Linux desktop targets, explicitly returns `Unsupported` without cross-signing or stubbing.
#[derive(Debug, Default, Clone, Copy)]
pub struct DesktopFsAdapter;

impl DesktopFsAdapter {
    pub fn pick_directory(&self) -> Result<Option<std::path::PathBuf>, NativeFsError> {
        #[cfg(target_os = "linux")]
        {
            linux::pick_directory()
        }
        #[cfg(not(target_os = "linux"))]
        {
            Err(NativeFsError {
                code: NativeFsErrorCode::Unsupported,
                platform: self.platform_name().to_string(),
                message: "desktop directory picker is only supported on Linux in this build".to_string(),
            })
        }
    }
}

impl PlatformFsAdapter for DesktopFsAdapter {
    fn platform_name(&self) -> &'static str {
        #[cfg(target_os = "linux")]
        {
            "linux"
        }
        #[cfg(target_os = "macos")]
        {
            "macos"
        }
        #[cfg(target_os = "windows")]
        {
            "windows"
        }
        #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
        {
            "desktop-unsupported"
        }
    }

    fn pick_file(&self) -> Result<Option<NativeFileSelection>, NativeFsError> {
        #[cfg(target_os = "linux")]
        {
            linux::pick_file()
        }
        #[cfg(not(target_os = "linux"))]
        {
            Err(NativeFsError {
                code: NativeFsErrorCode::Unsupported,
                platform: self.platform_name().to_string(),
                message: "desktop file picker is only supported on Linux in this build".to_string(),
            })
        }
    }

    fn read_authorized(&self, target: &AuthorizedTarget) -> Result<Vec<u8>, NativeFsError> {
        #[cfg(target_os = "linux")]
        {
            linux::read_authorized(target)
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = target;
            Err(NativeFsError {
                code: NativeFsErrorCode::Unsupported,
                platform: self.platform_name().to_string(),
                message: "desktop file read is only supported on Linux in this build".to_string(),
            })
        }
    }

    fn release_authorized(&self, target: &AuthorizedTarget) -> Result<(), NativeFsError> {
        #[cfg(target_os = "linux")]
        {
            linux::release_authorized(target)
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = target;
            Err(NativeFsError {
                code: NativeFsErrorCode::Unsupported,
                platform: self.platform_name().to_string(),
                message: "desktop file release is only supported on Linux in this build".to_string(),
            })
        }
    }
}
