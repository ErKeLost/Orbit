//! The Pi RPC worker: one long-lived `pi --mode rpc` process per connection,
//! its stdin writer, and the stdout/stderr/exit threads that feed the UI channel.
use serde_json::{json, Value};
use std::{
    path::Path,
    time::{Duration, Instant},
};
use tauri::{ipc::Channel, AppHandle, State};

#[cfg(desktop)]
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Write},
    path::PathBuf,
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Condvar, Mutex, OnceLock,
    },
    thread,
};

use crate::bridge::{
    apply_orbit_runtime_env, project, remove_worker_if_current, Bridge, RuntimePaths, Worker,
};
#[cfg(target_os = "linux")]
use crate::bridge::executable;
use crate::mcp::ensure_mcp_auto_codemode_default;
use crate::providers::repair_custom_model_costs;

const PI_SENSITIVE_MARKERS: [&str; 7] = [
    "authorization",
    "bearer ",
    "api_key",
    "apikey",
    "token=",
    "secret",
    "password",
];

/// One stderr line with the home directory shortened, whitespace collapsed and
/// secrets excluded, or `None` when it carries a credential or nothing at all.
fn redacted_pi_line(line: &str, home: &str) -> Option<String> {
    let lower = line.to_ascii_lowercase();
    if PI_SENSITIVE_MARKERS
        .iter()
        .any(|needle| lower.contains(needle))
    {
        return None;
    }
    let compact = line
        .replace(home, "~")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    (!compact.is_empty()).then(|| compact.chars().take(500).collect::<String>())
}

/// Node's own error header: `Error: …`, `TypeError [ERR_…]: …`, the line that
/// carries the message. Frames (`    at …`) and the quoted source line above
/// the caret are not headers.
fn is_error_header(line: &str) -> bool {
    const HEADERS: [&str; 10] = [
        "Error",
        "TypeError",
        "ReferenceError",
        "RangeError",
        "SyntaxError",
        "AggregateError",
        "EvalError",
        "URIError",
        "SystemError",
        "UnhandledPromiseRejection",
    ];
    let line = line.trim_start();
    HEADERS.iter().any(|name| {
        line.strip_prefix(name)
            .is_some_and(|rest| rest.starts_with(['[', ':', ' ']))
    })
}

/// The whole redacted stderr tail of a Pi process, one log line.
pub(crate) fn pi_stderr_tail(lines: &[String], home: &str) -> String {
    lines
        .iter()
        .filter_map(|line| redacted_pi_line(line, home))
        .collect::<Vec<_>>()
        .join(" | ")
}

/// What a crashed Pi process gets to say on screen: Node's error header first,
/// then up to two lines of its detail (`code:`/`url:`, or the rest of a
/// multi-line message), then the first frame inside Orbit's shipped code. The
/// full tail goes to the log (`spawn_exit_watcher`).
///
/// This used to keep the last two lines containing a keyword such as "module"
/// or "error". A stack frame satisfies that too (`at async
/// Module.executeUserEntryPoint [as node:internal/modules/…]`), so the budget
/// went to the frames at the bottom and the message above them never reached
/// the screen — a Windows install could only report `Pi 进程已退出（1）` plus
/// an entry-point frame.
pub(crate) fn safe_pi_diagnostic(lines: &[String], home: &Path) -> Option<String> {
    let home = home.to_string_lossy();
    let trimmed: Vec<&str> = lines.iter().map(String::as_str).map(str::trim).collect();
    let mut selected: Vec<String> = Vec::new();
    if let Some(index) = trimmed
        .iter()
        .position(|line| is_error_header(line) && redacted_pi_line(line, &home).is_some())
    {
        selected.extend(redacted_pi_line(&lines[index], &home));
        for line in &lines[index + 1..] {
            let text = line.trim();
            if text.is_empty() || text.starts_with("at ") {
                break;
            }
            if let Some(detail) = redacted_pi_line(line, &home) {
                selected.push(detail);
            }
            if selected.len() >= 3 {
                break;
            }
        }
    }
    let own_frame = trimmed.iter().find(|line| {
        line.starts_with("at ")
            && !line.contains("node:internal")
            && (line.contains("/resources/") || line.contains("\\resources\\"))
    });
    if let Some(frame) = own_frame.and_then(|frame| redacted_pi_line(frame, &home)) {
        selected.push(frame);
    }
    if selected.is_empty() {
        // No header to lead with: keep the old keyword scan, minus the frames
        // that starved it.
        const USEFUL: [&str; 9] = [
            "error",
            "cannot find",
            "not found",
            "failed",
            "missing",
            "syntax",
            "module",
            "enoent",
            "unsupported",
        ];
        let mut found: Vec<String> = lines
            .iter()
            .rev()
            .filter(|line| !line.trim_start().starts_with("at "))
            .filter(|line| {
                let lower = line.to_ascii_lowercase();
                USEFUL.iter().any(|needle| lower.contains(needle))
            })
            .filter_map(|line| redacted_pi_line(line, &home))
            .take(2)
            .collect();
        found.reverse();
        selected = found;
    }
    (!selected.is_empty()).then(|| selected.join(" · "))
}

/// Pi 流式事件在 Rust→JS 这一层的攒批策略。
///
/// Pi 在流式输出时会为每个 delta 写一行 JSONL（message_update /
/// tool_execution_update，一个 32ms 窗口内可达几十条）。如果逐条 `Channel.send`，
/// 每一条都要走一次 JSON 编码 → IPC → WebView JSON 解码 → JS 回调，主线程被切碎，
/// 打字/IME 抢不到帧（掉帧），而 JS 侧那层 32ms 合并只合并了 store 提交，
/// 合并不了被唤醒与编解码的次数。这里把连发事件攒成一条批量消息发过去，
/// 内容、顺序、JS 侧的合并时机完全不变。
///
/// 分类沿用 JS 侧 `burstEvents`（src/lib/rpc.ts）——只有这两类会高频连发；
/// 其余事件（message_end / agent_* / tool_execution_start 等）必须立即转发，
/// 保证落定、错误与响应的时序和以前完全一致。
const PI_BURST_EVENT_TYPES: [&str; 2] = ["message_update", "tool_execution_update"];

/// 一批最多多少条。实际冲刷时机通常是"上游缓冲区排空"，这个上限只在持续满速
/// 输出时才起作用；64 条（数十 KB）既能把 eval 次数压下来，又不会让单条 IPC 变重。
const PI_EVENT_BATCH_MAX: usize = 64;

/// 一批最多攒多久。只要 BufReader 缓冲区已排空就直接冲刷，所以这个上限只在
/// 上游持续满速输出时才会用到。
const PI_EVENT_BATCH_WINDOW: Duration = Duration::from_millis(16);

pub(crate) fn is_pi_burst_event(value: &Value) -> bool {
    value
        .get("type")
        .and_then(Value::as_str)
        .is_some_and(|kind| PI_BURST_EVENT_TYPES.contains(&kind))
}

/// 攒批状态机（独立出来便于单测）。
pub(crate) struct PiEventBatch {
    events: Vec<Value>,
    since: Instant,
    max: usize,
    window: Duration,
}

impl PiEventBatch {
    pub(crate) fn new(max: usize, window: Duration) -> Self {
        Self { events: Vec::new(), since: Instant::now(), max, window }
    }

    /// 记一个连发事件；`drain_more` = 上游缓冲区里还有待读数据。
    /// 返回 `Some(批次)` 表示现在就该把这一批发出去。
    pub(crate) fn push(&mut self, value: Value, drain_more: bool) -> Option<Vec<Value>> {
        if self.events.is_empty() {
            self.since = Instant::now();
        }
        self.events.push(value);
        if drain_more && self.events.len() < self.max && self.since.elapsed() < self.window {
            return None;
        }
        self.take()
    }

    /// 取出当前已攒下的事件（没有则返回 None）。
    pub(crate) fn take(&mut self) -> Option<Vec<Value>> {
        if self.events.is_empty() {
            return None;
        }
        Some(std::mem::take(&mut self.events))
    }
}

/// One-shot text generation through the project's Pi CLI (no session, no tools).
/// Powers AI commit messages and PR descriptions without touching the chat.
#[tauri::command]
pub async fn pi_oneshot(app: AppHandle, cwd: String, prompt: String) -> Result<String, String> {
    #[cfg(mobile)]
    {
        let _ = (&app, &cwd, &prompt);
        return Err("移动端通过 Orbit Host 使用 Pi，不能启动本地 Pi 进程".into());
    }
    #[cfg(desktop)]
    {
        let path = project(&cwd)?;
        let runtime = RuntimePaths::resolve(&app, &path)?;
        tauri::async_runtime::spawn_blocking(move || {
            let output = runtime.command()
                .args([
                    "--print",
                    "--no-session",
                    "--no-extensions",
                    "--no-skills",
                    "--no-tools",
                ])
                .arg(&prompt)
                .current_dir(&path)
                .stdin(Stdio::null())
                .output()
                .map_err(|e| e.to_string())?;
            if !output.status.success() {
                let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
                let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
                return Err(if !stderr.is_empty() {
                    stderr
                } else if !stdout.is_empty() {
                    stdout
                } else {
                    format!("pi 退出码 {:?}", output.status.code())
                });
            }
            Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
        })
        .await
        .map_err(|e| e.to_string())?
    }
}

pub(crate) fn review_from_evidence(app: &AppHandle, cwd: &str, system_prompt: &str, evidence: &str) -> Result<String, String> {
    channel_text_turn(app, cwd, system_prompt, evidence, None, Duration::from_secs(240))
}

/// Serializes opening a Pi worker with a background writer in the same worktree.
#[cfg(desktop)]
static REVIEW_WORKTREES: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

#[cfg(desktop)]
struct ReviewLease(PathBuf);

#[cfg(desktop)]
impl Drop for ReviewLease {
    fn drop(&mut self) {
        if let Ok(mut worktrees) = REVIEW_WORKTREES.lock() {
            worktrees.retain(|path| !crate::bridge::same_native_path(path, &self.0));
        }
    }
}

/// Continue the original session when Orbit owns its write slot. If a live GUI
/// worker owns that worktree, replay a stable copy and keep the result in the inbox.
#[cfg(desktop)]
pub(crate) fn review_from_session(app: &AppHandle, cwd: &str, original: &Path, system_prompt: &str, evidence: &str) -> Result<String, String> {
    use std::io::{Read, Write};
    use tauri::Manager;

    let _checkout = crate::session_worktree_remove::CHECKOUT_GATE.read().map_err(|error| error.to_string())?;
    let worktree = project(cwd)?;
    crate::session_worktrees::verify_worker_cwd(Path::new(cwd), &worktree)?;
    let lease = {
        let mut worktrees = REVIEW_WORKTREES.lock().map_err(|error| error.to_string())?;
        let bridge = app.state::<Bridge>();
        let workers = bridge.0.lock().map_err(|error| error.to_string())?;
        let in_use = worktrees
            .iter()
            .any(|path| crate::bridge::same_native_path(path, &worktree))
            || workers
                .values()
                .any(|worker| crate::bridge::same_native_path(&worker.cwd, &worktree));
        if in_use {
            None
        } else {
            worktrees.push(worktree.clone());
            Some(ReviewLease(worktree.clone()))
        }
    };
    let metadata = original.symlink_metadata().map_err(|error| error.to_string())?;
    const MAX_SESSION_BYTES: u64 = 64 * 1024 * 1024;
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > MAX_SESSION_BYTES {
        return Err("原 Pi 会话无法用于后台复核".into());
    }
    let mut content = Vec::new();
    std::fs::File::open(original).map_err(|error| error.to_string())?
        .take(metadata.len()).read_to_end(&mut content).map_err(|error| error.to_string())?;
    let end = content.iter().rposition(|&byte| byte == b'\n').ok_or("原 Pi 会话没有完整的记录")?;
    let header: Value = serde_json::from_slice(content.split(|&byte| byte == b'\n').next().unwrap_or_default())
        .map_err(|_| "原 Pi 会话头无效")?;
    if header["type"] != "session"
        || !header["cwd"]
            .as_str()
            .and_then(|path| project(path).ok())
            .is_some_and(|session_cwd| crate::bridge::same_native_path(&session_cwd, &worktree))
    {
        return Err("原 Pi 会话与任务工作树不一致".into());
    }
    if let Some(_lease) = lease {
        if end + 1 == content.len() {
            return channel_text_turn(app, cwd, system_prompt, evidence, Some(original), Duration::from_secs(240));
        }
    }
    let mut copy = tempfile::Builder::new().suffix(".jsonl").tempfile().map_err(|error| error.to_string())?;
    copy.write_all(&content[..=end]).map_err(|error| error.to_string())?;
    copy.flush().map_err(|error| error.to_string())?;
    channel_text_turn(app, cwd, system_prompt, evidence, Some(copy.path()), Duration::from_secs(240))
}

pub(crate) fn channel_text_turn(app: &AppHandle, cwd: &str, system_prompt: &str, evidence: &str, session: Option<&Path>, timeout: Duration) -> Result<String, String> {
    #[cfg(mobile)]
    {
        let _ = (app, cwd, system_prompt, evidence, session, timeout);
        Err("后台推理需要桌面 Pi".into())
    }
    #[cfg(desktop)]
    {
        let path = project(cwd)?;
        let runtime = RuntimePaths::resolve(app, &path)?;
        run_channel_text(&runtime, &path, system_prompt, evidence, session, timeout, None)
    }
}

/// Host drafts keep tools and extensions disabled. Defer to a project session
/// when the requested model relies on an extension or is unavailable here.
pub(crate) fn host_draft_text_turn(
    app: &AppHandle,
    cwd: &str,
    system_prompt: &str,
    evidence: &str,
    session: &Path,
    timeout: Duration,
    selection: (&str, &str),
) -> Result<Option<String>, String> {
    #[cfg(mobile)]
    {
        let _ = (app, cwd, system_prompt, evidence, session, timeout, selection);
        Ok(None)
    }
    #[cfg(desktop)]
    {
        let path = project(cwd)?;
        let runtime = RuntimePaths::resolve(app, &path)?;
        let settings = crate::bridge::settings_path(&runtime.agent_dir);
        let defaults = if selection.0.is_empty() && settings.is_file() {
            crate::bridge::read_json_file(settings, "Pi settings.json")?
        } else {
            Value::Null
        };
        let (provider, model_id) = if selection.0.is_empty() {
            (defaults["defaultProvider"].as_str().unwrap_or_default(), defaults["defaultModel"].as_str().unwrap_or_default())
        } else {
            selection
        };
        let catalog;
        let model = if provider.is_empty() {
            None
        } else {
            catalog = crate::providers::read_runtime_catalog(&runtime, &path, false)?;
            let Some(id) = catalog.get(provider).and_then(|models| models.iter()
                .filter_map(|model| model["id"].as_str())
                .find(|id| model_id.is_empty() || *id == model_id)) else { return Ok(None) };
            Some((provider, id))
        };
        run_channel_text(&runtime, &path, system_prompt, evidence, Some(session), timeout, model).map(Some)
    }
}

