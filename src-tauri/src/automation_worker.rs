//! Background automation worker.
//!
//! Runs as `Orbit --automation-worker` under launchd (or from a terminal),
//! completely without a WebView. Every tick it claims due automations from the
//! shared JSON store and executes each one in a fresh headless Pi RPC session,
//! writing the same session JSONL and run ledger the UI reads.

use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use crate::automations::{Automation, AutomationRun, DueAutomationRun, Store};

const DEFAULT_TICK: Duration = Duration::from_millis(30_000);
const DEFAULT_RUN_TIMEOUT: Duration = Duration::from_secs(6 * 60 * 60);
const STATE_REQUEST_ID: &str = "orbit-automation-state";
const PROMPT_REQUEST_ID: &str = "orbit-automation-prompt";

/* ------------------------------------------------------------------- args */

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct WorkerArgs {
    pub(crate) worker: bool,
    pub(crate) once: bool,
    pub(crate) data_dir: Option<PathBuf>,
    pub(crate) resources_dir: Option<PathBuf>,
    pub(crate) tick_ms: Option<u64>,
}

pub(crate) fn parse_worker_args(
    args: impl IntoIterator<Item = String>,
) -> Result<WorkerArgs, String> {
    let mut parsed = WorkerArgs::default();
    let mut iter = args.into_iter();
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--automation-worker" => parsed.worker = true,
            "--once" => parsed.once = true,
            "--data-dir" => {
                let value = iter.next().ok_or("--data-dir 缺少路径")?;
                parsed.data_dir = Some(PathBuf::from(value));
            }
            "--resources-dir" => {
                let value = iter.next().ok_or("--resources-dir 缺少路径")?;
                parsed.resources_dir = Some(PathBuf::from(value));
            }
            "--tick-ms" => {
                let value = iter.next().ok_or("--tick-ms 缺少毫秒数")?;
                let ms = value.parse::<u64>().map_err(|_| "--tick-ms 不是有效数字")?;
                if ms == 0 {
                    return Err("--tick-ms 必须大于 0".into());
                }
                parsed.tick_ms = Some(ms);
            }
            other => return Err(format!("未知参数：{other}")),
        }
    }
    Ok(parsed)
}

pub fn is_worker_invocation() -> bool {
    std::env::args()
        .skip(1)
        .any(|arg| arg == "--automation-worker")
}

fn default_app_data_dir() -> Result<PathBuf, String> {
    if let Some(value) = std::env::var_os("ORBIT_APP_DATA_DIR") {
        if !value.is_empty() {
            return Ok(PathBuf::from(value));
        }
    }
    #[cfg(target_os = "macos")]
    {
        return Ok(crate::bridge::home_dir()?.join("Library/Application Support/ai.pi.gui"));
    }
    #[cfg(target_os = "windows")]
    {
        if let Some(app_data) = std::env::var_os("APPDATA") {
            if !app_data.is_empty() {
                return Ok(PathBuf::from(app_data).join("ai.pi.gui"));
            }
        }
        return Ok(crate::bridge::home_dir()?.join("AppData/Roaming/ai.pi.gui"));
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        if let Some(data_dir) = std::env::var_os("XDG_DATA_HOME") {
            if !data_dir.is_empty() {
                return Ok(PathBuf::from(data_dir).join("ai.pi.gui"));
            }
        }
        Ok(crate::bridge::home_dir()?.join(".local/share/ai.pi.gui"))
    }
}

/// Packaged macOS apps keep resources at `Contents/Resources/resources`; a dev
/// checkout keeps them at `src-tauri/resources`. The LaunchAgent passes this
/// explicitly, but a manual run should still work.
pub(crate) fn default_resources_dir_for(exe: &Path) -> Option<PathBuf> {
    if let Some(contents) = exe.parent().and_then(|parent| parent.parent()) {
        if contents.file_name().is_some_and(|name| name == "Contents") {
            let candidate = contents.join("Resources/resources");
            if candidate.is_dir() {
                return Some(candidate);
            }
        }
    }
    let mut current = exe.parent();
    while let Some(directory) = current {
        let checkout = directory.join("src-tauri/resources");
        if checkout.is_dir() {
            return Some(checkout);
        }
        let bundled = directory.join("resources");
        if bundled.join("pi-runtime/cli.js").is_file() {
            return Some(bundled);
        }
        current = directory.parent();
    }
    None
}

fn default_resources_dir() -> Result<PathBuf, String> {
    if let Some(value) = std::env::var_os("ORBIT_RESOURCES_DIR") {
        if !value.is_empty() {
            return Ok(PathBuf::from(value));
        }
    }
    let exe =
        std::env::current_exe().map_err(|error| format!("无法定位 Orbit 可执行文件：{error}"))?;
    default_resources_dir_for(&exe)
        .ok_or("找不到 Orbit resources 目录，请用 --resources-dir 指定".into())
}

#[derive(Clone, Debug)]
pub(crate) struct WorkerConfig {
    pub(crate) data_dir: PathBuf,
    pub(crate) resources_dir: PathBuf,
    pub(crate) tick: Duration,
    pub(crate) once: bool,
}

impl WorkerConfig {
    pub(crate) fn from_args(args: WorkerArgs) -> Result<Self, String> {
        let data_dir = match args.data_dir {
            Some(path) => path,
            None => default_app_data_dir()?,
        };
        let resources_dir = match args.resources_dir {
            Some(path) => path,
            None => default_resources_dir()?,
        };
        let tick = match args.tick_ms {
            Some(ms) => Duration::from_millis(ms),
            None => match std::env::var("ORBIT_AUTOMATION_TICK_MS")
                .ok()
                .and_then(|value| value.parse::<u64>().ok())
            {
                Some(ms) if ms > 0 => Duration::from_millis(ms),
                _ => DEFAULT_TICK,
            },
        };
        Ok(Self {
            data_dir,
            resources_dir,
            tick,
            once: args.once,
        })
    }
}

/* --------------------------------------------------------------- protocol */

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct RunOutcome {
    pub(crate) status: &'static str,
    pub(crate) session_id: Option<String>,
    pub(crate) error: Option<String>,
}

