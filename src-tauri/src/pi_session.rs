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
    io::{BufRead, BufReader},
    path::PathBuf,
    process::{Child, ChildStdout, Command, Stdio},
    sync::{Arc, Mutex},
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

/// 离线 A/B 回归评测使用的轻量单轮文本推理（无工具/无扩展/无会话落盘），遵循钉钉配置的模型与思考强度。
pub(crate) fn eval_text_turn(
    app: &AppHandle,
    cwd: &str,
    system_prompt: &str,
    evidence: &str,
    selection: (&str, &str, &str),
) -> Result<String, String> {
    lightweight_text_turn(app, cwd, system_prompt, evidence, selection, Duration::from_secs(90))
}

/// 钉钉实时消息路由使用的轻量无工具单轮推理（短超时、无会话落盘），遵循独立的路由模型配置。
pub(crate) fn route_text_turn(
    app: &AppHandle,
    cwd: &str,
    system_prompt: &str,
    evidence: &str,
    selection: (&str, &str, &str),
) -> Result<String, String> {
    lightweight_text_turn(app, cwd, system_prompt, evidence, selection, Duration::from_secs(35))
}

fn lightweight_text_turn(
    app: &AppHandle,
    cwd: &str,
    system_prompt: &str,
    evidence: &str,
    selection: (&str, &str, &str),
    timeout: Duration,
) -> Result<String, String> {
    #[cfg(mobile)]
    {
        let _ = (app, cwd, system_prompt, evidence, selection, timeout);
        Err("桌面端才支持轻量文本推理".into())
    }
    #[cfg(desktop)]
    {
        let path = project(cwd)?;
        let runtime = RuntimePaths::resolve(app, &path)?;
        let model = if !selection.0.is_empty() && !selection.1.is_empty() {
            Some((selection.0, selection.1))
        } else {
            None
        };
        let thinking_level = (!selection.2.trim().is_empty()).then_some(selection.2.trim());
        run_channel_text(
            &runtime,
            &path,
            system_prompt,
            evidence,
            None,
            timeout,
            ChannelModelOptions { model, thinking_level },
        )
    }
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

/// Return currently active review worktrees so `session_worktree_remove`
/// refuses to remove a checkout while a background MR review holds its lease.
#[cfg(desktop)]
pub(crate) fn active_review_worktrees() -> Vec<PathBuf> {
    REVIEW_WORKTREES
        .lock()
        .map(|list| list.clone())
        .unwrap_or_default()
}

#[cfg(desktop)]
fn path_overlaps(a: &Path, b: &Path) -> bool {
    crate::bridge::same_native_path(a, b)
        || dunce::simplified(a).starts_with(dunce::simplified(b))
        || dunce::simplified(b).starts_with(dunce::simplified(a))
}

/// Continue the original session when Orbit owns its write slot. If a live GUI
/// worker owns that worktree, replay a stable copy and keep the result in the inbox.
#[cfg(desktop)]
pub(crate) fn review_from_session(app: &AppHandle, cwd: &str, original: &Path, system_prompt: &str, evidence: &str) -> Result<String, String> {
    use std::io::{Read, Write};
    use tauri::Manager;

    let worktree = project(cwd)?;
    // Acquire only the per-project checkout read lock for validation & lease acquisition,
    // and release it BEFORE the long (up to 240s) LLM turn so unrelated actions never stall!
    let lease = {
        let gate = crate::session_worktree_remove::checkout_lock(&worktree);
        let _checkout = gate.read().map_err(|error| error.to_string())?;
        crate::session_worktrees::verify_worker_cwd(Path::new(cwd), &worktree)?;
        let mut worktrees = REVIEW_WORKTREES.lock().map_err(|error| error.to_string())?;
        let bridge = app.state::<Bridge>();
        let workers = bridge.0.lock().map_err(|error| error.to_string())?;
        let in_use = worktrees
            .iter()
            .any(|path| path_overlaps(path, &worktree))
            || workers
                .values()
                .any(|worker| path_overlaps(&worker.cwd, &worktree));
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
        run_channel_text(&runtime, &path, system_prompt, evidence, session, timeout, ChannelModelOptions::default())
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
    selection: (&str, &str, &str),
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
            (selection.0, selection.1)
        };
        let thinking_level = (!selection.2.trim().is_empty()).then_some(selection.2.trim());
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
        run_channel_text(&runtime, &path, system_prompt, evidence, Some(session), timeout, ChannelModelOptions { model, thinking_level }).map(Some)
    }
}

