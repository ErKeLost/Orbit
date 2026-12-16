//! Local IPC bridge between the built-in Pi workspace extension and the
//! Orbit Rust Host.
//!
//! Pi extensions have no synchronous request/response channel to the Host:
//! `ctx.ui.setStatus` is one-way and commands are triggered by Rust prompts.
//! For the checkpoint barrier the extension must ask the Host for a workspace
//! lock and synchronously capture tree hashes before Pi continues. This module
//! starts a loopback-only, token-authenticated TCP server (one request per line
//! of JSON) and dispatches lock/capture operations to the Coordinator and
//! Shadow Git service. The port and token travel to the Pi worker via explicit
//! environment variables in `pi_connect`.

use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tauri::Manager;

use crate::shadow_git::{self, CaptureMeta};
use crate::workspace_coordinator::{
    coordinator, LockOwnerInput, WorkspaceCoordinator, WorkspaceLockOwner,
};

#[derive(Debug, Clone)]
pub(crate) struct IpcInfo {
    pub port: u16,
    pub token: String,
}

#[derive(Debug, Clone)]
struct DynamicBinding {
    connection_id: String,
    worktree_cwd: Option<String>,
}

static IPC_INFO: OnceLock<Option<IpcInfo>> = OnceLock::new();
static DYNAMIC_BINDINGS: OnceLock<Mutex<HashMap<String, DynamicBinding>>> = OnceLock::new();

pub(crate) fn register_dynamic_binding(
    session_id: &str,
    connection_id: &str,
    worktree_cwd: Option<&Path>,
) {
    if session_id.trim().is_empty() {
        return;
    }
    let map = DYNAMIC_BINDINGS.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(mut guard) = map.lock() {
        guard.insert(
            session_id.to_string(),
            DynamicBinding {
                connection_id: connection_id.to_string(),
                worktree_cwd: worktree_cwd.map(|p| p.to_string_lossy().into_owned()),
            },
        );
    }
}

pub(crate) fn clear_dynamic_binding(session_id: &str) {
    let Some(map) = DYNAMIC_BINDINGS.get() else {
        return;
    };
    if let Ok(mut guard) = map.lock() {
        guard.remove(session_id);
    }
}

/// Start the loopback IPC server once and return its connection info.
pub(crate) fn ensure_server(app: &tauri::AppHandle) -> Option<IpcInfo> {
    IPC_INFO
        .get_or_init(|| {
            let base = app
                .path()
                .app_data_dir()
                .ok()
                .map(|dir| dir.join("shadow-git"))?;
            shadow_git::start_recovery(base.clone());
            if let Err(error) = crate::shadow_v3::recover_transactions(&base) {
                // Pending journals still block overlapping V3 mutations. Do
                // not disable IPC for unrelated projects or legacy captures.
                log::error!("[shadow-ipc] V3 事务恢复未完成：{error}");
            }
            let listener = match TcpListener::bind(("127.0.0.1", 0)) {
                Ok(listener) => listener,
                Err(error) => {
                    log::warn!("[shadow-ipc] 无法绑定本地 IPC 端口：{error}");
                    return None;
                }
            };
            let port = listener.local_addr().ok()?.port();
            let token = uuid::Uuid::new_v4().to_string();
            let server_token = token.clone();
            let spawned = std::thread::Builder::new()
                .name("orbit-shadow-ipc".into())
                .spawn(move || {
                    for stream in listener.incoming() {
                        let Ok(stream) = stream else { continue };
                        let base = base.clone();
                        let token = server_token.clone();
                        let _ = std::thread::Builder::new()
                            .name("orbit-shadow-ipc-conn".into())
                            .spawn(move || {
                                handle_connection(stream, &base, &token);
                            });
                    }
                });
            match spawned {
                Ok(_) => Some(IpcInfo { port, token }),
                Err(error) => {
                    log::warn!("[shadow-ipc] 无法启动本地 IPC 线程：{error}");
                    None
                }
            }
        })
        .clone()
}