#[cfg(desktop)]
fn run_channel_text(
    runtime: &RuntimePaths,
    path: &Path,
    system_prompt: &str,
    evidence: &str,
    session: Option<&Path>,
    timeout: Duration,
    model: Option<(&str, &str)>,
) -> Result<String, String> {
    let mut command = runtime.command();
    command.current_dir(path).args([
        "--print", "--no-extensions", "--no-skills", "--no-tools",
        "--no-context-files", "--system-prompt", system_prompt,
    ]);
    if let Some((provider, model_id)) = model {
        command.args(["--provider", provider, "--model", model_id]);
    }
    if let Some(session) = session {
        command.arg("--session").arg(session);
    } else {
        command.arg("--no-session");
    }
    command.args(["--", evidence]);
    let output = crate::channels::cli_process::run_command(&mut command, timeout)?;
    if output.timed_out { return Err("后台 Pi 超时".into()); }
    if !output.success() {
        return Err(format!("后台 Pi 进程退出，状态码 {:?}", output.code));
    }
    Ok(output.stdout)
}

/// 一行 JSON 里是否可能有内联图片块。匹配 `"type":"image"` 而非宽泛的 `"image"`，
/// 避免回答代码或正文中出现单词 `"image"` 时对整棵 JSON 树做无谓的递归遍历。
#[cfg(desktop)]
fn contains_image_marker(line: &[u8]) -> bool {
    // 借助 `str::contains` 的标准库双向/SIMD 子串搜索做单遍初筛；仅当命中 `"image"` 时
    // 再精确校验 `"type":"image"` / `"type": "image"`，既比 `.windows()` 快数倍又消除误报。
    if let Ok(text) = std::str::from_utf8(line) {
        return text.contains("\"image\"")
            && (text.contains("\"type\":\"image\"") || text.contains("\"type\": \"image\""));
    }
    const COMPACT: &[u8] = b"\"type\":\"image\"";
    const SPACED: &[u8] = b"\"type\": \"image\"";
    line.windows(COMPACT.len()).any(|window| window == COMPACT)
        || line.windows(SPACED.len()).any(|window| window == SPACED)
}

#[cfg(desktop)]
const WARM_STATE_PROBE_ID: &str = "__orbit_warm_state__";
#[cfg(desktop)]
const WARM_MODELS_PROBE_ID: &str = "__orbit_warm_models__";
#[cfg(desktop)]
const WARM_BIND_PROBE_ID: &str = "__orbit_bind_session__";
#[cfg(desktop)]
const STANDBY_BUFFER_LIMIT: usize = 64;
#[cfg(desktop)]
const STANDBY_REPLENISH_DELAY: Duration = Duration::from_millis(600);
#[cfg(desktop)]
const UNIVERSAL_REPLENISH_DELAY: Duration = Duration::from_millis(1200);

#[cfg(desktop)]
#[derive(Clone)]
struct AttachedTarget {
    channel: Channel<Value>,
    app: AppHandle,
    project: String,
    media_dir: Option<PathBuf>,
}

#[cfg(desktop)]
enum ReaderSink {
    Standby { buffered: Vec<Vec<u8>> },
    Attached { target: AttachedTarget },
    Dropped,
}

#[cfg(desktop)]
#[derive(Default)]
struct WarmProbeState {
    ready: bool,
    models_requested: bool,
    models_done: bool,
    models: Option<Vec<Value>>,
    bind_done: bool,
    bind_ok: bool,
    bind_error: Option<String>,
    closed: bool,
}

#[cfg(desktop)]
struct WarmProbe {
    state: Mutex<WarmProbeState>,
    changed: Condvar,
}

#[cfg(desktop)]
impl WarmProbe {
    fn new(models_requested: bool) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(WarmProbeState {
                models_requested,
                ..WarmProbeState::default()
            }),
            changed: Condvar::new(),
        })
    }

    fn record_ready(&self) {
        if let Ok(mut guard) = self.state.lock() {
            guard.ready = true;
            self.changed.notify_all();
        }
    }

    fn wait_ready(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        let Ok(mut guard) = self.state.lock() else {
            return false;
        };
        while !guard.ready && !guard.closed {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return false;
            }
            let Ok((next, _)) = self.changed.wait_timeout(guard, remaining) else {
                return false;
            };
            guard = next;
        }
        guard.ready && !guard.closed
    }

    fn record_models(&self, models: Option<Vec<Value>>) {
        if let Ok(mut guard) = self.state.lock() {
            if models.is_some() {
                guard.models = models;
            }
            guard.models_done = true;
            self.changed.notify_all();
        }
    }

    fn record_bind(&self, ok: bool, error: Option<String>) {
        if let Ok(mut guard) = self.state.lock() {
            guard.bind_ok = ok;
            guard.bind_error = error;
            guard.bind_done = true;
            self.changed.notify_all();
        }
    }

    fn wait_bind(&self, timeout: Duration) -> Result<(), String> {
        let deadline = Instant::now() + timeout;
        let mut guard = self.state.lock().map_err(|e| e.to_string())?;
        while !guard.bind_done && !guard.closed {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err("bind_session timed out".into());
            }
            let (next, _) = self
                .changed
                .wait_timeout(guard, remaining)
                .map_err(|e| e.to_string())?;
            guard = next;
        }
        if guard.bind_done && guard.bind_ok {
            Ok(())
        } else {
            Err(guard
                .bind_error
                .clone()
                .unwrap_or_else(|| "warm worker exited before bind completed".into()))
        }
    }

    fn mark_closed(&self) {
        if let Ok(mut guard) = self.state.lock() {
            guard.closed = true;
            self.changed.notify_all();
        }
    }

    fn cached_models(&self) -> Option<Vec<Value>> {
        self.state.lock().ok().and_then(|guard| guard.models.clone())
    }

    fn wait_models(&self, timeout: Duration) -> Option<Vec<Value>> {
        let deadline = Instant::now() + timeout;
        let mut guard = self.state.lock().ok()?;
        while !guard.models_done && !guard.closed {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                break;
            }
            let (next, _) = self.changed.wait_timeout(guard, remaining).ok()?;
            guard = next;
        }
        guard.models.clone()
    }
}

#[cfg(desktop)]
enum ExitBinding {
    Standby {
        exited: bool,
    },
    Attached {
        workers: Arc<Mutex<HashMap<String, Worker>>>,
        watched_id: String,
        shadow_connection_id: Option<String>,
        on_event: Channel<Value>,
        exit_app: AppHandle,
    },
    Dropped,
}

#[cfg(desktop)]
fn emit_pi_record(
    record: &[u8],
    target: &AttachedTarget,
    batch: &mut PiEventBatch,
    drain_more: bool,
) -> bool {
    let send_batch = |events: Vec<Value>| {
        target
            .channel
            .send(json!({"kind":"rpc-batch","payloads":events}))
            .is_ok()
    };
    match serde_json::from_slice::<Value>(record) {
        Ok(mut value) => {
            crate::remote::publish_pi_event(&target.app, &target.project, &value);
            if let Some(dir) = target.media_dir.as_deref() {
                crate::media::offload_history(&mut value, dir);
                if contains_image_marker(record) {
                    crate::media::offload_live_images(&mut value, dir);
                }
            }
            if is_pi_burst_event(&value) {
                if let Some(events) = batch.push(value, drain_more) {
                    if !send_batch(events) {
                        return false;
                    }
                }
                return true;
            }
            if let Some(events) = batch.take() {
                if !send_batch(events) {
                    return false;
                }
            }
            target
                .channel
                .send(json!({"kind":"rpc","payload":value}))
                .is_ok()
        }
        Err(_) => {
            if let Some(events) = batch.take() {
                if !send_batch(events) {
                    return false;
                }
            }
            let _ = target
                .channel
                .send(json!({"kind":"protocol_error","message":"Pi 输出了无效 JSONL 记录"}));
            true
        }
    }
}

/// Intercept responses to internal standby warm-up probes so they never leak to
/// the frontend RPC layer, even if a standby is claimed mid-warmup.
#[cfg(desktop)]
fn handle_warm_probe_record(record: &[u8], warm: &WarmProbe) -> bool {
    if !record.windows(WARM_STATE_PROBE_ID.len()).any(|w| w == WARM_STATE_PROBE_ID.as_bytes())
        && !record.windows(WARM_MODELS_PROBE_ID.len()).any(|w| w == WARM_MODELS_PROBE_ID.as_bytes())
        && !record.windows(WARM_BIND_PROBE_ID.len()).any(|w| w == WARM_BIND_PROBE_ID.as_bytes())
    {
        return false;
    }
    let Ok(value) = serde_json::from_slice::<Value>(record) else {
        return false;
    };
    match value.get("id").and_then(Value::as_str) {
        Some(WARM_STATE_PROBE_ID) => {
            warm.record_ready();
            true
        }
        Some(WARM_MODELS_PROBE_ID) => {
            let models = value
                .get("data")
                .and_then(|data| data.get("models"))
                .and_then(Value::as_array)
                .filter(|items| !items.is_empty())
                .cloned();
            warm.record_models(models);
            true
        }
        Some(WARM_BIND_PROBE_ID) => {
            let success = value.get("success").and_then(Value::as_bool).unwrap_or(false);
            let cancelled = value
                .get("data")
                .and_then(|data| data.get("cancelled"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let ok = success && !cancelled;
            let error = if ok {
                None
            } else {
                value
                    .get("error")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .or_else(|| Some("switch_session rejected".into()))
            };
            warm.record_bind(ok, error);
            true
        }
        _ => false,
    }
}

/// Pi's stdout pump: JSONL in, one Channel message per batch out.
/// Supports seamless handoff from a pre-warmed standby sink to a live Channel.
#[cfg(desktop)]
fn pi_reader_loop_managed(
    stdout: ChildStdout,
    sink: Arc<Mutex<ReaderSink>>,
    warm: Option<Arc<WarmProbe>>,
) {
    let mut reader = BufReader::new(stdout);
    let mut record = Vec::new();
    let mut batch = PiEventBatch::new(PI_EVENT_BATCH_MAX, PI_EVENT_BATCH_WINDOW);
    let mut attached: Option<AttachedTarget> = None;
    loop {
        record.clear();
        match reader.read_until(b'\n', &mut record) {
            Ok(0) => {
                if let (Some(target), Some(events)) = (attached.as_ref(), batch.take()) {
                    let _ = target
                        .channel
                        .send(json!({"kind":"rpc-batch","payloads":events}));
                }
                break;
            }
            Ok(_) => {
                if let Some(probe) = warm.as_ref() {
                    if handle_warm_probe_record(&record, probe) {
                        continue;
                    }
                }
                if attached.is_none() {
                    let Ok(mut guard) = sink.lock() else { break };
                    match &mut *guard {
                        ReaderSink::Dropped => break,
                        ReaderSink::Standby { buffered } => {
                            if buffered.len() < STANDBY_BUFFER_LIMIT {
                                buffered.push(record.clone());
                            }
                            continue;
                        }
                        ReaderSink::Attached { target } => {
                            attached = Some(target.clone());
                        }
                    }
                }
                if let Some(target) = attached.as_ref() {
                    let drain_more = !reader.buffer().is_empty();
                    if !emit_pi_record(&record, target, &mut batch, drain_more) {
                        break;
                    }
                }
            }
            Err(error) => {
                if let Some(target) = attached.as_ref() {
                    if let Some(events) = batch.take() {
                        let _ = target
                            .channel
                            .send(json!({"kind":"rpc-batch","payloads":events}));
                    }
                    let _ = target
                        .channel
                        .send(json!({"kind":"protocol_error","message":error.to_string()}));
                }
                break;
            }
        }
    }
    if let Some(probe) = warm {
        probe.mark_closed();
    }
}

/// Poll the child for exit, then publish the redacted diagnostic once. The
/// stderr thread is joined first so its last lines are part of it.
#[cfg(desktop)]
fn spawn_managed_exit_watcher(
    stderr_thread: thread::JoinHandle<()>,
    watched_child: Arc<Mutex<Child>>,
    exit_binding: Arc<Mutex<ExitBinding>>,
    diagnostic_lines: Arc<Mutex<Vec<String>>>,
    diagnostic_home: PathBuf,
    warm: Option<Arc<WarmProbe>>,
) {
    thread::spawn(move || loop {
        let status = watched_child
            .lock()
            .ok()
            .and_then(|mut c| c.try_wait().ok().flatten());
        if let Some(status) = status {
            let _ = stderr_thread.join();
            if let Some(probe) = warm {
                probe.mark_closed();
            }
            let binding = exit_binding
                .lock()
                .ok()
                .map(|mut guard| {
                    let current = std::mem::replace(&mut *guard, ExitBinding::Standby { exited: true });
                    if !matches!(current, ExitBinding::Standby { .. }) {
                        *guard = ExitBinding::Dropped;
                    }
                    current
                });
            if let Some(ExitBinding::Attached {
                workers,
                watched_id,
                shadow_connection_id,
                on_event,
                exit_app,
            }) = binding
            {
                let home = diagnostic_home.to_string_lossy().into_owned();
                let diagnostic = diagnostic_lines
                    .lock()
                    .ok()
                    .and_then(|lines| safe_pi_diagnostic(&lines, &diagnostic_home));
                // The toast is a few lines; the log keeps the whole redacted tail,
                // so a crash on a machine nobody can debug from still has a trace.
                if status.code() != Some(0) {
                    if let Ok(lines) = diagnostic_lines.lock() {
                        let tail = pi_stderr_tail(&lines, &home);
                        if !tail.is_empty() {
                            crate::filelog::write_from(
                                "pi-exit",
                                &format!(
                                    "Pi 进程退出（{}）：{tail}",
                                    status
                                        .code()
                                        .map_or("signal".to_string(), |code| code.to_string())
                                ),
                                Some("error"),
                            );
                        }
                    }
                }
                let removed = remove_worker_if_current(&workers, &watched_id, &watched_child);
                if removed {
                    let coordinator = crate::workspace_coordinator::coordinator();
                    coordinator.release_connection(&watched_id);
                    if let Some(sid) = shadow_connection_id.as_deref() {
                        if sid != watched_id {
                            coordinator.release_connection(sid);
                        }
                    }
                    crate::remote::publish_connection_closed(&exit_app, &watched_id);
                    let _ = on_event
                        .send(json!({"kind":"exit","code":status.code(),"message":diagnostic}));
                }
            }
            break;
        }
        thread::sleep(Duration::from_millis(150));
    });
}

#[cfg(desktop)]
fn startup_default_model(runtime: &RuntimePaths, cwd: &Path) -> Option<Value> {
    if runtime.launch_args.iter().any(|arg| matches!(arg.as_str(), "--model" | "--models")) {
        return None;
    }
    let has_project_model = crate::bridge::read_json_file(cwd.join(".pi/settings.json"), "Pi project settings.json")
        .is_ok_and(|settings| ["defaultProvider", "defaultModel", "enabledModels"].iter().any(|key| settings.get(key).is_some()));
    if has_project_model {
        return None;
    }
    let settings = crate::bridge::read_json_file(crate::bridge::settings_path(&runtime.agent_dir), "Pi settings.json").ok()?;
    let provider = settings["defaultProvider"].as_str()?.trim();
    let model_id = settings["defaultModel"].as_str()?.trim();
    (!provider.is_empty() && !model_id.is_empty()).then(|| json!({"provider": provider, "id": model_id}))
}

#[cfg(desktop)]
fn launch_args_specify_session(args: &[String]) -> bool {
    args.iter().any(|arg| {
        matches!(
            arg.as_str(),
            "--session"
                | "--session-id"
                | "--fork"
                | "--continue"
                | "-c"
                | "--resume"
                | "-r"
                | "--no-session"
        ) || arg.starts_with("--session=")
            || arg.starts_with("--session-id=")
            || arg.starts_with("--fork=")
    })
}

/// Validates an optional initial session file before passing `--session <path>` to Pi.
/// Pi exits the worker process if `--session` points to a missing or corrupt file, so we only
/// pass it when the file exists on disk as a `.jsonl` with a valid `"type": "session"` header
/// matching `worker_cwd`; otherwise we omit `--session` and let the RPC layer fall back to
/// `switch_session`.
#[cfg(desktop)]
fn usable_initial_session(
    session_path: Option<&str>,
    worker_cwd: &Path,
    launch_args: &[String],
) -> Option<PathBuf> {
    let raw = session_path?.trim();
    if raw.is_empty() || launch_args_specify_session(launch_args) {
        return None;
    }
    let path = PathBuf::from(raw);
    if !path.is_absolute() || !path.is_file() {
        return None;
    }
    let ext_ok = path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("jsonl"));
    if !ext_ok {
        return None;
    }
    let file = std::fs::File::open(&path).ok()?;
    let mut reader = BufReader::new(std::io::Read::take(file, 64 * 1024));
    let mut line = String::new();
    loop {
        line.clear();
        let read = reader.read_line(&mut line).ok()?;
        if read == 0 {
            return None;
        }
        let trimmed = line.trim_start_matches('\u{feff}').trim();
        if trimmed.is_empty() {
            continue;
        }
        let header: Value = serde_json::from_str(trimmed).ok()?;
        if header.get("type").and_then(Value::as_str) != Some("session")
            || header.get("id").and_then(Value::as_str).is_none()
        {
            return None;
        }
        if let Some(header_cwd) = header
            .get("cwd")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            if !crate::bridge::same_native_path(Path::new(header_cwd), worker_cwd) {
                return None;
            }
        }
        return Some(path);
    }
}

