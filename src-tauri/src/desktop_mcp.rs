//! Local Bearer-authenticated Streamable HTTP MCP server exposing Freefall's exact 9 desktop tools:
//! - `freefall_observe`
//! - `freefall_run_task`
//! - `freefall_task_status`
//! - `freefall_tasks`
//! - `freefall_act`
//! - `freefall_point`
//! - `freefall_decide`
//! - `freefall_stop`
//! - `freefall_set_mode`
//!
//! Strictly binds `127.0.0.1` ONLY and requires constant-time `Authorization: Bearer <token>`
//! authentication (matching Freefall `mcp/__init__.py:LocalHTTP`).

use serde_json::{json, Value};
use std::sync::{Mutex, OnceLock};
use tauri::AppHandle;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

use crate::desktop_agent::{self, DesktopAgentRunRequest};
use crate::desktop_capture;
use crate::desktop_decider::{self, DecisionQuestion};
use crate::desktop_memory;
use crate::native_overlay::DesktopMode;

pub const DEFAULT_MCP_PORT: u16 = 8766;
pub const MCP_TOOLS: [&str; 9] = [
    "freefall_observe",
    "freefall_run_task",
    "freefall_task_status",
    "freefall_tasks",
    "freefall_act",
    "freefall_point",
    "freefall_decide",
    "freefall_stop",
    "freefall_set_mode",
];

struct McpServerState {
    running: bool,
    port: u16,
    token: String,
    abort_handle: Option<tokio::task::AbortHandle>,
}

impl Default for McpServerState {
    fn default() -> Self {
        Self {
            running: false,
            port: DEFAULT_MCP_PORT,
            token: String::new(),
            abort_handle: None,
        }
    }
}

fn state_lock() -> &'static Mutex<McpServerState> {
    static STATE: OnceLock<Mutex<McpServerState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(McpServerState::default()))
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn generate_mcp_token() -> String {
    // 64 hex chars (256-bit) printable ASCII with no spaces (>= 32 chars required by Freefall)
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

fn load_or_create_token() -> String {
    if let Ok(env_tok) = std::env::var("FREEFALL_MCP_TOKEN") {
        let t = env_tok.trim();
        if t.len() >= 32 && t.is_ascii() && !t.contains(' ') {
            return t.to_string();
        }
    }
    if let Ok(home) = crate::bridge::home_dir() {
        let dir = home.join(".orbit");
        let path = dir.join("mcp-token");
        if let Ok(existing) = std::fs::read_to_string(&path) {
            let t = existing.trim();
            if t.len() >= 32 && t.is_ascii() && !t.contains(' ') {
                return t.to_string();
            }
        }
        let tok = generate_mcp_token();
        let _ = std::fs::create_dir_all(&dir);
        let _ = std::fs::write(&path, &tok);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
        }
        return tok;
    }
    generate_mcp_token()
}

fn mcp_tool_schemas() -> Value {
    json!([
        {
            "name": "freefall_observe",
            "description": "Return the latest screen JPEG, frame sequence, mode, frontmost app, and task states.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        },
        {
            "name": "freefall_run_task",
            "description": "Start a desktop task in mode (or app's current mode). Poll freefall_task_status with task_id.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "text": { "type": "string" },
                    "mode": { "type": "string", "enum": ["dry-run", "background", "drive", "guide"] },
                    "provider": { "type": "string" },
                    "decider": { "type": "string" }
                },
                "required": ["text"]
            }
        },
        {
            "name": "freefall_task_status",
            "description": "Look up one tracked task by its task_id.",
            "inputSchema": {
                "type": "object",
                "properties": { "id": { "type": ["string", "integer"] } },
                "required": ["id"]
            }
        },
        {
            "name": "freefall_tasks",
            "description": "List this session's active, queued, done, and stopped tasks.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        },
        {
            "name": "freefall_act",
            "description": "Run validated desktop command lines in order through the Safety Gate in the current mode.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "lines": { "type": "array", "items": { "type": "string" } }
                },
                "required": ["lines"]
            }
        },
        {
            "name": "freefall_point",
            "description": "Hand one short mouse/pointer instruction to the pointer lane (Dexter) or highlight coordinates.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "instruction": { "type": "string" },
                    "x": { "type": "number" },
                    "y": { "type": "number" }
                },
                "required": ["instruction"]
            }
        },
        {
            "name": "freefall_decide",
            "description": "Ask predicate, choice, or score questions about the current screen without acting.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "questions": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "name": { "type": "string" },
                                "kind": { "type": "string", "enum": ["predicate", "choice", "score"] },
                                "instructions": { "type": "string" },
                                "options": { "type": "array", "items": { "type": "string" } },
                                "levels": { "type": "integer", "minimum": 2, "maximum": 10 }
                            },
                            "required": ["name", "kind", "instructions"]
                        }
                    }
                },
                "required": ["questions"]
            }
        },
        {
            "name": "freefall_stop",
            "description": "Cancel the current task and pending commands.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        },
        {
            "name": "freefall_set_mode",
            "description": "Select a supported input mode while idle (dry-run, background, guide; drive requires explicit app consent).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "mode": { "type": "string", "enum": ["dry-run", "background", "drive", "guide"] }
                },
                "required": ["mode"]
            }
        }
    ])
}

