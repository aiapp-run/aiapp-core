use std::collections::HashMap;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::platform_fs::{NativeFsError, NativeFsErrorCode};

pub const DIR_REF_PREFIX: &str = "aiapp-dir-ref://";
pub const MAX_SCOPED_DIR_FILE_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_SCOPED_DIR_ENTRIES: usize = 1_000;
const REGISTRY_PLATFORM: &str = "scoped-dir";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ScopedDirEntry {
    pub name: String,
    pub is_dir: bool,
    pub size_bytes: u64,
}

#[derive(Debug, Clone)]
pub struct DirGrantEntry {
    pub window_label: String,
    pub app_scope: String,
    pub root_dir: PathBuf,
    pub released: bool,
}

#[derive(Default)]
pub struct ScopedDirRegistry {
    entries: Mutex<HashMap<String, DirGrantEntry>>,
}

impl ScopedDirRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn mint(
        &self,
        window_label: &str,
        app_scope: &str,
        root_dir: PathBuf,
    ) -> Result<String, NativeFsError> {
        if window_label.trim().is_empty() || app_scope.trim().is_empty() {
            return Err(NativeFsError::new(
                NativeFsErrorCode::InvalidInput,
                REGISTRY_PLATFORM,
                "window_label and app_scope must be non-empty",
            ));
        }
        let meta = fs::symlink_metadata(&root_dir).map_err(|e| {
            NativeFsError::new(
                NativeFsErrorCode::InvalidInput,
                REGISTRY_PLATFORM,
                format!("failed to stat directory: {e}"),
            )
        })?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(NativeFsError::new(
                NativeFsErrorCode::InvalidInput,
                REGISTRY_PLATFORM,
                "granted root_dir must be a real directory (symlinks are forbidden)",
            ));
        }
        let canonical = fs::canonicalize(&root_dir).map_err(|e| {
            NativeFsError::new(
                NativeFsErrorCode::IoError,
                REGISTRY_PLATFORM,
                format!("failed to canonicalize directory: {e}"),
            )
        })?;
        let token = Uuid::new_v4().to_string();
        let handle = format!("{DIR_REF_PREFIX}{token}");
        let mut guard = self.entries.lock().map_err(|_| {
            NativeFsError::new(
                NativeFsErrorCode::IoError,
                REGISTRY_PLATFORM,
                "scoped dir registry lock poisoned",
            )
        })?;
        guard.insert(
            handle.clone(),
            DirGrantEntry {
                window_label: window_label.to_string(),
                app_scope: app_scope.to_string(),
                root_dir: canonical,
                released: false,
            },
        );
        Ok(handle)
    }

    pub fn resolve(
        &self,
        window_label: &str,
        app_scope: &str,
        dir_ref: &str,
    ) -> Result<PathBuf, NativeFsError> {
        if !dir_ref.starts_with(DIR_REF_PREFIX) {
            return Err(NativeFsError::new(
                NativeFsErrorCode::Unauthorized,
                REGISTRY_PLATFORM,
                format!("arbitrary directory paths are forbidden (expected {DIR_REF_PREFIX}<uuid>)"),
            ));
        }
        let guard = self.entries.lock().map_err(|_| {
            NativeFsError::new(
                NativeFsErrorCode::IoError,
                REGISTRY_PLATFORM,
                "scoped dir registry lock poisoned",
            )
        })?;
        let entry = guard.get(dir_ref).ok_or_else(|| {
            NativeFsError::new(
                NativeFsErrorCode::Unauthorized,
                REGISTRY_PLATFORM,
                "unknown or ungranted directory handle",
            )
        })?;
        if entry.window_label != window_label || entry.app_scope != app_scope {
            return Err(NativeFsError::new(
                NativeFsErrorCode::ScopeMismatch,
                REGISTRY_PLATFORM,
                "directory handle belongs to a different window or app scope",
            ));
        }
        if entry.released {
            return Err(NativeFsError::new(
                NativeFsErrorCode::HandleReleased,
                REGISTRY_PLATFORM,
                "directory handle has already been released",
            ));
        }
        Ok(entry.root_dir.clone())
    }

    pub fn release(
        &self,
        window_label: &str,
        app_scope: &str,
        dir_ref: &str,
    ) -> Result<(), NativeFsError> {
        if !dir_ref.starts_with(DIR_REF_PREFIX) {
            return Err(NativeFsError::new(
                NativeFsErrorCode::Unauthorized,
                REGISTRY_PLATFORM,
                format!("arbitrary directory paths are forbidden (expected {DIR_REF_PREFIX}<uuid>)"),
            ));
        }
        let mut guard = self.entries.lock().map_err(|_| {
            NativeFsError::new(
                NativeFsErrorCode::IoError,
                REGISTRY_PLATFORM,
                "scoped dir registry lock poisoned",
            )
        })?;
        let entry = guard.get_mut(dir_ref).ok_or_else(|| {
            NativeFsError::new(
                NativeFsErrorCode::Unauthorized,
                REGISTRY_PLATFORM,
                "unknown or ungranted directory handle",
            )
        })?;
        if entry.window_label != window_label || entry.app_scope != app_scope {
            return Err(NativeFsError::new(
                NativeFsErrorCode::ScopeMismatch,
                REGISTRY_PLATFORM,
                "directory handle belongs to a different window or app scope",
            ));
        }
        if entry.released {
            return Err(NativeFsError::new(
                NativeFsErrorCode::HandleReleased,
                REGISTRY_PLATFORM,
                "directory handle has already been released",
            ));
        }
        entry.released = true;
        Ok(())
    }

    pub fn release_window(&self, window_label: &str) -> usize {
        let Ok(mut guard) = self.entries.lock() else {
            return 0;
        };
        let mut count = 0;
        for entry in guard.values_mut() {
            if entry.window_label == window_label && !entry.released {
                entry.released = true;
                count += 1;
            }
        }
        count
    }
}