/// Pi takes the execution cwd from an explicit session's header. Keep the
/// original file/ID and copy every entry byte-for-byte after that header.
#[cfg(desktop)]
pub(crate) fn move_session_cwd(file: &Path, id: &str, original: &Path, worktree: &Path) -> Result<(), String> {
    use std::io::{Read, Write};
    let mut reader = BufReader::new(std::fs::File::open(file).map_err(|e| e.to_string())?);
    let mut first = String::new();
    (&mut reader).take(64 * 1024).read_line(&mut first).map_err(|e| e.to_string())?;
    let mut header: Value = serde_json::from_str(first.trim_start_matches('\u{feff}').trim()).map_err(|_| "无效的 Pi 会话头")?;
    if header["type"] != "session" || header["id"].as_str() != Some(id) {
        return Err("Pi 会话身份已变化".into());
    }
    let cwd = header["cwd"].as_str().ok_or("Pi 会话缺少 cwd")?;
    if crate::bridge::same_native_path(Path::new(cwd), worktree) { return Ok(()); }
    if !crate::bridge::same_native_path(Path::new(cwd), original) {
        return Err("Pi 会话属于另一个工作目录".into());
    }
    header["cwd"] = json!(worktree);
    let parent = file.parent().ok_or("无效的会话路径")?;
    let mut temp = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    serde_json::to_writer(&mut temp, &header).map_err(|e| e.to_string())?;
    temp.write_all(b"\n").and_then(|_| std::io::copy(&mut reader, &mut temp).map(|_| ())).map_err(|e| e.to_string())?;
    temp.as_file().sync_all().map_err(|e| e.to_string())?;
    drop(reader);
    temp.persist(file).map_err(|e| e.error.to_string())?;
    Ok(())
}

#[cfg(desktop)]
pub(crate) static SESSION_LAUNCH_GATE: Mutex<()> = Mutex::new(());

#[cfg(desktop)]
pub(crate) fn session_header_id(file: &Path) -> Result<String, String> {
    let mut line = String::new();
    BufReader::new(std::io::Read::take(std::fs::File::open(file).map_err(|e| e.to_string())?, 64 * 1024))
        .read_line(&mut line).map_err(|e| e.to_string())?;
    let header: Value = serde_json::from_str(line.trim_start_matches('\u{feff}').trim()).map_err(|_| "无效的 Pi 会话头")?;
    header.get("id").and_then(Value::as_str).filter(|id| header["type"] == "session" && !id.is_empty()).map(str::to_owned).ok_or_else(|| "无效的 Pi 会话 ID".into())
}

#[cfg(desktop)]
pub(crate) fn create_session_header(file: &Path, id: &str, cwd: &Path) -> Result<(), String> {
    use std::io::Write;
    let parent = file.parent().ok_or("无效的会话目录")?;
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let mut temp = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    let timestamp = time::OffsetDateTime::now_utc().format(&time::format_description::well_known::Rfc3339).map_err(|e| e.to_string())?;
    serde_json::to_writer(&mut temp, &json!({"type":"session","version":3,"id":id,"timestamp":timestamp,"cwd":cwd})).map_err(|e| e.to_string())?;
    temp.write_all(b"\n").and_then(|_| temp.as_file().sync_all()).map_err(|e| e.to_string())?;
    temp.persist_noclobber(file).map_err(|e| e.error.to_string())?;
    Ok(())
}

/// Build the `pi --mode rpc` worker command for a session or a headless
/// automation run. The same launch path (bundled Node, Orbit Agent disclaim on
/// macOS, configured environment, extension) is shared so headless runs behave
/// like sessions opened from the UI.
#[cfg(desktop)]
pub(crate) fn pi_rpc_command(
    runtime: &RuntimePaths,
    cwd: &Path,
    initial_session: Option<&Path>,
) -> Command {
    let pi = runtime.pi.clone();
    let node = runtime.node.clone();
    // macOS: start Pi through Orbit's disclaim launcher so the stable
    // Orbit Agent runtime, not Orbit itself, owns Accessibility (see
    // disclaim.rs). Falls back to a direct spawn if the path is unknown.
    let launch_program = if runtime.pi_executable { &pi } else { &node };
    #[cfg(target_os = "macos")]
    let mut command = match std::env::current_exe() {
        Ok(orbit) => {
            let mut command = Command::new(orbit);
            command.arg(crate::disclaim::FLAG).arg(launch_program);
            command
        }
        Err(_) => Command::new(launch_program),
    };
    #[cfg(not(target_os = "macos"))]
    let mut command = Command::new(launch_program);
    if !runtime.pi_executable { command.arg(&pi); }
    runtime.apply_environment(&mut command);
    command.args(&runtime.launch_args).args(["--mode", "rpc", "--offline"]);
    if let Some(session) = initial_session {
        command.arg("--session").arg(session);
    }
    command
        .arg("--extension")
        .arg(&runtime.extension)
        .current_dir(cwd);
    apply_orbit_runtime_env(
        &mut command,
        &node,
        &pi,
        runtime.pi_source,
        &runtime.pi_version,
        &runtime.node_modules,
    );
    // Windows: without CREATE_NO_WINDOW every Pi worker gets its own console, and
    // with Windows Terminal as the default terminal that is one popped-up window
    // per session/tab click.
    crate::hide_window_console(&mut command);
    command
}

#[cfg(desktop)]
type ConfigFingerprint = [(u64, u128); 3];

#[cfg(desktop)]
fn file_stamp(path: PathBuf) -> (u64, u128) {
    let Ok(meta) = std::fs::metadata(path) else {
        return (0, 0);
    };
    let mtime = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos());
    (meta.len(), mtime)
}

#[cfg(desktop)]
fn agent_config_fingerprint(agent_dir: &Path) -> ConfigFingerprint {
    [
        file_stamp(agent_dir.join("models.json")),
        file_stamp(agent_dir.join("settings.json")),
        file_stamp(agent_dir.join("auth.json")),
    ]
}

#[cfg(desktop)]
#[derive(Clone, Debug, PartialEq, Eq)]
struct StandbyKey {
    cwd: PathBuf,
    roots: Vec<PathBuf>,
    use_v3: bool,
    generation: u64,
    config: ConfigFingerprint,
}

#[cfg(desktop)]
struct StandbyWorker {
    key: StandbyKey,
    standby_id: String,
    pid: u32,
    runtime: RuntimePaths,
    v3_session_id: Option<String>,
    v3_base: Option<PathBuf>,
    session_file: Option<PathBuf>,
    child: Arc<Mutex<Child>>,
    stdin: Arc<Mutex<ChildStdin>>,
    sink: Arc<Mutex<ReaderSink>>,
    exit_binding: Arc<Mutex<ExitBinding>>,
    warm: Arc<WarmProbe>,
}

#[cfg(desktop)]
impl StandbyWorker {
    fn child_running(&self) -> bool {
        self.child
            .lock()
            .ok()
            .and_then(|mut child| child.try_wait().ok())
            .is_some_and(|status| status.is_none())
    }

    fn is_alive(&self) -> bool {
        let exited = self
            .exit_binding
            .lock()
            .map(|guard| matches!(*guard, ExitBinding::Standby { exited: true } | ExitBinding::Dropped))
            .unwrap_or(true);
        if exited {
            return false;
        }
        self.child_running()
    }

    fn discard(self, cleanup_worktree: bool) {
        if let Ok(mut guard) = self.sink.lock() {
            *guard = ReaderSink::Dropped;
        }
        if let Ok(mut guard) = self.exit_binding.lock() {
            *guard = ExitBinding::Dropped;
        }
        self.warm.mark_closed();
        drop(self.stdin);
        if let Ok(mut child) = self.child.lock() {
            #[cfg(windows)]
            crate::windows::kill_tree(child.id());
            let _ = child.kill();
            let _ = child.wait();
        }
        if cleanup_worktree {
            let v3_cleanup = self.v3_base.zip(self.v3_session_id);
            let session_file = self.session_file;
            if v3_cleanup.is_some() || session_file.is_some() {
                let _ = thread::Builder::new()
                    .name("orbit-standby-cleanup".into())
                    .spawn(move || {
                        if let Some((base, session_id)) = &v3_cleanup {
                            let _ = crate::shadow_v3::remove_session(base, session_id, true);
                        }
                        // Remove the temporary JSONL before clearing its marker:
                        // if the process dies in between, startup prune still
                        // sees the marker and retries the cleanup.
                        if let Some(file) = session_file {
                            crate::shadow_v3::remove_empty_standby_session_file(&file);
                        }
                        if let Some((base, session_id)) = v3_cleanup {
                            crate::shadow_v3::clear_standby_unclaimed(&base, &session_id);
                        }
                    });
            }
        }
    }

    fn request_models_if_needed(&self) {
        let should_send = self
            .warm
            .state
            .lock()
            .map(|mut guard| {
                if guard.models_requested || guard.models_done || guard.closed {
                    false
                } else {
                    guard.models_requested = true;
                    true
                }
            })
            .unwrap_or(false);
        if should_send {
            if let Ok(mut stdin) = self.stdin.lock() {
                let line = format!(
                    "{{\"id\":\"{WARM_MODELS_PROBE_ID}\",\"type\":\"get_available_models\"}}\n"
                );
                let _ = stdin.write_all(line.as_bytes()).and_then(|_| stdin.flush());
            }
        }
    }
}

#[cfg(desktop)]
type StandbyResultCell = Arc<(Mutex<Option<Result<StandbyWorker, String>>>, Condvar)>;

#[cfg(desktop)]
struct PendingStandby {
    key: StandbyKey,
    cancelled: Arc<AtomicBool>,
    done: Arc<AtomicBool>,
    result: StandbyResultCell,
}

#[cfg(desktop)]
enum StandbySlot {
    Empty,
    Preparing(PendingStandby),
    Ready(Box<StandbyWorker>),
}

#[cfg(desktop)]
#[derive(Clone, Debug, PartialEq, Eq)]
struct UniversalKey {
    generation: u64,
    config: ConfigFingerprint,
    pi: PathBuf,
    launch_args: Vec<String>,
}

#[cfg(desktop)]
struct UniversalWorker {
    key: UniversalKey,
    pid: u32,
    runtime: RuntimePaths,
    child: Arc<Mutex<Child>>,
    stdin: Arc<Mutex<ChildStdin>>,
    sink: Arc<Mutex<ReaderSink>>,
    exit_binding: Arc<Mutex<ExitBinding>>,
    warm: Arc<WarmProbe>,
}

#[cfg(desktop)]
impl UniversalWorker {
    fn child_running(&self) -> bool {
        self.child
            .lock()
            .ok()
            .and_then(|mut child| child.try_wait().ok())
            .is_some_and(|status| status.is_none())
    }

    fn is_alive(&self) -> bool {
        let exited = self
            .exit_binding
            .lock()
            .map(|guard| matches!(*guard, ExitBinding::Standby { exited: true } | ExitBinding::Dropped))
            .unwrap_or(true);
        if exited {
            return false;
        }
        self.child_running()
    }