impl RunOutcome {
    fn succeeded(session_id: Option<String>) -> Self {
        Self {
            status: "succeeded",
            session_id,
            error: None,
        }
    }
    fn failed(error: impl Into<String>, session_id: Option<String>) -> Self {
        Self {
            status: "failed",
            session_id,
            error: Some(error.into()),
        }
    }
    fn cancelled(session_id: Option<String>) -> Self {
        Self {
            status: "cancelled",
            session_id,
            error: None,
        }
    }
}

pub(crate) enum TransportEvent {
    Message(Value),
    Eof,
    Timeout,
}

/// The minimal line-oriented RPC transport. Production wraps a Pi child
/// process; tests drive the protocol with an in-memory script.
pub(crate) trait PiTransport {
    fn send(&mut self, value: &Value) -> Result<(), String>;
    fn recv(&mut self, timeout: Duration) -> Result<TransportEvent, String>;
    fn close(&mut self);
    fn stderr_tail(&mut self) -> String {
        String::new()
    }
}

#[derive(Default)]
struct ProtocolState {
    session_id: Option<String>,
    dialog: Option<String>,
    error: Option<String>,
    aborted: bool,
    settled: bool,
}

fn observe_event<T: PiTransport>(transport: &mut T, value: &Value, state: &mut ProtocolState) {
    let kind = value
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or_default();
    match kind {
        "extension_ui_request" => {
            let method = value
                .get("method")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if matches!(method, "select" | "confirm" | "input" | "editor") {
                if let Some(id) = value.get("id").and_then(Value::as_str) {
                    // Background runs have no one to answer a dialog. Cancel it
                    // immediately so the agent turn unwinds instead of hanging.
                    let _ = transport.send(&json!({
                        "type": "extension_ui_response",
                        "id": id,
                        "cancelled": true,
                    }));
                }
                let title = value
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .trim();
                state.dialog = Some(if title.is_empty() {
                    format!("自动化在后台运行时需要人工交互（{method}），已取消本轮")
                } else {
                    format!("自动化在后台运行时需要人工交互（{method}：{title}），已取消本轮")
                });
            }
        }
        "extension_error" => {
            let message = value
                .get("error")
                .or_else(|| value.get("errorMessage"))
                .and_then(Value::as_str)
                .unwrap_or("扩展执行失败");
            state.error = Some(format!("扩展执行失败：{message}"));
        }
        "message_end" => {
            if value.pointer("/message/role").and_then(Value::as_str) == Some("assistant") {
                if let Some(error) = value
                    .pointer("/message/errorMessage")
                    .and_then(Value::as_str)
                    .filter(|value| !value.trim().is_empty())
                {
                    state.error = Some(error.to_string());
                }
            }
        }
        "agent_settled" => {
            state.settled = true;
            state.aborted = value.get("aborted").and_then(Value::as_bool) == Some(true);
        }
        _ => {}
    }
}

fn failed_with_stderr<T: PiTransport>(transport: &mut T, message: impl Into<String>) -> RunOutcome {
    let mut text = message.into();
    let tail = transport.stderr_tail();
    let tail = tail.trim();
    if !tail.is_empty() {
        text.push_str("：");
        text.push_str(tail);
    }
    RunOutcome::failed(text, None)
}

fn wait_for_response<T: PiTransport>(
    transport: &mut T,
    request_id: &str,
    deadline: Instant,
    state: &mut ProtocolState,
) -> Result<Value, String> {
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err("等待 Pi 响应超时".into());
        }
        match transport.recv(remaining)? {
            TransportEvent::Message(value) => {
                if value.get("type").and_then(Value::as_str) == Some("response")
                    && value.get("id").and_then(Value::as_str) == Some(request_id)
                {
                    return Ok(value);
                }
                observe_event(transport, &value, state);
            }
            TransportEvent::Eof => {
                let tail = transport.stderr_tail();
                return Err(if tail.trim().is_empty() {
                    "Pi 进程提前退出".into()
                } else {
                    format!("Pi 进程提前退出：{}", tail.trim())
                });
            }
            TransportEvent::Timeout => return Err("等待 Pi 响应超时".into()),
        }
    }
}

fn finish(state: ProtocolState) -> RunOutcome {
    let session_id = state.session_id;
    if let Some(dialog) = state.dialog {
        return RunOutcome::failed(dialog, session_id);
    }
    if state.aborted {
        return RunOutcome::cancelled(session_id);
    }
    if let Some(error) = state.error {
        return RunOutcome::failed(error, session_id);
    }
    RunOutcome::succeeded(session_id)
}