fn handle_connection(mut stream: TcpStream, base: &Path, expected_token: &str) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(120)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));
    let reader_stream = match stream.try_clone() {
        Ok(stream) => stream,
        Err(_) => return,
    };
    let mut reader = BufReader::new(reader_stream);
    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) => {
                let request: Value = match serde_json::from_str(line.trim()) {
                    Ok(value) => value,
                    Err(_) => {
                        let _ = writeln!(
                            stream,
                            "{}",
                            json!({"ok": false, "code": "BAD_REQUEST", "message": "invalid JSON"})
                        );
                        break;
                    }
                };
                let token = request.get("token").and_then(Value::as_str).unwrap_or("");
                let response = if token != expected_token {
                    json!({"ok": false, "code": "UNAUTHORIZED", "message": "invalid token"})
                } else {
                    dispatch(base, coordinator(), &request)
                };
                if writeln!(stream, "{response}").is_err() {
                    break;
                }
                if stream.flush().is_err() {
                    break;
                }
            }
            Err(_) => break,
        }
    }
}

fn dispatch(base: &Path, coordinator: &WorkspaceCoordinator, request: &Value) -> Value {
    let op = request.get("op").and_then(Value::as_str).unwrap_or("");
    match op {
        "lock.acquire" => {
            let input = match parse_owner_input(request) {
                Ok(input) => input,
                Err(error) => return json!({"ok": false, "code": "BAD_REQUEST", "message": error}),
            };
            let paths = match request_roots(request) {
                Ok(paths) => paths,
                Err(error) => return json!({"ok": false, "code": "BAD_REQUEST", "message": error}),
            };
            let connection_id = request
                .get("connectionId")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty());
            let result = coordinator.try_acquire(&paths, &input, connection_id);
            json!({"ok": true, "result": result})
        }
        "lock.release" => {
            let owner: WorkspaceLockOwner = match request.get("owner").cloned().map(serde_json::from_value) {
                Some(Ok(owner)) => owner,
                _ => return json!({"ok": false, "code": "BAD_REQUEST", "message": "missing owner"}),
            };
            let result = coordinator.release(&owner);
            json!({"ok": true, "result": result})
        }
        "lock.status" => {
            let status = if let Some(workspace_id) = request.get("workspaceId").and_then(Value::as_str) {
                Ok(coordinator.status(workspace_id))
            } else {
                match request_roots(request) {
                    Ok(paths) => coordinator.status_for_roots(&paths),
                    Err(error) => Err(error),
                }
            };
            match status {
                Ok(status) => json!({"ok": true, "result": status}),
                Err(message) => json!({"ok": false, "code": "BAD_REQUEST", "message": message}),
            }
        }
        "baseline.ensure" => {
            let owner: WorkspaceLockOwner = match request.get("owner").cloned().map(serde_json::from_value) {
                Some(Ok(owner)) => owner,
                _ => return json!({"ok": false, "code": "BAD_REQUEST", "message": "missing owner"}),
            };
            let paths = match request_roots(request) {
                Ok(paths) => paths,
                Err(error) => return json!({"ok": false, "code": "BAD_REQUEST", "message": error}),
            };
            if let Err(error) = coordinator.verify_owner(&owner, &paths) {
                return json!({"ok": false, "code": "LOCK_NOT_HELD", "message": error});
            }
            match shadow_git::baseline_ensure_at(
                base,
                &owner.workspace_id,
                &owner.session_id,
                &owner.run_id,
                &paths,
            ) {
                Ok(checkpoint) => json!({"ok": true, "result": checkpoint}),
                Err(error) => capture_error_response(error),
            }
        }
        "checkpoint.capture" => {
            let owner: WorkspaceLockOwner = match request.get("owner").cloned().map(serde_json::from_value) {
                Some(Ok(owner)) => owner,
                _ => return json!({"ok": false, "code": "BAD_REQUEST", "message": "missing owner"}),
            };
            let paths = match request_roots(request) {
                Ok(paths) => paths,
                Err(error) => return json!({"ok": false, "code": "BAD_REQUEST", "message": error}),
            };
            if let Err(error) = coordinator.verify_owner(&owner, &paths) {
                // If the owner still holds an active lock, the path itself
                // became unusable (deleted/renamed) between acquisition and
                // capture: let capture record a capture_failed checkpoint.
                if !coordinator.owns_active_lock(&owner) {
                    return json!({"ok": false, "code": "LOCK_NOT_HELD", "message": error});
                }
            }
            let meta = CaptureMeta {
                message_id: request
                    .get("messageId")
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
                    .map(str::to_owned),
                tool_result_entry_ids: request
                    .get("toolResultEntryIds")
                    .and_then(Value::as_array)
                    .map(|items| {
                        items
                            .iter()
                            .filter_map(Value::as_str)
                            .map(str::to_owned)
                            .collect()
                    })
                    .unwrap_or_default(),
                turn_index: request.get("turnIndex").and_then(Value::as_i64),
                outcome: request.get("outcome").and_then(Value::as_str).map(str::to_owned),
                timestamp_ms: request.get("timestamp").and_then(Value::as_i64),
            };
            match shadow_git::capture_at(
                base,
                &owner.workspace_id,
                &owner.session_id,
                &owner.run_id,
                &owner.iteration_id,
                &meta,
                &paths,
            ) {
                Ok(checkpoint) => json!({"ok": true, "result": checkpoint}),
                Err(error) => capture_error_response(error),
            }
        }
        "checkpoint.finalize.pending" => {
            let results = shadow_git::finalize_pending_at(base, true);
            let failures: Vec<Value> = results
                .into_iter()
                .filter_map(|(id, outcome)| outcome.err().map(|error| json!({"id": id, "error": error})))
                .collect();
            json!({"ok": failures.is_empty(), "result": {"failures": failures}})
        }
        "v3.session.lookup" => {
            let session_id = request.get("sessionId").and_then(Value::as_str).unwrap_or("").trim();
            if session_id.is_empty() {
                return json!({"ok": true, "result": null});
            }
            let binding = DYNAMIC_BINDINGS
                .get()
                .and_then(|map| map.lock().ok())
                .and_then(|guard| guard.get(session_id).cloned());
            if let Some(session) = crate::shadow_v3::get_session(base, session_id) {
                let root_map: serde_json::Map<String, Value> = session
                    .roots
                    .iter()
                    .map(|root| (root.root_path.clone(), Value::String(root.worktree_path.clone())))
                    .collect();
                let worktree_cwd = binding
                    .as_ref()
                    .and_then(|item| item.worktree_cwd.clone())
                    .or_else(|| session.roots.first().map(|root| root.worktree_path.clone()));
                let connection_id = binding.map(|item| item.connection_id);
                json!({
                    "ok": true,
                    "result": {
                        "v3SessionId": session.session_id,
                        "rootMap": Value::Object(root_map),
                        "worktreeCwd": worktree_cwd,
                        "connectionId": connection_id,
                    }
                })
            } else if let Some(binding) = binding {
                json!({
                    "ok": true,
                    "result": {
                        "v3SessionId": null,
                        "connectionId": binding.connection_id,
                    }
                })
            } else {
                json!({"ok": true, "result": null})
            }
        }
        "v3.env.ensure" => {
            let session_id = request.get("sessionId").and_then(Value::as_str).unwrap_or("").trim();
            let Some(session) = crate::shadow_v3::get_session(base, session_id) else {
                return json!({"ok": false, "code": "V3_ENV_FAILED", "message": "session 尚未创建 shadow worktree"});
            };
            match crate::shadow_v3_environment::prepare_heavy(base, &session) {
                Ok(()) => json!({"ok": true, "result": {"ready": true}}),
                Err(error) => json!({"ok": false, "code": "V3_ENV_FAILED", "message": error}),
            }
        }
        "v3.session.ensure" => {
            let session_id = request.get("sessionId").and_then(Value::as_str).unwrap_or("");
            let paths = match request_roots(request) { Ok(paths) => paths, Err(error) => return json!({"ok": false, "code": "BAD_REQUEST", "message": error}) };
            match crate::shadow_v3::create_session(base, session_id, &paths) {
                Ok(session) => json!({"ok": true, "result": session}),
                Err(error) => json!({"ok": false, "code": "V3_SESSION_FAILED", "message": error}),
            }
        }
        "v3.workspace.reconcile" => {
            let result = if let Some(session_id) = request.get("sessionId").and_then(Value::as_str).filter(|id| !id.trim().is_empty()) {
                crate::shadow_v3::reconcile_session(base, session_id)
            } else {
                match request_roots(request) {
                    Ok(roots) => crate::shadow_v3::reconcile_workspace(base, &roots),
                    Err(error) => return json!({"ok": false, "code": "BAD_REQUEST", "message": error}),
                }
            };
            match result {
                Ok(outcome) => json!({"ok": true, "result": outcome}),
                Err(error) => json!({"ok": false, "code": "V3_RECONCILE_FAILED", "message": error}),
            }
        }
        "v3.run.begin" => {
            let session_id = request.get("sessionId").and_then(Value::as_str).unwrap_or("");
            let run_id = request.get("runId").and_then(Value::as_str).unwrap_or("");
            match crate::shadow_v3::begin_run(base, session_id, run_id) {
                Ok(run) => json!({"ok": true, "result": run}),
                Err(error) => json!({"ok": false, "code": "V3_RUN_FAILED", "message": error}),
            }
        }
        "v3.checkpoint" => {
            let session_id = request.get("sessionId").and_then(Value::as_str).unwrap_or("");
            let run_id = request.get("runId").and_then(Value::as_str).unwrap_or("");
            let iteration_id = request.get("iterationId").and_then(Value::as_str).unwrap_or("");
            let message_id = request.get("messageId").and_then(Value::as_str);
            match crate::shadow_v3::checkpoint_iteration(base, session_id, run_id, iteration_id, message_id) {
                Ok(cp) => json!({"ok": true, "result": cp}),
                Err(error) => json!({"ok": false, "code": "V3_CHECKPOINT_FAILED", "message": error}),
            }
        }
        "v3.run.cancel" => {
            let run_id = request.get("runId").and_then(Value::as_str).unwrap_or("");
            let session_id = request.get("sessionId").and_then(Value::as_str).unwrap_or("");
            match crate::shadow_v3::cancel_run(base, session_id, run_id) {
                Ok(run) => json!({"ok": true, "result": run}),
                Err(error) => json!({"ok": false, "code": "V3_CANCEL_FAILED", "message": error}),
            }
        }
        "v3.run.finish" => {
            let session_id = request.get("sessionId").and_then(Value::as_str).unwrap_or("");
            let run_id = request.get("runId").and_then(Value::as_str).unwrap_or("");
            let max_attempts = request.get("maxAttempts").and_then(Value::as_u64).unwrap_or(3) as u8;
            match crate::shadow_v3::finish_run(base, session_id, run_id, max_attempts) {
                Ok(outcome) => json!({"ok": true, "result": outcome}),
                Err(error) => json!({"ok": false, "code": "V3_MERGE_FAILED", "message": error}),
            }
        }
        other => json!({"ok": false, "code": "UNKNOWN_OP", "message": format!("unknown op: {other}")}),
    }
}

