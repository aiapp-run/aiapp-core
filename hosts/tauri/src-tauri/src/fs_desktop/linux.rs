use std::ffi::OsStr;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

use crate::platform_fs::{
    AuthorizedTarget, NativeFileSelection, NativeFsError, NativeFsErrorCode,
};

const PLATFORM_LINUX: &str = "linux";

fn linux_err(code: NativeFsErrorCode, message: impl Into<String>) -> NativeFsError {
    NativeFsError {
        code,
        platform: PLATFORM_LINUX.to_string(),
        message: message.into(),
    }
}

/// Checks whether at least one graphical display environment variable (`DISPLAY` or
/// `WAYLAND_DISPLAY`) is present and non-empty.
pub fn has_display_env(display: Option<&OsStr>, wayland_display: Option<&OsStr>) -> bool {
    let has_x11 = display.is_some_and(|v| !v.is_empty());
    let has_wayland = wayland_display.is_some_and(|v| !v.is_empty());
    has_x11 || has_wayland
}

/// Returns `true` when stderr indicates a display, GTK, or DBus initialization failure
/// rather than a user-initiated cancellation or benign optional-service DBus warning.
pub fn is_fatal_picker_stderr(stderr: &str) -> bool {
    for raw_line in stderr.lines() {
        let lower = raw_line.to_ascii_lowercase();
        if lower.contains("cannot open display")
            || lower.contains("could not open display")
            || lower.contains("unable to open display")
            || lower.contains("failed to open display")
            || lower.contains("connection refused")
            || lower.contains("no protocol specified")
            || lower.contains("failed to connect to bus")
            || lower.contains("unable to initialize gtk")
            || lower.contains("cannot autolaunch d-bus")
            || lower.contains("unable to connect to dbus")
        {
            return true;
        }

        if let Some(gtk_pos) = lower.find("gtk-warning") {
            if lower[gtk_pos..].contains("cannot open") {
                return true;
            }
        }

        if lower.contains("dbus")
            && (lower.contains("error") || lower.contains("failed") || lower.contains("refused"))
        {
            let is_benign_optional_service = lower.contains("serviceunknown")
                || lower.contains("namehasnoowner")
                || lower.contains("org.a11y")
                || lower.contains("accessibility")
                || lower.contains("org.freedesktop.portal")
                || lower.contains("dconf")
                || lower.contains("gvfs")
                || lower.contains("ibus")
                || lower.contains("org.gnome.sessionmanager");
            if !is_benign_optional_service {
                return true;
            }
        }
    }

    false
}

/// Classifies the raw process exit code, stdout, and stderr from a Linux native picker.
/// - `Some(0)` with non-empty stdout => `Ok(Some(path))`
/// - `Some(1)` without fatal display/GTK/DBus stderr => `Ok(None)` (user cancelled)
/// - `Some(1)` with fatal stderr, or any other exit code => `Err(PickerUnavailable)`
pub fn classify_picker_output(
    exit_code: Option<i32>,
    stdout: &str,
    stderr: &str,
) -> Result<Option<PathBuf>, NativeFsError> {
    match exit_code {
        Some(0) => {
            let trimmed = stdout.trim();
            if trimmed.is_empty() {
                return Err(linux_err(
                    NativeFsErrorCode::PickerUnavailable,
                    "native file picker exited 0 with empty path",
                ));
            }
            Ok(Some(PathBuf::from(trimmed)))
        }
        Some(1) => {
            if is_fatal_picker_stderr(stderr) {
                return Err(linux_err(
                    NativeFsErrorCode::PickerUnavailable,
                    format!("native file picker failed to initialize display/UI: {}", stderr.trim()),
                ));
            }
            Ok(None)
        }
        other => Err(linux_err(
            NativeFsErrorCode::PickerUnavailable,
            format!(
                "native file picker exited with unexpected status {:?}: {}",
                other,
                stderr.trim()
            ),
        )),
    }
}

/// Canonicalizes a selected path and verifies it is a regular file (rejecting directories,
/// FIFOs, sockets, and device nodes with `InvalidInput`).
pub fn validate_and_build_selection(raw_path: &Path) -> Result<NativeFileSelection, NativeFsError> {
    let canonical = std::fs::canonicalize(raw_path).map_err(|e| {
        linux_err(
            NativeFsErrorCode::InvalidInput,
            format!("failed to canonicalize selected path: {e}"),
        )
    })?;
    let meta = std::fs::metadata(&canonical).map_err(|e| {
        linux_err(
            NativeFsErrorCode::InvalidInput,
            format!("failed to stat selected path: {e}"),
        )
    })?;
    if !meta.is_file() {
        return Err(linux_err(
            NativeFsErrorCode::InvalidInput,
            "selected path is not a regular file",
        ));
    }

    let display_name = canonical
        .file_name()
        .map(|name| name.to_string_lossy().into_owned());

    Ok(NativeFileSelection {
        target: AuthorizedTarget::DesktopPath { path: canonical },
        display_name,
    })
}