fn parse_mode_str(s: &str) -> Option<DesktopMode> {
    match s.trim().to_ascii_lowercase().as_str() {
        "drive" => Some(DesktopMode::Drive),
        "background" => Some(DesktopMode::Background),
        "guide" => Some(DesktopMode::Guide),
        "dry-run" | "dry_run" | "dryrun" => Some(DesktopMode::DryRun),
        _ => None,
    }
}

async fn dispatch_mcp_tool(app: &AppHandle, name: &str, args: &Value) -> Result<Value, String> {
    match name {
        "freefall_observe" => {
            if let Some(reason) = desktop_capture::shared_ring().held_reason() {
                return Err(format!("screen held for privacy: {reason}"));
            }
            let cap = tokio::task::spawn_blocking(|| desktop_agent::capture_screen_blocking(true))
                .await
                .map_err(|e| e.to_string())??;
            let meta = json!({
                "frameSeq": cap.frame_seq,
                "width": cap.img_w,
                "height": cap.img_h,
                "mode": desktop_agent::current_mode().as_str(),
                "frontmostApp": cap.frontmost_app,
                "elements": cap.ax_elements.len(),
                "running": desktop_agent::is_running(),
                "tasks": desktop_memory::tasks_list_all(),
            });
            Ok(json!({
                "content": [
                    { "type": "text", "text": meta.to_string() },
                    { "type": "image", "data": cap.jpeg_b64, "mimeType": "image/jpeg" }
                ]
            }))
        }
        "freefall_run_task" => {
            let text = args
                .get("text")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or("text is required")?
                .to_string();
            let req_mode = args
                .get("mode")
                .and_then(Value::as_str)
                .and_then(parse_mode_str);
            let eff_mode = req_mode.unwrap_or_else(desktop_agent::current_mode);
            let tracked = desktop_memory::task_add(&text, "mcp", eff_mode.as_str(), true);
            let tid = tracked.id.clone();
            let app_bg = app.clone();
            let prov_spec = args.get("provider").and_then(Value::as_str).map(ToOwned::to_owned);
            let (provider, model) = match prov_spec.as_deref().and_then(|s| s.split_once(':')) {
                Some((p, m)) => (Some(p.to_string()), Some(m.to_string())),
                None => (prov_spec, None),
            };
            let decider = args.get("decider").and_then(Value::as_str).map(ToOwned::to_owned);
            tokio::spawn(async move {
                let res = desktop_agent::run_task(
                    app_bg,
                    DesktopAgentRunRequest {
                        text,
                        provider,
                        model,
                        mode: Some(eff_mode),
                        speak_replies: Some(false),
                        tts_mode: Some("off".into()),
                        tts_voice: None,
                        tts_rate: None,
                        confirm_risky: Some(true),
                        confirm_timeout_secs: Some(10.0),
                        action_speed: Some("normal".into()),
                        use_ax_elements: Some(true),
                        stream_planner: Some(true),
                        fast_thinking_off: Some(true),
                        decider_mode: decider,
                        capture_scope: None,
                        target_app_pid: None,
                        target_app_name: None,
                    },
                )
                .await;
                match res {
                    Ok(v) => {
                        let status = v.get("status").and_then(Value::as_str).unwrap_or("done");
                        let summary = v
                            .get("summary")
                            .and_then(Value::as_str)
                            .unwrap_or("done");
                        let state = if status == "stopped" { "stopped" } else { "done" };
                        let _ = desktop_memory::task_set_state(&tid, state, Some(summary));
                    }
                    Err(e) => {
                        let _ = desktop_memory::task_set_state(&tid, "stopped", Some(&e));
                    }
                }
            });
            let out = json!({ "ok": true, "task_id": tracked.id, "mode": eff_mode.as_str() });
            Ok(json!({ "content": [{ "type": "text", "text": out.to_string() }] }))
        }
        "freefall_task_status" => {
            let id_str = match args.get("id") {
                Some(Value::String(s)) => s.clone(),
                Some(Value::Number(n)) => n.to_string(),
                _ => return Err("id is required".into()),
            };
            let task = desktop_memory::task_get(&id_str);
            let out = match task {
                Some(t) => json!({ "found": true, "task": t }),
                None => json!({ "found": false, "id": id_str }),
            };
            Ok(json!({ "content": [{ "type": "text", "text": out.to_string() }] }))
        }
        "freefall_tasks" => {
            let tasks = desktop_memory::tasks_list_all();
            Ok(json!({ "content": [{ "type": "text", "text": json!(tasks).to_string() }] }))
        }
        "freefall_act" => {
            if let Some(reason) = desktop_capture::shared_ring().held_reason() {
                return Err(format!("screen held for privacy: {reason}"));
            }
            let lines: Vec<String> = args
                .get("lines")
                .and_then(Value::as_array)
                .ok_or("lines array is required")?
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .collect();
            if lines.is_empty() || lines.len() > 8 {
                return Err("lines must contain 1..=8 commands".into());
            }
            let frame = tokio::task::spawn_blocking(|| {
                desktop_capture::grab_fresh_frame(std::time::Duration::from_millis(400))
            })
            .await
            .map_err(|e| e.to_string())??;
            let mode = desktop_agent::current_mode();
            let ax = desktop_agent::frontmost_app_info()
                .and_then(|(name, pid)| pid.map(|p| desktop_agent::collect_ax_elements_for_frame(p, &name, &frame)))
                .unwrap_or_default();
            let _batch_lock = if matches!(mode, DesktopMode::Drive | DesktopMode::Background) {
                Some(crate::desktop_safety::ActingLock::try_acquire()?)
            } else {
                None
            };
            let mut results = Vec::new();
            for line in lines {
                let r = desktop_agent::execute_single_live_line_with_lock(
                    app, &line, &frame, &ax, mode, true, false,
                )
                .await?;
                results.push(r);
            }
            Ok(json!({ "content": [{ "type": "text", "text": json!(results).to_string() }] }))
        }
        "freefall_point" => {
            let instruction = args
                .get("instruction")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or("point needs an instruction, e.g. 'Click the Apply button'")?
                .to_string();
            let x = args.get("x").and_then(Value::as_f64);
            let y = args.get("y").and_then(Value::as_f64);
            let out = desktop_agent::desktop_agent_point(x, y, Some(instruction), None).await?;
            Ok(json!({ "content": [{ "type": "text", "text": out.to_string() }] }))
        }
        "freefall_decide" => {
            if let Some(reason) = desktop_capture::shared_ring().held_reason() {
                return Err(format!("screen held for privacy: {reason}"));
            }
            let raw_qs = args
                .get("questions")
                .and_then(Value::as_array)
                .ok_or("questions array is required")?;
            let mut questions = Vec::new();
            for q in raw_qs {
                let name = q.get("name").and_then(Value::as_str).unwrap_or("q").to_string();
                let kind = match q
                    .get("kind")
                    .and_then(Value::as_str)
                    .unwrap_or("predicate")
                    .to_ascii_lowercase()
                    .as_str()
                {
                    "choice" => desktop_decider::QuestionKind::Choice,
                    "score" => desktop_decider::QuestionKind::Score,
                    _ => desktop_decider::QuestionKind::Predicate,
                };
                let instructions = q
                    .get("instructions")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let options = q
                    .get("options")
                    .and_then(Value::as_array)
                    .map(|a| a.iter().filter_map(Value::as_str).map(ToOwned::to_owned).collect())
                    .unwrap_or_default();
                let levels = q.get("levels").and_then(Value::as_u64).map(|n| n as usize);
                questions.push(DecisionQuestion {
                    name,
                    kind,
                    instructions,
                    options,
                    levels,
                });
            }
            let cap = tokio::task::spawn_blocking(|| desktop_agent::capture_screen_blocking(false))
                .await
                .map_err(|e| e.to_string())??;
            let ctx = format!("Frontmost app: {}", cap.frontmost_app);
            let images = [cap.jpeg_b64.as_str()];
            let answers = desktop_decider::decide_questions(
                &questions,
                &ctx,
                &images,
                None,
                std::time::Duration::from_secs(12),
            )
            .await
            .map_err(|e| format!("{e:?}"))?;
            Ok(json!({ "content": [{ "type": "text", "text": json!(answers).to_string() }] }))
        }
        "freefall_stop" => {
            desktop_agent::stop_active_run("MCP 停止任务");
            Ok(json!({ "content": [{ "type": "text", "text": json!({ "ok": true }).to_string() }] }))
        }
        "freefall_set_mode" => {
            if desktop_agent::is_running() {
                return Err("cannot switch mode while a task is running".into());
            }
            let mode_str = args.get("mode").and_then(Value::as_str).unwrap_or("");
            let mode = parse_mode_str(mode_str)
                .ok_or_else(|| format!("unsupported mode: {mode_str}"))?;
            desktop_agent::set_current_mode(mode);
            let out = json!({ "ok": true, "mode": mode.as_str() });
            Ok(json!({ "content": [{ "type": "text", "text": out.to_string() }] }))
        }
        other => Err(format!("unknown MCP tool: {other}")),
    }
}