    fn discard(self) {
        if let Ok(mut guard) = self.sink.lock() {
            *guard = ReaderSink::Dropped;
        }
        if let Ok(mut guard) = self.exit_binding.lock() {
            *guard = ExitBinding::Dropped;
        }
        self.warm.mark_closed();
        drop(self.stdin);
        if let Ok(mut child) = self.child.lock() {
            #[cfg(windows)]
            crate::windows::kill_tree(child.id());
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

#[cfg(desktop)]
type UniversalResultCell = Arc<(Mutex<Option<Result<UniversalWorker, String>>>, Condvar)>;

#[cfg(desktop)]
struct PendingUniversal {
    key: UniversalKey,
    cancelled: Arc<AtomicBool>,
    result: UniversalResultCell,
}

#[cfg(desktop)]
enum UniversalSlot {
    Empty,
    Preparing(PendingUniversal),
    Ready(Box<UniversalWorker>),
}

#[cfg(desktop)]
static STANDBY_GENERATION: AtomicU64 = AtomicU64::new(1);

#[cfg(desktop)]
static STANDBY_POOL: OnceLock<Mutex<StandbySlot>> = OnceLock::new();

#[cfg(desktop)]
static UNIVERSAL_POOL: OnceLock<Mutex<UniversalSlot>> = OnceLock::new();

#[cfg(desktop)]
fn standby_pool() -> &'static Mutex<StandbySlot> {
    STANDBY_POOL.get_or_init(|| Mutex::new(StandbySlot::Empty))
}

#[cfg(desktop)]
fn universal_pool() -> &'static Mutex<UniversalSlot> {
    UNIVERSAL_POOL.get_or_init(|| Mutex::new(UniversalSlot::Empty))
}

#[cfg(desktop)]
fn current_generation() -> u64 {
    STANDBY_GENERATION.load(Ordering::SeqCst)
}

/// Invalidate any cached warm standby (e.g. after provider, model, MCP, or Pi
/// runtime settings change) so the next new session boots with fresh config.
pub(crate) fn invalidate_standby() {
    #[cfg(desktop)]
    {
        STANDBY_GENERATION.fetch_add(1, Ordering::SeqCst);
        let old = standby_pool()
            .lock()
            .ok()
            .map(|mut guard| std::mem::replace(&mut *guard, StandbySlot::Empty));
        match old {
            Some(StandbySlot::Ready(worker)) => worker.discard(true),
            Some(StandbySlot::Preparing(pending)) => pending.cancelled.store(true, Ordering::SeqCst),
            _ => {}
        }
        let old_universal = universal_pool()
            .lock()
            .ok()
            .map(|mut guard| std::mem::replace(&mut *guard, UniversalSlot::Empty));
        match old_universal {
            Some(UniversalSlot::Ready(worker)) => worker.discard(),
            Some(UniversalSlot::Preparing(pending)) => pending.cancelled.store(true, Ordering::SeqCst),
            _ => {}
        }
    }
}

/// Tear down any unclaimed standby worker on app exit without blocking shutdown
/// on worktree deletion (unclaimed markers are pruned on next startup).
pub(crate) fn shutdown_standby() {
    #[cfg(desktop)]
    {
        STANDBY_GENERATION.fetch_add(1, Ordering::SeqCst);
        let old = standby_pool()
            .lock()
            .ok()
            .map(|mut guard| std::mem::replace(&mut *guard, StandbySlot::Empty));
        match old {
            Some(StandbySlot::Ready(worker)) => worker.discard(false),
            Some(StandbySlot::Preparing(pending)) => pending.cancelled.store(true, Ordering::SeqCst),
            _ => {}
        }
        let old_universal = universal_pool()
            .lock()
            .ok()
            .map(|mut guard| std::mem::replace(&mut *guard, UniversalSlot::Empty));
        match old_universal {
            Some(UniversalSlot::Ready(worker)) => worker.discard(),
            Some(UniversalSlot::Preparing(pending)) => pending.cancelled.store(true, Ordering::SeqCst),
            _ => {}
        }
    }
}

#[cfg(desktop)]
fn launch_project(base: &Path, cwd: &str) -> Result<PathBuf, String> {
    let root = crate::shadow_v3::owning_root(base, Path::new(cwd));
    let path = root.as_deref().unwrap_or(Path::new(cwd));
    if path.starts_with(base) { return Err("此 Shadow 工作树缺少有效的项目记录，请重新选择原项目".into()); }
    project(&path.to_string_lossy())
}

#[cfg(desktop)]
fn build_session_roots(base: &Path, path: &Path, extra_roots: Option<&[String]>) -> Vec<PathBuf> {
    let mut session_roots: Vec<PathBuf> = vec![path.to_path_buf()];
    if let Some(extra) = extra_roots {
        for raw in extra {
            let trim = raw.trim();
            if trim.is_empty() {
                continue;
            }
            let candidate = crate::git::expand_home(trim);
            let candidate = crate::shadow_v3::owning_root(base, &candidate).unwrap_or(candidate);
            if candidate.starts_with(base) || crate::bridge::same_native_path(&candidate, path) {
                continue;
            }
            if candidate.is_dir()
                && !session_roots
                    .iter()
                    .any(|existing| crate::bridge::same_native_path(existing, &candidate))
            {
                session_roots.push(candidate);
            }
        }
    }
    session_roots
}

#[cfg(desktop)]
fn should_use_v3(app: &AppHandle, runtime: &RuntimePaths, path: &Path) -> Result<bool, String> {
    if launch_args_specify_session(&runtime.launch_args) {
        return Ok(false);
    }
    let managed_checkout = crate::session_worktrees::project_worktrees(path)?
        .iter()
        .any(|record| crate::bridge::same_native_path(&record.cwd, path));
    Ok(!managed_checkout && crate::shadow_v3::supports_root(app, path))
}

#[cfg(desktop)]
fn build_standby_worker(
    app: &AppHandle,
    cwd_raw: &str,
    path: &Path,
    session_roots: &[PathBuf],
    key: StandbyKey,
    need_models: bool,
    cancelled: &AtomicBool,
) -> Result<StandbyWorker, String> {
    if cancelled.load(Ordering::SeqCst) {
        return Err("cancelled".into());
    }
    let runtime = RuntimePaths::resolve(app, path)?;
    repair_custom_model_costs(&runtime.agent_dir)?;
    ensure_mcp_auto_codemode_default(&runtime.agent_dir)?;
    if cancelled.load(Ordering::SeqCst) {
        return Err("cancelled".into());
    }
    let identity = uuid::Uuid::new_v4().to_string();
    let standby_id = format!("orbit-standby-{identity}");
    let base = crate::shadow_v3::app_base(app)?;
    let use_v3 = key.use_v3 && crate::shadow_v3::supports_roots(&base, session_roots);
    let mut session_file: Option<PathBuf> = None;
    let v3_session = if use_v3 {
        let session_dir = crate::sessions::encoded_sessions_dir(path);
        let file = session_dir.join(format!("orbit-{identity}.jsonl"));
        crate::shadow_v3::mark_standby_unclaimed(&base, &identity, Some(&file));
        let session = match crate::shadow_v3::session_for_app(app, &identity, session_roots) {
            Ok(session) => session,
            Err(error) => {
                crate::shadow_v3::clear_standby_unclaimed(&base, &identity);
                return Err(error);
            }
        };
        let Some(primary) = session
            .roots
            .iter()
            .find(|root| crate::bridge::same_native_path(Path::new(&root.root_path), path))
        else {
            let _ = crate::shadow_v3::remove_session(&base, &identity, true);
            crate::shadow_v3::clear_standby_unclaimed(&base, &identity);
            return Err("V3 会话的主目录不匹配".into());
        };
        if let Err(error) = create_session_header(&file, &identity, Path::new(&primary.worktree_path)) {
            let _ = crate::shadow_v3::remove_session(&base, &identity, true);
            crate::shadow_v3::clear_standby_unclaimed(&base, &identity);
            crate::shadow_v3::remove_empty_standby_session_file(&file);
            return Err(error);
        }
        session_file = Some(file);
        Some(session)
    } else {
        None
    };
    let cleanup_v3_on_abort = |file: Option<&PathBuf>| {
        if v3_session.is_some() {
            let _ = crate::shadow_v3::remove_session(&base, &identity, true);
            crate::shadow_v3::clear_standby_unclaimed(&base, &identity);
        }
        if let Some(path) = file {
            crate::shadow_v3::remove_empty_standby_session_file(path);
        }
    };
    if cancelled.load(Ordering::SeqCst) {
        cleanup_v3_on_abort(session_file.as_ref());
        return Err("cancelled".into());
    }
    let primary_worktree = v3_session.as_ref().and_then(|session| {
        session
            .roots
            .iter()
            .find(|root| crate::bridge::same_native_path(Path::new(&root.root_path), path))
            .or_else(|| session.roots.first())
            .map(|root| PathBuf::from(&root.worktree_path))
    });
    let worker_cwd = primary_worktree.unwrap_or_else(|| path.to_path_buf());
    let mut command = pi_rpc_command(&runtime, &worker_cwd, session_file.as_deref());
    let shadow_ipc = crate::shadow_ipc::ensure_server(app);
    if v3_session.is_some() && shadow_ipc.is_none() {
        cleanup_v3_on_abort(session_file.as_ref());
        return Err("V3 Shadow IPC 不可用，已阻止启动以保护原目录".into());
    }
    if let Some(ipc) = shadow_ipc {
        command
            .env("ORBIT_SHADOW_IPC_PORT", ipc.port.to_string())
            .env("ORBIT_SHADOW_IPC_TOKEN", &ipc.token)
            .env("ORBIT_SHADOW_CONNECTION_ID", &standby_id);
        if let Some(session) = &v3_session {
            command.env("ORBIT_SHADOW_V3_SESSION_ID", &session.session_id);
            let map: serde_json::Map<String, serde_json::Value> = session
                .roots
                .iter()
                .map(|root| {
                    (
                        root.root_path.clone(),
                        serde_json::Value::String(root.worktree_path.clone()),
                    )
                })
                .collect();
            command.env("ORBIT_SHADOW_V3_ROOT_MAP", serde_json::Value::Object(map).to_string());
        }
    }
    let checkout = crate::session_worktree_remove::CHECKOUT_GATE
        .read()
        .map_err(|e| e.to_string())?;
    if let Err(error) = crate::session_worktrees::verify_worker_cwd(Path::new(cwd_raw), &worker_cwd) {
        cleanup_v3_on_abort(session_file.as_ref());
        return Err(error);
    }
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    let spawn_result = crate::windows::spawn_managed(&mut command);
    #[cfg(not(windows))]
    let spawn_result = command.spawn();
    let mut child = match spawn_result {
        Ok(child) => child,
        Err(error) => {
            cleanup_v3_on_abort(session_file.as_ref());
            return Err(error.to_string());
        }
    };
    drop(checkout);
    let pid = child.id();
    let mut stdin = child.stdin.take().ok_or("Pi stdin unavailable")?;
    let stdout = child.stdout.take().ok_or("Pi stdout unavailable")?;
    let stderr = child.stderr.take().ok_or("Pi stderr unavailable")?;

    // Kick V8/extension initialization immediately while idle in standby.
    let mut probe_payload = format!(
        "{{\"id\":\"{WARM_STATE_PROBE_ID}\",\"type\":\"get_state\"}}\n"
    );
    if need_models {
        probe_payload.push_str(&format!(
            "{{\"id\":\"{WARM_MODELS_PROBE_ID}\",\"type\":\"get_available_models\"}}\n"
        ));
    }
    let _ = stdin.write_all(probe_payload.as_bytes()).and_then(|_| stdin.flush());

    let child = Arc::new(Mutex::new(child));
    let stdin = Arc::new(Mutex::new(stdin));
    let sink = Arc::new(Mutex::new(ReaderSink::Standby {
        buffered: Vec::new(),
    }));
    let exit_binding = Arc::new(Mutex::new(ExitBinding::Standby { exited: false }));
    let warm = WarmProbe::new(need_models);

    let reader_sink = sink.clone();
    let reader_warm = warm.clone();
    thread::spawn(move || pi_reader_loop_managed(stdout, reader_sink, Some(reader_warm)));

    let diagnostic_lines = Arc::new(Mutex::new(Vec::<String>::new()));
    let stderr_lines = diagnostic_lines.clone();
    let stderr_thread = thread::spawn(move || {
        for record in BufReader::new(stderr).split(b'\n') {
            let Ok(record) = record else { break };
            let line = String::from_utf8_lossy(&record).trim().to_string();
            if line.is_empty() {
                continue;
            }
            if let Ok(mut lines) = stderr_lines.lock() {
                lines.push(line);
                let overflow = lines.len().saturating_sub(32);
                if overflow > 0 {
                    lines.drain(..overflow);
                }
            }
        }
    });
    spawn_managed_exit_watcher(
        stderr_thread,
        child.clone(),
        exit_binding.clone(),
        diagnostic_lines,
        runtime.home.clone(),
        Some(warm.clone()),
    );

    Ok(StandbyWorker {
        key,
        standby_id,
        pid,
        runtime,
        v3_session_id: v3_session.map(|_| identity),
        v3_base: use_v3.then_some(base),
        session_file,
        child,
        stdin,
        sink,
        exit_binding,
        warm,
    })
}

#[cfg(desktop)]
fn start_standby_prepare(
    app: AppHandle,
    cwd_raw: String,
    path: PathBuf,
    session_roots: Vec<PathBuf>,
    key: StandbyKey,
    need_models: bool,
) -> (Arc<AtomicBool>, StandbyResultCell) {
    let cancelled = Arc::new(AtomicBool::new(false));
    let done = Arc::new(AtomicBool::new(false));
    let result_cell: StandbyResultCell = Arc::new((Mutex::new(None), Condvar::new()));

    let displaced = {
        let mut pool = standby_pool().lock().unwrap_or_else(|e| e.into_inner());
        std::mem::replace(
            &mut *pool,
            StandbySlot::Preparing(PendingStandby {
                key: key.clone(),
                cancelled: cancelled.clone(),
                done: done.clone(),
                result: result_cell.clone(),
            }),
        )
    };
    match displaced {
        StandbySlot::Ready(worker) => (*worker).discard(true),
        StandbySlot::Preparing(pending) => pending.cancelled.store(true, Ordering::SeqCst),
        StandbySlot::Empty => {}
    }

    let bg_result = result_cell.clone();
    let bg_cancelled = cancelled.clone();
    let bg_done = done.clone();
    let bg_key = key.clone();
    let _ = thread::Builder::new()
        .name("orbit-pi-prewarm".into())
        .spawn(move || {
            let built = build_standby_worker(
                &app,
                &cwd_raw,
                &path,
                &session_roots,
                bg_key.clone(),
                need_models,
                &bg_cancelled,
            );
            let stale = bg_cancelled.load(Ordering::SeqCst)
                || current_generation() != bg_key.generation;
            let mut pool = standby_pool().lock().unwrap_or_else(|e| e.into_inner());
            let still_in_pool = matches!(
                &*pool,
                StandbySlot::Preparing(pending) if Arc::ptr_eq(&pending.result, &bg_result)
            );
            if stale {
                if still_in_pool {
                    *pool = StandbySlot::Empty;
                }
                drop(pool);
                if let Ok(worker) = built {
                    worker.discard(true);
                }
                let (lock, cvar) = &*bg_result;
                if let Ok(mut slot) = lock.lock() {
                    *slot = Some(Err("cancelled".into()));
                    bg_done.store(true, Ordering::SeqCst);
                    cvar.notify_all();
                }
                return;
            }
            if still_in_pool {
                match built {
                    Ok(worker) => {
                        *pool = StandbySlot::Ready(Box::new(worker));
                        drop(pool);
                        let (lock, cvar) = &*bg_result;
                        if let Ok(mut slot) = lock.lock() {
                            *slot = Some(Err("stored_in_pool".into()));
                            bg_done.store(true, Ordering::SeqCst);
                            cvar.notify_all();
                        }
                    }
                    Err(error) => {
                        *pool = StandbySlot::Empty;
                        drop(pool);
                        let (lock, cvar) = &*bg_result;
                        if let Ok(mut slot) = lock.lock() {
                            *slot = Some(Err(error));
                            bg_done.store(true, Ordering::SeqCst);
                            cvar.notify_all();
                        }
                    }
                }
            } else {
                // Claimed by `pi_connect` while preparing: deliver directly to the waiter.
                drop(pool);
                let (lock, cvar) = &*bg_result;
                if let Ok(mut slot) = lock.lock() {
                    *slot = Some(built);
                    bg_done.store(true, Ordering::SeqCst);
                    cvar.notify_all();
                }
            }
        });

    (done, result_cell)
}

#[cfg(desktop)]
fn schedule_standby_replenish(app: AppHandle, cwd: String, roots: Option<Vec<String>>) {
    let generation = current_generation();
    let _ = thread::Builder::new()
        .name("orbit-pi-replenish".into())
        .spawn(move || {
            thread::sleep(STANDBY_REPLENISH_DELAY);
            if current_generation() != generation {
                return;
            }
            let Ok(base) = crate::shadow_v3::app_base(&app) else { return };
            let Ok(path) = launch_project(&base, &cwd) else { return };
            let Ok(runtime) = RuntimePaths::resolve(&app, &path) else { return };
            let Ok(use_v3) = should_use_v3(&app, &runtime, &path) else { return };
            let session_roots = build_session_roots(&base, &path, roots.as_deref());
            let key = StandbyKey {
                cwd: path.clone(),
                roots: session_roots.clone(),
                use_v3,
                generation,
                config: agent_config_fingerprint(&runtime.agent_dir),
            };
            {
                let pool = standby_pool().lock().unwrap_or_else(|e| e.into_inner());
                match &*pool {
                    StandbySlot::Ready(worker) if worker.key == key && worker.is_alive() => return,
                    StandbySlot::Preparing(pending) if pending.key == key => return,
                    _ => {}
                }
            }
            let _ = start_standby_prepare(app, cwd, path, session_roots, key, false);
        });
}

#[cfg(desktop)]
enum ClaimOutcome {
    Claimed(Box<StandbyWorker>),
    Failed(String),
    Miss,
}

#[cfg(desktop)]
fn take_or_join_standby(key: &StandbyKey) -> ClaimOutcome {
    enum Action {
        Ready(Box<StandbyWorker>),
        Wait(StandbyResultCell),
        Miss,
    }
    let action = {
        let mut pool = standby_pool().lock().unwrap_or_else(|e| e.into_inner());
        match &*pool {
            StandbySlot::Ready(worker) if worker.key == *key => {
                match std::mem::replace(&mut *pool, StandbySlot::Empty) {
                    StandbySlot::Ready(worker) => Action::Ready(worker),
                    _ => Action::Miss,
                }
            }
            StandbySlot::Preparing(pending) if pending.key == *key => {
                let result = pending.result.clone();
                *pool = StandbySlot::Empty;
                Action::Wait(result)
            }
            _ => Action::Miss,
        }
    };
    match action {
        Action::Ready(worker) => {
            if worker.is_alive() {
                ClaimOutcome::Claimed(worker)
            } else {
                (*worker).discard(true);
                ClaimOutcome::Miss
            }
        }
        Action::Wait(cell) => {
            let (lock, cvar) = &*cell;
            let Ok(mut guard) = lock.lock() else {
                return ClaimOutcome::Miss;
            };
            while guard.is_none() {
                let Ok(next) = cvar.wait(guard) else {
                    return ClaimOutcome::Miss;
                };
                guard = next;
            }
            match guard.take() {
                Some(Ok(worker)) if worker.is_alive() => ClaimOutcome::Claimed(Box::new(worker)),
                Some(Ok(worker)) => {
                    worker.discard(true);
                    ClaimOutcome::Miss
                }
                Some(Err(err)) if err == "cancelled" || err == "stored_in_pool" => ClaimOutcome::Miss,
                Some(Err(err)) => ClaimOutcome::Failed(err),
                None => ClaimOutcome::Miss,
            }
        }
        Action::Miss => ClaimOutcome::Miss,
    }
}

#[cfg(desktop)]
fn attach_standby_worker(
    worker: StandbyWorker,
    app: &AppHandle,
    id: &str,
    path: &Path,
    on_event: Channel<Value>,
    workers: &Arc<Mutex<HashMap<String, Worker>>>,
) -> Result<Value, String> {
    let review_worktrees = REVIEW_WORKTREES.lock().map_err(|error| error.to_string())?;
    if review_worktrees
        .iter()
        .any(|p| crate::bridge::same_native_path(p, path))
    {
        drop(review_worktrees);
        worker.discard(true);
        return Err("原会话正在复核 GitLab MR，请稍后打开".into());
    }
    let shadow_connection_id = Some(worker.standby_id.clone());
    let attached_ok = {
        let mut exit_guard = worker.exit_binding.lock().map_err(|e| e.to_string())?;
        // Check `child_running()` directly while holding `exit_guard` — never
        // call `worker.is_alive()` here since it locks `exit_binding` again.
        if matches!(*exit_guard, ExitBinding::Standby { exited: false }) && worker.child_running() {
            *exit_guard = ExitBinding::Attached {
                workers: workers.clone(),
                watched_id: id.to_string(),
                shadow_connection_id: shadow_connection_id.clone(),
                on_event: on_event.clone(),
                exit_app: app.clone(),
            };
            true
        } else {
            false
        }
    };
    if !attached_ok {
        drop(review_worktrees);
        worker.discard(true);
        return Err("STANDBY_EXITED".into());
    }
    if let (Some(base), Some(session_id)) = (&worker.v3_base, &worker.v3_session_id) {
        crate::shadow_v3::clear_standby_unclaimed(base, session_id);
    }
    workers.lock().map_err(|e| e.to_string())?.insert(
        id.to_string(),
        Worker {
            child: worker.child.clone(),
            stdin: worker.stdin.clone(),
            cwd: path.to_path_buf(),
            v3_session_id: worker.v3_session_id.clone(),
            shadow_connection_id,
        },
    );
    drop(review_worktrees);

    let target = AttachedTarget {
        channel: on_event,
        app: app.clone(),
        project: id.to_string(),
        media_dir: crate::media::session_media_dir(app),
    };
    let buffered = {
        let mut sink_guard = worker.sink.lock().map_err(|e| e.to_string())?;
        match std::mem::replace(&mut *sink_guard, ReaderSink::Attached { target: target.clone() }) {
            ReaderSink::Standby { buffered } => buffered,
            _ => Vec::new(),
        }
    };
    if !buffered.is_empty() {
        let mut batch = PiEventBatch::new(PI_EVENT_BATCH_MAX, PI_EVENT_BATCH_WINDOW);
        for record in &buffered {
            if !emit_pi_record(record, &target, &mut batch, false) {
                break;
            }
        }
        if let Some(events) = batch.take() {
            let _ = target
                .channel
                .send(json!({"kind":"rpc-batch","payloads":events}));
        }
    }

    let warm_models = worker.warm.cached_models();
    Ok(json!({
        "pid": worker.pid,
        "cwd": path,
        "pi": worker.runtime.pi,
        "node": worker.runtime.node,
        "piSource": worker.runtime.pi_source,
        "piVersion": worker.runtime.pi_version,
        "connectionId": id,
        "v3SessionId": worker.v3_session_id,
        "defaultModel": startup_default_model(&worker.runtime, path),
        "warmStandby": true,
        "models": warm_models,
    }))
}

#[cfg(desktop)]
fn build_universal_worker(
    app: &AppHandle,
    key: UniversalKey,
    cancelled: &AtomicBool,
) -> Result<UniversalWorker, String> {
    if cancelled.load(Ordering::SeqCst) {
        return Err("cancelled".into());
    }
    let home = crate::bridge::home_dir()?;
    let runtime = RuntimePaths::resolve(app, &home)?;
    repair_custom_model_costs(&runtime.agent_dir)?;
    ensure_mcp_auto_codemode_default(&runtime.agent_dir)?;
    if cancelled.load(Ordering::SeqCst) {
        return Err("cancelled".into());
    }
    let shadow_ipc = crate::shadow_ipc::ensure_server(app)
        .ok_or_else(|| "Shadow IPC 不可用，跳过通用热备池".to_string())?;
    let mut command = pi_rpc_command(&runtime, &home, None);
    command
        .arg("--no-session")
        .env("ORBIT_SHADOW_IPC_PORT", shadow_ipc.port.to_string())
        .env("ORBIT_SHADOW_IPC_TOKEN", &shadow_ipc.token)
        .env("ORBIT_SHADOW_DYNAMIC_V3", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    let spawn_result = crate::windows::spawn_managed(&mut command);
    #[cfg(not(windows))]
    let spawn_result = command.spawn();
    let mut child = spawn_result.map_err(|e| e.to_string())?;
    let pid = child.id();
    let mut stdin = child.stdin.take().ok_or("Pi stdin unavailable")?;
    let stdout = child.stdout.take().ok_or("Pi stdout unavailable")?;
    let stderr = child.stderr.take().ok_or("Pi stderr unavailable")?;

    let probe_payload = format!(
        "{{\"id\":\"{WARM_MODELS_PROBE_ID}\",\"type\":\"get_available_models\"}}\n{{\"id\":\"{WARM_STATE_PROBE_ID}\",\"type\":\"get_state\"}}\n"
    );
    let _ = stdin
        .write_all(probe_payload.as_bytes())
        .and_then(|_| stdin.flush());

    let child = Arc::new(Mutex::new(child));
    let stdin = Arc::new(Mutex::new(stdin));
    let sink = Arc::new(Mutex::new(ReaderSink::Standby {
        buffered: Vec::new(),
    }));
    let exit_binding = Arc::new(Mutex::new(ExitBinding::Standby { exited: false }));
    let warm = WarmProbe::new(true);

    let reader_sink = sink.clone();
    let reader_warm = warm.clone();
    thread::spawn(move || pi_reader_loop_managed(stdout, reader_sink, Some(reader_warm)));

    let diagnostic_lines = Arc::new(Mutex::new(Vec::<String>::new()));
    let stderr_lines = diagnostic_lines.clone();
    let stderr_thread = thread::spawn(move || {
        for record in BufReader::new(stderr).split(b'\n') {
            let Ok(record) = record else { break };
            let line = String::from_utf8_lossy(&record).trim().to_string();
            if line.is_empty() {
                continue;
            }
            if let Ok(mut lines) = stderr_lines.lock() {
                lines.push(line);
                let overflow = lines.len().saturating_sub(32);
                if overflow > 0 {
                    lines.drain(..overflow);
                }
            }
        }
    });
    spawn_managed_exit_watcher(
        stderr_thread,
        child.clone(),
        exit_binding.clone(),
        diagnostic_lines,
        runtime.home.clone(),
        Some(warm.clone()),
    );

    Ok(UniversalWorker {
        key,
        pid,
        runtime,
        child,
        stdin,
        sink,
        exit_binding,
        warm,
    })
}

#[cfg(desktop)]
fn start_universal_prepare(app: AppHandle, key: UniversalKey) {
    let cancelled = Arc::new(AtomicBool::new(false));
    let result_cell: UniversalResultCell = Arc::new((Mutex::new(None), Condvar::new()));

    let displaced = {
        let mut pool = universal_pool().lock().unwrap_or_else(|e| e.into_inner());
        std::mem::replace(
            &mut *pool,
            UniversalSlot::Preparing(PendingUniversal {
                key: key.clone(),
                cancelled: cancelled.clone(),
                result: result_cell.clone(),
            }),
        )
    };
    match displaced {
        UniversalSlot::Ready(worker) => (*worker).discard(),
        UniversalSlot::Preparing(pending) => pending.cancelled.store(true, Ordering::SeqCst),
        UniversalSlot::Empty => {}
    }

    let bg_result = result_cell.clone();
    let bg_cancelled = cancelled.clone();
    let bg_key = key.clone();
    let _ = thread::Builder::new()
        .name("orbit-pi-universal-warm".into())
        .spawn(move || {
            let built = build_universal_worker(&app, bg_key.clone(), &bg_cancelled);
            let stale = bg_cancelled.load(Ordering::SeqCst)
                || current_generation() != bg_key.generation;
            let mut pool = universal_pool().lock().unwrap_or_else(|e| e.into_inner());
            let still_in_pool = matches!(
                &*pool,
                UniversalSlot::Preparing(pending) if Arc::ptr_eq(&pending.result, &bg_result)
            );
            if stale {
                if still_in_pool {
                    *pool = UniversalSlot::Empty;
                }
                drop(pool);
                if let Ok(worker) = built {
                    worker.discard();
                }
                let (lock, cvar) = &*bg_result;
                if let Ok(mut slot) = lock.lock() {
                    *slot = Some(Err("cancelled".into()));
                    cvar.notify_all();
                }
                return;
            }
            if still_in_pool {
                match built {
                    Ok(worker) => {
                        *pool = UniversalSlot::Ready(Box::new(worker));
                        drop(pool);
                        let (lock, cvar) = &*bg_result;
                        if let Ok(mut slot) = lock.lock() {
                            *slot = Some(Err("stored_in_pool".into()));
                            cvar.notify_all();
                        }
                    }
                    Err(error) => {
                        *pool = UniversalSlot::Empty;
                        drop(pool);
                        let (lock, cvar) = &*bg_result;
                        if let Ok(mut slot) = lock.lock() {
                            *slot = Some(Err(error));
                            cvar.notify_all();
                        }
                    }
                }
            } else {
                drop(pool);
                let (lock, cvar) = &*bg_result;
                if let Ok(mut slot) = lock.lock() {
                    *slot = Some(built);
                    cvar.notify_all();
                }
            }
        });
}

#[cfg(desktop)]
fn schedule_universal_replenish(app: AppHandle) {
    let generation = current_generation();
    let _ = thread::Builder::new()
        .name("orbit-pi-universal-replenish".into())
        .spawn(move || {
            thread::sleep(UNIVERSAL_REPLENISH_DELAY);
            if current_generation() != generation {
                return;
            }
            let Ok(home) = crate::bridge::home_dir() else { return };
            let Ok(runtime) = RuntimePaths::resolve(&app, &home) else { return };
            if launch_args_specify_session(&runtime.launch_args) {
                return;
            }
            let key = UniversalKey {
                generation,
                config: agent_config_fingerprint(&runtime.agent_dir),
                pi: runtime.pi.clone(),
                launch_args: runtime.launch_args.clone(),
            };
            {
                let pool = universal_pool().lock().unwrap_or_else(|e| e.into_inner());
                match &*pool {
                    UniversalSlot::Ready(worker) if worker.key == key && worker.is_alive() => return,
                    UniversalSlot::Preparing(pending) if pending.key == key => return,
                    _ => {}
                }
            }
            start_universal_prepare(app, key);
        });
}

#[cfg(desktop)]
fn take_or_join_universal(key: &UniversalKey) -> Option<UniversalWorker> {
    enum Action {
        Ready(Box<UniversalWorker>),
        Wait(UniversalResultCell),
        Miss,
    }
    let action = {
        let mut pool = universal_pool().lock().unwrap_or_else(|e| e.into_inner());
        match &*pool {
            UniversalSlot::Ready(worker) if worker.key == *key => {
                match std::mem::replace(&mut *pool, UniversalSlot::Empty) {
                    UniversalSlot::Ready(worker) => Action::Ready(worker),
                    _ => Action::Miss,
                }
            }
            UniversalSlot::Preparing(pending) if pending.key == *key => {
                let result = pending.result.clone();
                *pool = UniversalSlot::Empty;
                Action::Wait(result)
            }
            _ => Action::Miss,
        }
    };
    match action {
        Action::Ready(worker) => {
            if worker.is_alive() {
                Some(*worker)
            } else {
                (*worker).discard();
                None
            }
        }
        Action::Wait(cell) => {
            let (lock, cvar) = &*cell;
            let Ok(mut guard) = lock.lock() else { return None };
            let deadline = Instant::now() + Duration::from_secs(10);
            while guard.is_none() {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return None;
                }
                let Ok((next, _)) = cvar.wait_timeout(guard, remaining) else {
                    return None;
                };
                guard = next;
            }
            match guard.take() {
                Some(Ok(worker)) if worker.is_alive() => Some(worker),
                Some(Ok(worker)) => {
                    worker.discard();
                    None
                }
                _ => None,
            }
        }
        Action::Miss => None,
    }
}

#[cfg(desktop)]
#[allow(clippy::too_many_arguments)]
fn bind_and_attach_universal_worker(
    worker: UniversalWorker,
    app: &AppHandle,
    id: &str,
    path: &Path,
    worker_cwd: &Path,
    session_file: &Path,
    v3_session_id: Option<String>,
    on_event: Channel<Value>,
    workers: &Arc<Mutex<HashMap<String, Worker>>>,
) -> Result<Value, String> {
    // Wait for initial `--no-session` boot + warm model probe to settle before
    // clearing pre-switch statuses, so zero idle home-dir statuses leak into
    // the freshly bound session's frontend stream. (0ms when already warmed.)
    if !worker.warm.wait_ready(Duration::from_secs(10)) {
        worker.discard();
        return Err("UNIVERSAL_NOT_READY".into());
    }
    let bind_session_id = v3_session_id
        .clone()
        .or_else(|| session_header_id(session_file).ok());
    if let Some(sid) = bind_session_id.as_deref() {
        crate::shadow_ipc::register_dynamic_binding(sid, id, Some(worker_cwd));
    }
    // Drop any pre-switch idle status lines so the buffer collects only the
    // freshly bound session's startup statuses emitted during `switch_session`.
    if let Ok(mut sink_guard) = worker.sink.lock() {
        if let ReaderSink::Standby { buffered } = &mut *sink_guard {
            buffered.clear();
        }
    }
    let switch_cmd = json!({
        "id": WARM_BIND_PROBE_ID,
        "type": "switch_session",
        "sessionPath": session_file,
    });
    let write_res = worker
        .stdin
        .lock()
        .map_err(|e| e.to_string())
        .and_then(|mut stdin| {
            let line = format!("{switch_cmd}\n");
            stdin
                .write_all(line.as_bytes())
                .and_then(|_| stdin.flush())
                .map_err(|e| e.to_string())
        });
    if let Err(error) = write_res {
        if let Some(sid) = bind_session_id.as_deref() {
            crate::shadow_ipc::clear_dynamic_binding(sid);
        }
        worker.discard();
        return Err(error);
    }
    let bind_res = worker.warm.wait_bind(Duration::from_secs(15));
    // `session_start` has already consumed the one-shot dynamic binding inside
    // `switch_session`, so clear it immediately on both success and failure.
    if let Some(sid) = bind_session_id.as_deref() {
        crate::shadow_ipc::clear_dynamic_binding(sid);
    }
    if let Err(error) = bind_res {
        worker.discard();
        return Err(error);
    }
    let review_worktrees = REVIEW_WORKTREES.lock().map_err(|error| error.to_string())?;
    if review_worktrees
        .iter()
        .any(|p| crate::bridge::same_native_path(p, path))
    {
        drop(review_worktrees);
        if let Some(sid) = bind_session_id.as_deref() {
            crate::shadow_ipc::clear_dynamic_binding(sid);
        }
        worker.discard();
        return Err("原会话正在复核 GitLab MR，请稍后打开".into());
    }
    let attached_ok = {
        let mut exit_guard = worker.exit_binding.lock().map_err(|e| e.to_string())?;
        if matches!(*exit_guard, ExitBinding::Standby { exited: false }) && worker.child_running() {
            *exit_guard = ExitBinding::Attached {
                workers: workers.clone(),
                watched_id: id.to_string(),
                shadow_connection_id: None,
                on_event: on_event.clone(),
                exit_app: app.clone(),
            };
            true
        } else {
            false
        }
    };
    if !attached_ok {
        drop(review_worktrees);
        if let Some(sid) = bind_session_id.as_deref() {
            crate::shadow_ipc::clear_dynamic_binding(sid);
        }
        worker.discard();
        return Err("UNIVERSAL_EXITED".into());
    }
    workers.lock().map_err(|e| e.to_string())?.insert(
        id.to_string(),
        Worker {
            child: worker.child.clone(),
            stdin: worker.stdin.clone(),
            cwd: path.to_path_buf(),
            v3_session_id: v3_session_id.clone(),
            shadow_connection_id: None,
        },
    );
    drop(review_worktrees);

    let target = AttachedTarget {
        channel: on_event,
        app: app.clone(),
        project: id.to_string(),
        media_dir: crate::media::session_media_dir(app),
    };
    let buffered = {
        let mut sink_guard = worker.sink.lock().map_err(|e| e.to_string())?;
        match std::mem::replace(&mut *sink_guard, ReaderSink::Attached { target: target.clone() }) {
            ReaderSink::Standby { buffered } => buffered,
            _ => Vec::new(),
        }
    };
    if !buffered.is_empty() {
        let mut batch = PiEventBatch::new(PI_EVENT_BATCH_MAX, PI_EVENT_BATCH_WINDOW);
        for record in &buffered {
            if !emit_pi_record(record, &target, &mut batch, false) {
                break;
            }
        }
        if let Some(events) = batch.take() {
            let _ = target
                .channel
                .send(json!({"kind":"rpc-batch","payloads":events}));
        }
    }

    let warm_models = worker.warm.cached_models();
    Ok(json!({
        "pid": worker.pid,
        "cwd": path,
        "pi": worker.runtime.pi,
        "node": worker.runtime.node,
        "piSource": worker.runtime.pi_source,
        "piVersion": worker.runtime.pi_version,
        "connectionId": id,
        "v3SessionId": v3_session_id,
        "defaultModel": startup_default_model(&worker.runtime, path),
        "warmStandby": true,
        "models": warm_models,
    }))
}

#[cfg(desktop)]
fn resolve_boot_prewarm_cwd(app_data_dir: &Path, home: Option<&Path>) -> Option<PathBuf> {
    let fallback = home.filter(|dir| dir.is_dir()).map(Path::to_path_buf);
    let Ok(raw) = std::fs::read_to_string(app_data_dir.join("orbit-state.json")) else {
        return fallback;
    };
    let Ok(state) = serde_json::from_str::<Value>(&raw) else {
        return fallback;
    };
    if state.get("pi-gui.workspaceMode").and_then(Value::as_str) == Some("home") {
        return fallback;
    }
    if let Some(cwd) = state
        .get("pi-gui.cwd")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        let expanded = crate::git::expand_home(cwd);
        if expanded.is_dir() {
            return Some(expanded);
        }
    }
    fallback
}