fn capture_error_response(error: String) -> Value {
    let code = if error.starts_with("GIT_UNAVAILABLE") {
        "GIT_UNAVAILABLE"
    } else if error.starts_with("UNSUPPORTED_ROOT") {
        "UNSUPPORTED_ROOT"
    } else if error.starts_with("CAPTURE_TIMEOUT") {
        "CAPTURE_TIMEOUT"
    } else {
        "CAPTURE_FAILED"
    };
    json!({"ok": false, "code": code, "message": error})
}

fn parse_owner_input(request: &Value) -> Result<LockOwnerInput, String> {
    let field = |name: &str| {
        request
            .get(name)
            .and_then(Value::as_str)
            .ok_or_else(|| format!("missing {name}"))
    };
    Ok(LockOwnerInput {
        session_id: field("sessionId")?.to_string(),
        run_id: field("runId")?.to_string(),
        iteration_id: field("iterationId")?.to_string(),
    })
}

fn request_roots(request: &Value) -> Result<Vec<PathBuf>, String> {
    let mut roots: Vec<PathBuf> = request
        .get("roots")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .filter(|value| !value.trim().is_empty())
                .map(PathBuf::from)
                .collect()
        })
        .unwrap_or_default();
    if roots.is_empty() {
        if let Some(cwd) = request.get("cwd").and_then(Value::as_str).filter(|value| !value.trim().is_empty()) {
            roots.push(PathBuf::from(cwd));
        }
    }
    if roots.is_empty() {
        return Err("missing roots".into());
    }
    Ok(roots)
}