/// Runs `zenity` first, falling back to `kdialog` ONLY when `zenity` is not found
/// (`ErrorKind::NotFound`). If both are missing or fail to spawn, returns `PickerUnavailable`.
pub fn run_picker_with<F>(mut spawn_fn: F) -> Result<Option<PathBuf>, NativeFsError>
where
    F: FnMut(&str, &[&str]) -> std::io::Result<Output>,
{
    let zenity_args = ["--file-selection", "--title=Select File"];
    let output = match spawn_fn("zenity", &zenity_args) {
        Ok(out) => out,
        Err(err) if err.kind() == ErrorKind::NotFound => {
            let kdialog_args = ["--getopenfilename", "."];
            match spawn_fn("kdialog", &kdialog_args) {
                Ok(out) => out,
                Err(k_err) if k_err.kind() == ErrorKind::NotFound => {
                    return Err(linux_err(
                        NativeFsErrorCode::PickerUnavailable,
                        "neither zenity nor kdialog is installed",
                    ));
                }
                Err(k_err) => {
                    return Err(linux_err(
                        NativeFsErrorCode::PickerUnavailable,
                        format!("failed to launch kdialog: {k_err}"),
                    ));
                }
            }
        }
        Err(err) => {
            return Err(linux_err(
                NativeFsErrorCode::PickerUnavailable,
                format!("failed to launch zenity: {err}"),
            ));
        }
    };

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    classify_picker_output(output.status.code(), &stdout, &stderr)
}

pub fn pick_file() -> Result<Option<NativeFileSelection>, NativeFsError> {
    let display = std::env::var_os("DISPLAY");
    let wayland = std::env::var_os("WAYLAND_DISPLAY");
    if !has_display_env(display.as_deref(), wayland.as_deref()) {
        return Err(linux_err(
            NativeFsErrorCode::PickerUnavailable,
            "no graphical display available (DISPLAY and WAYLAND_DISPLAY are unset)",
        ));
    }

    let maybe_path = run_picker_with(|bin, args| Command::new(bin).args(args).output())?;
    match maybe_path {
        None => Ok(None),
        Some(raw_path) => validate_and_build_selection(&raw_path).map(Some),
    }
}

pub fn pick_directory() -> Result<Option<PathBuf>, NativeFsError> {
    let display = std::env::var_os("DISPLAY");
    let wayland = std::env::var_os("WAYLAND_DISPLAY");
    if !has_display_env(display.as_deref(), wayland.as_deref()) {
        return Err(linux_err(
            NativeFsErrorCode::PickerUnavailable,
            "no graphical display available (DISPLAY and WAYLAND_DISPLAY are unset)",
        ));
    }

    let candidates: &[(&str, &[&str])] = &[
        ("zenity", &["--file-selection", "--directory"]),
        ("kdialog", &["--getexistingdirectory"]),
    ];
    for (bin, args) in candidates {
        match Command::new(bin).args(*args).output() {
            Ok(out) => {
                if out.status.success() {
                    let chosen = String::from_utf8_lossy(&out.stdout).trim().to_string();
                    if chosen.is_empty() {
                        return Ok(None);
                    }
                    return Ok(Some(PathBuf::from(chosen)));
                }
                let stderr = String::from_utf8_lossy(&out.stderr);
                if is_fatal_picker_stderr(&stderr) {
                    return Err(linux_err(
                        NativeFsErrorCode::PickerUnavailable,
                        format!("{bin} directory picker failed: {}", stderr.trim()),
                    ));
                }
                return Ok(None);
            }
            Err(err) if err.kind() == ErrorKind::NotFound => continue,
            Err(err) => {
                return Err(linux_err(
                    NativeFsErrorCode::PickerUnavailable,
                    format!("failed to invoke {bin}: {err}"),
                ));
            }
        }
    }
    Err(linux_err(
        NativeFsErrorCode::PickerUnavailable,
        "neither zenity nor kdialog is installed for directory selection",
    ))
}

pub fn read_authorized(target: &AuthorizedTarget) -> Result<Vec<u8>, NativeFsError> {
    match target {
        AuthorizedTarget::DesktopPath { path } => {
            let meta = std::fs::metadata(path).map_err(|e| {
                linux_err(
                    NativeFsErrorCode::IoError,
                    format!("failed to stat authorized file: {e}"),
                )
            })?;
            if !meta.is_file() {
                return Err(linux_err(
                    NativeFsErrorCode::InvalidInput,
                    "authorized target is not a regular file",
                ));
            }
            std::fs::read(path).map_err(|e| {
                linux_err(
                    NativeFsErrorCode::IoError,
                    format!("failed to read authorized file: {e}"),
                )
            })
        }
        _ => Err(linux_err(
            NativeFsErrorCode::Unsupported,
            "unsupported target variant for Linux desktop adapter",
        )),
    }
}