/// Drive one prompt turn against a Pi RPC worker:
/// `get_state` (to record the session id) → `prompt` → wait for `agent_settled`.
pub(crate) fn run_pi_prompt<T: PiTransport>(
    transport: &mut T,
    prompt: &str,
    timeout: Duration,
) -> RunOutcome {
    let deadline = Instant::now() + timeout;
    let mut state = ProtocolState::default();
    if let Err(error) = transport.send(&json!({
        "id": STATE_REQUEST_ID,
        "type": "get_state",
    })) {
        return failed_with_stderr(transport, format!("无法向 Pi 发送状态请求：{error}"));
    }
    let state_response = match wait_for_response(transport, STATE_REQUEST_ID, deadline, &mut state)
    {
        Ok(response) => response,
        Err(error) => return failed_with_stderr(transport, error),
    };
    if state_response.get("success").and_then(Value::as_bool) != Some(true) {
        let message = state_response
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("get_state 失败");
        return RunOutcome::failed(format!("无法读取 Pi 会话状态：{message}"), None);
    }
    state.session_id = state_response
        .pointer("/data/sessionId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_string);

    if let Err(error) = transport.send(&json!({
        "id": PROMPT_REQUEST_ID,
        "type": "prompt",
        "message": prompt,
    })) {
        let outcome = failed_with_stderr(transport, format!("无法向 Pi 发送指令：{error}"));
        return RunOutcome {
            session_id: state.session_id.clone(),
            ..outcome
        };
    }
    let prompt_response =
        match wait_for_response(transport, PROMPT_REQUEST_ID, deadline, &mut state) {
            Ok(response) => response,
            Err(error) => {
                let outcome = failed_with_stderr(transport, error);
                return RunOutcome {
                    session_id: state.session_id.clone(),
                    ..outcome
                };
            }
        };
    if prompt_response.get("success").and_then(Value::as_bool) != Some(true) {
        let message = prompt_response
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("prompt 失败");
        return RunOutcome::failed(message, state.session_id.clone());
    }
    let disposition = prompt_response
        .pointer("/data/disposition")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if disposition == "handled" {
        // A registered extension command handled the prompt without starting
        // an agent turn.
        return finish(state);
    }
    if disposition != "started" {
        return RunOutcome::failed(
            format!("Pi 没有启动本轮运行（disposition: {disposition}）"),
            state.session_id.clone(),
        );
    }
    while !state.settled {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            let outcome = failed_with_stderr(transport, "自动化运行超时");
            return RunOutcome {
                session_id: state.session_id.clone(),
                ..outcome
            };
        }
        match transport.recv(remaining) {
            Ok(TransportEvent::Message(value)) => observe_event(transport, &value, &mut state),
            Ok(TransportEvent::Eof) => {
                let outcome = failed_with_stderr(transport, "Pi 进程在运行结束前退出");
                return RunOutcome {
                    session_id: state.session_id.clone(),
                    ..outcome
                };
            }
            Ok(TransportEvent::Timeout) => {
                let outcome = failed_with_stderr(transport, "自动化运行超时");
                return RunOutcome {
                    session_id: state.session_id.clone(),
                    ..outcome
                };
            }
            Err(error) => {
                let outcome = failed_with_stderr(transport, error);
                return RunOutcome {
                    session_id: state.session_id.clone(),
                    ..outcome
                };
            }
        }
    }
    finish(state)
}

/* -------------------------------------------------------------- transport */

/// A Pi child process speaking JSONL over stdin/stdout.
pub(crate) struct ChildTransport {
    child: Child,
    stdin: Option<ChildStdin>,
    receiver: mpsc::Receiver<Result<Value, String>>,
    stderr_lines: Arc<Mutex<Vec<String>>>,
    stderr_thread: Option<std::thread::JoinHandle<()>>,
    home: String,
    closed: bool,
}

impl ChildTransport {
    pub(crate) fn spawn(mut command: Command, home: &Path) -> Result<Self, String> {
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        // Put the worker (and any tools it spawns) in its own process group so a
        // hung run can be torn down completely instead of leaving orphans.
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            command.process_group(0);
        }
        let mut child = command
            .spawn()
            .map_err(|error| format!("无法启动 Pi：{error}"))?;
        let stdin = child.stdin.take().ok_or("Pi stdin unavailable")?;
        let stdout = child.stdout.take().ok_or("Pi stdout unavailable")?;
        let stderr = child.stderr.take().ok_or("Pi stderr unavailable")?;
        let (sender, receiver) = mpsc::channel();
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut line = String::new();
            loop {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) => break,
                    Ok(_) => {
                        let trimmed = line.trim();
                        if trimmed.is_empty() {
                            continue;
                        }
                        let next = match serde_json::from_str::<Value>(trimmed) {
                            Ok(value) => Ok(value),
                            Err(_) => Err("Pi 输出了无效 JSONL 记录".to_string()),
                        };
                        if sender.send(next).is_err() {
                            break;
                        }
                    }
                    Err(error) => {
                        let _ = sender.send(Err(format!("读取 Pi 输出失败：{error}")));
                        break;
                    }
                }
            }
        });
        let stderr_lines = Arc::new(Mutex::new(Vec::<String>::new()));
        let captured = stderr_lines.clone();
        let stderr_thread = std::thread::spawn(move || {
            for record in BufReader::new(stderr).split(b'\n') {
                let Ok(record) = record else { break };
                let line = String::from_utf8_lossy(&record).trim().to_string();
                if line.is_empty() {
                    continue;
                }
                if let Ok(mut lines) = captured.lock() {
                    lines.push(line);
                    let overflow = lines.len().saturating_sub(32);
                    if overflow > 0 {
                        lines.drain(..overflow);
                    }
                }
            }
        });
        Ok(Self {
            child,
            stdin: Some(stdin),
            receiver,
            stderr_lines,
            stderr_thread: Some(stderr_thread),
            home: home.to_string_lossy().into_owned(),
            closed: false,
        })
    }
}

impl PiTransport for ChildTransport {
    fn send(&mut self, value: &Value) -> Result<(), String> {
        let stdin = self.stdin.as_mut().ok_or("Pi stdin 已关闭")?;
        let mut line = serde_json::to_string(value).map_err(|e| e.to_string())?;
        line.push('\n');
        stdin
            .write_all(line.as_bytes())
            .map_err(|e| e.to_string())?;
        stdin.flush().map_err(|e| e.to_string())
    }

    fn recv(&mut self, timeout: Duration) -> Result<TransportEvent, String> {
        match self.receiver.recv_timeout(timeout) {
            Ok(Ok(value)) => Ok(TransportEvent::Message(value)),
            Ok(Err(error)) => Err(error),
            Err(mpsc::RecvTimeoutError::Timeout) => Ok(TransportEvent::Timeout),
            Err(mpsc::RecvTimeoutError::Disconnected) => Ok(TransportEvent::Eof),
        }
    }

    fn close(&mut self) {
        if self.closed {
            return;
        }
        self.closed = true;
        // Closing stdin is Pi's graceful RPC shutdown signal.
        self.stdin.take();
        let deadline = Instant::now() + Duration::from_millis(1000);
        loop {
            match self.child.try_wait() {
                Ok(Some(_)) => break,
                _ => {
                    if Instant::now() >= deadline {
                        #[cfg(unix)]
                        unsafe {
                            // Negative pid targets the whole process group.
                            libc::kill(-(self.child.id() as i32), libc::SIGKILL);
                        }
                        #[cfg(not(unix))]
                        {
                            let _ = self.child.kill();
                        }
                        let _ = self.child.wait();
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(20));
                }
            }
        }
        if let Some(handle) = self.stderr_thread.take() {
            let _ = handle.join();
        }
    }