#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn project(tmp: &Path, name: &str) -> PathBuf {
        let root = tmp.join(name);
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("a.txt"), "one\n").unwrap();
        root
    }

    #[test]
    #[ignore = "requires bundled Pi: node scripts/bundle-pi.mjs"]
    fn real_pi_rpc_v3_session_lifecycle() {
        use crate::shadow_v3::{create_session, list_checkpoints};
        let temp = tempfile::tempdir().unwrap();
        let directory = dunce::canonicalize(temp.path()).unwrap();
        let base = directory.join("shadow");
        let original = directory.join("original");
        fs::create_dir(&original).unwrap();
        fs::write(original.join("a.txt"), "baseline\n").unwrap();
        let a = create_session(&base, "pi-e2e-legacy", std::slice::from_ref(&original)).unwrap();
        let b = create_session(&base, "pi-e2e-new", std::slice::from_ref(&original)).unwrap();
        let a_file = directory.join("legacy.jsonl");
        let b_file = directory.join("new.jsonl");
        crate::pi_session::create_session_header(&a_file, &a.session_id, &original).unwrap();
        let entry = json!({"type":"message","id":"legacy1","parentId":null,"timestamp":"2026-01-01T00:00:00Z","message":{"role":"user","content":[{"type":"text","text":"legacy conversation witness"}],"timestamp":1767225600000i64}});
        writeln!(fs::OpenOptions::new().append(true).open(&a_file).unwrap(), "{entry}").unwrap();
        crate::pi_session::move_session_cwd(&a_file, &a.session_id, &original, Path::new(&a.roots[0].worktree_path)).unwrap();
        crate::pi_session::create_session_header(&b_file, &b.session_id, Path::new(&b.roots[0].worktree_path)).unwrap();
        assert!(list_checkpoints(&base, &a.session_id).is_empty());
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let token = uuid::Uuid::new_v4().to_string();
        let server_base = base.clone();
        let server_token = token.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                handle_connection(stream, &server_base, &server_token);
            }
        });
        let fixture = directory.join("fixture.json");
        fs::write(&fixture, serde_json::to_vec(&json!({"directory":directory,"original":original,"sessions":[&a,&b],"files":[a_file,b_file],"port":port,"token":token})).unwrap()).unwrap();
        let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts/e2e-shadow-v3.mjs");
        let status = std::process::Command::new("node").arg(script).arg(fixture).status().unwrap();
        assert!(status.success());
        let checkpoints = list_checkpoints(&base, &b.session_id);
        assert!(checkpoints.len() >= 4);
        assert!(checkpoints.iter().all(|cp| cp.run_id == checkpoints[0].run_id && cp.message_id.is_some()));
    }

    #[test]
    fn dispatch_acquires_captures_and_releases() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("shadow-base");
        let root = project(tmp.path(), "project");
        let root_text = root.to_string_lossy().into_owned();
        let acquire = dispatch(
            &base,
            &coordinator(),
            &json!({
                "op": "lock.acquire",
                "roots": [root_text],
                "sessionId": "ipc-session",
                "runId": "ipc-run",
                "iterationId": "ipc-it-1",
                "connectionId": "ipc-conn"
            }),
        );
        assert_eq!(acquire["ok"], true);
        assert_eq!(acquire["result"]["ok"], true);
        let owner = acquire["result"]["owner"].clone();
        let baseline = dispatch(
            &base,
            &coordinator(),
            &json!({
                "op": "baseline.ensure",
                "roots": [root_text],
                "owner": owner
            }),
        );
        assert_eq!(baseline["ok"], true, "{baseline}");
        assert_eq!(baseline["result"]["status"], "finalized");

        fs::write(root.join("a.txt"), "two\n").unwrap();
        let capture = dispatch(
            &base,
            &coordinator(),
            &json!({
                "op": "checkpoint.capture",
                "roots": [root_text],
                "owner": owner,
                "messageId": "msg-1",
                "toolResultEntryIds": ["entry-1"],
                "turnIndex": 1,
                "outcome": "completed",
                "timestamp": 1_700_000_000_000_i64
            }),
        );
        assert_eq!(capture["ok"], true, "{capture}");
        assert_eq!(capture["result"]["status"], "captured");
        assert_eq!(capture["result"]["messageId"], "msg-1");
        shadow_git::finalize_pending_at(&base, false);
        let checkpoints = shadow_git::checkpoints_at(&base);
        assert!(checkpoints.iter().any(|item| item.status == shadow_git::CheckpointStatus::Finalized && item.message_id.as_deref() == Some("msg-1")));

        let release = dispatch(
            &base,
            &coordinator(),
            &json!({"op": "lock.release", "owner": owner}),
        );
        assert_eq!(release["ok"], true);
        assert_eq!(release["result"]["released"], true);
        let status = dispatch(&base, &coordinator(), &json!({"op": "lock.status", "roots": [root_text]}));
        assert_eq!(status["result"]["locked"], false);
    }

    #[test]
    fn capture_requires_lock_and_capture_failure_is_reported_without_dropping_ownership() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("shadow-base");
        let root = project(tmp.path(), "project");
        let root_text = root.to_string_lossy().into_owned();
        let acquire = dispatch(
            &base,
            &coordinator(),
            &json!({
                "op": "lock.acquire",
                "roots": [root_text],
                "sessionId": "ipc-session-2",
                "runId": "ipc-run-2",
                "iterationId": "ipc-it-2",
                "connectionId": "ipc-conn-2"
            }),
        );
        let owner = acquire["result"]["owner"].clone();
        let mut other_owner = owner.clone();
        other_owner["iterationId"] = json!("other-iteration");
        let without_lock = dispatch(
            &base,
            &coordinator(),
            &json!({
                "op": "checkpoint.capture",
                "roots": [root_text],
                "owner": other_owner
            }),
        );
        assert_eq!(without_lock["ok"], false);
        assert_eq!(without_lock["code"], "LOCK_NOT_HELD");

        // Make the workspace disappear after lock acquisition: capture fails
        // open, records capture_failed, and the owner still holds/release the lock.
        fs::remove_dir_all(&root).unwrap();
        let failed = dispatch(
            &base,
            &coordinator(),
            &json!({
                "op": "checkpoint.capture",
                "roots": [root_text],
                "owner": owner
            }),
        );
        assert_eq!(failed["ok"], false);
        assert_eq!(failed["code"], "CAPTURE_FAILED");
        assert!(shadow_git::checkpoints_at(&base)
            .iter()
            .any(|item| item.status == shadow_git::CheckpointStatus::CaptureFailed));
        // The extension releases in `finally`; verify ownership survives until
        // release and is then freed.
        let still_held = dispatch(&base, &coordinator(), &json!({"op": "lock.status", "workspaceId": owner["workspaceId"]}));
        assert_eq!(still_held["result"]["locked"], true);
        dispatch(&base, &coordinator(), &json!({"op": "lock.release", "owner": owner}));
        let released = dispatch(&base, &coordinator(), &json!({"op": "lock.status", "workspaceId": owner["workspaceId"]}));
        assert_eq!(released["result"]["locked"], false);
    }

    #[test]
    fn v3_session_lookup_and_env_ensure_prepare_deferred_dependencies() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("shadow-base");
        let root = project(tmp.path(), "v3-lookup-project");
        fs::write(root.join(".env"), "SECRET=1").unwrap();
        fs::create_dir_all(root.join("node_modules/demo")).unwrap();
        fs::write(root.join("node_modules/demo/index.js"), "ok").unwrap();

        let session = crate::shadow_v3::create_session(&base, "dyn-v3-session", std::slice::from_ref(&root)).unwrap();
        crate::shadow_v3_environment::prepare_fast(&base, &session).unwrap();
        let wt = PathBuf::from(&session.roots[0].worktree_path);
        assert!(wt.join(".env").is_file());
        assert!(!wt.join("node_modules").exists());

        register_dynamic_binding("dyn-v3-session", "conn-dyn-1", Some(&wt));
        let lookup = dispatch(&base, &coordinator(), &json!({"op": "v3.session.lookup", "sessionId": "dyn-v3-session"}));
        assert_eq!(lookup["ok"], true, "{lookup}");
        assert_eq!(lookup["result"]["v3SessionId"], "dyn-v3-session");
        assert_eq!(lookup["result"]["connectionId"], "conn-dyn-1");
        assert_eq!(lookup["result"]["worktreeCwd"], wt.to_string_lossy().as_ref());

        let ensured = dispatch(&base, &coordinator(), &json!({"op": "v3.env.ensure", "sessionId": "dyn-v3-session"}));
        assert_eq!(ensured["ok"], true, "{ensured}");
        assert_eq!(ensured["result"]["ready"], true);
        assert_eq!(fs::read_to_string(wt.join("node_modules/demo/index.js")).unwrap(), "ok");
        clear_dynamic_binding("dyn-v3-session");
    }
}