#[cfg(desktop)]
#[derive(Default)]
struct ChannelModelOptions<'a> {
    model: Option<(&'a str, &'a str)>,
    thinking_level: Option<&'a str>,
}

#[cfg(desktop)]
fn run_channel_text(
    runtime: &RuntimePaths,
    path: &Path,
    system_prompt: &str,
    evidence: &str,
    session: Option<&Path>,
    timeout: Duration,
    options: ChannelModelOptions<'_>,
) -> Result<String, String> {
    let mut command = runtime.command();
    command.current_dir(path).args([
        "--print", "--no-extensions", "--no-skills", "--no-tools",
        "--no-context-files", "--system-prompt", system_prompt,
    ]);
    if let Some((provider, model_id)) = options.model {
        command.args(["--provider", provider, "--model", model_id]);
    }
    if let Some(level) = options.thinking_level.filter(|s| !s.is_empty()) {
        command.args(["--thinking", level]);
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
#[derive(Clone)]
struct AttachedTarget {
    channel: Channel<Value>,
    app: AppHandle,
    project: String,
    media_dir: Option<PathBuf>,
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

/// Pi's stdout pump: JSONL in, one Channel message per batch out.
#[cfg(desktop)]
fn pi_reader_loop(stdout: ChildStdout, target: AttachedTarget) {
    let mut reader = BufReader::new(stdout);
    let mut record = Vec::new();
    let mut batch = PiEventBatch::new(PI_EVENT_BATCH_MAX, PI_EVENT_BATCH_WINDOW);
    loop {
        record.clear();
        match reader.read_until(b'\n', &mut record) {
            Ok(0) => {
                if let Some(events) = batch.take() {
                    let _ = target
                        .channel
                        .send(json!({"kind":"rpc-batch","payloads":events}));
                }
                break;
            }
            Ok(_) => {
                let drain_more = !reader.buffer().is_empty();
                if !emit_pi_record(&record, &target, &mut batch, drain_more) {
                    break;
                }
            }
            Err(error) => {
                if let Some(events) = batch.take() {
                    let _ = target
                        .channel
                        .send(json!({"kind":"rpc-batch","payloads":events}));
                }
                let _ = target
                    .channel
                    .send(json!({"kind":"protocol_error","message":error.to_string()}));
                break;
            }
        }
    }
}

#[cfg(desktop)]
struct ExitWatcher {
    stderr_thread: thread::JoinHandle<()>,
    child: Arc<Mutex<Child>>,
    workers: Arc<Mutex<HashMap<String, Worker>>>,
    id: String,
    on_event: Channel<Value>,
    app: AppHandle,
    diagnostic_lines: Arc<Mutex<Vec<String>>>,
    diagnostic_home: PathBuf,
}

/// Poll the child for exit, then publish the redacted diagnostic once. The
/// stderr thread is joined first so its last lines are part of it.
#[cfg(desktop)]
fn spawn_exit_watcher(watcher: ExitWatcher) {
    let ExitWatcher {
        stderr_thread,
        child: watched_child,
        workers,
        id: watched_id,
        on_event,
        app: exit_app,
        diagnostic_lines,
        diagnostic_home,
    } = watcher;
    thread::spawn(move || loop {
        let status = watched_child
            .lock()
            .ok()
            .and_then(|mut c| c.try_wait().ok().flatten());
        if let Some(status) = status {
            let _ = stderr_thread.join();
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
                crate::remote::publish_connection_closed(&exit_app, &watched_id);
                let _ = on_event
                    .send(json!({"kind":"exit","code":status.code(),"message":diagnostic}));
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

#[tauri::command]
pub async fn pi_connect(
    app: AppHandle,
    cwd: String,
    on_event: Channel<Value>,
    state: State<'_, Bridge>,
    connection_id: Option<String>,
    session_path: Option<String>,
) -> Result<Value, String> {
    #[cfg(mobile)]
    {
        let _ = (app, cwd, on_event, state, connection_id, session_path);
        return Err("移动端通过 Orbit Host 连接 Pi，不能启动本地 Pi 进程".into());
    }
    #[cfg(desktop)]
    {
        let id = connection_id
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| cwd.clone());
        let workers = state.0.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let path = project(&cwd)?;
            let runtime = RuntimePaths::resolve(&app, &path)?;
            repair_custom_model_costs(&runtime.agent_dir)?;
            ensure_mcp_auto_codemode_default(&runtime.agent_dir)?;
            let pi = runtime.pi.clone();
            let node = runtime.node.clone();
            if let Some(raw_session) = session_path
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                if let Err(error) =
                    crate::sessions::repair_missing_session_cwd(Path::new(raw_session), &path)
                {
                    log::warn!("启动会话前修复工作目录失败：{error}");
                }
            }
            let initial_session =
                usable_initial_session(session_path.as_deref(), &path, &runtime.launch_args);
            let mut command = pi_rpc_command(&runtime, &path, initial_session.as_deref());
            let gate = crate::session_worktree_remove::checkout_lock(&path);
            let checkout = gate.read().map_err(|e| e.to_string())?;
            crate::session_worktrees::verify_worker_cwd(Path::new(&cwd), &path)?;
            let review_worktrees = REVIEW_WORKTREES.lock().map_err(|error| error.to_string())?;
            if review_worktrees
                .iter()
                .any(|p| path_overlaps(p, &path))
            {
                return Err("原会话正在复核 GitLab MR，请稍后打开".into());
            }
            // Only tear down a previous worker for `id` AFTER validating cwd and review locks
            // so a rejected reconnect never destroys an existing healthy session.
            crate::bridge::stop_worker_by_id(&workers, &id);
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
                },
            );
            drop(review_worktrees);
            drop(checkout);

            let target = AttachedTarget {
                channel: on_event.clone(),
                app: app.clone(),
                project: id.clone(),
                media_dir: crate::media::session_media_dir(&app),
            };
            thread::spawn(move || pi_reader_loop(stdout, target));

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
            spawn_exit_watcher(ExitWatcher {
                stderr_thread,
                child,
                workers,
                id: id.clone(),
                on_event,
                app: app.clone(),
                diagnostic_lines,
                diagnostic_home: runtime.home.clone(),
            });
            Ok(json!({
                "pid": pid,
                "cwd": path,
                "pi": pi,
                "node": node,
                "piSource": runtime.pi_source,
                "piVersion": runtime.pi_version,
                "connectionId": id,
                "defaultModel": startup_default_model(&runtime, &path),
            }))
        })
        .await
        .map_err(|e| e.to_string())?
    }
}

#[tauri::command(async)]
pub fn pi_send(project: String, command: Value, state: State<'_, Bridge>) -> Result<(), String> {
    if command.get("type").and_then(Value::as_str) == Some("switch_session") {
        if let Some(session_path) = command
            .get("sessionPath")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            if let Some((_, worker_cwd)) = state.resolve(&project) {
                if let Err(error) = crate::sessions::repair_missing_session_cwd(
                    Path::new(session_path),
                    Path::new(&worker_cwd),
                ) {
                    log::warn!("切换会话前修复工作目录失败：{error}");
                }
            }
        }
    }
    state.send(&project, command)
}

#[tauri::command(async)]
pub fn pi_disconnect(app: AppHandle, project: String, state: State<'_, Bridge>) {
    state.stop_project(&project);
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
}
