use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::platform_fs::{NativeFsError, NativeFsErrorCode};

pub const MAX_TRAY_STATUS_BYTES: usize = 160;
const TRAY_PLATFORM: &str = "tray-menu";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TrayMenuItemId {
    ShowWindow,
    OpenDomon,
    OpenStore,
    ToggleWorkspace,
    Quit,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayMenuItem {
    pub id: TrayMenuItemId,
    pub label: String,
    pub enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayMenuSnapshot {
    pub status_summary: String,
    pub items: Vec<TrayMenuItem>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TrayActionDispatch {
    FocusMainWindow,
    NavigateUrl(String),
    ToggleWorkspacePanel,
    RequestShutdown,
}

pub struct TrayMenuState {
    inner: Mutex<TrayMenuSnapshot>,
}

impl Default for TrayMenuState {
    fn default() -> Self {
        Self {
            inner: Mutex::new(TrayMenuSnapshot {
                status_summary: "ready".to_string(),
                items: vec![
                    TrayMenuItem {
                        id: TrayMenuItemId::ShowWindow,
                        label: "Show Window".to_string(),
                        enabled: true,
                    },
                    TrayMenuItem {
                        id: TrayMenuItemId::OpenDomon,
                        label: "Open DomonAI".to_string(),
                        enabled: true,
                    },
                    TrayMenuItem {
                        id: TrayMenuItemId::OpenStore,
                        label: "Open AI App Store".to_string(),
                        enabled: true,
                    },
                    TrayMenuItem {
                        id: TrayMenuItemId::ToggleWorkspace,
                        label: "Toggle Workspace".to_string(),
                        enabled: true,
                    },
                    TrayMenuItem {
                        id: TrayMenuItemId::Quit,
                        label: "Quit".to_string(),
                        enabled: true,
                    },
                ],
            }),
        }
    }
}

impl TrayMenuState {
    pub fn snapshot(&self) -> Result<TrayMenuSnapshot, NativeFsError> {
        let guard = self.inner.lock().map_err(|_| {
            NativeFsError::new(
                NativeFsErrorCode::IoError,
                TRAY_PLATFORM,
                "tray menu state lock poisoned",
            )
        })?;
        Ok(guard.clone())
    }

    pub fn update_status(&self, summary: &str, platform: &str) -> Result<TrayMenuSnapshot, NativeFsError> {
        if summary.is_empty() || summary.len() > MAX_TRAY_STATUS_BYTES {
            return Err(NativeFsError::new(
                NativeFsErrorCode::InvalidInput,
                platform,
                format!("status_summary must be 1..={MAX_TRAY_STATUS_BYTES} bytes"),
            ));
        }
        if !summary.bytes().all(|b| (0x20..=0x7E).contains(&b)) {
            return Err(NativeFsError::new(
                NativeFsErrorCode::InvalidInput,
                platform,
                "status_summary must be single-line printable ASCII without control characters",
            ));
        }
        let mut guard = self.inner.lock().map_err(|_| {
            NativeFsError::new(
                NativeFsErrorCode::IoError,
                platform,
                "tray menu state lock poisoned",
            )
        })?;
        guard.status_summary = summary.to_string();
        Ok(guard.clone())
    }

    pub fn set_item_enabled(&self, id: TrayMenuItemId, enabled: bool) -> Result<TrayMenuSnapshot, NativeFsError> {
        let mut guard = self.inner.lock().map_err(|_| {
            NativeFsError::new(
                NativeFsErrorCode::IoError,
                TRAY_PLATFORM,
                "tray menu state lock poisoned",
            )
        })?;
        for item in &mut guard.items {
            if item.id == id {
                item.enabled = enabled;
            }
        }
        Ok(guard.clone())
    }

    pub fn dispatch_action(&self, id: TrayMenuItemId) -> Result<TrayActionDispatch, NativeFsError> {
        let guard = self.inner.lock().map_err(|_| {
            NativeFsError::new(
                NativeFsErrorCode::IoError,
                TRAY_PLATFORM,
                "tray menu state lock poisoned",
            )
        })?;
        let item = guard.items.iter().find(|entry| entry.id == id).ok_or_else(|| {
            NativeFsError::new(
                NativeFsErrorCode::InvalidInput,
                TRAY_PLATFORM,
                "unknown tray menu item",
            )
        })?;
        if !item.enabled {
            return Err(NativeFsError::new(
                NativeFsErrorCode::Unauthorized,
                TRAY_PLATFORM,
                "tray menu item is disabled",
            ));
        }
        Ok(match id {
            TrayMenuItemId::ShowWindow => TrayActionDispatch::FocusMainWindow,
            TrayMenuItemId::OpenDomon => TrayActionDispatch::NavigateUrl("/".to_string()),
            TrayMenuItemId::OpenStore => TrayActionDispatch::NavigateUrl("/store".to_string()),
            TrayMenuItemId::ToggleWorkspace => TrayActionDispatch::ToggleWorkspacePanel,
            TrayMenuItemId::Quit => TrayActionDispatch::RequestShutdown,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tray_menu_status_toggle_and_dispatch() {
        let tray = TrayMenuState::default();
        let initial = tray.snapshot().unwrap();
        assert_eq!(initial.status_summary, "ready");
        assert_eq!(initial.items.len(), 5);

        let updated = tray.update_status("connected|plugins=3", "desktop").unwrap();
        assert_eq!(updated.status_summary, "connected|plugins=3");

        let bad = tray.update_status("bad\nstatus", "desktop").unwrap_err();
        assert_eq!(bad.code, NativeFsErrorCode::InvalidInput);

        tray.set_item_enabled(TrayMenuItemId::OpenStore, false).unwrap();
        let disabled_err = tray.dispatch_action(TrayMenuItemId::OpenStore).unwrap_err();
        assert_eq!(disabled_err.code, NativeFsErrorCode::Unauthorized);

        assert_eq!(
            tray.dispatch_action(TrayMenuItemId::ShowWindow).unwrap(),
            TrayActionDispatch::FocusMainWindow
        );
    }
}