async fn write_http_response(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    extra_headers: &str,
    body: &str,
) {
    let resp = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n{extra_headers}\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(resp.as_bytes()).await;
}

async fn handle_http_conn(mut stream: TcpStream, app: AppHandle, expected_auth: String) {
    let mut buf = Vec::with_capacity(4096);
    let mut tmp = [0u8; 4096];
    let mut header_end: Option<usize> = None;
    let mut content_len: usize = 0;

    loop {
        let Ok(n) = tokio::time::timeout(std::time::Duration::from_secs(10), stream.read(&mut tmp)).await else {
            return;
        };
        let Ok(n) = n else { return };
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
        if buf.len() > 2 * 1024 * 1024 {
            write_http_response(&mut stream, 413, "Payload Too Large", "", r#"{"error":"too large"}"#).await;
            return;
        }
        if header_end.is_none() {
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                header_end = Some(pos + 4);
                let head = String::from_utf8_lossy(&buf[..pos]);
                for line in head.lines().skip(1) {
                    if let Some((k, v)) = line.split_once(':') {
                        if k.trim().eq_ignore_ascii_case("content-length") {
                            content_len = v.trim().parse::<usize>().unwrap_or(0);
                        }
                    }
                }
            }
        }
        if let Some(he) = header_end {
            if buf.len() >= he + content_len {
                break;
            }
        }
    }

    let Some(he) = header_end else { return };
    let head_str = String::from_utf8_lossy(&buf[..he - 4]).to_string();
    let mut lines = head_str.lines();
    let req_line = lines.next().unwrap_or("");
    let mut parts = req_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let path = parts.next().unwrap_or("/");

    // Constant-time Bearer token check (exact Freefall `LocalHTTP` auth contract!)
    let mut auth_headers: Vec<&str> = Vec::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("authorization") {
                auth_headers.push(v.trim());
            }
        }
    }
    if auth_headers.len() != 1
        || !constant_time_eq(auth_headers[0].as_bytes(), expected_auth.as_bytes())
    {
        write_http_response(
            &mut stream,
            401,
            "Unauthorized",
            "WWW-Authenticate: Bearer\r\n",
            r#"{"error":"unauthorized"}"#,
        )
        .await;
        return;
    }

    if method == "GET" && path == "/health" {
        write_http_response(&mut stream, 200, "OK", "", r#"{"ok":true,"server":"orbit-desktop-mcp"}"#).await;
        return;
    }

    if method != "POST" {
        write_http_response(&mut stream, 405, "Method Not Allowed", "", r#"{"error":"method not allowed"}"#).await;
        return;
    }

    let body_bytes = &buf[he..(he + content_len).min(buf.len())];
    let Ok(rpc) = serde_json::from_slice::<Value>(body_bytes) else {
        write_http_response(
            &mut stream,
            400,
            "Bad Request",
            "",
            r#"{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}"#,
        )
        .await;
        return;
    };

    let id = rpc.get("id").cloned().unwrap_or(Value::Null);
    let rpc_method = rpc.get("method").and_then(Value::as_str).unwrap_or("");
    let params = rpc.get("params").cloned().unwrap_or_else(|| json!({}));

    let reply = match rpc_method {
        "initialize" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "protocolVersion": "2025-03-26",
                "capabilities": { "tools": {} },
                "serverInfo": { "name": "freefall", "version": env!("CARGO_PKG_VERSION") }
            }
        }),
        "notifications/initialized" => json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
        "tools/list" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "tools": mcp_tool_schemas() }
        }),
        "tools/call" => {
            let tool_name = params.get("name").and_then(Value::as_str).unwrap_or("");
            let tool_args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            match dispatch_mcp_tool(&app, tool_name, &tool_args).await {
                Ok(res) => json!({ "jsonrpc": "2.0", "id": id, "result": res }),
                Err(err) => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "isError": true,
                        "content": [{ "type": "text", "text": err }]
                    }
                }),
            }
        }
        other => json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32601, "message": format!("Method not found: {other}") }
        }),
    };

    write_http_response(&mut stream, 200, "OK", "", &reply.to_string()).await;
}