fn validate_relative_path(rel_path: &str, allow_empty: bool) -> Result<Vec<String>, NativeFsError> {
    if rel_path.is_empty() {
        if allow_empty {
            return Ok(Vec::new());
        }
        return Err(NativeFsError::new(
            NativeFsErrorCode::InvalidInput,
            REGISTRY_PLATFORM,
            "relative path must be non-empty",
        ));
    }
    if rel_path.starts_with('/')
        || rel_path.contains('\\')
        || rel_path.bytes().any(|b| b < 0x20 || b == 0x7F)
    {
        return Err(NativeFsError::new(
            NativeFsErrorCode::InvalidInput,
            REGISTRY_PLATFORM,
            "relative path contains forbidden prefix, backslash, or control characters",
        ));
    }
    let mut parts = Vec::new();
    for segment in rel_path.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(NativeFsError::new(
                NativeFsErrorCode::InvalidInput,
                REGISTRY_PLATFORM,
                "relative path must not contain empty, dot, or traversal segments",
            ));
        }
        parts.push(segment.to_string());
    }
    for comp in Path::new(rel_path).components() {
        if !matches!(comp, Component::Normal(_)) {
            return Err(NativeFsError::new(
                NativeFsErrorCode::InvalidInput,
                REGISTRY_PLATFORM,
                "relative path must contain normal segments only",
            ));
        }
    }
    Ok(parts)
}

fn verify_existing_no_symlinks(root: &Path, parts: &[String]) -> Result<PathBuf, NativeFsError> {
    let mut current = root.to_path_buf();
    for part in parts {
        current.push(part);
        match fs::symlink_metadata(&current) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(NativeFsError::new(
                        NativeFsErrorCode::Unauthorized,
                        REGISTRY_PLATFORM,
                        "refusing symlink inside scoped directory",
                    ));
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
            Err(err) => {
                return Err(NativeFsError::new(
                    NativeFsErrorCode::IoError,
                    REGISTRY_PLATFORM,
                    format!("failed to inspect path inside scoped directory: {err}"),
                ));
            }
        }
    }
    Ok(current)
}

