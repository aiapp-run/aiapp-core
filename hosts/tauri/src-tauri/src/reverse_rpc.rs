//! Cloud-to-device reverse RPC protocol and dispatcher for Tauri 2.
//!
//! Connects outbound to an explicit `wss://` (or loopback `ws://`) gateway without
//! requiring local Node.js, and dispatches ONLY explicitly granted local capabilities
//! (`fs.listDir`, `fs.readFile`, `fs.writeFile`, `clipboard.read`, `clipboard.write`).
//! Never executes shell commands or accesses ungranted paths.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::clipboard::ClipboardAdapter;
use crate::platform_fs::{NativeFsError, NativeFsErrorCode};
use crate::scoped_dir::{
    list_scoped_dir_entries, read_scoped_dir_utf8, write_scoped_dir_utf8, ScopedDirRegistry,
};

const REVERSE_RPC_PLATFORM: &str = "reverse-rpc";
const MAX_DEVICE_SLUG_LEN: usize = 64;
const DEFAULT_RECONNECT_WAIT_MS: u64 = 10_000;
const MAX_RECONNECT_WAIT_MS: u64 = 60_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReverseRpcConnectPlan {
    endpoint_url: String,
    device_slug: String,
    reconnect_wait_ms: u64,
}

impl ReverseRpcConnectPlan {
    pub fn prepare(
        endpoint_url: &str,
        token: &str,
        device_slug: &str,
        requested_wait_ms: Option<u64>,
        forbidden_flags: &[&str],
    ) -> Result<Self, NativeFsError> {
        for flag in forbidden_flags {
            let lower = flag.to_ascii_lowercase();
            if lower.contains("resume") || lower.contains("replay") {
                return Err(NativeFsError::new(
                    NativeFsErrorCode::InvalidInput,
                    REVERSE_RPC_PLATFORM,
                    "reverse_rpc_protocol_resume_refused",
                ));
            }
            if lower.contains("listen") || lower.contains("ingress") || lower.contains("bind") {
                return Err(NativeFsError::new(
                    NativeFsErrorCode::InvalidInput,
                    REVERSE_RPC_PLATFORM,
                    "reverse_rpc_ingress_refused",
                ));
            }
        }

        let trimmed_url = endpoint_url.trim();
        let trimmed_tok = token.trim();
        if trimmed_tok.is_empty() || trimmed_tok.chars().any(|c| c.is_control()) {
            return Err(NativeFsError::new(
                NativeFsErrorCode::InvalidInput,
                REVERSE_RPC_PLATFORM,
                "reverse_rpc_invalid_token",
            ));
        }
        let slug = device_slug.trim();
        if slug.is_empty()
            || slug.len() > MAX_DEVICE_SLUG_LEN
            || !slug
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        {
            return Err(NativeFsError::new(
                NativeFsErrorCode::InvalidInput,
                REVERSE_RPC_PLATFORM,
                "reverse_rpc_invalid_slug",
            ));
        }

        let (scheme, rest) = trimmed_url.split_once("://").ok_or_else(|| {
            NativeFsError::new(
                NativeFsErrorCode::InvalidInput,
                REVERSE_RPC_PLATFORM,
                "reverse_rpc_invalid_url_scheme",
            )
        })?;
        let authority = rest.split('/').next().unwrap_or("");
        if authority.contains('@') || authority.is_empty() {
            return Err(NativeFsError::new(
                NativeFsErrorCode::InvalidInput,
                REVERSE_RPC_PLATFORM,
                "reverse_rpc_userinfo_forbidden",
            ));
        }
        let host = authority.split(':').next().unwrap_or("").to_ascii_lowercase();
        if scheme == "wss" {
            if host.is_empty() {
                return Err(NativeFsError::new(
                    NativeFsErrorCode::InvalidInput,
                    REVERSE_RPC_PLATFORM,
                    "reverse_rpc_missing_host",
                ));
            }
        } else if scheme == "ws" {
            if host != "127.0.0.1" && host != "localhost" {
                return Err(NativeFsError::new(
                    NativeFsErrorCode::InvalidInput,
                    REVERSE_RPC_PLATFORM,
                    "reverse_rpc_ws_loopback_only",
                ));
            }
        } else {
            return Err(NativeFsError::new(
                NativeFsErrorCode::InvalidInput,
                REVERSE_RPC_PLATFORM,
                "reverse_rpc_unsupported_scheme",
            ));
        }

        let reconnect_wait_ms = requested_wait_ms
            .unwrap_or(DEFAULT_RECONNECT_WAIT_MS)
            .clamp(1_000, MAX_RECONNECT_WAIT_MS);

        Ok(Self {
            endpoint_url: trimmed_url.to_string(),
            device_slug: slug.to_string(),
            reconnect_wait_ms,
        })
    }

    pub fn endpoint_url(&self) -> &str {
        &self.endpoint_url
    }