fn build_status_json(st: &McpServerState) -> Value {
    let url = format!("http://127.0.0.1:{}/mcp", st.port);
    let snippet = json!({
        "mcpServers": {
            "orbit-desktop": {
                "type": "http",
                "url": url,
                "headers": {
                    "Authorization": format!("Bearer {}", st.token)
                }
            }
        }
    });
    json!({
        "running": st.running,
        "port": st.port,
        "url": url,
        "token": st.token,
        "tools": MCP_TOOLS,
        "configSnippet": serde_json::to_string_pretty(&snippet).unwrap_or_default(),
    })
}

#[tauri::command]
pub async fn desktop_mcp_start(app: AppHandle, port: Option<u16>) -> Result<Value, String> {
    let want_port = port.unwrap_or(DEFAULT_MCP_PORT);
    {
        if let Ok(st) = state_lock().lock() {
            if st.running && st.port == want_port {
                return Ok(build_status_json(&st));
            }
        }
    }
    let _ = desktop_mcp_stop();

    let token = load_or_create_token();
    let listener = TcpListener::bind(("127.0.0.1", want_port))
        .await
        .map_err(|e| format!("无法在 127.0.0.1:{want_port} 启动桌面 MCP 服务：{e}"))?;
    let expected_auth = format!("Bearer {token}");
    let app_loop = app.clone();

    let join = tokio::spawn(async move {
        while let Ok((stream, _peer)) = listener.accept().await {
            let app_c = app_loop.clone();
            let auth_c = expected_auth.clone();
            tokio::spawn(async move {
                handle_http_conn(stream, app_c, auth_c).await;
            });
        }
    });

    let mut st = state_lock().lock().map_err(|_| "mcp state lock poisoned")?;
    st.running = true;
    st.port = want_port;
    st.token = token;
    st.abort_handle = Some(join.abort_handle());
    Ok(build_status_json(&st))
}

#[tauri::command]
pub fn desktop_mcp_stop() -> Result<Value, String> {
    let mut st = state_lock().lock().map_err(|_| "mcp state lock poisoned")?;
    if let Some(h) = st.abort_handle.take() {
        h.abort();
    }
    st.running = false;
    Ok(build_status_json(&st))
}

#[tauri::command]
pub fn desktop_mcp_status() -> Result<Value, String> {
    let mut st = state_lock().lock().map_err(|_| "mcp state lock poisoned")?;
    if st.token.is_empty() {
        st.token = load_or_create_token();
    }
    Ok(build_status_json(&st))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mcp_schemas_cover_all_9_freefall_tools_and_constant_time_auth() {
        let schemas = mcp_tool_schemas();
        let arr = schemas.as_array().expect("tools array");
        assert_eq!(arr.len(), 9);
        for name in MCP_TOOLS {
            assert!(
                arr.iter().any(|t| t["name"].as_str() == Some(name)),
                "missing MCP tool {name}"
            );
        }
        assert!(constant_time_eq(b"Bearer secret123", b"Bearer secret123"));
        assert!(!constant_time_eq(b"Bearer secret123", b"Bearer secret124"));
        assert!(!constant_time_eq(b"short", b"longer"));
    }
}