pub fn list_scoped_dir_entries(
    root: &Path,
    rel_dir: Option<&str>,
) -> Result<Vec<ScopedDirEntry>, NativeFsError> {
    let parts = match rel_dir {
        Some(raw) => validate_relative_path(raw, true)?,
        None => Vec::new(),
    };
    let target = verify_existing_no_symlinks(root, &parts)?;
    let canonical_target = fs::canonicalize(&target).map_err(|e| {
        NativeFsError::new(
            NativeFsErrorCode::InvalidInput,
            REGISTRY_PLATFORM,
            format!("scoped directory target unavailable: {e}"),
        )
    })?;
    if !canonical_target.starts_with(root) {
        return Err(NativeFsError::new(
            NativeFsErrorCode::Unauthorized,
            REGISTRY_PLATFORM,
            "scoped directory target escapes authorized root",
        ));
    }
    let meta = fs::symlink_metadata(&canonical_target).map_err(|e| {
        NativeFsError::new(
            NativeFsErrorCode::IoError,
            REGISTRY_PLATFORM,
            format!("failed to stat directory: {e}"),
        )
    })?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(NativeFsError::new(
            NativeFsErrorCode::InvalidInput,
            REGISTRY_PLATFORM,
            "target path is not a directory",
        ));
    }
    let mut entries = Vec::new();
    let dir_iter = fs::read_dir(&canonical_target).map_err(|e| {
        NativeFsError::new(
            NativeFsErrorCode::IoError,
            REGISTRY_PLATFORM,
            format!("failed to read scoped directory: {e}"),
        )
    })?;
    for item in dir_iter {
        if entries.len() >= MAX_SCOPED_DIR_ENTRIES {
            break;
        }
        let dir_entry = item.map_err(|e| {
            NativeFsError::new(
                NativeFsErrorCode::IoError,
                REGISTRY_PLATFORM,
                format!("failed to read directory entry: {e}"),
            )
        })?;
        let entry_meta = fs::symlink_metadata(dir_entry.path()).map_err(|e| {
            NativeFsError::new(
                NativeFsErrorCode::IoError,
                REGISTRY_PLATFORM,
                format!("failed to stat directory entry: {e}"),
            )
        })?;
        if entry_meta.file_type().is_symlink() {
            continue;
        }
        let Some(name) = dir_entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        entries.push(ScopedDirEntry {
            name,
            is_dir: entry_meta.is_dir(),
            size_bytes: if entry_meta.is_file() {
                entry_meta.len()
            } else {
                0
            },
        });
    }
    entries.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(entries)
}

pub fn read_scoped_dir_utf8(root: &Path, rel_path: &str) -> Result<String, NativeFsError> {
    let parts = validate_relative_path(rel_path, false)?;
    let target = verify_existing_no_symlinks(root, &parts)?;
    let canonical_target = fs::canonicalize(&target).map_err(|e| {
        NativeFsError::new(
            NativeFsErrorCode::InvalidInput,
            REGISTRY_PLATFORM,
            format!("file not found in scoped directory: {e}"),
        )
    })?;
    if !canonical_target.starts_with(root) {
        return Err(NativeFsError::new(
            NativeFsErrorCode::Unauthorized,
            REGISTRY_PLATFORM,
            "target file escapes authorized root",
        ));
    }
    let meta = fs::symlink_metadata(&canonical_target).map_err(|e| {
        NativeFsError::new(
            NativeFsErrorCode::IoError,
            REGISTRY_PLATFORM,
            format!("failed to stat file: {e}"),
        )
    })?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(NativeFsError::new(
            NativeFsErrorCode::InvalidInput,
            REGISTRY_PLATFORM,
            "target path must be a regular non-symlink file",
        ));
    }
    if meta.len() > MAX_SCOPED_DIR_FILE_BYTES as u64 {
        return Err(NativeFsError::new(
            NativeFsErrorCode::InvalidInput,
            REGISTRY_PLATFORM,
            format!("file exceeds max {MAX_SCOPED_DIR_FILE_BYTES} bytes"),
        ));
    }
    let bytes = fs::read(&canonical_target).map_err(|e| {
        NativeFsError::new(
            NativeFsErrorCode::IoError,
            REGISTRY_PLATFORM,
            format!("failed to read scoped file: {e}"),
        )
    })?;
    if bytes.len() > MAX_SCOPED_DIR_FILE_BYTES {
        return Err(NativeFsError::new(
            NativeFsErrorCode::InvalidInput,
            REGISTRY_PLATFORM,
            format!("file exceeds max {MAX_SCOPED_DIR_FILE_BYTES} bytes"),
        ));
    }
    String::from_utf8(bytes).map_err(|_| {
        NativeFsError::new(
            NativeFsErrorCode::InvalidInput,
            REGISTRY_PLATFORM,
            "target file is not valid UTF-8",
        )
    })
}