    fn stderr_tail(&mut self) -> String {
        if self.stderr_thread.is_some() && matches!(self.child.try_wait(), Ok(Some(_))) {
            if let Some(handle) = self.stderr_thread.take() {
                let _ = handle.join();
            }
        }
        let lines = self
            .stderr_lines
            .lock()
            .map(|lines| lines.clone())
            .unwrap_or_default();
        crate::pi_session::pi_stderr_tail(&lines, &self.home)
    }
}

impl Drop for ChildTransport {
    fn drop(&mut self) {
        self.close();
    }
}

/* --------------------------------------------------------------- executor */

/// Runs an automation through a fresh headless Pi RPC worker.
#[derive(Clone)]
pub(crate) struct HeadlessExecutor {
    resources_dir: PathBuf,
    app_data_dir: PathBuf,
    timeout: Duration,
}

impl HeadlessExecutor {
    pub(crate) fn new(resources_dir: PathBuf, app_data_dir: PathBuf) -> Self {
        let timeout = std::env::var("ORBIT_AUTOMATION_RUN_TIMEOUT_SECS")
            .ok()
            .and_then(|value| value.parse::<u64>().ok())
            .filter(|seconds| *seconds > 0)
            .map(Duration::from_secs)
            .unwrap_or(DEFAULT_RUN_TIMEOUT);
        Self {
            resources_dir,
            app_data_dir,
            timeout,
        }
    }
}

impl RunExecutor for HeadlessExecutor {
    fn execute(&self, automation: &Automation, _run: &AutomationRun) -> RunOutcome {
        let cwd = match crate::bridge::project(&automation.cwd) {
            Ok(path) => path,
            Err(error) => return RunOutcome::failed(format!("项目目录不可用：{error}"), None),
        };
        let runtime = match crate::bridge::RuntimePaths::resolve_headless(
            &self.resources_dir,
            &self.app_data_dir,
            &cwd,
        ) {
            Ok(runtime) => runtime,
            Err(error) => {
                return RunOutcome::failed(format!("无法启动 Pi 运行环境：{error}"), None)
            }
        };
        let _ = crate::providers::repair_custom_model_costs(&runtime.agent_dir);
        let _ = crate::mcp::ensure_mcp_auto_codemode_default(&runtime.agent_dir);
        let command = crate::pi_session::pi_rpc_command(&runtime, &cwd, None);
        let mut transport = match ChildTransport::spawn(command, &runtime.home) {
            Ok(transport) => transport,
            Err(error) => return RunOutcome::failed(error, None),
        };
        let outcome = run_pi_prompt(&mut transport, &automation.prompt, self.timeout);
        transport.close();
        outcome
    }
}

pub(crate) trait RunExecutor: Send + Sync {
    fn execute(&self, automation: &Automation, run: &AutomationRun) -> RunOutcome;
}

/* ------------------------------------------------------------------ ticks */

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or_default()
}

/// Mark a claimed run as running, execute it, and write the outcome back.
pub(crate) fn execute_claimed_run<E: RunExecutor>(
    store: &Store,
    claimed: &DueAutomationRun,
    executor: &E,
) -> RunOutcome {
    if let Err(error) = store.update_run(&claimed.run.id, "running", None, None, now_ms()) {
        return RunOutcome::failed(format!("无法更新运行状态：{error}"), None);
    }
    let outcome = match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        executor.execute(&claimed.automation, &claimed.run)
    })) {
        Ok(outcome) => outcome,
        Err(_) => RunOutcome::failed("自动化执行器异常退出", None),
    };
    if let Err(error) = store.update_run(
        &claimed.run.id,
        outcome.status,
        outcome.session_id.as_deref(),
        outcome.error.as_deref(),
        now_ms(),
    ) {
        eprintln!(
            "[orbit-automation] 无法写入运行结果 {}：{error}",
            claimed.run.id
        );
    }
    outcome
}

/// Claim due automations and run them synchronously. Used by `--once`, tests,
/// and any caller that wants a bounded tick.
pub(crate) fn tick_once<E: RunExecutor>(
    store: &Store,
    executor: &E,
    now: i64,
) -> Result<Vec<RunOutcome>, String> {
    let claimed = store.claim_due_time_automations(now)?;
    let mut outcomes = Vec::new();
    for item in claimed {
        if item.run.status == "skipped" {
            continue;
        }
        outcomes.push(execute_claimed_run(store, &item, executor));
    }
    Ok(outcomes)
}

pub(crate) fn run_worker(config: WorkerConfig) -> Result<(), String> {
    let store = Store::new(config.data_dir.clone());
    let worker_lock = if config.once {
        match store.try_worker_lock()? {
            Some(lock) => lock,
            None => return Err("已有后台自动化 worker 在运行".into()),
        }
    } else {
        loop {
            match store.try_worker_lock()? {
                Some(lock) => break lock,
                None => {
                    eprintln!("[orbit-automation] 已有 worker 在运行，5 秒后重试");
                    std::thread::sleep(Duration::from_secs(5));
                }
            }
        }
    };
    let _worker_lock = worker_lock;
    let recovered = store.recover(now_ms())?;
    if recovered > 0 {
        eprintln!("[orbit-automation] 恢复了 {recovered} 条中断的运行记录");
    }
    let executor = HeadlessExecutor::new(config.resources_dir.clone(), config.data_dir.clone());
    if config.once {
        let outcomes = tick_once(&store, &executor, now_ms())?;
        for outcome in &outcomes {
            eprintln!(
                "[orbit-automation] run {} {}",
                outcome.status,
                outcome.error.as_deref().unwrap_or("")
            );
        }
        return Ok(());
    }
    eprintln!(
        "[orbit-automation] worker started data={} resources={}",
        store.dir().display(),
        config.resources_dir.display()
    );
    loop {
        match store.claim_due_time_automations(now_ms()) {
            Ok(claimed) => {
                for item in claimed {
                    if item.run.status == "skipped" {
                        eprintln!(
                            "[orbit-automation] skipped {}（超出宽限期）",
                            item.automation.name
                        );
                        continue;
                    }
                    let store = store.clone();
                    let executor = executor.clone();
                    std::thread::spawn(move || {
                        let outcome = execute_claimed_run(&store, &item, &executor);
                        eprintln!(
                            "[orbit-automation] {} run {} {}",
                            item.automation.name,
                            outcome.status,
                            outcome.error.as_deref().unwrap_or("")
                        );
                    });
                }
            }
            Err(error) => eprintln!("[orbit-automation] tick failed: {error}"),
        }
        std::thread::sleep(config.tick);
    }
}