/// Start warming a standby Pi worker as soon as desktop startup finishes
/// recovering shadow-git state, overlapping Node/V8/worktree boot with WebView
/// initialization so the home session connects almost immediately.
#[cfg(desktop)]
pub(crate) fn prewarm_boot_scope(app: AppHandle) {
    use tauri::Manager;
    // If the frontend already entered `pi_connect`, let it own the launch and
    // trigger standby replenishment afterwards rather than competing for CPU.
    let Ok(_launch_probe) = SESSION_LAUNCH_GATE.try_lock() else {
        return;
    };
    drop(_launch_probe);
    let Ok(app_data_dir) = app.path().app_data_dir() else {
        return;
    };
    let home = crate::bridge::home_dir().ok();
    let Some(target) = resolve_boot_prewarm_cwd(&app_data_dir, home.as_deref())
        .or_else(|| home.filter(|dir| dir.is_dir()))
    else {
        return;
    };
    let cwd_raw = target.to_string_lossy().into_owned();
    let Ok(base) = crate::shadow_v3::app_base(&app) else { return };
    let Ok(path) = launch_project(&base, &cwd_raw) else {
        return;
    };
    let Ok(runtime) = RuntimePaths::resolve(&app, &path) else {
        return;
    };
    if launch_args_specify_session(&runtime.launch_args) {
        return;
    }
    let Ok(use_v3) = should_use_v3(&app, &runtime, &path) else {
        return;
    };
    let session_roots = build_session_roots(&base, &path, None);
    let key = StandbyKey {
        cwd: path.clone(),
        roots: session_roots.clone(),
        use_v3,
        generation: current_generation(),
        config: agent_config_fingerprint(&runtime.agent_dir),
    };
    {
        let pool = standby_pool().lock().unwrap_or_else(|e| e.into_inner());
        match &*pool {
            StandbySlot::Ready(worker) if worker.key == key && worker.is_alive() => return,
            StandbySlot::Preparing(pending) if pending.key == key => return,
            _ => {}
        }
    }
    let _ = start_standby_prepare(app, cwd_raw, path, session_roots, key, true);
}