pub fn write_scoped_dir_utf8(
    root: &Path,
    rel_path: &str,
    content: &str,
) -> Result<usize, NativeFsError> {
    if content.len() > MAX_SCOPED_DIR_FILE_BYTES {
        return Err(NativeFsError::new(
            NativeFsErrorCode::InvalidInput,
            REGISTRY_PLATFORM,
            format!("content exceeds max {MAX_SCOPED_DIR_FILE_BYTES} bytes"),
        ));
    }
    let parts = validate_relative_path(rel_path, false)?;
    let target = verify_existing_no_symlinks(root, &parts)?;
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|e| {
            NativeFsError::new(
                NativeFsErrorCode::IoError,
                REGISTRY_PLATFORM,
                format!("failed to create parent directories: {e}"),
            )
        })?;
        let canonical_parent = fs::canonicalize(parent).map_err(|e| {
            NativeFsError::new(
                NativeFsErrorCode::IoError,
                REGISTRY_PLATFORM,
                format!("failed to canonicalize parent directory: {e}"),
            )
        })?;
        if !canonical_parent.starts_with(root) {
            return Err(NativeFsError::new(
                NativeFsErrorCode::Unauthorized,
                REGISTRY_PLATFORM,
                "target parent escapes authorized root",
            ));
        }
    }
    if let Ok(meta) = fs::symlink_metadata(&target) {
        if meta.file_type().is_symlink() || meta.is_dir() {
            return Err(NativeFsError::new(
                NativeFsErrorCode::Unauthorized,
                REGISTRY_PLATFORM,
                "refusing to overwrite symlink or directory",
            ));
        }
    }
    let parent = target.parent().unwrap_or(root);
    let tmp_path = parent.join(format!(".aiapp-write-{}.tmp", Uuid::new_v4()));
    fs::write(&tmp_path, content.as_bytes()).map_err(|e| {
        NativeFsError::new(
            NativeFsErrorCode::IoError,
            REGISTRY_PLATFORM,
            format!("failed to write temporary file: {e}"),
        )
    })?;
    if let Err(err) = fs::rename(&tmp_path, &target) {
        let _ = fs::remove_file(&tmp_path);
        return Err(NativeFsError::new(
            NativeFsErrorCode::IoError,
            REGISTRY_PLATFORM,
            format!("failed to finalize atomic write: {err}"),
        ));
    }
    Ok(content.len())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("aiapp-scoped-dir-{label}-{nanos}-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn registry_enforces_scope_and_release() {
        let root = make_temp_dir("registry");
        let reg = ScopedDirRegistry::new();
        let handle = reg.mint("main", "app-a", root.clone()).unwrap();
        assert!(handle.starts_with(DIR_REF_PREFIX));
        assert_eq!(reg.resolve("main", "app-a", &handle).unwrap(), fs::canonicalize(&root).unwrap());

        let scope_err = reg.resolve("other", "app-a", &handle).unwrap_err();
        assert_eq!(scope_err.code, NativeFsErrorCode::ScopeMismatch);

        assert_eq!(reg.release_window("main"), 1);
        let released_err = reg.resolve("main", "app-a", &handle).unwrap_err();
        assert_eq!(released_err.code, NativeFsErrorCode::HandleReleased);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn read_write_list_and_traversal_symlink_guards() {
        let root = make_temp_dir("rw");
        let outside = make_temp_dir("outside");
        let canonical_root = fs::canonicalize(&root).unwrap();

        let written = write_scoped_dir_utf8(&canonical_root, "notes/hello.txt", "world").unwrap();
        assert_eq!(written, 5);
        assert_eq!(
            read_scoped_dir_utf8(&canonical_root, "notes/hello.txt").unwrap(),
            "world"
        );
        let entries = list_scoped_dir_entries(&canonical_root, Some("notes")).unwrap();
        assert_eq!(
            entries,
            vec![ScopedDirEntry {
                name: "hello.txt".to_string(),
                is_dir: false,
                size_bytes: 5,
            }]
        );

        let trav_err = read_scoped_dir_utf8(&canonical_root, "../escape.txt").unwrap_err();
        assert_eq!(trav_err.code, NativeFsErrorCode::InvalidInput);

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, canonical_root.join("escape_link")).unwrap();
            let sym_err = write_scoped_dir_utf8(&canonical_root, "escape_link/pwn.txt", "x").unwrap_err();
            assert_eq!(sym_err.code, NativeFsErrorCode::Unauthorized);
            let root_entries = list_scoped_dir_entries(&canonical_root, None).unwrap();
            assert!(!root_entries.iter().any(|e| e.name == "escape_link"));
        }

        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
    }
}