/// Entry point for `Orbit --automation-worker`; returns the process exit code.
pub fn run_cli() -> i32 {
    // launchd starts with a minimal PATH; apply the same login-shell PATH and
    // Homebrew fallbacks the GUI uses before spawning Pi or any tools.
    #[cfg(unix)]
    {
        crate::normalize_path();
        crate::adopt_login_shell_path();
    }
    #[cfg(windows)]
    crate::normalize_windows_path();
    let parsed = match parse_worker_args(std::env::args().skip(1)) {
        Ok(args) => args,
        Err(error) => {
            eprintln!("[orbit-automation] {error}");
            return 2;
        }
    };
    let config = match WorkerConfig::from_args(parsed) {
        Ok(config) => config,
        Err(error) => {
            eprintln!("[orbit-automation] {error}");
            return 2;
        }
    };
    match run_worker(config) {
        Ok(()) => 0,
        Err(error) => {
            eprintln!("[orbit-automation] {error}");
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::automations::AutomationUpsert;
    use std::collections::{HashMap, VecDeque};

    const STATE_OK: &str = r#"{"id":"orbit-automation-state","type":"response","command":"get_state","success":true,"data":{"sessionId":"session-1","sessionFile":"/tmp/s.jsonl"}}"#;
    const PROMPT_STARTED: &str = r#"{"id":"orbit-automation-prompt","type":"response","command":"prompt","success":true,"data":{"disposition":"started"}}"#;

    fn parse(raw: &str) -> Value {
        serde_json::from_str(raw).unwrap()
    }

    struct MockTransport {
        incoming: VecDeque<Value>,
        outgoing: Vec<Value>,
        empty: EmptyBehavior,
        stderr: String,
        closed: bool,
    }

    #[derive(Clone, Copy)]
    enum EmptyBehavior {
        Eof,
        Timeout,
    }

    impl MockTransport {
        fn new(incoming: Vec<Value>) -> Self {
            Self {
                incoming: incoming.into(),
                outgoing: Vec::new(),
                empty: EmptyBehavior::Eof,
                stderr: String::new(),
                closed: false,
            }
        }
        fn with_empty(mut self, empty: EmptyBehavior) -> Self {
            self.empty = empty;
            self
        }
        fn with_stderr(mut self, stderr: &str) -> Self {
            self.stderr = stderr.into();
            self
        }
    }

    impl PiTransport for MockTransport {
        fn send(&mut self, value: &Value) -> Result<(), String> {
            self.outgoing.push(value.clone());
            Ok(())
        }
        fn recv(&mut self, _timeout: Duration) -> Result<TransportEvent, String> {
            match self.incoming.pop_front() {
                Some(value) => Ok(TransportEvent::Message(value)),
                None => Ok(match self.empty {
                    EmptyBehavior::Eof => TransportEvent::Eof,
                    EmptyBehavior::Timeout => TransportEvent::Timeout,
                }),
            }
        }
        fn close(&mut self) {
            self.closed = true;
        }
        fn stderr_tail(&mut self) -> String {
            self.stderr.clone()
        }
    }

    fn scripted(extra: &[&str]) -> Vec<Value> {
        let mut values = vec![parse(STATE_OK), parse(PROMPT_STARTED)];
        values.extend(extra.iter().map(|raw| parse(raw)));
        values
    }

    #[test]
    fn parses_worker_args_and_rejects_unknown_ones() {
        let args = parse_worker_args(
            [
                "--automation-worker",
                "--once",
                "--data-dir",
                "/tmp/data",
                "--resources-dir",
                "/tmp/res",
                "--tick-ms",
                "2500",
            ]
            .iter()
            .map(|value| value.to_string()),
        )
        .unwrap();
        assert!(args.worker);
        assert!(args.once);
        assert_eq!(args.data_dir, Some(PathBuf::from("/tmp/data")));
        assert_eq!(args.resources_dir, Some(PathBuf::from("/tmp/res")));
        assert_eq!(args.tick_ms, Some(2500));
        assert!(parse_worker_args(["--wat".to_string()].into_iter()).is_err());
        assert!(parse_worker_args(["--data-dir".to_string()].into_iter()).is_err());
        assert!(parse_worker_args(["--tick-ms".to_string(), "0".to_string()].into_iter()).is_err());
    }

    #[test]
    fn finds_resources_in_packaged_app_and_dev_checkout() {
        let root = std::env::temp_dir().join(format!("orbit-worker-res-{}", uuid::Uuid::new_v4()));
        let resources = root.join("Orbit.app/Contents/Resources/resources");
        std::fs::create_dir_all(resources.join("pi-runtime")).unwrap();
        let exe = root.join("Orbit.app/Contents/MacOS/orbit");
        std::fs::create_dir_all(exe.parent().unwrap()).unwrap();
        std::fs::write(&exe, b"").unwrap();
        assert_eq!(default_resources_dir_for(&exe), Some(resources.clone()));

        let checkout = root.join("repo");
        let dev_resources = checkout.join("src-tauri/resources");
        std::fs::create_dir_all(&dev_resources).unwrap();
        let dev_exe = checkout.join("src-tauri/target/debug/orbit");
        std::fs::create_dir_all(dev_exe.parent().unwrap()).unwrap();
        std::fs::write(&dev_exe, b"").unwrap();
        assert_eq!(default_resources_dir_for(&dev_exe), Some(dev_resources));

        assert_eq!(
            default_resources_dir_for(Path::new("/nowhere/bin/orbit")),
            None
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn protocol_success_records_session_id_and_prompt() {
        let mut transport = MockTransport::new(scripted(&[
            r#"{"type":"agent_start"}"#,
            r#"{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"done"}]}}"#,
            r#"{"type":"agent_settled","aborted":false}"#,
        ]));
        let outcome = run_pi_prompt(&mut transport, "check the repo", Duration::from_secs(5));
        assert_eq!(
            outcome,
            RunOutcome {
                status: "succeeded",
                session_id: Some("session-1".into()),
                error: None
            }
        );
        assert_eq!(transport.outgoing.len(), 2);
        assert_eq!(
            transport.outgoing[0],
            json!({"id": STATE_REQUEST_ID, "type": "get_state"})
        );
        assert_eq!(
            transport.outgoing[1],
            json!({"id": PROMPT_REQUEST_ID, "type": "prompt", "message": "check the repo"})
        );
    }

    #[test]
    fn protocol_aborted_settle_is_cancelled() {
        let mut transport =
            MockTransport::new(scripted(&[r#"{"type":"agent_settled","aborted":true}"#]));
        let outcome = run_pi_prompt(&mut transport, "work", Duration::from_secs(5));
        assert_eq!(outcome.status, "cancelled");
        assert_eq!(outcome.session_id.as_deref(), Some("session-1"));
        assert_eq!(outcome.error, None);
    }

    #[test]
    fn protocol_dialog_is_cancelled_and_reported_as_failure() {
        let mut transport = MockTransport::new(scripted(&[
            r#"{"type":"extension_ui_request","id":"dlg-1","method":"select","title":"orbit:question"}"#,
            r#"{"type":"agent_settled","aborted":true}"#,
        ]));
        let outcome = run_pi_prompt(&mut transport, "work", Duration::from_secs(5));
        assert_eq!(outcome.status, "failed");
        let error = outcome.error.unwrap();
        assert!(error.contains("人工交互"), "unexpected error: {error}");
        assert!(error.contains("orbit:question"));
        let cancel = transport
            .outgoing
            .iter()
            .find(|value| {
                value.get("type").and_then(Value::as_str) == Some("extension_ui_response")
            })
            .expect("dialog cancellation was not sent");
        assert_eq!(cancel["id"], "dlg-1");
        assert_eq!(cancel["cancelled"], true);
    }

    #[test]
    fn protocol_assistant_error_message_fails_the_run() {
        let mut transport = MockTransport::new(scripted(&[
            r#"{"type":"message_end","message":{"role":"assistant","errorMessage":"Rate limit exceeded"}}"#,
            r#"{"type":"agent_settled","aborted":false}"#,
        ]));
        let outcome = run_pi_prompt(&mut transport, "work", Duration::from_secs(5));
        assert_eq!(outcome.status, "failed");
        assert_eq!(outcome.error.as_deref(), Some("Rate limit exceeded"));
        assert_eq!(outcome.session_id.as_deref(), Some("session-1"));
    }

    #[test]
    fn protocol_extension_error_fails_the_run() {
        let mut transport = MockTransport::new(scripted(&[
            r#"{"type":"extension_error","error":"hook exploded"}"#,
            r#"{"type":"agent_settled","aborted":false}"#,
        ]));
        let outcome = run_pi_prompt(&mut transport, "work", Duration::from_secs(5));
        assert_eq!(outcome.status, "failed");
        assert_eq!(
            outcome.error.as_deref(),
            Some("扩展执行失败：hook exploded")
        );
    }

    #[test]
    fn protocol_prompt_error_response_fails_without_waiting_for_settle() {
        let mut incoming = vec![parse(STATE_OK)];
        incoming.push(parse(
            r#"{"id":"orbit-automation-prompt","type":"response","command":"prompt","success":false,"error":"model unavailable"}"#,
        ));
        let mut transport = MockTransport::new(incoming);
        let outcome = run_pi_prompt(&mut transport, "work", Duration::from_secs(5));
        assert_eq!(outcome.status, "failed");
        assert_eq!(outcome.error.as_deref(), Some("model unavailable"));
    }

    #[test]
    fn protocol_get_state_error_fails_early() {
        let mut transport = MockTransport::new(vec![parse(
            r#"{"id":"orbit-automation-state","type":"response","command":"get_state","success":false,"error":"no session"}"#,
        )]);
        let outcome = run_pi_prompt(&mut transport, "work", Duration::from_secs(5));
        assert_eq!(outcome.status, "failed");
        assert!(outcome.error.unwrap().contains("no session"));
        assert_eq!(transport.outgoing.len(), 1);
    }

    #[test]
    fn protocol_eof_fails_and_includes_stderr_tail() {
        let mut incoming = vec![parse(STATE_OK), parse(PROMPT_STARTED)];
        incoming.pop();
        let mut transport = MockTransport::new(incoming).with_stderr("Error: crashed hard");
        let outcome = run_pi_prompt(&mut transport, "work", Duration::from_secs(5));
        // EOF while waiting for prompt response.
        assert_eq!(outcome.status, "failed");
        let error = outcome.error.unwrap();
        assert!(error.contains("提前退出"), "unexpected error: {error}");
        assert!(error.contains("crashed hard"), "unexpected error: {error}");
    }

    #[test]
    fn protocol_timeout_fails_the_run() {
        let mut transport = MockTransport::new(vec![parse(STATE_OK), parse(PROMPT_STARTED)])
            .with_empty(EmptyBehavior::Timeout);
        let outcome = run_pi_prompt(&mut transport, "work", Duration::from_millis(5));
        assert_eq!(outcome.status, "failed");
        assert!(outcome.error.unwrap().contains("超时"));
    }

    #[test]
    fn protocol_handled_disposition_finishes_without_a_settle_event() {
        let mut transport = MockTransport::new(vec![
            parse(STATE_OK),
            parse(
                r#"{"id":"orbit-automation-prompt","type":"response","command":"prompt","success":true,"data":{"disposition":"handled"}}"#,
            ),
        ]);
        let outcome = run_pi_prompt(&mut transport, "/command", Duration::from_secs(5));
        assert_eq!(outcome.status, "succeeded");
        assert_eq!(outcome.session_id.as_deref(), Some("session-1"));
    }

    struct FakeExecutor {
        calls: Arc<Mutex<Vec<String>>>,
        outcome: RunOutcome,
        panic: bool,
        store: Option<Store>,
        saw_running: Arc<Mutex<bool>>,
    }

    impl FakeExecutor {
        fn succeeding() -> Self {
            Self {
                calls: Arc::new(Mutex::new(Vec::new())),
                outcome: RunOutcome {
                    status: "succeeded",
                    session_id: Some("headless-session".into()),
                    error: None,
                },
                panic: false,
                store: None,
                saw_running: Arc::new(Mutex::new(false)),
            }
        }
    }

    impl RunExecutor for FakeExecutor {
        fn execute(&self, automation: &Automation, run: &AutomationRun) -> RunOutcome {
            self.calls.lock().unwrap().push(automation.id.clone());
            if let Some(store) = &self.store {
                if let Ok(runs) = store.list_runs(&automation.id, None) {
                    if let Some(saved) = runs.iter().find(|item| item.id == run.id) {
                        if saved.status == "running" {
                            *self.saw_running.lock().unwrap() = true;
                        }
                    }
                }
            }
            if self.panic {
                panic!("boom");
            }
            self.outcome.clone()
        }
    }

    fn store_with_due(name: &str, now: i64) -> (Store, Automation) {
        let dir = std::env::temp_dir().join(format!(
            "orbit-worker-{name}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let store = Store::new(dir);
        let automation = store
            .upsert(
                AutomationUpsert {
                    id: "a".into(),
                    name: "Audit".into(),
                    prompt: "Look for regressions".into(),
                    harness: "pi".into(),
                    model: String::new(),
                    model_settings: HashMap::new(),
                    cwd: "/tmp/project".into(),
                    session_folder_id: String::new(),
                    reuse_session: false,
                    runtime_mode: "supervised".into(),
                    trigger_kind: "time".into(),
                    trigger_event: String::new(),
                    schedule_kind: "daily".into(),
                    minute: 0,
                    time: "09:00".into(),
                    day_of_week: 1,
                    triggers: None,
                    missed_run_grace_minutes: 120,
                    enabled: true,
                    next_run_at: now,
                },
                1_000,
            )
            .unwrap();
        (store, automation)
    }

    #[test]
    fn tick_claims_runs_and_writes_the_outcome_back() {
        let now = 20_000;
        let (store, _) = store_with_due("tick", now);
        let mut executor = FakeExecutor::succeeding();
        executor.store = Some(store.clone());
        let saw_running = executor.saw_running.clone();
        let outcomes = tick_once(&store, &executor, now).unwrap();
        assert_eq!(outcomes.len(), 1);
        assert_eq!(outcomes[0].status, "succeeded");
        assert_eq!(executor.calls.lock().unwrap().as_slice(), ["a"]);
        assert!(
            *saw_running.lock().unwrap(),
            "run should be marked running before execution"
        );

        let runs = store.list_runs("a", None).unwrap();
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].status, "succeeded");
        assert_eq!(runs[0].session_id.as_deref(), Some("headless-session"));
        assert!(runs[0].started_at.is_some());
        assert!(runs[0].completed_at.is_some());
        let automation = store.list().unwrap().into_iter().next().unwrap();
        assert_eq!(automation.last_run_status.as_deref(), Some("succeeded"));
        assert_eq!(
            automation.last_session_id.as_deref(),
            Some("headless-session")
        );
        assert!(automation.next_run_at > now);

        // A second tick at the same time must not claim the advanced schedule.
        let outcomes = tick_once(&store, &executor, now).unwrap();
        assert!(outcomes.is_empty());
        assert_eq!(executor.calls.lock().unwrap().len(), 1);
        let _ = std::fs::remove_dir_all(store.dir());
    }

    #[test]
    fn tick_failure_and_panic_are_recorded_as_failed() {
        let now = 20_000;
        let (store, _) = store_with_due("failure", now);
        let mut executor = FakeExecutor::succeeding();
        executor.outcome = RunOutcome::failed("bad things", Some("s-err".into()));
        let outcomes = tick_once(&store, &executor, now).unwrap();
        assert_eq!(outcomes[0].status, "failed");
        let runs = store.list_runs("a", None).unwrap();
        assert_eq!(runs[0].status, "failed");
        assert_eq!(runs[0].error.as_deref(), Some("bad things"));
        assert_eq!(runs[0].session_id.as_deref(), Some("s-err"));

        let dir = std::env::temp_dir().join(format!(
            "orbit-worker-panic-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let store = Store::new(dir);
        let now = 30_000;
        store
            .upsert(
                AutomationUpsert {
                    id: "b".into(),
                    name: "Panic".into(),
                    prompt: "p".into(),
                    harness: "pi".into(),
                    model: String::new(),
                    model_settings: HashMap::new(),
                    cwd: "/tmp/project".into(),
                    session_folder_id: String::new(),
                    reuse_session: false,
                    runtime_mode: "supervised".into(),
                    trigger_kind: "time".into(),
                    trigger_event: String::new(),
                    schedule_kind: "daily".into(),
                    minute: 0,
                    time: "09:00".into(),
                    day_of_week: 1,
                    triggers: None,
                    missed_run_grace_minutes: 120,
                    enabled: true,
                    next_run_at: now,
                },
                1_000,
            )
            .unwrap();
        let mut executor = FakeExecutor::succeeding();
        executor.panic = true;
        let outcomes = tick_once(&store, &executor, now).unwrap();
        assert_eq!(outcomes[0].status, "failed");
        assert_eq!(outcomes[0].error.as_deref(), Some("自动化执行器异常退出"));
        assert_eq!(store.list_runs("b", None).unwrap()[0].status, "failed");
        let _ = std::fs::remove_dir_all(store.dir());
    }

    #[test]
    fn tick_does_not_execute_runs_skipped_for_missing_the_grace_period() {
        let now = 20_000;
        let (store, _) = store_with_due("skip", now);
        let executor = FakeExecutor::succeeding();
        // Noon next day: far beyond the 120 minute grace period.
        let late = now + 24 * 60 * 60_000;
        let outcomes = tick_once(&store, &executor, late).unwrap();
        assert!(outcomes.is_empty());
        assert!(executor.calls.lock().unwrap().is_empty());
        let runs = store.list_runs("a", None).unwrap();
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].status, "skipped");
        let automation = store.list().unwrap().into_iter().next().unwrap();
        assert_eq!(automation.last_run_status.as_deref(), Some("skipped"));
        assert!(automation.next_run_at > late);
        let _ = std::fs::remove_dir_all(store.dir());
    }

    #[cfg(unix)]
    fn script_transport(script: &str, home: &Path) -> (ChildTransport, PathBuf) {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!(
            "orbit-worker-script-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("fake-pi.sh");
        std::fs::write(&path, script).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut command = Command::new(&path);
        command.current_dir(&dir);
        (ChildTransport::spawn(command, home).unwrap(), dir)
    }

    #[test]
    fn once_worker_recovers_stale_runs_without_touching_future_schedules() {
        let now = now_ms();
        let (store, _) = store_with_due("once-recover", now + 60_000);
        let run = store.create_manual_run("a", now).unwrap();
        let config = WorkerConfig {
            data_dir: store.dir().to_path_buf(),
            resources_dir: std::env::temp_dir().join("orbit-worker-unused-resources"),
            tick: Duration::from_millis(10),
            once: true,
        };
        run_worker(config).unwrap();
        let runs = store.list_runs("a", None).unwrap();
        let saved = runs.iter().find(|item| item.id == run.id).unwrap();
        assert_eq!(saved.status, "failed");
        assert_eq!(
            saved.error.as_deref(),
            Some("Orbit stopped before this run finished.")
        );
        // Nothing was due, so the future schedule stayed put.
        let automation = store.list().unwrap().into_iter().next().unwrap();
        assert_eq!(automation.next_run_at, now + 60_000);
        let _ = std::fs::remove_dir_all(store.dir());
    }

    #[test]
    fn once_worker_refuses_to_run_while_another_holds_the_lease() {
        let dir = std::env::temp_dir().join(format!(
            "orbit-worker-lease-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let store = Store::new(&dir);
        let held = store
            .try_worker_lock()
            .unwrap()
            .expect("lease should be free");
        let config = WorkerConfig {
            data_dir: dir.clone(),
            resources_dir: dir.clone(),
            tick: Duration::from_millis(10),
            once: true,
        };
        let error = run_worker(config).unwrap_err();
        assert!(error.contains("已有后台自动化 worker"));
        drop(held);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn headless_executor_reports_runtime_errors_as_failed_runs() {
        let now = 20_000;
        let dir = std::env::temp_dir().join(format!(
            "orbit-worker-headless-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let store = Store::new(&dir);
        let project = dir.join("project");
        std::fs::create_dir_all(&project).unwrap();
        store
            .upsert(
                AutomationUpsert {
                    id: "a".into(),
                    name: "Audit".into(),
                    prompt: "Look for regressions".into(),
                    harness: "pi".into(),
                    model: String::new(),
                    model_settings: HashMap::new(),
                    cwd: project.to_string_lossy().into_owned(),
                    session_folder_id: String::new(),
                    reuse_session: false,
                    runtime_mode: "supervised".into(),
                    trigger_kind: "time".into(),
                    trigger_event: String::new(),
                    schedule_kind: "daily".into(),
                    minute: 0,
                    time: "09:00".into(),
                    day_of_week: 1,
                    triggers: None,
                    missed_run_grace_minutes: 120,
                    enabled: true,
                    next_run_at: now,
                },
                1_000,
            )
            .unwrap();
        let resources = dir.join("missing-resources");
        let executor = HeadlessExecutor::new(resources, dir.clone());
        let outcomes = tick_once(&store, &executor, now).unwrap();
        assert_eq!(outcomes.len(), 1);
        assert_eq!(outcomes[0].status, "failed");
        assert!(outcomes[0].error.as_deref().unwrap().contains("运行环境"));
        let runs = store.list_runs("a", None).unwrap();
        assert_eq!(runs[0].status, "failed");
        assert!(runs[0].error.as_deref().unwrap().contains("运行环境"));
        assert!(runs[0].completed_at.is_some());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn child_transport_runs_a_real_prompt_turn_and_closes() {
        let home = std::env::temp_dir();
        let script = r#"#!/bin/sh
IFS= read -r first || exit 1
printf '%s\n' '{"id":"orbit-automation-state","type":"response","command":"get_state","success":true,"data":{"sessionId":"shell-session"}}'
IFS= read -r second || exit 1
printf '%s\n' '{"id":"orbit-automation-prompt","type":"response","command":"prompt","success":true,"data":{"disposition":"started"}}'
printf '%s\n' '{"type":"agent_start"}'
printf '%s\n' '{"type":"agent_settled","aborted":false}'
"#;
        let (mut transport, dir) = script_transport(script, &home);
        let outcome = run_pi_prompt(&mut transport, "hello", Duration::from_secs(5));
        assert_eq!(
            outcome,
            RunOutcome {
                status: "succeeded",
                session_id: Some("shell-session".into()),
                error: None
            }
        );
        transport.close();
        assert!(transport.closed);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[test]
    fn child_transport_times_out_and_kills_a_hung_process() {
        let home = std::env::temp_dir();
        let script = "#!/bin/sh\nsleep 30\n";
        let (mut transport, dir) = script_transport(script, &home);
        let started = Instant::now();
        let outcome = run_pi_prompt(&mut transport, "hello", Duration::from_millis(120));
        assert_eq!(outcome.status, "failed");
        assert!(outcome.error.unwrap().contains("超时"));
        transport.close();
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "close should not wait for the hung child"
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[test]
    fn child_transport_reports_stderr_when_the_worker_exits() {
        let home = std::env::temp_dir();
        let script = "#!/bin/sh\necho 'Error: boom' >&2\nexit 1\n";
        let (mut transport, dir) = script_transport(script, &home);
        let outcome = run_pi_prompt(&mut transport, "hello", Duration::from_secs(5));
        assert_eq!(outcome.status, "failed");
        let error = outcome.error.unwrap();
        assert!(error.contains("提前退出"), "unexpected error: {error}");
        assert!(error.contains("boom"), "unexpected error: {error}");
        let _ = std::fs::remove_dir_all(dir);
    }
}