/// Silently pre-warm a single standby Pi worker (and its V3 shadow worktree)
/// for the active desktop project so opening a new session is near-instant.
#[tauri::command]
pub async fn pi_prewarm(
    app: AppHandle,
    cwd: String,
    roots: Option<Vec<String>>,
    need_models: Option<bool>,
) -> Result<Value, String> {
    #[cfg(mobile)]
    {
        let _ = (app, cwd, roots, need_models);
        return Ok(json!({ "warmed": false }));
    }
    #[cfg(desktop)]
    {
        let want_models = need_models.unwrap_or(false);
        tauri::async_runtime::spawn_blocking(move || {
            let base = crate::shadow_v3::app_base(&app)?;
            let path = launch_project(&base, &cwd)?;
            let runtime = RuntimePaths::resolve(&app, &path)?;
            let use_v3 = should_use_v3(&app, &runtime, &path)?;
            let session_roots = build_session_roots(&base, &path, roots.as_deref());
            let key = StandbyKey {
                cwd: path.clone(),
                roots: session_roots.clone(),
                use_v3,
                generation: current_generation(),
                config: agent_config_fingerprint(&runtime.agent_dir),
            };
            let existing_warm: Option<Arc<WarmProbe>> = {
                let pool = standby_pool().lock().unwrap_or_else(|e| e.into_inner());
                match &*pool {
                    StandbySlot::Ready(worker) if worker.key == key && worker.is_alive() => {
                        if want_models {
                            worker.request_models_if_needed();
                        }
                        Some(worker.warm.clone())
                    }
                    _ => None,
                }
            };
            if let Some(warm) = existing_warm {
                let models = if want_models {
                    warm.wait_models(Duration::from_secs(15))
                } else {
                    None
                };
                return Ok(json!({ "warmed": true, "models": models }));
            }
            let already_preparing = {
                let pool = standby_pool().lock().unwrap_or_else(|e| e.into_inner());
                match &*pool {
                    StandbySlot::Preparing(pending) if pending.key == key => {
                        Some((pending.done.clone(), pending.result.clone()))
                    }
                    _ => None,
                }
            };
            let (done_flag, wait_cell) = match already_preparing {
                Some(pair) => pair,
                None => start_standby_prepare(app, cwd, path, session_roots, key.clone(), want_models),
            };
            if !want_models {
                return Ok(json!({ "warmed": false, "started": true }));
            }
            // Wait for standby spawn to finish, then read the warm model catalog.
            let (lock, cvar) = &*wait_cell;
            let deadline = Instant::now() + Duration::from_secs(30);
            if let Ok(mut guard) = lock.lock() {
                while !done_flag.load(Ordering::SeqCst) && guard.is_none() {
                    let remaining = deadline.saturating_duration_since(Instant::now());
                    if remaining.is_zero() {
                        break;
                    }
                    let Ok((next, _)) = cvar.wait_timeout(guard, remaining) else {
                        break;
                    };
                    guard = next;
                }
            }
            let warm = {
                let pool = standby_pool().lock().unwrap_or_else(|e| e.into_inner());
                match &*pool {
                    StandbySlot::Ready(worker) if worker.key == key && worker.is_alive() => {
                        worker.request_models_if_needed();
                        Some(worker.warm.clone())
                    }
                    _ => None,
                }
            };
            let models = warm.and_then(|probe| probe.wait_models(Duration::from_secs(15)));
            Ok(json!({ "warmed": models.is_some(), "models": models }))
        })
        .await
        .map_err(|e| e.to_string())?
    }
}

