use std::io::Write;
use std::process::{Command, Stdio};
use std::sync::Mutex;

use crate::platform_fs::{NativeFsError, NativeFsErrorCode};

pub const MAX_CLIPBOARD_BYTES: usize = 1024 * 1024;
const CLIPBOARD_PLATFORM: &str = "clipboard";

pub fn validate_clipboard_write(text: &str, platform: &str) -> Result<usize, NativeFsError> {
    if text.len() > MAX_CLIPBOARD_BYTES {
        return Err(NativeFsError::new(
            NativeFsErrorCode::InvalidInput,
            platform,
            format!("clipboard text exceeds max {MAX_CLIPBOARD_BYTES} bytes"),
        ));
    }
    if text.as_bytes().contains(&0) {
        return Err(NativeFsError::new(
            NativeFsErrorCode::InvalidInput,
            platform,
            "clipboard text must not contain NUL bytes",
        ));
    }
    Ok(text.len())
}

pub trait ClipboardAdapter: Send + Sync {
    fn read_text(&self) -> Result<String, NativeFsError>;
    fn write_text(&self, text: &str) -> Result<usize, NativeFsError>;
}

#[derive(Default)]
pub struct MemoryClipboardAdapter {
    buffer: Mutex<String>,
}

impl MemoryClipboardAdapter {
    pub fn new() -> Self {
        Self::default()
    }
}

impl ClipboardAdapter for MemoryClipboardAdapter {
    fn read_text(&self) -> Result<String, NativeFsError> {
        let guard = self.buffer.lock().map_err(|_| {
            NativeFsError::new(
                NativeFsErrorCode::IoError,
                CLIPBOARD_PLATFORM,
                "clipboard lock poisoned",
            )
        })?;
        Ok(guard.clone())
    }

    fn write_text(&self, text: &str) -> Result<usize, NativeFsError> {
        let bytes = validate_clipboard_write(text, CLIPBOARD_PLATFORM)?;
        let mut guard = self.buffer.lock().map_err(|_| {
            NativeFsError::new(
                NativeFsErrorCode::IoError,
                CLIPBOARD_PLATFORM,
                "clipboard lock poisoned",
            )
        })?;
        *guard = text.to_string();
        Ok(bytes)
    }
}

pub struct DesktopClipboardAdapter;

impl DesktopClipboardAdapter {
    fn run_read(program: &str, args: &[&str]) -> Option<Result<String, NativeFsError>> {
        let output = match Command::new(program).args(args).output() {
            Ok(out) => out,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return None,
            Err(err) => {
                return Some(Err(NativeFsError::new(
                    NativeFsErrorCode::IoError,
                    CLIPBOARD_PLATFORM,
                    format!("clipboard command {program} failed: {err}"),
                )));
            }
        };
        if !output.status.success() {
            return Some(Err(NativeFsError::new(
                NativeFsErrorCode::Unsupported,
                CLIPBOARD_PLATFORM,
                format!("clipboard command {program} exited with status {}", output.status),
            )));
        }
        Some(String::from_utf8(output.stdout).map_err(|_| {
            NativeFsError::new(
                NativeFsErrorCode::InvalidInput,
                CLIPBOARD_PLATFORM,
                "clipboard content is not valid UTF-8",
            )
        }))
    }

    fn run_write(program: &str, args: &[&str], text: &str) -> Option<Result<usize, NativeFsError>> {
        let mut child = match Command::new(program)
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        {
            Ok(child) => child,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return None,
            Err(err) => {
                return Some(Err(NativeFsError::new(
                    NativeFsErrorCode::IoError,
                    CLIPBOARD_PLATFORM,
                    format!("clipboard command {program} failed to start: {err}"),
                )));
            }
        };
        if let Some(mut stdin) = child.stdin.take() {
            if let Err(err) = stdin.write_all(text.as_bytes()) {
                return Some(Err(NativeFsError::new(
                    NativeFsErrorCode::IoError,
                    CLIPBOARD_PLATFORM,
                    format!("failed writing to {program} stdin: {err}"),
                )));
            }
        }
        match child.wait() {
            Ok(status) if status.success() => Some(Ok(text.len())),
            Ok(status) => Some(Err(NativeFsError::new(
                NativeFsErrorCode::Unsupported,
                CLIPBOARD_PLATFORM,
                format!("clipboard command {program} exited with status {status}"),
            ))),
            Err(err) => Some(Err(NativeFsError::new(
                NativeFsErrorCode::IoError,
                CLIPBOARD_PLATFORM,
                format!("failed waiting on {program}: {err}"),
            ))),
        }
    }
}

impl ClipboardAdapter for DesktopClipboardAdapter {
    fn read_text(&self) -> Result<String, NativeFsError> {
        #[cfg(target_os = "macos")]
        {
            if let Some(res) = Self::run_read("pbpaste", &[]) {
                return res;
            }
        }
        #[cfg(target_os = "linux")]
        {
            for (prog, args) in [
                ("wl-paste", ["--no-newline"].as_slice()),
                ("xclip", ["-selection", "clipboard", "-o"].as_slice()),
                ("xsel", ["--clipboard", "--output"].as_slice()),
            ] {
                if let Some(res) = Self::run_read(prog, args) {
                    return res;
                }
            }
        }
        Err(NativeFsError::new(
            NativeFsErrorCode::Unsupported,
            CLIPBOARD_PLATFORM,
            "system clipboard helper is unavailable in this environment",
        ))
    }

    fn write_text(&self, text: &str) -> Result<usize, NativeFsError> {
        validate_clipboard_write(text, CLIPBOARD_PLATFORM)?;
        #[cfg(target_os = "macos")]
        {
            if let Some(res) = Self::run_write("pbcopy", &[], text) {
                return res;
            }
        }
        #[cfg(target_os = "linux")]
        {
            for (prog, args) in [
                ("wl-copy", [].as_slice()),
                ("xclip", ["-selection", "clipboard"].as_slice()),
                ("xsel", ["--clipboard", "--input"].as_slice()),
            ] {
                if let Some(res) = Self::run_write(prog, args, text) {
                    return res;
                }
            }
        }
        Err(NativeFsError::new(
            NativeFsErrorCode::Unsupported,
            CLIPBOARD_PLATFORM,
            "system clipboard helper is unavailable in this environment",
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memory_clipboard_roundtrip_and_bounds() {
        let clip = MemoryClipboardAdapter::new();
        assert_eq!(clip.write_text("hello aiapp").unwrap(), 11);
        assert_eq!(clip.read_text().unwrap(), "hello aiapp");

        let nul_err = clip.write_text("bad\0text").unwrap_err();
        assert_eq!(nul_err.code, NativeFsErrorCode::InvalidInput);

        let big = "a".repeat(MAX_CLIPBOARD_BYTES + 1);
        let big_err = clip.write_text(&big).unwrap_err();
        assert_eq!(big_err.code, NativeFsErrorCode::InvalidInput);
    }
}