pub fn release_authorized(target: &AuthorizedTarget) -> Result<(), NativeFsError> {
    match target {
        AuthorizedTarget::DesktopPath { .. } => Ok(()),
        _ => Err(linux_err(
            NativeFsErrorCode::Unsupported,
            "unsupported target variant for Linux desktop release",
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::process::ExitStatusExt;
    use std::process::ExitStatus;

    fn make_output(code: i32, stdout: &[u8], stderr: &[u8]) -> Output {
        Output {
            status: ExitStatus::from_raw(code << 8),
            stdout: stdout.to_vec(),
            stderr: stderr.to_vec(),
        }
    }

    #[test]
    fn classify_exit_0_selects_regular_file() {
        let dir = std::env::temp_dir().join(format!("aiapp-r7-a2-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let file_path = dir.join("sample.txt");
        std::fs::write(&file_path, b"hello").expect("write temp file");

        let path_str = format!("{}\n", file_path.display());
        let picked = classify_picker_output(Some(0), &path_str, "")
            .expect("exit 0 should succeed")
            .expect("should return Some(path)");
        let selection = validate_and_build_selection(&picked).expect("regular file should validate");

        match selection.target {
            AuthorizedTarget::DesktopPath { path } => {
                assert_eq!(path, std::fs::canonicalize(&file_path).unwrap());
            }
            _ => panic!("expected DesktopPath"),
        }
        assert_eq!(selection.display_name.as_deref(), Some("sample.txt"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn classify_exit_1_empty_stderr_is_cancelled() {
        let res = classify_picker_output(Some(1), "", "").expect("exit 1 without error is cancel");
        assert!(res.is_none());
    }

    #[test]
    fn classify_exit_1_with_display_error_is_picker_unavailable() {
        let err = classify_picker_output(
            Some(1),
            "",
            "Gtk-WARNING **: 10:00:00.000: cannot open display: :99",
        )
        .expect_err("display error must not be treated as cancel");
        assert_eq!(err.code, NativeFsErrorCode::PickerUnavailable);

        let err2 = classify_picker_output(Some(1), "", "Unable to init server: Could not connect: Connection refused")
            .expect_err("connection refused must be PickerUnavailable");
        assert_eq!(err2.code, NativeFsErrorCode::PickerUnavailable);
    }

    #[test]
    fn missing_zenity_and_kdialog_returns_picker_unavailable() {
        let err = run_picker_with(|_bin, _args| Err(std::io::Error::new(ErrorKind::NotFound, "not found")))
            .expect_err("missing both binaries must return PickerUnavailable");
        assert_eq!(err.code, NativeFsErrorCode::PickerUnavailable);
    }

    #[test]
    fn missing_zenity_falls_back_to_kdialog() {
        let mut called = Vec::new();
        let res = run_picker_with(|bin, _args| {
            called.push(bin.to_string());
            if bin == "zenity" {
                Err(std::io::Error::new(ErrorKind::NotFound, "no zenity"))
            } else {
                Ok(make_output(1, b"", b""))
            }
        })
        .expect("kdialog cancel should return Ok(None)");
        assert!(res.is_none());
        assert_eq!(called, vec!["zenity".to_string(), "kdialog".to_string()]);
    }

    #[test]
    fn directory_is_rejected_with_invalid_input() {
        let dir = std::env::temp_dir().join(format!("aiapp-r7-a2-dir-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("create temp dir");

        let err = validate_and_build_selection(&dir)
            .expect_err("directory must be rejected");
        assert_eq!(err.code, NativeFsErrorCode::InvalidInput);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_display_env_detected() {
        assert!(!has_display_env(None, None));
        assert!(!has_display_env(Some(OsStr::new("")), Some(OsStr::new(""))));
        assert!(has_display_env(Some(OsStr::new(":0")), None));
        assert!(has_display_env(None, Some(OsStr::new("wayland-0"))));
    }

    #[test]
    fn classify_exit_1_with_benign_gtk4_dbus_service_warning_is_cancelled() {
        let stderr = "\
dbind-WARNING **: 02:18:09.123: Error retrieving accessibility bus address: org.freedesktop.DBus.Error.ServiceUnknown: The name org.a11y.Bus was not provided by any .service files\n\
Adwaita-WARNING **: 02:18:09.200: GDBus.Error:org.freedesktop.DBus.Error.ServiceUnknown: The name org.freedesktop.portal.Desktop was not provided by any .service files";
        let res = classify_picker_output(Some(1), "", stderr)
            .expect("benign optional DBus service warnings on cancel must return Ok(None)");
        assert!(res.is_none());
    }
}