#[tauri::command]
pub async fn pi_connect(
    app: AppHandle,
    cwd: String,
    on_event: Channel<Value>,
    state: State<'_, Bridge>,
    connection_id: Option<String>,
    session_path: Option<String>,
    roots: Option<Vec<String>>,
) -> Result<Value, String> {
    #[cfg(mobile)]
    {
        let _ = (app, cwd, on_event, state, connection_id, session_path, roots);
        return Err("移动端通过 Orbit Host 连接 Pi，不能启动本地 Pi 进程".into());
    }
    #[cfg(desktop)]
    {
        let id = connection_id
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| cwd.clone());
        let workers = state.0.clone();
        tauri::async_runtime::spawn_blocking(move || {
            // Serialize worker spawn/ownership, including opens through different connection IDs.
            let _launch = SESSION_LAUNCH_GATE.lock().map_err(|e| e.to_string())?;
            crate::bridge::stop_worker_by_id(&workers, &id);
            let base = crate::shadow_v3::app_base(&app)?;
            let path = launch_project(&base, &cwd)?;
            let runtime = RuntimePaths::resolve(&app, &path)?;
            repair_custom_model_costs(&runtime.agent_dir)?;
            ensure_mcp_auto_codemode_default(&runtime.agent_dir)?;
            let pi = runtime.pi.clone();
            let node = runtime.node.clone();
            let requested_session = session_path.as_deref().map(str::trim).filter(|value| !value.is_empty());
            let use_v3 = should_use_v3(&app, &runtime, &path)?;
            let mut initial_session = usable_initial_session(requested_session, &path, &runtime.launch_args);
            let mut v3_id = None;
            let mut session_roots = build_session_roots(&base, &path, roots.as_deref());
            let is_new_session = requested_session.is_none() && initial_session.is_none();

            if is_new_session && !launch_args_specify_session(&runtime.launch_args) {
                let key = StandbyKey {
                    cwd: path.clone(),
                    roots: session_roots.clone(),
                    use_v3,
                    generation: current_generation(),
                    config: agent_config_fingerprint(&runtime.agent_dir),
                };
                match take_or_join_standby(&key) {
                    ClaimOutcome::Claimed(standby) => {
                        match attach_standby_worker(*standby, &app, &id, &path, on_event.clone(), &workers) {
                            Ok(payload) => {
                                schedule_standby_replenish(app.clone(), cwd.clone(), roots.clone());
                                schedule_universal_replenish(app.clone());
                                return Ok(payload);
                            }
                            Err(err) if err == "STANDBY_EXITED" => {}
                            Err(err) => return Err(err),
                        }
                    }
                    ClaimOutcome::Failed(err) => return Err(err),
                    ClaimOutcome::Miss => {}
                }
            }

            let v3_session = if use_v3 {
                let session_dir = crate::sessions::encoded_sessions_dir(&path);
                let (identity, file) = if let Some(raw) = requested_session {
                    let file = dunce::canonicalize(raw).map_err(|_| "无法打开待迁移的会话文件")?;
                    let store = dunce::canonicalize(&runtime.sessions_dir).map_err(|_| "Pi 会话目录不可用")?;
                    if !file.starts_with(&store) || file.extension().and_then(|v| v.to_str()) != Some("jsonl") {
                        return Err("只能迁移 Pi 会话目录中的 JSONL".into());
                    }
                    (session_header_id(&file)?, file)
                } else {
                    let identity = uuid::Uuid::new_v4().to_string();
                    let file = session_dir.join(format!("orbit-{identity}.jsonl"));
                    (identity, file)
                };
                if workers
                    .lock()
                    .map_err(|e| e.to_string())?
                    .values()
                    .any(|worker| worker.v3_session_id.as_deref() == Some(&identity))
                {
                    return Err("此 V3 会话已在另一连接上打开".into());
                }
                let base = crate::shadow_v3::app_base(&app)?;
                let existing = crate::shadow_v3::get_session(&base, &identity);
                // Validate the legacy cwd before creating a persistent branch for it.
                if requested_session.is_some()
                    && existing.is_none()
                    && initial_session.is_none()
                {
                    return Err("Pi 会话不属于此项目目录".into());
                }
                if let Some(record) = &existing {
                    if !record.roots.iter().any(|root| crate::bridge::same_native_path(Path::new(&root.root_path), &path)) {
                        return Err("Pi 会话不属于此项目目录".into());
                    }
                    session_roots = record.roots.iter().map(|root| PathBuf::from(&root.root_path)).collect();
                }
                let session = crate::shadow_v3::session_for_app(&app, &identity, &session_roots)?;
                let primary = session
                    .roots
                    .iter()
                    .find(|root| crate::bridge::same_native_path(Path::new(&root.root_path), &path))
                    .ok_or("V3 会话的主目录不匹配")?;
                let worktree = Path::new(&primary.worktree_path);
                if requested_session.is_some() {
                    move_session_cwd(&file, &identity, &path, worktree)?;
                } else {
                    create_session_header(&file, &identity, worktree)?;
                }
                initial_session = Some(file);
                v3_id = Some(identity);
                Some(session)
            } else {
                None
            };
            let primary_worktree = v3_session.as_ref().and_then(|session| {
                session
                    .roots
                    .iter()
                    .find(|root| crate::bridge::same_native_path(Path::new(&root.root_path), &path))
                    .or_else(|| session.roots.first())
                    .map(|root| PathBuf::from(&root.worktree_path))
            });
            let worker_cwd = primary_worktree.clone().unwrap_or_else(|| path.clone());
            let shadow_ipc = crate::shadow_ipc::ensure_server(&app);
            if v3_session.is_some() && shadow_ipc.is_none() {
                return Err("V3 Shadow IPC 不可用，已阻止启动以保护原目录".into());
            }

            // Tier-2 universal warm Pi pool: reuses an already-booted Node/V8/extension
            // process via `switch_session` (~150ms vs ~700ms cold spawn) for historical
            // sessions, project switches, and rapid new-session opens.
            if !launch_args_specify_session(&runtime.launch_args)
                && shadow_ipc.is_some()
                && (initial_session.is_some() || is_new_session)
            {
                let universal_key = UniversalKey {
                    generation: current_generation(),
                    config: agent_config_fingerprint(&runtime.agent_dir),
                    pi: runtime.pi.clone(),
                    launch_args: runtime.launch_args.clone(),
                };
                if let Some(uworker) = take_or_join_universal(&universal_key) {
                    let precheck = {
                        let _checkout = crate::session_worktree_remove::CHECKOUT_GATE
                            .read()
                            .map_err(|e| e.to_string())?;
                        crate::session_worktrees::verify_worker_cwd(Path::new(&cwd), &worker_cwd)?;
                        let review_worktrees = REVIEW_WORKTREES.lock().map_err(|error| error.to_string())?;
                        if review_worktrees
                            .iter()
                            .any(|p| crate::bridge::same_native_path(p, &path))
                        {
                            Err("原会话正在复核 GitLab MR，请稍后打开".to_string())
                        } else {
                            Ok(())
                        }
                    };
                    if let Err(err) = precheck {
                        uworker.discard();
                        return Err(err);
                    }
                    let mut created_temp_header: Option<PathBuf> = None;
                    let bind_file = if let Some(existing) = initial_session.clone() {
                        Ok(existing)
                    } else {
                        let identity = uuid::Uuid::new_v4().to_string();
                        let file = crate::sessions::encoded_sessions_dir(&path)
                            .join(format!("orbit-{identity}.jsonl"));
                        create_session_header(&file, &identity, &worker_cwd).map(|()| {
                            created_temp_header = Some(file.clone());
                            file
                        })
                    };
                    match bind_file {
                        Ok(file) => {
                            match bind_and_attach_universal_worker(
                                uworker,
                                &app,
                                &id,
                                &path,
                                &worker_cwd,
                                &file,
                                v3_id.clone(),
                                on_event.clone(),
                                &workers,
                            ) {
                                Ok(payload) => {
                                    schedule_universal_replenish(app.clone());
                                    if is_new_session {
                                        schedule_standby_replenish(app.clone(), cwd.clone(), roots.clone());
                                    }
                                    return Ok(payload);
                                }
                                Err(err) if err == "原会话正在复核 GitLab MR，请稍后打开" => {
                                    if let Some(temp) = created_temp_header {
                                        crate::shadow_v3::remove_empty_standby_session_file(&temp);
                                    }
                                    return Err(err);
                                }
                                Err(_) => {
                                    if let Some(temp) = created_temp_header {
                                        crate::shadow_v3::remove_empty_standby_session_file(&temp);
                                    }
                                }
                            }
                        }
                        Err(_) => {
                            uworker.discard();
                        }
                    }
                }
            }

            let mut command = pi_rpc_command(&runtime, &worker_cwd, initial_session.as_deref());
            if let Some(ipc) = shadow_ipc {
                command
                    .env("ORBIT_SHADOW_IPC_PORT", ipc.port.to_string())
                    .env("ORBIT_SHADOW_IPC_TOKEN", &ipc.token)
                    .env("ORBIT_SHADOW_CONNECTION_ID", &id);
                if let Some(session) = &v3_session {
                    command.env("ORBIT_SHADOW_V3_SESSION_ID", &session.session_id);
                    let map: serde_json::Map<String, serde_json::Value> = session
                        .roots
                        .iter()
                        .map(|root| {
                            (
                                root.root_path.clone(),
                                serde_json::Value::String(root.worktree_path.clone()),
                            )
                        })
                        .collect();
                    command.env(
                        "ORBIT_SHADOW_V3_ROOT_MAP",
                        serde_json::Value::Object(map).to_string(),
                    );
                }
            }
            let checkout = crate::session_worktree_remove::CHECKOUT_GATE
                .read()
                .map_err(|e| e.to_string())?;
            crate::session_worktrees::verify_worker_cwd(Path::new(&cwd), &worker_cwd)?;
            let review_worktrees = REVIEW_WORKTREES.lock().map_err(|error| error.to_string())?;
            if review_worktrees
                .iter()
                .any(|p| crate::bridge::same_native_path(p, &path))
            {
                return Err("原会话正在复核 GitLab MR，请稍后打开".into());
            }
            command
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            #[cfg(windows)]
            let spawn_result = crate::windows::spawn_managed(&mut command);
            #[cfg(not(windows))]
            let spawn_result = command.spawn();
            let mut child = spawn_result.map_err(|e| e.to_string())?;
            let pid = child.id();
            let stdin = child.stdin.take().ok_or("Pi stdin unavailable")?;
            let stdout = child.stdout.take().ok_or("Pi stdout unavailable")?;
            let stderr = child.stderr.take().ok_or("Pi stderr unavailable")?;
            let child = Arc::new(Mutex::new(child));
            workers.lock().map_err(|e| e.to_string())?.insert(
                id.clone(),
                Worker {
                    child: child.clone(),
                    stdin: Arc::new(Mutex::new(stdin)),
                    cwd: path.clone(),
                    v3_session_id: v3_id.clone(),
                    shadow_connection_id: None,
                },
            );
            drop(review_worktrees);
            drop(checkout);

            let sink = Arc::new(Mutex::new(ReaderSink::Attached {
                target: AttachedTarget {
                    channel: on_event.clone(),
                    app: app.clone(),
                    project: id.clone(),
                    media_dir: crate::media::session_media_dir(&app),
                },
            }));
            thread::spawn(move || pi_reader_loop_managed(stdout, sink, None));

            let diagnostic_lines = Arc::new(Mutex::new(Vec::<String>::new()));
            let stderr_lines = diagnostic_lines.clone();
            let stderr_thread = thread::spawn(move || {
                for record in BufReader::new(stderr).split(b'\n') {
                    let Ok(record) = record else { break };
                    let line = String::from_utf8_lossy(&record).trim().to_string();
                    if line.is_empty() {
                        continue;
                    }
                    if let Ok(mut lines) = stderr_lines.lock() {
                        lines.push(line);
                        let overflow = lines.len().saturating_sub(32);
                        if overflow > 0 {
                            lines.drain(..overflow);
                        }
                    }
                }
            });
            let exit_binding = Arc::new(Mutex::new(ExitBinding::Attached {
                workers,
                watched_id: id.clone(),
                shadow_connection_id: None,
                on_event,
                exit_app: app.clone(),
            }));
            spawn_managed_exit_watcher(
                stderr_thread,
                child,
                exit_binding,
                diagnostic_lines,
                runtime.home.clone(),
                None,
            );
            if !launch_args_specify_session(&runtime.launch_args) {
                if is_new_session {
                    schedule_standby_replenish(app.clone(), cwd, roots);
                }
                schedule_universal_replenish(app.clone());
            }
            Ok(json!({
                "pid": pid,
                "cwd": path,
                "pi": pi,
                "node": node,
                "piSource": runtime.pi_source,
                "piVersion": runtime.pi_version,
                "connectionId": id,
                "v3SessionId": v3_id,
                "defaultModel": startup_default_model(&runtime, &path),
            }))
        })
        .await
        .map_err(|e| e.to_string())?
    }
}

#[tauri::command(async)]
pub fn pi_send(project: String, command: Value, state: State<'_, Bridge>) -> Result<(), String> {
    state.send(&project, command)
}

#[tauri::command(async)]
pub fn pi_disconnect(app: AppHandle, project: String, state: State<'_, Bridge>) {
    // Closing a chat that never got a message also drops its JSONL and Shadow
    // V3 branch. Shadow V3 is desktop-only (`mod shadow_v3` is `#[cfg(desktop)]`),
    // so the whole lookup is too: an ungated `crate::shadow_v3::` here failed the
    // Android type check and with it the release's APK job.
    #[cfg(desktop)]
    let closing = state
        .0
        .lock()
        .ok()
        .and_then(|workers| {
            workers.get(&project).map(|worker| (worker.v3_session_id.clone(), worker.cwd.clone()))
        });
    state.stop_project(&project);
    #[cfg(desktop)]
    if let Some((Some(session_id), root)) = closing {
        if let Ok(base) = crate::shadow_v3::app_base(&app) {
            // Never make closing/switching a chat wait for worktree deletion.
            let _ = thread::Builder::new()
                .name("orbit-empty-session-cleanup".into())
                .spawn(move || crate::shadow_v3::cleanup_empty_v3_session(&base, &session_id, &root));
        }
    }
    crate::remote::publish_connection_closed(&app, &project);
}

/// Every live Pi process: connection id, pid and resident memory (KB). For the perf HUD.
///
/// Each session is its own `pi --mode rpc` process (100–200 MB each), and the shell caps
/// how many may live at once; the HUD shows N/cap and the total so a session put to sleep
/// by that budget is explainable. Memory is one `ps` call for all pids (the HUD polls at
/// 1 Hz while open); elsewhere only the pid is reported. A development instrument, not a
/// product surface: it is not mirrored to the phone (see `remote_ops.rs`).
#[tauri::command(async)]
pub fn pi_process_stats(state: State<'_, Bridge>) -> Result<Value, String> {
    let workers = state.0.lock().map_err(|e| e.to_string())?;
    let pids: Vec<(String, u32)> = workers
        .iter()
        .filter_map(|(id, worker)| {
            worker
                .child
                .lock()
                .ok()
                .map(|child| child.id())
                .map(|pid| (id.clone(), pid))
        })
        .collect();
    drop(workers);
    let rss = resident_kb(&pids.iter().map(|(_, pid)| *pid).collect::<Vec<_>>());
    Ok(json!(pids
        .into_iter()
        .map(|(id, pid)| json!({ "id": id, "pid": pid, "rssKb": rss.get(&pid).copied() }))
        .collect::<Vec<_>>()))
}