    pub fn device_slug(&self) -> &str {
        &self.device_slug
    }

    pub fn reconnect_wait_ms(&self) -> u64 {
        self.reconnect_wait_ms
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReverseRpcRequest {
    pub id: String,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReverseRpcResponse {
    pub id: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl ReverseRpcResponse {
    fn ok(id: String, result: Value) -> Self {
        Self {
            id,
            ok: true,
            result: Some(result),
            error: None,
        }
    }

    fn err(id: String, error: impl Into<String>) -> Self {
        Self {
            id,
            ok: false,
            result: None,
            error: Some(error.into()),
        }
    }
}

pub fn dispatch_reverse_rpc_request(
    req: ReverseRpcRequest,
    window_label: &str,
    app_scope: &str,
    dir_registry: &ScopedDirRegistry,
    clipboard: &dyn ClipboardAdapter,
) -> ReverseRpcResponse {
    match req.method.as_str() {
        "fs.listDir" => {
            let dir_ref = match req.params.get("dirRef").and_then(|v| v.as_str()) {
                Some(s) => s,
                None => return ReverseRpcResponse::err(req.id, "invalid_params: missing dirRef"),
            };
            let rel_dir = req.params.get("relDir").and_then(|v| v.as_str());
            let root = match dir_registry.resolve(window_label, app_scope, dir_ref) {
                Ok(r) => r,
                Err(e) => return ReverseRpcResponse::err(req.id, format!("invalid_handle: {}", e.message)),
            };
            match list_scoped_dir_entries(&root, rel_dir) {
                Ok(entries) => ReverseRpcResponse::ok(req.id, json!({ "entries": entries })),
                Err(e) => ReverseRpcResponse::err(req.id, e.message),
            }
        }
        "fs.readFile" => {
            let dir_ref = match req.params.get("dirRef").and_then(|v| v.as_str()) {
                Some(s) => s,
                None => return ReverseRpcResponse::err(req.id, "invalid_params: missing dirRef"),
            };
            let rel_path = match req.params.get("relPath").and_then(|v| v.as_str()) {
                Some(s) => s,
                None => return ReverseRpcResponse::err(req.id, "invalid_params: missing relPath"),
            };
            let root = match dir_registry.resolve(window_label, app_scope, dir_ref) {
                Ok(r) => r,
                Err(e) => return ReverseRpcResponse::err(req.id, format!("invalid_handle: {}", e.message)),
            };
            match read_scoped_dir_utf8(&root, rel_path) {
                Ok(content) => ReverseRpcResponse::ok(req.id, json!({ "content": content })),
                Err(e) => ReverseRpcResponse::err(req.id, e.message),
            }
        }
        "fs.writeFile" => {
            let dir_ref = match req.params.get("dirRef").and_then(|v| v.as_str()) {
                Some(s) => s,
                None => return ReverseRpcResponse::err(req.id, "invalid_params: missing dirRef"),
            };
            let rel_path = match req.params.get("relPath").and_then(|v| v.as_str()) {
                Some(s) => s,
                None => return ReverseRpcResponse::err(req.id, "invalid_params: missing relPath"),
            };
            let content = match req.params.get("content").and_then(|v| v.as_str()) {
                Some(s) => s,
                None => return ReverseRpcResponse::err(req.id, "invalid_params: missing content"),
            };
            let root = match dir_registry.resolve(window_label, app_scope, dir_ref) {
                Ok(r) => r,
                Err(e) => return ReverseRpcResponse::err(req.id, format!("invalid_handle: {}", e.message)),
            };
            match write_scoped_dir_utf8(&root, rel_path, content) {
                Ok(written_bytes) => ReverseRpcResponse::ok(req.id, json!({ "writtenBytes": written_bytes })),
                Err(e) => ReverseRpcResponse::err(req.id, e.message),
            }
        }
        "clipboard.read" => match clipboard.read_text() {
            Ok(text) => ReverseRpcResponse::ok(req.id, json!({ "text": text })),
            Err(e) => ReverseRpcResponse::err(req.id, e.message),
        },
        "clipboard.write" => {
            let text = match req.params.get("text").and_then(|v| v.as_str()) {
                Some(s) => s,
                None => return ReverseRpcResponse::err(req.id, "invalid_params: missing text"),
            };
            match clipboard.write_text(text) {
                Ok(written_bytes) => ReverseRpcResponse::ok(req.id, json!({ "writtenBytes": written_bytes })),
                Err(e) => ReverseRpcResponse::err(req.id, e.message),
            }
        }
        _ => ReverseRpcResponse::err(req.id, format!("method_not_allowed: {}", req.method)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::clipboard::MemoryClipboardAdapter;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(label: &str) -> std::path::PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("aiapp-reverse-rpc-{label}-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn connect_plan_enforces_scheme_slug_and_refuses_resume_or_ingress() {
        assert!(ReverseRpcConnectPlan::prepare(
            "wss://cloud.example.invalid/ws",
            "tok-123",
            "my-desktop_1",
            Some(90_000),
            &[],
        )
        .is_ok_and(|p| p.reconnect_wait_ms() == MAX_RECONNECT_WAIT_MS));

        assert!(ReverseRpcConnectPlan::prepare(
            "ws://127.0.0.1:19800/ws",
            "tok-123",
            "local-1",
            None,
            &[],
        )
        .is_ok());

        // Non-loopback ws:// and userinfo refused
        assert!(ReverseRpcConnectPlan::prepare("ws://evil.example/ws", "t", "s", None, &[]).is_err());
        assert!(ReverseRpcConnectPlan::prepare("wss://user:pass@cloud.example/ws", "t", "s", None, &[]).is_err());
        // Resume and ingress flags refused
        assert!(ReverseRpcConnectPlan::prepare("wss://cloud.example/ws", "t", "s", None, &["resumeCursor"]).is_err());
        assert!(ReverseRpcConnectPlan::prepare("wss://cloud.example/ws", "t", "s", None, &["listenPort"]).is_err());
    }

    #[test]
    fn dispatcher_allows_granted_dir_and_clipboard_and_blocks_traversal_and_shell() {
        let root = make_temp_dir("dispatch");
        let dir_reg = ScopedDirRegistry::new();
        let dir_ref = dir_reg.mint("main", "device-file-reader", root.clone()).unwrap();
        let clipboard = MemoryClipboardAdapter::default();

        // Write + read + list granted dir
        let write_res = dispatch_reverse_rpc_request(
            ReverseRpcRequest {
                id: "1".into(),
                method: "fs.writeFile".into(),
                params: json!({ "dirRef": dir_ref, "relPath": "notes.txt", "content": "hello reverse rpc" }),
            },
            "main",
            "device-file-reader",
            &dir_reg,
            &clipboard,
        );
        assert!(write_res.ok);

        let read_res = dispatch_reverse_rpc_request(
            ReverseRpcRequest {
                id: "2".into(),
                method: "fs.readFile".into(),
                params: json!({ "dirRef": dir_ref, "relPath": "notes.txt" }),
            },
            "main",
            "device-file-reader",
            &dir_reg,
            &clipboard,
        );
        assert!(read_res.ok);
        assert_eq!(read_res.result.unwrap()["content"], "hello reverse rpc");

        let list_res = dispatch_reverse_rpc_request(
            ReverseRpcRequest {
                id: "3".into(),
                method: "fs.listDir".into(),
                params: json!({ "dirRef": dir_ref }),
            },
            "main",
            "device-file-reader",
            &dir_reg,
            &clipboard,
        );
        assert!(list_res.ok);

        // Traversal and ungranted handle blocked
        let trav = dispatch_reverse_rpc_request(
            ReverseRpcRequest {
                id: "4".into(),
                method: "fs.readFile".into(),
                params: json!({ "dirRef": dir_ref, "relPath": "../etc/passwd" }),
            },
            "main",
            "device-file-reader",
            &dir_reg,
            &clipboard,
        );
        assert!(!trav.ok);

        let ungranted = dispatch_reverse_rpc_request(
            ReverseRpcRequest {
                id: "5".into(),
                method: "fs.readFile".into(),
                params: json!({ "dirRef": "aiapp-dir-ref://missing", "relPath": "notes.txt" }),
            },
            "main",
            "device-file-reader",
            &dir_reg,
            &clipboard,
        );
        assert!(!ungranted.ok);
        assert!(ungranted.error.unwrap().contains("invalid_handle"));

        // Arbitrary shell execution blocked
        let shell = dispatch_reverse_rpc_request(
            ReverseRpcRequest {
                id: "6".into(),
                method: "shell.exec".into(),
                params: json!({ "cmd": "id" }),
            },
            "main",
            "device-file-reader",
            &dir_reg,
            &clipboard,
        );
        assert!(!shell.ok);
        assert!(shell.error.unwrap().contains("method_not_allowed"));

        // Clipboard write + read
        let cw = dispatch_reverse_rpc_request(
            ReverseRpcRequest {
                id: "7".into(),
                method: "clipboard.write".into(),
                params: json!({ "text": "copied-value" }),
            },
            "main",
            "device-file-reader",
            &dir_reg,
            &clipboard,
        );
        assert!(cw.ok);
        let cr = dispatch_reverse_rpc_request(
            ReverseRpcRequest {
                id: "8".into(),
                method: "clipboard.read".into(),
                params: json!({}),
            },
            "main",
            "device-file-reader",
            &dir_reg,
            &clipboard,
        );
        assert!(cr.ok);
        assert_eq!(cr.result.unwrap()["text"], "copied-value");

        let _ = fs::remove_dir_all(&root);
    }
}