/// Resident set size per pid in KB, read with a single `ps -o pid=,rss= -p a,b,c`.
#[cfg(all(unix, desktop))]
fn resident_kb(pids: &[u32]) -> HashMap<u32, u64> {
    let mut out = HashMap::new();
    if pids.is_empty() {
        return out;
    }
    let list = pids.iter().map(u32::to_string).collect::<Vec<_>>().join(",");
    let Ok(output) = Command::new("ps").args(["-o", "pid=,rss=", "-p", &list]).output() else {
        return out;
    };
    for line in String::from_utf8_lossy(&output.stdout).lines() {
        let mut fields = line.split_whitespace();
        if let (Some(pid), Some(rss)) = (fields.next(), fields.next()) {
            if let (Ok(pid), Ok(rss)) = (pid.parse::<u32>(), rss.parse::<u64>()) {
                out.insert(pid, rss);
            }
        }
    }
    out
}

#[cfg(not(all(unix, desktop)))]
fn resident_kb(_pids: &[u32]) -> std::collections::HashMap<u32, u64> {
    std::collections::HashMap::new()
}

#[tauri::command]
pub async fn open_pi_terminal(
    app: AppHandle,
    cwd: String,
    session: Option<String>,
    pi_args: Option<Vec<String>>,
) -> Result<(), String> {
    #[cfg(mobile)]
    {
        let _ = (app, cwd, session, pi_args);
        return Err("移动端不能启动电脑终端".into());
    }
    #[cfg(desktop)]
    {
        let path = project(&cwd)?;
        let runtime = RuntimePaths::resolve(&app, &path)?;
        let _ = ensure_mcp_auto_codemode_default(&runtime.agent_dir);
        let pi = runtime.pi.clone();
        let node = runtime.node.clone();
        let mut arguments = vec![
            runtime.resources_dir.join("pi-runtime/terminal.js").to_string_lossy().into_owned(),
            crate::pi_runtime_settings::settings_dir()?.to_string_lossy().into_owned(),
            path.to_string_lossy().into_owned(),
            if runtime.pi_executable { pi.clone() } else { node.clone() }.to_string_lossy().into_owned(),
        ];
        if !runtime.pi_executable { arguments.push(pi.to_string_lossy().into_owned()); }
        let extra_args = pi_args.unwrap_or_default();
        if !extra_args.iter().any(|arg| arg == "--agent-dir")
            && !runtime.launch_args.iter().any(|arg| arg == "--agent-dir")
        {
            arguments.extend([
                "--agent-dir".to_string(),
                runtime.agent_dir.to_string_lossy().into_owned(),
            ]);
        }
        arguments.extend(runtime.launch_args.clone());
        if let Some(session) = session {
            arguments.extend(["--session".to_string(), session]);
        }
        arguments.extend(extra_args);

        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
            fn powershell_quote(value: &str) -> String {
                format!("'{}'", value.replace('\'', "''"))
            }
            let suffix = arguments
                .iter()
                .map(|argument| powershell_quote(argument))
                .collect::<Vec<_>>()
                .join(" ");
            let script = format!(
                "Set-Location -LiteralPath {}; & {} {}",
                powershell_quote(&path.to_string_lossy()),
                powershell_quote(&node.to_string_lossy()),
                suffix
            );
            let utf16le: Vec<u8> = script
                .encode_utf16()
                .flat_map(|unit| unit.to_le_bytes())
                .collect();
            let encoded =
                base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &utf16le);
            Command::new("powershell.exe")
                .args(["-NoLogo", "-NoExit", "-EncodedCommand", &encoded])
                .current_dir(&path)
                .creation_flags(CREATE_NEW_CONSOLE)
                .spawn()
                .map_err(|e| e.to_string())?;
            return Ok(());
        }

        #[cfg(any(target_os = "macos", target_os = "linux"))]
        {
            fn shell_quote(value: &str) -> String {
                format!("'{}'", value.replace('\'', "'\\''"))
            }
            let suffix = arguments
                .iter()
                .map(|argument| shell_quote(argument))
                .collect::<Vec<_>>()
                .join(" ");
            let command = format!(
                "cd -- {} && {} {}",
                shell_quote(&path.to_string_lossy()),
                shell_quote(&node.to_string_lossy()),
                suffix
            );

            #[cfg(target_os = "macos")]
            {
                let literal = command.replace('\\', "\\\\").replace('"', "\\\"");
                let status = Command::new("/usr/bin/osascript").args(["-e",&format!("tell application \"Terminal\"\nactivate\ndo script \"{literal}\"\nend tell")]).status().map_err(|e|e.to_string())?;
                if status.success() {
                    Ok(())
                } else {
                    Err("无法打开系统终端".into())
                }
            }

            #[cfg(target_os = "linux")]
            {
                let shell = std::env::var_os("SHELL")
                    .map(PathBuf::from)
                    .filter(|path| path.is_file())
                    .unwrap_or_else(|| PathBuf::from("/bin/sh"));
                for terminal in [
                    "konsole",
                    "x-terminal-emulator",
                    "gnome-terminal",
                    "kgx",
                    "kitty",
                    "foot",
                ] {
                    let Ok(path) = executable(terminal) else {
                        continue;
                    };
                    let mut process = Command::new(path);
                    match terminal {
                        "gnome-terminal" | "kgx" => {
                            process.arg("--").arg(&shell).args(["-lc", &command]);
                        }
                        "kitty" | "foot" => {
                            process.arg(&shell).args(["-lc", &command]);
                        }
                        _ => {
                            process.arg("-e").arg(&shell).args(["-lc", &command]);
                        }
                    }
                    if process.spawn().is_ok() {
                        return Ok(());
                    }
                }
                return Err("找不到可用终端；请安装 Konsole 或其他常用终端".into());
            }
        }
    }
}

#[cfg(all(test, desktop))]
mod tests {
    use super::*;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn scratch_dir(name: &str) -> std::path::PathBuf {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("orbit-pi-session-{name}-{nonce}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn usable_initial_session_accepts_valid_matching_jsonl() {
        let dir = scratch_dir("valid");
        let work = dir.join("repo");
        fs::create_dir_all(&work).unwrap();
        let session = dir.join("chat.jsonl");
        let header = serde_json::json!({
            "type": "session",
            "version": 3,
            "id": "abc-123",
            "cwd": work.to_string_lossy(),
        });
        fs::write(&session, format!("{header}\n")).unwrap();

        let chosen = usable_initial_session(session.to_str(), &work, &[]);
        assert_eq!(chosen.as_deref(), Some(session.as_path()));

        // Conflicting launch flags must prevent adding `--session`.
        for flag in ["--session", "--session=/tmp/x", "--fork", "-c", "--no-session"] {
            assert_eq!(
                usable_initial_session(session.to_str(), &work, &[flag.to_string()]),
                None
            );
        }

        // Different project cwd falls back to RPC `switch_session`.
        let other = dir.join("other");
        fs::create_dir_all(&other).unwrap();
        assert_eq!(usable_initial_session(session.to_str(), &other, &[]), None);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn usable_initial_session_rejects_corrupt_or_non_jsonl_files() {
        let dir = scratch_dir("invalid");
        let txt = dir.join("chat.txt");
        fs::write(&txt, "{\"type\":\"session\",\"id\":\"1\"}\n").unwrap();
        assert_eq!(usable_initial_session(txt.to_str(), &dir, &[]), None);

        let missing = dir.join("missing.jsonl");
        assert_eq!(usable_initial_session(missing.to_str(), &dir, &[]), None);

        let corrupt = dir.join("corrupt.jsonl");
        fs::write(&corrupt, "not json\n").unwrap();
        assert_eq!(usable_initial_session(corrupt.to_str(), &dir, &[]), None);

        let wrong_type = dir.join("wrong.jsonl");
        fs::write(&wrong_type, "{\"type\":\"message\",\"id\":\"1\"}\n").unwrap();
        assert_eq!(usable_initial_session(wrong_type.to_str(), &dir, &[]), None);

        let no_id = dir.join("noid.jsonl");
        fs::write(&no_id, "{\"type\":\"session\"}\n").unwrap();
        assert_eq!(usable_initial_session(no_id.to_str(), &dir, &[]), None);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn warm_probe_intercepts_internal_responses_and_wakes_waiter() {
        let probe = WarmProbe::new(true);
        let ready_waiter = probe.clone();
        let ready_handle = std::thread::spawn(move || ready_waiter.wait_ready(Duration::from_secs(2)));
        assert!(handle_warm_probe_record(
            br#"{"id":"__orbit_warm_state__","type":"response","success":true,"data":{}}"#,
            &probe
        ));
        assert!(ready_handle.join().unwrap());
        assert!(!handle_warm_probe_record(
            br#"{"id":"user-req-1","type":"response","success":true,"data":{}}"#,
            &probe
        ));
        let waiter = probe.clone();
        let handle = std::thread::spawn(move || waiter.wait_models(Duration::from_secs(2)));
        assert!(handle_warm_probe_record(
            br#"{"id":"__orbit_warm_models__","type":"response","success":true,"data":{"models":[{"provider":"deepseek","id":"deepseek-chat","name":"DeepSeek"}]}}"#,
            &probe
        ));
        let models = handle.join().unwrap().expect("models recorded");
        assert_eq!(models.len(), 1);
        assert_eq!(models[0]["id"], "deepseek-chat");
        let cached = probe.cached_models().expect("cached models available");
        assert_eq!(cached.len(), 1);
        assert_eq!(cached[0]["id"], "deepseek-chat");

        let bind_waiter = probe.clone();
        let bind_handle = std::thread::spawn(move || bind_waiter.wait_bind(Duration::from_secs(2)));
        assert!(handle_warm_probe_record(
            br#"{"id":"__orbit_bind_session__","type":"response","success":true,"data":{"cancelled":false}}"#,
            &probe
        ));
        assert!(bind_handle.join().unwrap().is_ok());

        let fail_probe = WarmProbe::new(false);
        assert!(handle_warm_probe_record(
            br#"{"id":"__orbit_bind_session__","type":"response","success":false,"error":"session missing"}"#,
            &fail_probe
        ));
        assert!(fail_probe.wait_bind(Duration::from_secs(1)).unwrap_err().contains("session missing"));
    }

    #[test]
    fn resolve_boot_prewarm_cwd_prefers_saved_project_and_falls_back_to_home() {
        let dir = scratch_dir("boot-prewarm-cwd");
        let data = dir.join("app-data");
        let home = dir.join("home");
        let repo = dir.join("repo");
        fs::create_dir_all(&data).unwrap();
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&repo).unwrap();

        // Missing state file falls back to home.
        assert_eq!(resolve_boot_prewarm_cwd(&data, Some(&home)), Some(home.clone()));

        // Project mode uses saved cwd when it exists.
        fs::write(
            data.join("orbit-state.json"),
            serde_json::json!({ "pi-gui.cwd": repo, "pi-gui.workspaceMode": "project" }).to_string(),
        )
        .unwrap();
        assert_eq!(resolve_boot_prewarm_cwd(&data, Some(&home)), Some(repo.clone()));

        // Home mode ignores saved project cwd and uses home.
        fs::write(
            data.join("orbit-state.json"),
            serde_json::json!({ "pi-gui.cwd": repo, "pi-gui.workspaceMode": "home" }).to_string(),
        )
        .unwrap();
        assert_eq!(resolve_boot_prewarm_cwd(&data, Some(&home)), Some(home.clone()));

        // Deleted project directory falls back to home.
        fs::write(
            data.join("orbit-state.json"),
            serde_json::json!({ "pi-gui.cwd": dir.join("missing"), "pi-gui.workspaceMode": "project" }).to_string(),
        )
        .unwrap();
        assert_eq!(resolve_boot_prewarm_cwd(&data, Some(&home)), Some(home.clone()));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn standby_child_running_check_never_relocks_exit_binding() {
        let mut command = {
            #[cfg(windows)]
            {
                let mut c = Command::new("cmd.exe");
                c.args(["/C", "findstr", ".*"]);
                crate::hide_window_console(&mut c);
                c
            }
            #[cfg(not(windows))]
            {
                Command::new("cat")
            }
        };
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let stdin = child.stdin.take().unwrap();
        let child = Arc::new(Mutex::new(child));
        let exit_binding = Arc::new(Mutex::new(ExitBinding::Standby { exited: false }));
        let dir = scratch_dir("standby-lock");
        let runtime = RuntimePaths {
            home: dir.clone(),
            agent_dir: dir.clone(),
            sessions_dir: dir.clone(),
            resources_dir: dir.clone(),
            node: dir.join("node"),
            host_node: dir.join("node"),
            node_version: "0.0.0".into(),
            pi: dir.join("pi"),
            pi_source: "test",
            pi_executable: false,
            launch_args: Vec::new(),
            settings: crate::pi_runtime_settings::PiRuntimeSettings::default(),
            pi_version: "0.0.0".into(),
            probe: crate::bridge::ProbeOutcome {
                ok: true,
                version: Some("0.0.0".into()),
                invocation: "test".into(),
                elapsed_ms: 0,
                exit_code: Some(0),
                timed_out: false,
                stdout_tail: String::new(),
                stderr_tail: String::new(),
                reason: None,
            },
            node_modules: dir.join("node_modules"),
            extension: dir.join("ext.mjs"),
            subagent_entry: None,
        };
        let worker = StandbyWorker {
            key: StandbyKey {
                cwd: dir.clone(),
                roots: vec![dir.clone()],
                use_v3: false,
                generation: 1,
                config: [(0, 0); 3],
            },
            standby_id: "orbit-standby-test".into(),
            pid: 0,
            runtime,
            v3_session_id: None,
            v3_base: None,
            session_file: None,
            child,
            stdin: Arc::new(Mutex::new(stdin)),
            sink: Arc::new(Mutex::new(ReaderSink::Standby { buffered: Vec::new() })),
            exit_binding: exit_binding.clone(),
            warm: WarmProbe::new(false),
        };
        assert!(worker.is_alive());
        {
            let guard = exit_binding.lock().unwrap();
            assert!(matches!(*guard, ExitBinding::Standby { exited: false }));
            // Must succeed without deadlocking while exit_binding is locked.
            assert!(worker.child_running());
        }
        worker.discard(false);
        let _ = fs::remove_dir_all(&dir);
    }
}
