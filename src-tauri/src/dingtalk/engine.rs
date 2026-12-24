//! 钉钉桥接的核心：状态、收件箱存储、监听循环、收到消息后的处理流水线、发送。
//!
//! 这里不碰 Tauri：事件通过 [`Sink`] 发出，数据目录由调用方给。所以整条链路——真的起
//! 一个子进程、真的读它的 stdout、真的写磁盘——可以用一个假的 `dws` 脚本在测试里跑通。
//!
//! 分工见 docs/DINGTALK.md：这里管「必须在窗口隐藏时也在跑」和「不能被界面伪造」的
//! 事（监听、去重、年龄与频率限制、收件箱、出站过滤、真正发送）；网页端管会话
//! （在群对应的项目里开 session、让 Pi 起草回复）。

use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use super::dws::{self, ContextMessage, SendRequest};
use crate::channels::cli_process::{describe_failure, run, terminate};
use super::rates;
use super::event::{self, Incoming, Line};
use super::{draft_context, facts, hindsight, learning, memory};
use crate::channels::guard::{self, GuardOptions};
use super::model::{self, status, Config, Record, RecordPatch, MODE_AUTO};

pub(super) mod base_branch;
mod employee_ops;
pub(super) mod eval;
pub(super) mod evolution;
pub(super) mod files;
pub(super) mod images;
pub(super) mod mr_follow_up;
mod runtime;
mod command_receipt;
mod owner_watch;
pub(super) mod owner_command;
mod owner_history;
pub(crate) mod session_router;
pub(crate) mod tasks;
pub(super) mod task_context;
pub(super) mod task_route;

const READY_MARKER: &str = "[event] ready";
const HEALTH_EVERY: Duration = Duration::from_secs(300);
const STABLE_AFTER: Duration = Duration::from_secs(30);
const SEEN_TTL: Duration = Duration::from_secs(10 * 60);
const SEEN_MAX: usize = 4000;
const AUTH_TTL: Duration = Duration::from_secs(60);
/// 写入路径核验租约：对真实 dws 二进制复用 10 秒，避免单条消息生命周期冷启动 5~8 次 `dws auth status`。
const AUTH_VERIFY_TTL: Duration = Duration::from_secs(10);
/// 超过该大小视为真实二进制而非测试脚本，启用 `verified_owner` 租约缓存。
const REAL_BINARY_MIN_BYTES: u64 = 65_536;
/// 没拿到登录态（超时、dws 出错）时也缓存一小会儿：别让每次刷新都再起一个卡住的 dws。
const AUTH_FAIL_TTL: Duration = Duration::from_secs(30);
/// 僵尸 `RUNNING` 起草记录最多自动恢复重跑次数。
const MAX_LEASE_RECOVERIES: u32 = 2;
/// 原子写盘临时文件递增序号，避免多线程在锁外写同一文件时撞上固定 `.json.tmp`。
static NEXT_TMP_SEQ: AtomicU64 = AtomicU64::new(1);
/// dws 第一次跑会往 ~/.dws 铺一遍 skills，慢；之后就是一两秒的事。
const AUTH_STATUS_TIMEOUT: Duration = Duration::from_secs(25);
const RATES_FILE: &str = "dingtalk-rates.json";
const MEMORY_FILE: &str = "dingtalk-memory.json";
/// 一次整理最多给 agent 看多少条已发问答（按时间取最近的）。
const MAX_CURATION_ENTRIES: usize = 200;
const HINDSIGHT_INDEX_FILE: &str = "dingtalk-hindsight.json";

/// 向界面发消息。Tauri 一侧用 `AppHandle::emit` 实现，测试里是一个记录器。
pub(crate) trait Sink: Send + Sync {
    /// 配置、收件箱或状态变了：界面重新取一遍。
    fn changed(&self);
    /// 一条新消息已经收下、等界面在对应项目里起会话。
    fn message(&self, record: &Record);
}

pub(crate) fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ListenerStatus {
    /// `stopped` / `starting` / `online` / `error`（出错后在退避等待重连）。
    pub state: String,
    pub since: i64,
    pub last_event_at: Option<i64>,
    pub error: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub owner_command_error: String,
    pub retry_in: Option<u64>,
    pub pid: Option<u32>,
}

impl Default for ListenerStatus {
    fn default() -> Self {
        Self { state: "stopped".into(), since: now_ms(), last_event_at: None, error: String::new(), owner_command_error: String::new(), retry_in: None, pid: None }
    }
}

#[derive(Clone, Debug, Serialize)]
pub(crate) struct Progress {
    /// `idle` / `running` / `ok` / `failed`
    pub state: String,
    pub message: String,
}

impl Default for Progress {
    fn default() -> Self {
        Self { state: "idle".into(), message: String::new() }
    }
}

struct AuthSnapshot {
    authenticated: bool,
    owner_profile: String,
    message: String,
    who: String,
    /// 登录人自己的名字：自己 @ 自己的测试消息，回复时不 @ 回去，否则会再来一个事件。
    user_name: String,
    /// dws 没答上来：这条缓存按短的算，界面上也只当「没拿到」而不是「没登录」。
    failed: bool,
}

#[derive(Default)]
struct Inner {
    config: Config,
    inbox: Vec<Record>,
    /// 监听循环的代数：改一下，旧的那条循环下一次醒来就知道该退出了。
    generation: u64,
    /// 当前这个 dws 子进程的编号：旧进程迟到的输出据此丢掉。
    token: u64,
    listener: ListenerStatus,
    child: Option<Arc<Mutex<Child>>>,
    seen: HashMap<String, Instant>,
    // Active desktop grants start a fresh read window when enabled or restarted.
    owner_grants: HashMap<String, i64>,
    /// Orbit 自己发出去的消息 id：这些消息触发的 @ 事件不处理（自己 @ 自己的测试会绕一圈回来）。
    self_sent: HashMap<String, Instant>,
    /// Record ID → reserved binding ID for automatic sends, or None for manual sends.
    sending: HashMap<String, Option<String>>,
    /// Short-lived reservations; Git and GitLab run outside the inbox lock.
    task_busy: HashSet<String>,
    host_dispatch: bool,
    rates: rates::Window,
    login: Progress,
    install: Progress,
    auth: Option<(Instant, AuthSnapshot)>,
    verified_auth: Option<(Instant, PathBuf, Option<SystemTime>, String, String)>,
    version: Option<(PathBuf, String)>,
    /// 发出去的问答，起草前按相似度取回（见 `memory.rs`）。单独落盘：收件箱会被清。
    memory: Vec<memory::Entry>,
    /// L2 结构化动态事实与跨组黑话词典（`dingtalk-facts.json`）。
    facts: Vec<facts::TeamFact>,
    hindsight_index: hindsight::Index,
    hindsight_error: Option<String>,
    hindsight_pending: HashSet<String>,
    hindsight_syncing: bool,
}

impl Inner {
    fn check_session_owner(&self, path: &str, binding_id: &str, owner: &str) -> Result<(), String> {
        if !path.is_empty() && (self.config.bindings.iter().any(|b| b.session_path == path
            && (b.id != binding_id || b.session_owner != owner))
            || self.inbox.iter().any(|r| r.session_path == path
                && (r.assignment.is_some() || r.binding_id != binding_id || r.owner_profile != owner))) {
            return Err("这份会话已属于其他账号、群、项目或员工阶段".into());
        }
        Ok(())
    }

    fn draft_scope(&self, id: &str) -> Option<(&Record, &model::Binding)> {
        let record = self.inbox.iter().find(|record| record.id == id && record.status == status::RUNNING
            && record.source == crate::channels::record::SOURCE_DINGTALK)?;
        let binding = self.config.binding_for(&record.conversation_id)?;
        (binding.enabled && record.binding_id == binding.id && record.cwd == binding.cwd).then_some((record, binding))
    }

    fn ledger_for_thread(&self, record: &Record) -> &[memory::Entry] {
        if self.config.memory && !record.owner_profile.is_empty() { &self.memory } else { &[] }
    }

    fn reviews(&self, record: &Record) -> draft_context::ReviewedReplies<'_> {
        draft_context::ReviewedReplies::new(record, &self.memory, self.config.memory)
    }
}

/// 一份要发出去的附件：dws 只认工作目录里的相对路径，所以拆成目录 + 文件名 + 媒体类型。
pub(super) struct Upload {
    pub(super) name: String,
    pub(super) directory: PathBuf,
    pub(super) kind: dws::MediaKind,
    pub(super) canonical: String,
}

/// 一条消息最多补几份附件、每份多大：支持高清实机录屏（放宽至 50MB）。
const MAX_UPLOADS: usize = 5;
const MAX_UPLOAD_BYTES: u64 = 50 * 1024 * 1024;

/// 校验界面选的文件：真实存在、是普通文件、不超过大小上限、文件名能拿去给 dws。
fn validate_uploads(paths: &[String]) -> Result<Vec<Upload>, String> {
    if paths.is_empty() {
        return Err("没有选择附件".into());
    }
    if paths.len() > MAX_UPLOADS {
        return Err(format!("一条消息最多附带 {MAX_UPLOADS} 个附件"));
    }
    let mut uploads = Vec::new();
    for path in paths {
        let canonical = dunce::canonicalize(path).map_err(|_| format!("附件不可读：{path}"))?;
        let meta = std::fs::symlink_metadata(&canonical).map_err(|_| format!("附件不可读：{path}"))?;
        if !meta.is_file() || meta.len() == 0 {
            return Err(format!("不是可以发送的文件：{path}"));
        }
        if meta.len() > MAX_UPLOAD_BYTES {
            return Err(format!("「{}」超过 {}MB，没法发到群里", canonical.file_name().and_then(|n| n.to_str()).unwrap_or(path), MAX_UPLOAD_BYTES / 1024 / 1024));
        }
        let name = canonical
            .file_name()
            .and_then(|name| name.to_str())
            .filter(|name| !name.is_empty() && !name.contains(['/', '\\', '<', '>', '\r', '\n']))
            .ok_or_else(|| format!("文件名不可用：{path}"))?
            .to_string();
        let directory = canonical.parent().ok_or_else(|| format!("找不到附件所在目录：{path}"))?.to_path_buf();
        let kind = dws::media_kind_for_name(&name);
        uploads.push(Upload {
            name,
            directory,
            kind,
            canonical: canonical.to_string_lossy().into_owned(),
        });
    }
    Ok(uploads)
}

fn is_sensitive_upload(path: &Path) -> bool {
    let lower_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    if matches!(
        lower_name.as_str(),
        ".env"
            | "id_rsa"
            | "id_ed25519"
            | "id_ecdsa"
            | "id_dsa"
            | ".npmrc"
            | ".netrc"
            | ".pypirc"
            | "auth.json"
            | "credentials.json"
            | "secrets.json"
            | "service-account.json"
    ) || lower_name.starts_with(".env.")
    {
        return true;
    }
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    if matches!(ext.as_str(), "pem" | "key" | "p12" | "pfx" | "jks" | "keystore" | "kdbx") {
        return true;
    }
    path.components().any(|comp| {
        comp.as_os_str()
            .to_str()
            .is_some_and(|s| matches!(s, ".ssh" | ".gnupg" | ".aws" | ".kube" | ".git"))
    })
}

/// 校验 Agent 声明自动附带的本机媒体/文件：必须位于当前绑定项目、任务独立工作树、
/// Orbit 数据目录或系统临时目录内，且严禁外发私钥/环境变量等敏感文件，防止提示词注入渗漏。
pub(super) fn validate_agent_uploads(
    paths: &[String],
    record: &Record,
    data_dir: &Path,
    extra_roots: &[String],
) -> Result<Vec<Upload>, String> {
    let mut allowed_roots: Vec<PathBuf> = Vec::new();
    let mut push_root = |p: &Path| {
        if let Ok(canon) = dunce::canonicalize(p) {
            if !allowed_roots.contains(&canon) {
                allowed_roots.push(canon);
            }
        }
    };
    let primary_cwd = record
        .task_session
        .as_ref()
        .map(|s| s.cwd.as_str())
        .filter(|s| !s.is_empty())
        .or_else(|| record.dev_task.as_ref().map(|t| t.worktree.as_str()).filter(|s| !s.is_empty()))
        .unwrap_or(record.cwd.as_str());
    if !record.cwd.is_empty() {
        push_root(Path::new(&record.cwd));
    }
    if !primary_cwd.is_empty() {
        push_root(Path::new(primary_cwd));
    }
    if let Some(workspaces) = &record.task_workspaces {
        for ws in workspaces {
            if !ws.root.is_empty() {
                push_root(Path::new(&ws.root));
            }
            if let Some(wt) = &ws.worktree {
                push_root(&wt.cwd);
                push_root(&wt.tree);
            }
        }
    }
    if let Some(dev) = &record.dev_task {
        if !dev.worktree.is_empty() {
            push_root(Path::new(&dev.worktree));
        }
    }
    for root in extra_roots {
        if !root.trim().is_empty() {
            push_root(Path::new(root.trim()));
        }
    }
    push_root(data_dir);
    push_root(&std::env::temp_dir());
    #[cfg(unix)]
    push_root(Path::new("/tmp"));

    let resolved_paths: Vec<String> = paths
        .iter()
        .map(|raw| {
            let trimmed = raw.trim().trim_matches('`').trim_matches('"').trim_matches('\'');
            let candidate = Path::new(trimmed);
            if candidate.is_absolute() || primary_cwd.is_empty() {
                trimmed.to_owned()
            } else {
                Path::new(primary_cwd).join(candidate).to_string_lossy().into_owned()
            }
        })
        .collect();
    let uploads = validate_uploads(&resolved_paths)?;
    for upload in &uploads {
        let canon = Path::new(&upload.canonical);
        if is_sensitive_upload(canon) {
            return Err(format!("安全策略禁止自动发送敏感文件：{}", upload.name));
        }
        if !allowed_roots.iter().any(|root| canon.starts_with(root)) {
            return Err(format!("安全策略禁止自动发送工作区与临时目录之外的文件：{}", upload.name));
        }
    }
    Ok(uploads)
}

pub(crate) struct Core {
    dir: PathBuf,
    sink: Arc<dyn Sink>,
    inner: Mutex<Inner>,
    hindsight: hindsight::Client,
    /// 防止重复索引，也防止清空后一个进行中的写请求把记忆又写回来。
    hindsight_io: Mutex<()>,
}

fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let body = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    let seq = NEXT_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("state.json");
    let temp = path.with_file_name(format!(".{name}.{}.{seq}.tmp", std::process::id()));
    std::fs::write(&temp, body).map_err(|e| e.to_string())?;
    if let Err(error) = std::fs::rename(&temp, path) {
        let _ = std::fs::remove_file(&temp);
        return Err(error.to_string());
    }
    Ok(())
}

fn read_json<T: serde::de::DeserializeOwned + Default>(path: &Path) -> T {
    std::fs::read_to_string(path).ok().and_then(|body| serde_json::from_str(&body).ok()).unwrap_or_default()
}

fn backoff_seconds(attempt: u32) -> u64 {
    (1u64 << attempt.saturating_sub(1).min(6)).min(60)
}

/// stderr 的尾巴里最像「出了什么错」的那一行。
fn error_line(tail: &str) -> Option<String> {
    const HINTS: [&str; 9] = ["error", "失败", "拒绝", "denied", "unauthorized", "expired", "invalid", "未登录", "过期"];
    tail.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .rev()
        .find(|line| {
            let lower = line.to_lowercase();
            HINTS.iter().any(|hint| lower.contains(hint))
        })
        .map(|line| line.chars().take(300).collect())
}

fn stdout_reports_failure(stdout: &str) -> bool {
    let (Some(start), Some(end)) = (stdout.find('{'), stdout.rfind('}')) else {
        return false;
    };
    end > start
        && serde_json::from_str::<Value>(&stdout[start..=end])
            .ok()
            .is_some_and(|value| value.get("success").and_then(Value::as_bool) == Some(false))
}

impl Core {
    pub(crate) fn new(dir: PathBuf, sink: Arc<dyn Sink>) -> Arc<Core> {
        Self::with_hindsight(dir, sink, hindsight::Client::default())
    }

    fn with_hindsight(dir: PathBuf, sink: Arc<dyn Sink>, hindsight: hindsight::Client) -> Arc<Core> {
        let _ = std::fs::create_dir_all(&dir);
        let mut config: Config = read_json(&dir.join("dingtalk.json"));
        // Older installations automatically started development for every existing binding.
        for binding in &mut config.bindings {
            binding.allow_auto_develop.get_or_insert(true);
        }
        let mut inbox: Vec<Record> = read_json(&dir.join("dingtalk-inbox.json"));
        // Older bindings have no account stamp. Only reuse a path when all its recorded
        // uses identify a single account and this exact group/workspace.
        for binding in config.bindings.iter_mut().filter(|b| !b.session_path.is_empty() && b.session_owner.is_empty()) {
            let mut records = inbox.iter().filter(|r| r.session_path == binding.session_path);
            let owner = records.next().filter(|r| !r.owner_profile.is_empty());
            if let Some(first) = owner.filter(|first| std::iter::once(*first).chain(records).all(|r|
                r.owner_profile == first.owner_profile && r.binding_id == binding.id &&
                r.conversation_id == binding.conversation_id && r.cwd == binding.cwd && r.assignment.is_none())) {
                binding.session_owner.clone_from(&first.owner_profile);
            } else {
                binding.session_path.clear();
            }
        }
        let memory = read_json(&dir.join(MEMORY_FILE));
        let facts: Vec<facts::TeamFact> = read_json(&facts::path(&dir));
        let hindsight_index = read_json(&dir.join(HINDSIGHT_INDEX_FILE));
        let now = now_ms();
        let max_age = config.max_message_age_secs as i64 * 1000;
        for record in &mut inbox {
            if !record.owner_command && owner_command::is_owner_command(&record.text) {
                // Older versions could queue a reserved message as a normal model turn.
                record.owner_command = true;
                record.memory_worth = Some(false);
                if record.status != status::SENT && record.status != status::IGNORED {
                    record.stop_owner_command("历史电脑指令没有可核验的发送人，请重新发起");
                }
            }
            if record.status == status::RUNNING {
                if record.host_run && !record.has_development() && !record.owner_command && record.assignment.is_none() {
                    record.status = status::QUEUED.into();
                    record.error.clear();
                } else {
                    record.status = if record.orbit_only { status::NEEDS_YOU } else { status::FAILED }.into();
                    record.error = "Orbit 在处理这条消息的中途退出了".into();
                }
                record.host_run = false;
                record.draft_run.clear();
            }
            if record.status == status::QUEUED && record.assignment.is_none() && now - record.created_at > max_age {
                record.status = status::IGNORED.into();
                record.notes.push("Orbit 重启时已经过了处理时限".into());
            }
        }
        let mut rates: rates::Window = read_json(&dir.join(RATES_FILE));
        rates.expire(now);
        for record in &inbox { rates.observe(record, now); }
        let mut inner = Inner { config, inbox, memory, facts, hindsight_index, rates, ..Inner::default() };
        // A successful platform delivery can precede the ledger rename. Recover only
        // receipts explicitly marked at send time. Never re-import cleared or legacy chat.
        let recoverable: Vec<_> = inner.inbox.iter().filter(|r| r.status == status::SENT && r.learned_method
            && r.source == crate::channels::record::SOURCE_DINGTALK && !r.owner_profile.is_empty()
            && r.pending_lesson.as_ref().is_some_and(|l| l.matches_reply(&r.reply)))
            .filter(|r| !inner.memory.iter().any(|e| e.id == r.id)).cloned().collect();
        for r in recoverable {
            let mut entry = memory::Entry::from_sent(&r, false, String::new());
            if inner.memory.iter().any(|e| memory::Scope::from(&r).contains(e) && e.thread_root() == entry.thread_root()
                && e.sent_at > entry.sent_at && (e.edited || e.lesson.is_some() || e.lesson_retired)) {
                entry.lesson = None;
                entry.lesson_retired = true;
            }
            memory::record(entry, &mut inner.memory);
        }
        let core = Arc::new(Core { dir, sink, inner: Mutex::new(inner), hindsight, hindsight_io: Mutex::new(()) });
        {
            let mut inner = core.lock();
            if !inner.inbox.is_empty() { core.persist_rates(&inner); }
            if inner.inbox.iter().any(|r| r.status == status::SENT && r.pending_lesson.is_some()) {
                core.persist_memory(&mut inner);
            }
        }
        core
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn persist_config(&self, inner: &Inner) {
        if let Err(error) = write_json(&self.dir.join("dingtalk.json"), &inner.config) {
            log::warn!("dingtalk: could not save config: {error}");
        }
    }

    fn persist_inbox(&self, inner: &mut Inner) {
        if let Err(error) = self.write_inbox(inner) {
            log::warn!("dingtalk: could not save inbox: {error}");
        }
    }

    fn write_inbox(&self, inner: &mut Inner) -> Result<(), String> {
        let Inner { sending, task_busy, inbox, .. } = inner;
        model::trim_inbox_keeping(inbox, |r| r.has_active_development() || task_busy.contains(&r.id) || sending.contains_key(&r.id) || (r.status == status::SENT && r.pending_lesson.is_some()));
        write_json(&self.dir.join("dingtalk-inbox.json"), &inner.inbox)
    }

    fn persist_rates(&self, inner: &Inner) {
        if let Err(error) = write_json(&self.dir.join(RATES_FILE), &inner.rates) {
            log::warn!("dingtalk: could not save hourly limits: {error}");
        }
    }

    fn persist_facts(&self, inner: &Inner) {
        if let Err(error) = write_json(&facts::path(&self.dir), &inner.facts) {
            log::warn!("dingtalk: could not save team facts: {error}");
        }
    }

    fn persist_memory(&self, inner: &mut Inner) {
        self.persist_memory_with_inbox(inner, true);
    }

    fn persist_memory_with_inbox(&self, inner: &mut Inner, flush_inbox: bool) {
        if let Err(error) = write_json(&self.dir.join(MEMORY_FILE), &inner.memory) {
            log::warn!("dingtalk: could not save memory: {error}");
            return;
        }
        let mut acknowledged = false;
        for record in inner.inbox.iter_mut().filter(|r| r.status == status::SENT) {
            if let Some(entry) = inner.memory.iter().find(|entry| entry.id == record.id && memory::Scope::from(&*record).contains(entry)) {
                let receipt = record.memory_receipt.get_or_insert_with(Default::default);
                if receipt.writes.is_empty() {
                    receipt.writes.push(memory::ReceiptItem::new(&entry.id, "reply", entry.group_answer(), &entry.cwd));
                    if let Some(lesson) = &entry.lesson {
                        receipt.writes.push(memory::ReceiptItem::new(&entry.id, "method", &lesson.method, &entry.cwd));
                    }
                    acknowledged = true;
                }
            }
            acknowledged |= record.pending_lesson.take().is_some();
        }
        if flush_inbox && acknowledged {
            self.persist_inbox(inner);
        }
    }

    pub(crate) fn config(&self) -> Config {
        self.lock().config.clone()
    }

    #[cfg(test)]
    pub(crate) fn inbox(&self) -> Vec<Record> {
        let mut records = self.lock().inbox.clone();
        records.sort_by_key(|record| std::cmp::Reverse(record.received_at));
        records
    }

    /// 是否在替用户盯着钉钉：窗口关掉时据此决定隐藏而不是退出。
    pub(crate) fn is_active(&self) -> bool {
        let inner = self.lock();
        inner.config.enabled && matches!(inner.listener.state.as_str(), "starting" | "online")
    }

    /* -------------------------------------------------------- 配置 */

    pub(crate) fn save_config(self: &Arc<Self>, config: Config) -> Result<Config, String> {
        let (saved, restart) = {
            let mut inner = self.lock();
            let grants_access = |binding: &model::Binding, previous: &Config| {
                binding.expected_owner_computer.is_some() && !binding.owner_computer.is_empty() && previous.binding(&binding.id)
                    .is_none_or(|old| old.owner_computer != binding.owner_computer)
            };
            if config.bindings.iter().any(|b| grants_access(b, &inner.config)) {
                drop(inner);
                let (verified, owner) = self.verified_owner()?;
                if config.profile.trim() != verified.config.profile || config.dws_path.trim() != verified.config.dws_path
                    || config.bindings.iter().any(|b| grants_access(b, &verified.config) && b.owner_computer != owner) {
                    return Err("请在当前已登录的钉钉账号下开启本人电脑指令".into());
                }
                inner = verified;
            }
            let previous = &inner.config;
            let saved = config.normalized(previous)?;
            let restart = saved.profile != previous.profile || saved.dws_path != previous.dws_path;
            write_json(&self.dir.join("dingtalk.json"), &saved)?;
            if restart {
                inner.auth = None;
                inner.verified_auth = None;
            }
            inner.refresh_owner_grants(&saved, restart);
            inner.config = saved.clone();
            (saved, restart)
        };
        if restart {
            self.stop();
        }
        self.reconcile();
        let owner = self.lock().auth.as_ref().map(|(_, auth)| auth.owner_profile.clone()).unwrap_or_default();
        self.schedule_hindsight_sync(&owner);
        self.sink.changed();
        Ok(saved)
    }

    /// 收件箱里的快捷开关只写当前群的模式，避免覆盖其他设置或运行中的绑定状态。
    pub(crate) fn set_binding_mode(&self, conversation_id: &str, mode: &str) -> Result<model::Binding, String> {
        if !matches!(mode, MODE_AUTO | model::MODE_DRAFT) {
            return Err("回复模式只能是 draft 或 auto".into());
        }
        let updated = {
            let (mut inner, _owner) = self.verified_owner()?;
            let mut config = inner.config.clone();
            let binding = config.bindings.iter_mut().find(|binding| binding.conversation_id == conversation_id)
                .ok_or("这个群的绑定已经不存在")?;
            if binding.mode == mode {
                return Ok(binding.clone());
            }
            binding.mode = mode.to_string();
            let updated = binding.clone();
            write_json(&self.dir.join("dingtalk.json"), &config)?;
            inner.config = config;
            updated
        };
        self.sink.changed();
        Ok(updated)
    }

    /// 记下某个群的专属会话文件。单独一条命令：界面保存配置时不能把它冲掉。
    pub(crate) fn set_binding_session(&self, binding_id: &str, session_path: &str) -> Result<(), String> {
        {
            let (mut inner, owner) = self.verified_owner()?;
            inner.check_session_owner(session_path, binding_id, &owner)?;
            let binding = inner
                .config
                .bindings
                .iter_mut()
                .find(|binding| binding.id == binding_id)
                .ok_or("这个群的绑定已经不存在")?;
            if binding.session_path == session_path {
                return Ok(());
            }
            binding.session_path = session_path.to_string();
            binding.session_owner = owner;
            self.persist_config(&inner);
        }
        self.sink.changed();
        Ok(())
    }

    /* -------------------------------------------------------- 收件箱 */

    /// 回收因前端 WebView 刷新或异常中断滞留在 `RUNNING` 超过租约时限的普通起草记录。
    /// 正在跑长耗时开发会话（`has_development()`）、已 `steer` 挂接到仍在进行中会话的记录，或本地电脑指令不在此回收。
    fn recover_expired_leases(&self, inner: &mut Inner, now: i64) -> bool {
        let lease_ms = (inner.config.turn_timeout_secs.max(120) as i64 + 120) * 1000;
        let active_running_ids: HashSet<String> = inner
            .inbox
            .iter()
            .filter(|r| r.status == status::RUNNING)
            .map(|r| r.id.clone())
            .collect();
        let mut recovered = false;
        for row in &mut inner.inbox {
            if row.status != status::RUNNING
                || row.host_run
                || row.owner_command
                || row.has_development()
                || (!row.steered_into_id.is_empty() && active_running_ids.contains(&row.steered_into_id))
                || inner.task_busy.contains(&row.id)
                || inner.sending.contains_key(&row.id)
            {
                continue;
            }
            let Some(claimed_at) = row.claimed_at else { continue };
            if now.saturating_sub(claimed_at) < lease_ms {
                continue;
            }
            row.draft_run.clear();
            row.steered_into_id.clear();
            row.claimed_at = None;
            if row.claim_attempts < MAX_LEASE_RECOVERIES {
                row.claim_attempts += 1;
                row.status = status::QUEUED.into();
                row.notes.push(format!("起草租约超时（第 {} 次），已自动重新排队", row.claim_attempts));
            } else {
                row.status = status::NEEDS_YOU.into();
                row.needs_human = true;
                row.orbit_only = true;
                row.error = "起草租约连续超时中断，请检查会话或手动重试".into();
            }
            recovered = true;
        }
        if recovered {
            self.persist_inbox(inner);
        }
        recovered
    }

    pub(crate) fn claim_frontend(self: &Arc<Self>, busy: &[String], attempted: &[String]) -> Result<Option<Record>, String> {
        let report = self.status(false);
        let owner = report["auth"]["ownerProfile"].as_str().unwrap_or_default();
        if report["auth"]["authenticated"].as_bool() != Some(true) || owner.is_empty() {
            return Ok(None);
        }
        let now = now_ms();
        let (id, recovered) = {
            let mut inner = self.lock();
            let recovered = self.recover_expired_leases(&mut inner, now);
            let done_ids: HashSet<&str> = inner.inbox.iter()
                .filter(|r| matches!(r.status.as_str(), status::SENT | status::DRAFTED) || r.development_completed)
                .map(|r| r.id.as_str())
                .collect();
            let id = inner.inbox.iter().filter(|row| {
                row.status == status::QUEUED && row.owner_profile == owner
                    && inner.config.binding(&row.binding_id).is_some_and(|binding| binding.enabled
                        && binding.cwd == row.cwd && binding.conversation_id == row.conversation_id)
                    // 堆叠子任务等待上游依赖子任务完成开发后再认领。
                    && (row.depends_on_id.is_empty() || done_ids.contains(row.depends_on_id.as_str()))
                    // 一拆多子任务彼此使用独立 Worktree，不被同一群普通起草的 busy 阻塞。
                    && (!row.parent_id.is_empty() || !busy.contains(&row.binding_id))
                    && !attempted.contains(&row.id)
                    && !self.host_draft_eligible(&inner, row)
                    && !inner.inbox.iter().any(|running| running.status == status::RUNNING && running.host_run
                        && running.owner_profile == owner && running.binding_id == row.binding_id)
            }).min_by_key(|row| row.received_at).map(|row| row.id.clone());
            (id, recovered)
        };
        if recovered && id.is_none() {
            self.sink.changed();
        }
        id.map(|id| self.update_record(&id, RecordPatch { status: Some(status::RUNNING.into()), ..Default::default() })).transpose()
    }

    pub(crate) fn update_record(&self, id: &str, patch: RecordPatch) -> Result<Record, String> {
        self.apply_record(id, patch, None, false)
    }

    pub(crate) fn finish_draft(&self, id: &str, patch: RecordPatch, candidate: learning::Candidate, roots: &[String]) -> Result<Record, String> {
        let (origin, enabled) = {
            let inner = self.lock();
            let (record, _) = inner.draft_scope(id).ok_or("钉钉起草记录或绑定已变更")?;
            if record.session_path.is_empty() || patch.session_path.as_deref() != Some(record.session_path.as_str())
                || patch.status.as_deref() != Some(status::DRAFTED) {
                return Err("钉钉起草会话已变更".into());
            }
            (record.clone(), inner.config.memory && inner.config.learn_from_drafts && !record.owner_profile.is_empty()
                && (memory::searchable(&record.text).is_some() || !record.thread_id.is_empty()))
        };
        let lesson = enabled.then(|| learning::Lesson::capture(candidate, patch.draft.as_deref().unwrap_or_default(), &origin.cwd, roots)).flatten();
        self.apply_record(id, patch, Some((&origin, lesson)), false)
    }

    fn apply_record(&self, id: &str, patch: RecordPatch, completed: Option<(&Record, Option<learning::Lesson>)>, host: bool) -> Result<Record, String> {
        let record = {
            let (mut inner, owner) = self.verified_owner()?;
            let index = inner.inbox.iter().position(|record| record.id == id).ok_or("找不到这条消息")?;
            let unbound = &inner.inbox[index];
            if unbound.owner_profile != owner { return Err("这条消息不属于当前钉钉账号".into()); }
            if unbound.owner_command && patch.status.as_deref() != Some(status::IGNORED) {
                return Err("电脑指令由桌面直接处理。要再执行，请从原群重新发起".into());
            }
            if unbound.owner_command && unbound.status == status::RUNNING {
                return Err("桌面正在处理这条电脑指令".into());
            }
            if patch.status.as_deref() == Some(status::RUNNING)
                && !inner.config.binding(&unbound.binding_id).is_some_and(|b|
                    b.enabled && b.cwd == unbound.cwd && b.conversation_id == unbound.conversation_id)
            {
                return Err("这条消息的账号、群或项目绑定已变更".into());
            }
            if inner.sending.contains_key(id) { return Err("正在发送，请稍候".into()); }
            if let Some(run) = &patch.expected_draft_run {
                let failing = patch.status.as_deref() == Some(status::FAILED);
                let local_stop = patch.orbit_only == Some(true) && patch.status.as_deref() == Some(status::NEEDS_YOU);
                if run.is_empty() || run != &unbound.draft_run || unbound.status != status::RUNNING
                    || (!failing && !local_stop && inner.draft_scope(id).is_none()) {
                    return Err("这轮钉钉起草已结束或绑定已变更".into());
                }
            }
            if patch.status.as_deref() == Some(status::RUNNING) {
                if self.host_draft_eligible(&inner, unbound) != host {
                    return Err("这条消息的执行方式已变更，请刷新收件箱".into());
                }
                if inner.inbox.iter().any(|row| row.status == status::RUNNING
                    && (host || row.host_run) && row.owner_profile == owner && row.binding_id == unbound.binding_id) {
                    return Err("这个群已有一轮任务正在执行".into());
                }
            }
            if unbound.status == status::IGNORED && patch.status.as_deref() != Some(status::QUEUED) {
                return Err("这条消息已忽略".into());
            }
            if patch.status.as_deref() == Some(status::RUNNING) && unbound.status != status::QUEUED {
                return Err("这条消息已经由其他会话认领".into());
            }
            if patch.status.as_deref() == Some(status::SENT) { return Err("已发送状态由钉钉发送回执更新".into()); }
            if let Some(work) = &unbound.assignment {
                // 流程任务只经员工命令推进：普通 patch 只能认领、记失败、忽略或补 notes / 会话路径。
                let next = patch.status.as_deref();
                let claim = next == Some(status::RUNNING) && unbound.status == status::QUEUED && work.waiting.is_empty() && !work.finished;
                let fail = patch.expected_draft_run.is_some() && next == Some(status::NEEDS_YOU) && patch.orbit_only == Some(true);
                if !(next.is_none() || claim || fail || next == Some(status::IGNORED)) {
                    return Err("请从任务详情处理当前阶段".into());
                }
            }
            let new_scope = if unbound.status == status::UNBOUND && patch.status.as_deref() == Some(status::QUEUED) {
                let binding = inner.config.binding_for(&unbound.conversation_id).filter(|b| b.enabled)
                    .ok_or("请先为这个群选择项目")?;
                Some((binding.id.clone(), binding.cwd.clone()))
            } else {
                None
            };
            let mut record = inner.inbox[index].clone();
            if patch.status.as_deref() == Some(status::QUEUED) {
                if matches!(record.status.as_str(), status::NEEDS_YOU | status::FAILED)
                    && !record.error.trim().is_empty()
                {
                    record.last_error = record.error.trim().chars().take(400).collect();
                }
                record.base_branch_prompt = None;
                record.task_brief.clear();
                record.steered_into_id.clear();
                record.mid_turn_reply = false;
                if !record.has_development() && record.parent_id.is_empty() {
                    record.requested_base_branch = None;
                    record.requested_target_branch = None;
                }
            }
            let mut base_branch_note: Option<String> = None;
            if let Some(branch) = &patch.requested_base_branch {
                let allowed_stage = patch.orbit_only == Some(true) || patch.awaiting_confirm == Some(true);
                let is_child_task = !record.parent_id.is_empty();
                let child_preserves_branch = is_child_task
                    && record.requested_base_branch.as_deref() == Some(branch.as_str());
                if patch.expected_draft_run.is_none() || !allowed_stage
                    || record.assignment.is_some() || record.owner_command
                    || (record.has_development() && !child_preserves_branch) {
                    return Err("无法从本条需求核实指定的基线分支，请在 Orbit 中确认。".into());
                }
                if child_preserves_branch {
                    record.requested_base_branch = Some(branch.clone());
                    record.base_branch_prompt = None;
                } else {
                    let now = now_ms();
                    let release_facts = facts::active_release_branch_facts(&inner.facts, memory::Scope::from(&record), now);
                    let configured = inner.config.binding(&record.binding_id).and_then(|b| b.base_branch_for(&record.cwd));
                    let repo_info = if !record.cwd.is_empty() {
                        draft_context::discover_repo_branches(&record.cwd, configured)
                    } else {
                        None
                    };
                    let repo_branches = repo_info.as_ref().map(|info| info.branches.as_slice()).unwrap_or(&[]);
                    let repo_default = repo_info.as_ref().map(|info| info.default_branch.as_str()).filter(|s| !s.is_empty());
                    let awaiting = draft_context::awaiting_plans(&record, &inner.inbox, now);
                    let recent_texts = base_branch::recent_sender_texts(&record, &inner.inbox);
                    let ctx = base_branch::Context {
                        record: &record,
                        configured_base: configured,
                        repo_default_branch: repo_default,
                        repo_branches,
                        release_facts: &release_facts,
                        awaiting_plans: &awaiting,
                        recent_sender_texts: &recent_texts,
                    };
                    match base_branch::resolve(branch, &ctx) {
                        base_branch::Resolution::Accepted { branch: resolved, source } => {
                            record.requested_base_branch = Some(resolved.clone());
                            record.base_branch_prompt = None;
                            if !matches!(source, base_branch::BranchSource::ExplicitText | base_branch::BranchSource::ConfiguredBinding) {
                                base_branch_note = Some(format!("基线分支已核验：{resolved}（{}）", source.label()));
                            }
                        }
                        base_branch::Resolution::FallbackToDefault { fallback, reason, .. } => {
                            record.requested_base_branch = Some(fallback);
                            record.base_branch_prompt = None;
                            base_branch_note = Some(reason);
                        }
                        base_branch::Resolution::NeedsConfirmation { requested, default_base, candidates, message } => {
                            if let Some(notes) = patch.notes.clone() {
                                record.notes = notes;
                            }
                            if let Some(brief) = patch.task_brief.as_deref() {
                                record.task_brief = brief.trim().chars().take(2000).collect();
                            }
                            if let Some(confidence) = patch.confidence.filter(|c| c.is_finite()) {
                                record.confidence = Some(confidence.clamp(0.0, 1.0));
                            }
                            record.status = status::NEEDS_YOU.into();
                            record.orbit_only = true;
                            record.needs_human = true;
                            record.draft.clear();
                            record.draft_run.clear();
                            record.claimed_at = None;
                            record.host_run = false;
                            record.requested_base_branch = None;
                            record.base_branch_prompt = Some(crate::channels::record::BaseBranchPrompt {
                                requested,
                                default_branch: default_base,
                                candidates,
                            });
                            record.error = message;
                            let previous = std::mem::replace(&mut inner.inbox[index], record.clone());
                            if host {
                                if let Err(error) = write_json(&self.dir.join("dingtalk-inbox.json"), &inner.inbox) {
                                    inner.inbox[index] = previous;
                                    return Err(error);
                                }
                            } else {
                                self.persist_inbox(&mut inner);
                            }
                            drop(inner);
                            self.sink.changed();
                            return Ok(record);
                        }
                    }
                }
            }
            if let Some(target) = &patch.requested_target_branch {
                if !model::valid_branch_name(target) || target == "HEAD" {
                    return Err(format!("目标分支名无效：{target}"));
                }
                record.requested_target_branch = Some(target.clone());
            }
            if let Some(roots) = &patch.target_roots {
                record.target_roots = roots.iter().map(|r| r.trim().to_owned()).filter(|r| !r.is_empty()).collect();
            }
            if let Some((origin, lesson)) = completed {
                if inner.draft_scope(id).is_none() || origin.session_path != record.session_path || origin.owner_profile != record.owner_profile
                    || origin.cwd != record.cwd || origin.conversation_id != record.conversation_id || origin.binding_id != record.binding_id {
                    return Err("钉钉起草会话或绑定已变更".into());
                }
                record.pending_lesson = lesson.filter(|_| inner.config.memory && inner.config.learn_from_drafts);
            } else if patch.session_path.as_ref().is_some_and(|path| path != &record.session_path)
                || patch.draft.as_ref().is_some_and(|text| text != &record.draft)
                || patch.status.as_deref().is_some_and(|next| next != record.status) {
                record.pending_lesson = None;
            }
            let starting = patch.status.as_deref() == Some(status::RUNNING);
            let attaching = patch.expected_draft_run.is_some() && patch.session_path.is_some() && patch.status.is_none();
            if patch.orbit_only == Some(true) {
                record.orbit_only = true;
            } else if patch.status.as_deref() == Some(status::DRAFTED) && patch.expected_draft_run.is_some()
                && patch.needs_human == Some(false) && patch.draft.as_ref().is_some_and(|s| !s.trim().is_empty()) && !record.has_development() {
                record.orbit_only = false;
            }
            if record.orbit_only && patch.status.as_deref() == Some(status::DRAFTED) {
                return Err("该记录只在 Orbit 中处理".into());
            }
            record.apply(patch)?;
            if let Some(note) = base_branch_note {
                if !record.notes.iter().any(|existing| existing == &note) {
                    record.notes.push(note);
                }
            }
            if matches!(record.status.as_str(), status::DRAFTED | status::IGNORED) {
                record.last_error.clear();
                record.base_branch_prompt = None;
            }
            if starting {
                record.host_run = host;
                record.draft_run = uuid::Uuid::new_v4().to_string();
                record.claimed_at = Some(now_ms());
                record.development_completed = false;
                record.base_branch_prompt = None;
                if !record.has_development() && record.parent_id.is_empty() {
                    record.requested_base_branch = None;
                    record.requested_target_branch = None;
                }
                record.session_path.clear();
                record.memory_receipt = None;
            } else if record.status != status::RUNNING {
                record.host_run = false;
                record.draft_run.clear();
                record.claimed_at = None;
            }
            if attaching && !host && record.assignment.is_none() {
                inner.check_session_owner(&record.session_path, &record.binding_id, &record.owner_profile)?;
                if let Some(binding) = inner.config.bindings.iter_mut().find(|b| b.id == record.binding_id) {
                    binding.session_path.clone_from(&record.session_path);
                    binding.session_owner.clone_from(&record.owner_profile);
                    self.persist_config(&inner);
                }
            }
            if let Some((id, cwd)) = new_scope {
                record.binding_id = id;
                record.cwd = cwd;
                let now = now_ms();
                inner.rates.expire(now);
                inner.rates.observe(&record, now);
                self.persist_rates(&inner);
            }
            if record.status == status::RUNNING {
                record.thread_id = draft_context::linked_root(&record, &inner.inbox, inner.ledger_for_thread(&record));
            }
            let previous = std::mem::replace(&mut inner.inbox[index], record.clone());
            if !host
                && !record.parent_id.is_empty()
                && matches!(record.status.as_str(), status::FAILED | status::NEEDS_YOU | status::IGNORED)
            {
                let parent_id = record.parent_id.clone();
                let child_id = record.id.clone();
                let _ = self.sync_multi_task_parent(&mut inner, &parent_id, Some(&child_id), None);
            }
            if host {
                if let Err(error) = write_json(&self.dir.join("dingtalk-inbox.json"), &inner.inbox) {
                    inner.inbox[index] = previous;
                    return Err(error);
                }
            } else {
                self.persist_inbox(&mut inner);
            }
            record
        };
        self.sink.changed();
        Ok(record)
    }

    /// 清掉已经处理完的记录；`all` 时连等着你的也清。返回清了几条。
    pub(crate) fn clear_inbox(&self, all: bool) -> Result<usize, String> {
        let removed = {
            let (mut inner, owner) = self.verified_owner()?;
            let before = inner.inbox.len();
            let Inner { inbox, sending, task_busy, .. } = &mut *inner;
            inbox.retain(|record| record.owner_profile != owner || sending.contains_key(&record.id) || task_busy.contains(&record.id)
                || (record.owner_command && record.status == status::RUNNING)
                || (!all && (record.has_development() || status::is_open(&record.status))));
            self.persist_inbox(&mut inner);
            before - inner.inbox.len()
        };
        self.sink.changed();
        Ok(removed)
    }

    /// 删掉一条记录（不管什么状态）。
    pub(crate) fn remove_record(&self, id: &str) -> Result<(), String> {
        {
            let (mut inner, owner) = self.verified_owner()?;
            if !inner.inbox.iter().any(|r| r.id == id && r.owner_profile == owner) {
                return Err("当前钉钉账号下找不到这条消息".into());
            }
            if inner.sending.contains_key(id) { return Err("正在发送，请稍候".into()); }
            if inner.task_busy.contains(id) { return Err("开发任务正在操作，请稍候".into()); }
            if inner.inbox.iter().any(|r| r.id == id && r.owner_command && r.status == status::RUNNING) {
                return Err("电脑指令正在执行，请稍候".into());
            }
            let before = inner.inbox.len();
            inner.inbox.retain(|record| record.id != id);
            if inner.inbox.len() == before {
                return Err("找不到这条消息".into());
            }
            self.persist_inbox(&mut inner);
        }
        self.sink.changed();
        Ok(())
    }

    /* -------------------------------------------------------- 记忆 */

    #[cfg(test)]
    fn recall(&self, query: &str, cwd: &str, conversation_id: &str, limit: usize) -> Vec<memory::Hit> {
        let inner = self.lock();
        if !inner.config.memory {
            return Vec::new();
        }
        memory::recall(query, memory::Scope { owner: tests::OWNER, cwd, group: conversation_id }, &inner.memory, limit, "", "")
    }

    #[cfg(test)]
    fn recall_for_draft(self: &Arc<Self>, id: &str) -> memory::Recall {
        self.recall_for_draft_with_roots(id, &[])
    }

    pub(crate) fn recall_for_draft_with_roots(self: &Arc<Self>, id: &str, roots: &[String]) -> memory::Recall {
        let (record, query, project_bank, personal_bank, recall_project, recall_personal) = {
            let inner = self.lock();
            let Some((record, binding)) = inner.draft_scope(id).filter(|(record, _)| !record.owner_profile.is_empty()) else {
                return memory::Recall::default();
            };
            let reviews = inner.reviews(record);
            let thread = draft_context::turns(record, &inner.inbox, inner.ledger_for_thread(record), &reviews);
            let quoted = reviews.by_message(&record.quoted_message_id).unwrap_or(&record.quoted);
            let query = draft_context::query(record, &thread, quoted);
            let project_bank = hindsight::bank_id(&record.owner_profile, &record.cwd, &record.conversation_id);
            let personal_bank = hindsight::personal_bank_id(&record.owner_profile);
            let has_index = |bank| inner.hindsight_index.get(bank).is_some_and(|state| state.indexed_count() > 0);
            let recall_project = inner.config.memory && binding.hindsight && has_index(&project_bank);
            let recall_personal = inner.config.memory && inner.config.hindsight_personal && has_index(&personal_bank);
            (record.clone(), query, project_bank, personal_bank, recall_project, recall_personal)
        };
        let mut work = self.work_ledger(&record);
        // 扫描各绑定仓库真实存在的活跃分支（锁外只读 git for-each-ref，不碰工作区）。
        let repo_branches = {
            let (binding, release_facts) = {
                let inner = self.lock();
                (
                    inner.config.binding(&record.binding_id).cloned(),
                    facts::active_release_branch_facts(&inner.facts, memory::Scope::from(&record), now_ms()),
                )
            };
            let mut dirs = vec![record.cwd.clone()];
            for extra in roots {
                if !extra.trim().is_empty() && !dirs.iter().any(|d| d == extra) {
                    dirs.push(extra.clone());
                }
            }
            dirs.iter()
                .enumerate()
                .filter_map(|(index, dir)| {
                    let configured = binding.as_ref().and_then(|b| b.base_branch_for(dir));
                    let mut info = draft_context::discover_repo_branches(dir, configured)?;
                    if info.configured_base.is_empty() && index == 0 {
                        if let Some(fact_default) = base_branch::default_from_facts(&release_facts, &info.branches) {
                            info.configured_base = fact_default;
                        }
                    }
                    Some(info)
                })
                .collect::<Vec<_>>()
        };
        // 群聊上下文（最近几条 + 这条 @ 的前后 + 更早的相关片段）：每轮都拉，不管有没有引用。
        // 拉不到就记一笔，不静默成「没有片段」。
        let chat_window = {
            let inner = self.lock();
            inner.config.chat_window()
        };
        let (mut recent, context_notes) = if record.conversation_id.is_empty() || chat_window.is_off() {
            (Vec::new(), Vec::new())
        } else {
            match self.context_as(&record.conversation_id, chat_window.fetch(), &record.message_id, &record.owner_profile) {
                Ok(recent) => (recent, Vec::new()),
                Err(error) => (Vec::new(), vec![format!("群聊记录没拉到：{error}")]),
            }
        };
        let (project_hits, personal_hits) = if !query.is_empty() {
            self.schedule_hindsight_sync(&record.owner_profile);
            self.recall_hindsight(
                &query, &record.cwd, recall_project.then_some(project_bank.as_str()), recall_personal.then_some(personal_bank.as_str()),
            )
        } else {
            Default::default()
        };

        let candidates = {
            let inner = self.lock();
            if inner.config.memory && inner.config.learn_from_drafts && !query.is_empty() {
                let ids = project_hits.lesson_ids(inner.hindsight_index.get(&project_bank));
                learning::candidates(&query, memory::Scope::from(&record), draft_context::root(&record), &inner.memory, &ids)
            } else { Vec::new() }
        };
        let lessons = learning::resolve(candidates, &record.cwd, roots);

        // Clearing memory or changing a binding can race external calls.
        let mut inner = self.lock();
        let Some((current, binding)) = inner.draft_scope(id).filter(|(current, _)| {
            record.draft_run == current.draft_run && record.binding_id == current.binding_id
                && memory::Scope::from(&record).matches(&current.owner_profile, &current.cwd, &current.conversation_id)
        }) else {
            return memory::Recall::default();
        };
        let scope = memory::Scope::from(current);
        let reviews = inner.reviews(current);
        let thread = draft_context::turns(current, &inner.inbox, inner.ledger_for_thread(current), &reviews);
        let correction = reviews.by_message(&current.quoted_message_id);
        let final_query = draft_context::query(current, &thread, correction.unwrap_or(&current.quoted));
        let same_query = final_query == query;
        let query = final_query;
        let quoted = correction.map(draft_context::review_notice).unwrap_or_else(|| current.quoted.clone());
        reviews.update_work(&mut work);
        for line in recent.iter_mut().filter(|line| !line.message_id.is_empty()) {
            if let Some(text) = reviews.by_message(&line.message_id) {
                line.sender = "我（数字员工回复）".into();
                line.text = draft_context::review_notice(text);
            } else if inner.inbox.iter().any(|r| r.reply_message_id == line.message_id && scope.matches(&r.owner_profile, &r.cwd, &r.conversation_id))
                || inner.memory.iter().any(|e| e.reply_message_id == line.message_id && scope.contains(e)) {
                line.sender = "我（数字员工回复）".into();
            }
        }
        let context = draft_context::chat_window(recent, Some(current.created_at), &query, chat_window);
        let history_reviews = if binding.session_path.is_empty() { Vec::new() } else { reviews.history_notices(&query) };
        let publications = task_context::publication_candidates(&inner, current);
        let now = now_ms();
        let team_facts = facts::recall(&inner.facts, scope, &query, now);
        let awaiting_plans = draft_context::awaiting_plans(current, &inner.inbox, now);
        let mut result = memory::Recall {
            thread,
            context,
            work,
            quoted,
            history_reviews,
            publications,
            team_facts,
            repo_branches,
            awaiting_plans,
            last_error: current.last_error.clone(),
            notes: context_notes,
            ..memory::Recall::default()
        };
        result.evolved_skills = self.evolved_skills(current);
        match self.workflow_candidates(current) {
            Ok(workflows) => result.workflows = workflows,
            Err(error) => result.notes.push(error),
        }
        match super::persona::read(&self.dir, &current.owner_profile) {
            Ok(persona) if !persona.is_empty() => result.persona = Some(persona),
            Err(error) => result.notes.push(error),
            _ => {}
        }
        if !inner.config.memory || current.owner_profile.is_empty() || query.is_empty() {
            return result;
        }
        let root = draft_context::root(current);
        if same_query && inner.config.learn_from_drafts {
            result.lessons = lessons.into_iter().filter_map(|(candidate, mut hit)| {
                if candidate.semantic_only && !binding.hindsight { return None; }
                let entry = inner.memory.iter().find(|e| e.id == candidate.id && e.owner_profile == scope.owner
                    && e.lesson.as_ref() == Some(&candidate.lesson))?;
                if scope.contains(entry) { hit.source_id = Some(entry.id.clone()); }
                Some(hit)
            }).collect();
        }
        if same_query && inner.config.hindsight_personal {
            result.personal = personal_hits.personal_notes(scope.owner, &inner.memory, inner.hindsight_index.get(&personal_bank));
        }
        if result.personal.len() < memory::PERSONAL_HITS {
            for note in memory::recall_personal(&query, scope.owner, &inner.memory) {
                if !result.personal.contains(&note) { result.personal.push(note); }
                if result.personal.len() == memory::PERSONAL_HITS { break; }
            }
        }
        let mut local = memory::recall(&query, scope, &inner.memory, memory::DEFAULT_HITS, root, &current.sender_id);
        for hit in &mut local {
            let entry = &mut hit.entry;
            if entry.group_correction.is_some() { entry.answer.clear(); }
            if entry.quoted.is_empty() { continue; }
            let id = if entry.quoted_message_id.is_empty() {
                inner.inbox.iter().find(|r| r.id == entry.id && scope.matches(&r.owner_profile, &r.cwd, &r.conversation_id))
                    .map_or("", |r| r.quoted_message_id.as_str())
            } else { entry.quoted_message_id.as_str() };
            if let Some(text) = reviews.by_message(id) {
                entry.quoted = draft_context::review_notice(text);
            } else if id.is_empty() && !entry.thread_id.is_empty() {
                // Older ledger entries lack the quoted ID once their inbox row is cleared.
                // The quote is optional context; its original source cannot be verified.
                entry.quoted.clear();
            }
        }
        if same_query && binding.hindsight {
            result.facts = project_hits.project_facts(scope, &inner.memory, inner.hindsight_index.get(&project_bank), &local, root);
        }
        if result.facts.is_empty() {
            result.replies = local;
        } else {
            // Newly corrected text and fresh unindexed local replies remain visible even while Hindsight sync is pending.
            let indexed_docs = match inner.hindsight_index.get(&project_bank) {
                Some(hindsight::BankIndex::Project(project)) => Some(&project.indexed),
                _ => None,
            };
            let mut merged: Vec<_> = local.iter().filter(|hit| {
                let covered = result.facts.iter().any(|fact| {
                    fact.source_id == hit.entry.id
                        || fact.supporting_ids.iter().any(|sid| sid == &hit.entry.id)
                });
                if hit.entry.group_correction.is_some() {
                    return !result.facts.iter().any(|fact| fact.corrected && fact.source_id == hit.entry.id);
                }
                !covered && indexed_docs.is_none_or(|ids| !ids.contains(hit.entry.project_document()))
            }).map(|hit| memory::Fact {
                text: hindsight::clean(hit.entry.group_answer(), scope.cwd, 400),
                source_id: hit.entry.id.clone(),
                corrected: hit.entry.group_correction.is_some(),
                supporting_ids: Vec::new(),
                sent_at: hit.entry.sent_at,
                edited: hit.entry.edited,
            }).filter(|fact| !fact.text.trim().is_empty()).collect();
            merged.append(&mut result.facts);
            merged.truncate(memory::DEFAULT_HITS);
            result.facts = merged;
        }
        let reads = memory::read_receipts(&result, scope, &inner.memory);
        let injected: Vec<crate::channels::record::InjectedSkillRef> = result
            .evolved_skills
            .iter()
            .map(|skill| crate::channels::record::InjectedSkillRef {
                skill_id: skill.id.clone(),
                version: skill.version,
            })
            .collect();
        if !reads.is_empty() || !injected.is_empty() {
            if let Some(row) = inner.inbox.iter_mut().find(|row| row.id == id) {
                if !reads.is_empty() {
                    row.memory_receipt.get_or_insert_with(Default::default).reads = reads;
                }
                if !injected.is_empty() {
                    row.injected_skills = injected;
                }
                self.persist_inbox(&mut inner);
            }
        }
        result
    }

    /// 本群最近的工作，正在开发的那几条补上当前分支和开发会话的最新进度。读文件、跑 git
    /// 都在锁外：开发会话的文件可能不小。
    fn work_ledger(&self, record: &Record) -> Vec<draft_context::WorkItem> {
        let items = {
            let inner = self.lock();
            let quoted_task = task_route::quoted_development(record, &inner.inbox).map(Record::development_id);
            draft_context::work(record, &inner.inbox, quoted_task)
        };
        items
            .into_iter()
            .map(|mut item| {
                if item.state == "开发中" && !item.session_path.is_empty() {
                    if let Some(text) = crate::sessions::last_assistant_text(Path::new(&item.session_path)) {
                        let flat: String = text.trim().chars().take(400).collect();
                        item.progress = flat.replace('\n', " ");
                    }
                }
                item
            })
            .collect()
    }

    fn recall_hindsight(
        &self, query: &str, cwd: &str, project: Option<&str>, personal: Option<&str>,
    ) -> (hindsight::RecallResponse, hindsight::RecallResponse) {
        if project.is_none() && personal.is_none() {
            return Default::default();
        }
        let query = hindsight::clean(query, cwd, 1600);
        if memory::searchable(&query).is_none() {
            return Default::default();
        }
        let recall = |bank, kind| match self.hindsight.recall(bank, kind, &query) {
            Ok(hits) => hits,
            Err(error) => {
                log::debug!("dingtalk: using local recall: {error}");
                hindsight::RecallResponse::default()
            }
        };
        match (project, personal) {
            (Some(project), Some(personal)) => thread::scope(|scope| {
                let personal = scope.spawn(|| recall(personal, hindsight::BankKind::Personal));
                (recall(project, hindsight::BankKind::Project), personal.join().unwrap_or_default())
            }),
            (Some(project), None) => (recall(project, hindsight::BankKind::Project), Default::default()),
            (None, Some(personal)) => (Default::default(), recall(personal, hindsight::BankKind::Personal)),
            (None, None) => Default::default(),
        }
    }

    /// 合并进行中的写入请求。即使用户在索引途中改了经验，也会再读一次本地账本。
    pub(crate) fn schedule_hindsight_sync(self: &Arc<Self>, owner: &str) {
        if owner.is_empty() { return; }
        {
            let mut inner = self.lock();
            let personal_bank = hindsight::personal_bank_id(owner);
            let enabled = inner.config.memory && (inner.config.hindsight_personal
                || inner.config.bindings.iter().any(|binding| binding.enabled && binding.hindsight));
            if !enabled && !inner.hindsight_index.contains_key(&personal_bank)
                && !inner.hindsight_index.values().any(|state| matches!(state, hindsight::BankIndex::Project(_))) { return; }
            inner.hindsight_pending.insert(owner.into());
            if inner.hindsight_syncing { return; }
            inner.hindsight_syncing = true;
        }
        let core = self.clone();
        thread::spawn(move || loop {
            let owner = {
                let mut inner = core.lock();
                let Some(owner) = inner.hindsight_pending.iter().next().cloned() else {
                    inner.hindsight_syncing = false;
                    break;
                };
                inner.hindsight_pending.remove(&owner);
                owner
            };
            let _sync = core.hindsight_io.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            let personal = core.sync_hindsight_personal(&owner);
            let project = core.sync_hindsight_batch(&owner);
            let indexed_batch = matches!(project, Ok(true));
            let error = personal.and(project).err();
            if let Some(error) = &error {
                log::warn!("dingtalk: memory sync failed: {error}");
            }
            let mut inner = core.lock();
            if indexed_batch {
                inner.hindsight_pending.insert(owner);
            }
            if inner.hindsight_error != error {
                inner.hindsight_error = error;
                drop(inner);
                core.sink.changed();
            }
        });
    }

    /// Whether a batch was indexed. The worker rechecks the ledger between batches.
    fn purge_project_batch(&self, owner: &str) -> Result<bool, String> {
        let removals = {
            let inner = self.lock();
            let live: HashMap<_, _> = inner.memory.iter().map(|e| (e.id.as_str(), e)).collect();
            let mut batch = Vec::new();
            for (bank, state) in &inner.hindsight_index {
                let hindsight::BankIndex::Project(state) = state else { continue };
                for id in state.indexed.union(&state.pending) {
                    let source = live.get(id.as_str()).or_else(|| id.rsplit_once("-fix-").and_then(|(origin, _)| live.get(origin)));
                    let obsolete = match source {
                        None => true,
                        Some(entry) => entry.owner_profile == owner
                            && (entry.project_document() != id || (entry.lesson_retired && !entry.reusable())),
                    };
                    if obsolete { batch.push((bank.clone(), id.clone())); }
                    if batch.len() == hindsight::SYNC_BATCH { break; }
                }
                if batch.len() == hindsight::SYNC_BATCH { break; }
            }
            batch
        };
        if removals.is_empty() { return Ok(false); }
        for (bank, id) in &removals { self.hindsight.delete_document(bank, id)?; }
        let mut inner = self.lock();
        let mut index = inner.hindsight_index.clone();
        for (bank, id) in removals {
            if let Some(hindsight::BankIndex::Project(state)) = index.get_mut(&bank) {
                state.pending.remove(&id);
                state.indexed.remove(&id);
            }
        }
        self.save_hindsight_index(&mut inner, index)?;
        Ok(true)
    }

    fn sync_hindsight_batch(&self, owner: &str) -> Result<bool, String> {
        if owner.is_empty() { return Ok(false); }
        if self.purge_project_batch(owner)? { return Ok(true); }
        let (bank, entries) = {
            let mut inner = self.lock();
            if !inner.config.memory || owner.is_empty() { return Ok(false); }
            let pending = inner.config.bindings.iter().filter(|b| b.enabled && b.hindsight).find_map(|binding| {
                let scope = memory::Scope { owner, cwd: &binding.cwd, group: &binding.conversation_id };
                let bank = hindsight::bank_id(owner, scope.cwd, scope.group);
                let uploaded = match inner.hindsight_index.get(&bank) {
                    Some(hindsight::BankIndex::Project(state)) => Some(&state.indexed),
                    _ => None,
                };
                let mut entries: Vec<_> = inner.memory.iter().filter(|entry| {
                    (entry.reusable() || (inner.config.learn_from_drafts && entry.lesson.is_some())) && scope.contains(entry)
                        && uploaded.is_none_or(|ids| !ids.contains(entry.project_document()))
                }).collect();
                entries.sort_by_key(|entry| std::cmp::Reverse(entry.sent_at));
                entries.truncate(hindsight::SYNC_BATCH);
                (!entries.is_empty()).then(|| (bank, entries.into_iter().cloned().collect::<Vec<_>>()))
            });
            let Some((bank, entries)) = pending else { return Ok(false); };
            // Register the bank before I/O so a timed-out retain can still be cleared later.
            let mut index = inner.hindsight_index.clone();
            let state = index.entry(bank.clone()).or_insert_with(|| hindsight::BankIndex::Project(Default::default()));
            let hindsight::BankIndex::Project(state) = state else { return Err("钉钉项目索引记录无效".into()); };
            state.pending.extend(entries.iter().map(|e| e.project_document().to_owned()));
            self.save_hindsight_index(&mut inner, index)?;
            (bank, entries)
        };
        self.hindsight.retain(&bank, &entries)?;
        {
            let mut inner = self.lock();
            let mut index = inner.hindsight_index.clone();
            let Some(hindsight::BankIndex::Project(ids)) = index.get_mut(&bank) else {
                return Err("钉钉项目索引记录已变更".into());
            };
            for entry in entries {
                ids.pending.remove(entry.project_document());
                ids.indexed.insert(entry.project_document().to_owned());
            }
            self.save_hindsight_index(&mut inner, index)?;
        }
        self.sink.changed();
        Ok(true)
    }

    fn save_hindsight_index(&self, inner: &mut Inner, index: hindsight::Index) -> Result<(), String> {
        write_json(&self.dir.join(HINDSIGHT_INDEX_FILE), &index)?;
        inner.hindsight_index = index;
        Ok(())
    }

    fn sync_hindsight_personal(&self, owner: &str) -> Result<(), String> {
        if owner.is_empty() { return Ok(()); }
        let bank = hindsight::personal_bank_id(owner);
        loop {
            let (removed, updates) = {
                let mut inner = self.lock();
                let enabled = inner.config.memory && inner.config.hindsight_personal;
                if !enabled && !inner.hindsight_index.contains_key(&bank) { return Ok(()); }
                let mut index = inner.hindsight_index.clone();
                let state = index.entry(bank.clone()).or_insert_with(|| hindsight::BankIndex::Personal(HashMap::new()));
                let hindsight::BankIndex::Personal(revisions) = state else {
                    return Err("钉钉个人经验索引记录无效".into());
                };
                let notes: HashMap<_, _> = inner.memory.iter()
                    .filter(|entry| entry.owner_profile == owner && !entry.personal_note.is_empty())
                    .map(|entry| (entry.id.as_str(), entry.personal_note.as_str())).collect();
                let removed: Vec<_> = revisions.iter().filter_map(|(id, saved_revision)| {
                    let Some(note) = notes.get(id.as_str()) else { return Some(id.clone()); };
                    let obsolete = !enabled && saved_revision.as_deref() != Some(hindsight::personal_revision(note).as_str());
                    obsolete.then(|| id.clone())
                }).take(hindsight::SYNC_BATCH).collect();
                let mut updates = Vec::new();
                if enabled {
                    for (id, note) in notes {
                        let revision = hindsight::personal_revision(note);
                        if revisions.get(id).and_then(Option::as_deref) != Some(revision.as_str()) {
                            updates.push((id.to_string(), note.to_string(), revision));
                            if updates.len() == hindsight::SYNC_BATCH { break; }
                        }
                    }
                }
                if removed.is_empty() && updates.is_empty() { return Ok(()); }
                // A lost acknowledgement also makes the previous version uncertain.
                // Persist that state before either a replacement or a deletion.
                for id in removed.iter().chain(updates.iter().map(|(id, _, _)| id)) {
                    revisions.insert(id.clone(), None);
                }
                self.save_hindsight_index(&mut inner, index)?;
                (removed, updates)
            };
            for id in &removed { self.hindsight.delete_document(&bank, id)?; }
            if !updates.is_empty() {
                let payload: Vec<_> = updates.iter().map(|(id, note, rev)| (id.as_str(), note.as_str(), rev.as_str())).collect();
                self.hindsight.retain_personal(&bank, &payload)?;
            }
            {
                let mut inner = self.lock();
                let mut index = inner.hindsight_index.clone();
                let Some(hindsight::BankIndex::Personal(revisions)) = index.get_mut(&bank) else {
                    return Err("钉钉个人经验索引记录已变更".into());
                };
                for id in removed { revisions.remove(&id); }
                revisions.extend(updates.into_iter().map(|(id, _, version)| (id, Some(version))));
                self.save_hindsight_index(&mut inner, index)?;
            }
            self.sink.changed();
        }
    }

    fn verified_owner(&self) -> Result<(MutexGuard<'_, Inner>, String), String> {
        let config = self.config();
        let dws = dws::resolve(&config.dws_path, &self.dir)?;
        let binary_meta = std::fs::metadata(&dws.path).ok();
        let mtime = binary_meta.as_ref().and_then(|m| m.modified().ok());
        let cacheable = binary_meta.as_ref().is_some_and(|m| m.len() >= REAL_BINARY_MIN_BYTES);
        if cacheable {
            let inner = self.lock();
            if inner.config.profile == config.profile && inner.config.dws_path == config.dws_path {
                if let Some((at, cached_path, cached_mtime, cached_profile, cached_owner)) = &inner.verified_auth {
                    if at.elapsed() < AUTH_VERIFY_TTL
                        && cached_path == &dws.path
                        && *cached_mtime == mtime
                        && cached_profile == &config.profile
                        && !cached_owner.is_empty()
                    {
                        let owner = cached_owner.clone();
                        return Ok((inner, owner));
                    }
                }
            }
        }
        let owner = authenticated_owner(&dws.path, &config.profile);
        if owner.is_empty() {
            return Err("请先登录钉钉，确认当前账号".into());
        }
        let mut inner = self.lock();
        if inner.config.profile != config.profile || inner.config.dws_path != config.dws_path {
            return Err("钉钉账号设置已变更".into());
        }
        if cacheable {
            inner.verified_auth = Some((Instant::now(), dws.path, mtime, config.profile, owner.clone()));
        }
        Ok((inner, owner))
    }

    pub(crate) fn list_team_facts(&self, binding_id: &str) -> Result<Vec<facts::TeamFact>, String> {
        let (inner, owner) = self.verified_owner()?;
        let binding = inner.config.binding(binding_id).ok_or("找不到群绑定")?;
        let scope = memory::Scope { owner: &owner, cwd: &binding.cwd, group: &binding.conversation_id };
        let now = now_ms();
        let mut list: Vec<_> = inner
            .facts
            .iter()
            .filter(|f| f.is_active(now) && f.owner_profile == scope.owner && f.cwd == scope.cwd && (f.conversation_id == scope.group || f.conversation_id == "*"))
            .cloned()
            .collect();
        list.sort_by_key(|f| std::cmp::Reverse(f.updated_at));
        Ok(list)
    }

    pub(crate) fn upsert_team_fact(&self, binding_id: &str, input: facts::FactUpsert, source_id: Option<&str>) -> Result<facts::TeamFact, String> {
        let saved = {
            let (mut inner, owner) = self.verified_owner()?;
            let binding = inner.config.binding(binding_id).ok_or("找不到群绑定")?.clone();
            let scope = memory::Scope { owner: &owner, cwd: &binding.cwd, group: &binding.conversation_id };
            let saved = facts::upsert(&mut inner.facts, scope, input, "owner", source_id.unwrap_or(""), now_ms())?;
            self.persist_facts(&inner);
            saved
        };
        self.sink.changed();
        Ok(saved)
    }

    pub(crate) fn remove_team_fact(&self, id: &str) -> Result<bool, String> {
        let removed = {
            let (mut inner, owner) = self.verified_owner()?;
            let removed = facts::remove(&mut inner.facts, &owner, id);
            if removed {
                self.persist_facts(&inner);
            }
            removed
        };
        if removed {
            self.sink.changed();
        }
        Ok(removed)
    }

    /// 起草/群聊过程中提取的结构化动态事实（`FACT_LEARN:`），仅对主人或群授权 `lead_senders` 发言自动落盘。
    pub(crate) fn learn_facts_from_record(&self, id: &str, lines: &[String]) -> Result<usize, String> {
        if lines.is_empty() {
            return Ok(0);
        }
        let saved = {
            let (mut inner, owner) = self.verified_owner()?;
            let Some(record) = inner.inbox.iter().find(|r| r.id == id && r.owner_profile == owner).cloned() else {
                return Ok(0);
            };
            if record.status == status::IGNORED || record.needs_human {
                return Ok(0);
            }
            let Some(binding) = inner.config.binding(&record.binding_id).filter(|b| b.enabled).cloned() else {
                return Ok(0);
            };
            let me = inner.auth.as_ref()
                .filter(|(_, auth)| auth.owner_profile == owner)
                .map(|(_, auth)| auth.user_name.as_str())
                .unwrap_or("");
            let is_owner_sender = !me.is_empty() && me == record.sender;
            let is_lead = binding.lead_senders.contains(&record.sender_id) || is_owner_sender;
            let authority = if is_lead { "lead" } else { "verified" };
            let scope = memory::Scope::from(&record);
            let now = now_ms();
            let mut count = 0usize;
            for raw in lines.iter().take(4) {
                let Some(input) = facts::parse_learned_line(raw) else { continue };
                // 默认拒绝普通群友自动改写发版基线分支：仅当发送人是群授权负责人或账号本人时放行。
                if input.category == facts::FactCategory::ReleaseBranch && !is_lead {
                    continue;
                }
                if facts::upsert(&mut inner.facts, scope, input, authority, &record.id, now).is_ok() {
                    count += 1;
                }
            }
            if count > 0 {
                self.persist_facts(&inner);
            }
            count
        };
        if saved > 0 {
            self.sink.changed();
        }
        Ok(saved)
    }

    pub(crate) fn persona(&self, expected_owner: &str, update: Option<super::persona::Persona>) -> Result<super::persona::Persona, String> {
        let (_guard, owner) = self.verified_owner()?;
        if expected_owner != owner { return Err("钉钉账号已变更，请重新打开分身设置".into()); }
        let previous = super::persona::read(&self.dir, &owner)?;
        let Some(update) = update else { return Ok(previous) };
        let saved = update.updated(&previous)?;
        if saved != previous {
            std::fs::create_dir_all(self.dir.join("dingtalk-personas")).map_err(|error| error.to_string())?;
            write_json(&super::persona::path(&self.dir, &owner), &saved)?;
        }
        Ok(saved)
    }

    fn memory_owner(&self) -> Result<(MutexGuard<'_, Inner>, String), String> {
        let (inner, owner) = self.verified_owner()?;
        if !inner.config.memory { return Err("请在当前钉钉账号下开启项目记忆".into()); }
        Ok((inner, owner))
    }

    pub(crate) fn learned_method(self: &Arc<Self>, id: &str, withdraw: bool) -> Result<Option<String>, String> {
        let (mut inner, owner) = self.memory_owner()?;
        let index = inner.memory.iter().position(|e| e.id == id && e.owner_profile == owner).ok_or("当前钉钉账号下找不到这条已发问答")?;
        let Some(lesson) = &inner.memory[index].lesson else { return Ok(None) };
        if !withdraw { return Ok(Some(format!("{}\n{}", lesson.method, lesson.references().join("、")))); }
        let mut saved = inner.memory.clone();
        saved[index].lesson = None;
        saved[index].lesson_retired = true;
        write_json(&self.dir.join(MEMORY_FILE), &saved)?;
        inner.memory = saved;
        drop(inner);
        self.schedule_hindsight_sync(&owner);
        self.sink.changed();
        Ok(None)
    }

    pub(crate) fn group_correction(self: &Arc<Self>, id: &str, binding_id: &str, text: Option<String>) -> Result<Option<String>, String> {
        let (mut inner, owner) = self.memory_owner()?;
        let binding = inner.config.binding(binding_id).ok_or("找不到这条记忆的群绑定")?;
        let scope = memory::Scope { owner: &owner, cwd: &binding.cwd, group: &binding.conversation_id };
        let index = inner.memory.iter().position(|e| e.id == id && scope.contains(e)).ok_or("本群项目账本中找不到这条问答")?;
        let existing = inner.memory[index].group_correction.as_ref().map(|c| c.text.clone());
        let Some(text) = text else { return Ok(existing); };
        let text = text.trim();
        if text.chars().count() > 1000 { return Err("群记忆更正最多 1000 字".into()); }
        let cleaned = hindsight::clean(text, &binding.cwd, 1000);
        if !text.is_empty() && memory::searchable(&cleaned).is_none() { return Err("请填写具体的更正结论".into()); }
        if existing.as_ref() == Some(&cleaned) { return Ok(existing); }
        let mut saved = inner.memory.clone();
        let entry = &mut saved[index];
        entry.group_correction = Some(memory::GroupCorrection {
            text: cleaned.clone(), document_id: format!("{}-fix-{}", entry.id, uuid::Uuid::new_v4()),
        });
        if entry.lesson.take().is_some() { entry.lesson_retired = true; }
        let (recalled_ids, injected_skills) = inner
            .inbox
            .iter()
            .find(|r| r.id == id)
            .map(|r| {
                let ids = r
                    .memory_receipt
                    .as_ref()
                    .map(|rec| rec.reads.iter().map(|item| item.source_id.clone()).collect::<Vec<_>>())
                    .unwrap_or_default();
                (ids, r.injected_skills.clone())
            })
            .unwrap_or_default();
        memory::observe_recall_correction(&recalled_ids, &mut saved);
        write_json(&self.dir.join(MEMORY_FILE), &saved)?;
        inner.memory = saved;
        drop(inner);
        self.record_correction_telemetry(&owner, &injected_skills);
        self.schedule_hindsight_sync(&owner);
        self.sink.changed();
        Ok(Some(cleaned))
    }

    pub(crate) fn personal_note(self: &Arc<Self>, id: &str, note: Option<String>) -> Result<String, String> {
        let (mut inner, owner) = self.memory_owner()?;
        let index = inner.memory.iter().position(|entry| entry.id == id && entry.owner_profile == owner)
            .ok_or("当前钉钉账号下找不到这条已发问答")?;
        let entry = &inner.memory[index];
        let Some(note) = note else { return Ok(entry.personal_note.clone()); };
        let note = note.trim();
        if note.chars().count() > 1000 {
            return Err("个人经验最多 1000 字".into());
        }
        let cleaned = hindsight::clean(note, &entry.cwd, 1000);
        if !note.is_empty() && memory::searchable(&cleaned).is_none() {
            return Err("请写下以后可复用的具体结论".into());
        }
        let mut saved = inner.memory.clone();
        saved[index].personal_note = cleaned.clone();
        write_json(&self.dir.join(MEMORY_FILE), &saved)?;
        inner.memory = saved;
        drop(inner);
        self.schedule_hindsight_sync(&owner);
        self.sink.changed();
        Ok(cleaned)
    }

    pub(crate) fn clear_memory(&self) -> Result<usize, String> {
        let _sync = self.hindsight_io.try_lock().map_err(|_| "记忆正在同步，请稍后再清空".to_string())?;
        let (owner, banks) = {
            let (inner, owner) = self.verified_owner()?;
            let mut owner_banks = std::collections::HashSet::new();
            owner_banks.insert(hindsight::personal_bank_id(&owner));
            for entry in inner.memory.iter().filter(|e| e.owner_profile.is_empty() || e.owner_profile == owner) {
                owner_banks.insert(hindsight::bank_id(&owner, &entry.cwd, &entry.conversation_id));
            }
            for binding in &inner.config.bindings {
                owner_banks.insert(hindsight::bank_id(&owner, &binding.cwd, &binding.conversation_id));
            }
            let banks: Vec<_> = inner.hindsight_index.keys().filter(|k| owner_banks.contains(*k)).cloned().collect();
            (owner, banks)
        };
        let mut remote_error: Option<String> = None;
        for bank in &banks {
            if let Err(error) = self.hindsight.delete_bank(bank) {
                log::warn!("dingtalk: best-effort hindsight bank delete failed for {bank}: {error}");
                remote_error.get_or_insert(error);
            }
        }
        let count = {
            let mut inner = self.lock();
            let mut inbox = inner.inbox.clone();
            for r in inbox.iter_mut().filter(|r| r.owner_profile.is_empty() || r.owner_profile == owner) {
                r.pending_lesson = None;
                r.learned_method = false;
            }
            write_json(&self.dir.join("dingtalk-inbox.json"), &inbox)?;
            inner.inbox = inbox;
            let mut remaining = Vec::with_capacity(inner.memory.len());
            let mut removed = 0usize;
            for entry in &inner.memory {
                if entry.owner_profile.is_empty() || entry.owner_profile == owner {
                    removed += 1;
                } else {
                    remaining.push(entry.clone());
                }
            }
            write_json(&self.dir.join(MEMORY_FILE), &remaining)?;
            inner.memory = remaining;
            let mut next_index = inner.hindsight_index.clone();
            for bank in &banks {
                next_index.remove(bank);
            }
            write_json(&self.dir.join(HINDSIGHT_INDEX_FILE), &next_index)?;
            inner.hindsight_index = next_index;
            inner.hindsight_error = remote_error;
            removed
        };
        self.sink.changed();
        Ok(count)
    }

    /// 一个群（当前账号 + 绑定的项目 + 群）在账本里的已发问答，给 agent 整理记忆用（取最新 200 条，按时间升序返回）。
    pub(crate) fn memory_entries(self: &Arc<Self>, binding_id: &str) -> Result<Vec<memory::Entry>, String> {
        let (inner, owner) = self.verified_owner()?;
        let binding = inner.config.binding(binding_id).ok_or("找不到群绑定")?;
        let scope = memory::Scope { owner: &owner, cwd: &binding.cwd, group: &binding.conversation_id };
        let mut entries: Vec<_> = inner.memory.iter().filter(|entry| scope.contains(entry) && entry.personal_note.is_empty() && entry.group_correction.is_none()).cloned().collect();
        entries.sort_by_key(|entry| std::cmp::Reverse(entry.sent_at));
        entries.truncate(MAX_CURATION_ENTRIES);
        entries.reverse();
        Ok(entries)
    }

    /// 按 agent 的判断删掉账本里的问答（只动这个绑定范围内的）；Hindsight 里的对应文档由下一次同步清掉。
    pub(crate) fn forget_memory(self: &Arc<Self>, binding_id: &str, ids: &[String]) -> Result<usize, String> {
        let (mut inner, owner) = self.verified_owner()?;
        let binding = inner.config.binding(binding_id).ok_or("找不到群绑定")?;
        let scope = memory::Scope { owner: &owner, cwd: &binding.cwd, group: &binding.conversation_id };
        let (kept, removed): (Vec<_>, Vec<_>) = inner.memory.iter().cloned().partition(|entry| {
            !(ids.contains(&entry.id) && scope.contains(entry) && entry.personal_note.is_empty() && entry.lesson.is_none() && entry.group_correction.is_none())
        });
        if removed.is_empty() {
            return Ok(0);
        }
        let saved = kept;
        write_json(&self.dir.join(MEMORY_FILE), &saved)?;
        let count = removed.len();
        inner.memory = saved;
        drop(inner);
        self.schedule_hindsight_sync(&owner);
        self.sink.changed();
        Ok(count)
    }

    /* -------------------------------------------------------- 收消息 */

    /// 一条 @ 消息进来：去重 → 过年龄 → 找群的绑定 → 过发送人和频率 → 记下并通知界面。
    #[cfg(test)]
    fn intake(&self, incoming: Incoming) { assert!(self.intake_from(incoming, None).is_none()); }

    fn intake_from(&self, incoming: Incoming, source: Option<owner_watch::Source<'_>>) -> Option<(String, String)> {
        let now = now_ms();
        let mut announce: Option<Record> = None;
        let mut command = None;
        {
            let mut inner = self.lock();
            if let Some(source) = source {
                if !source.accepts(&inner, &incoming) { return None; }
                inner.listener.last_event_at = Some(now);
            }
            inner.rates.expire(now);
            inner.seen.retain(|_, at| at.elapsed() < SEEN_TTL);
            if inner.seen.len() > SEEN_MAX {
                inner.seen.clear();
            }
            let key = incoming.key();
            let seen_key = format!("{}\0{}\0{key}", incoming.owner_profile, incoming.conversation_id);
            let echo_key = format!("{}\0{}\0{}", incoming.owner_profile, incoming.conversation_id, incoming.message_id);
            inner.self_sent.retain(|_, at| at.elapsed() < SEEN_TTL);
            let from_group = |owner: &str, group: &str| owner == incoming.owner_profile && group == incoming.conversation_id;
            let is_reply = |id: &str| !incoming.message_id.is_empty() && incoming.message_id == id;
            if inner.self_sent.contains_key(&echo_key) || inner.inbox.iter().any(|r| from_group(&r.owner_profile, &r.conversation_id) && is_reply(&r.reply_message_id))
                || inner.memory.iter().any(|e| from_group(&e.owner_profile, &e.conversation_id) && is_reply(&e.reply_message_id)) {
                log::info!("dingtalk: skipped the echo of our own reply ({})", incoming.message_id);
                return None;
            }
            if inner.seen.contains_key(&seen_key) || inner.inbox.iter().any(|record| {
                record.event_key == key && from_group(&record.owner_profile, &record.conversation_id)
            }) || inner.memory.iter().any(|e| from_group(&e.owner_profile, &e.conversation_id) && is_reply(&e.message_id)) {
                return None;
            }
            inner.seen.insert(seen_key, Instant::now());

            let config = inner.config.clone();
            if now - incoming.created_at > config.max_message_age_secs as i64 * 1000 {
                log::info!("dingtalk: dropped a stale event ({} s old)", (now - incoming.created_at) / 1000);
                return None;
            }
            let mut record = Record {
                id: uuid::Uuid::new_v4().to_string(),
                event_key: key,
                message_id: incoming.message_id.clone(),
                conversation_id: incoming.conversation_id.clone(),
                title: incoming.title.clone(),
                sender: incoming.sender.clone(),
                sender_id: incoming.sender_id.clone(),
                owner_command: incoming.owner_command,
                owner_command_sender: incoming.owner_command_sender.clone(),
                orbit_only: incoming.owner_command,
                memory_worth: incoming.owner_command.then_some(false),
                text: incoming.text.clone(),
                quoted: incoming.quoted.clone(),
                quoted_message_id: incoming.quoted_message_id.clone(),
                owner_profile: incoming.owner_profile.clone(),
                created_at: incoming.created_at,
                received_at: now,
                ..Record::default()
            };
            match config.binding_for(&incoming.conversation_id) {
                None if record.owner_command => record.stop_owner_command("来信群没有绑定项目，请在桌面设置中检查群绑定"),
                None => {
                    if config.unbound != "inbox" {
                        return None;
                    }
                    record.status = status::UNBOUND.into();
                }
                Some(binding) if !binding.enabled && !record.owner_command => return None,
                Some(binding) => {
                    record.binding_id = binding.id.clone();
                    record.cwd = binding.cwd.clone();
                    if record.title.is_empty() {
                        record.title = model::display_title(binding);
                    }
                    if record.owner_command && (!config.enabled || !binding.enabled || binding.owner_computer.is_empty()
                        || binding.owner_computer != record.owner_profile) {
                        record.stop_owner_command("当前账号尚未在这个群启用电脑指令");
                    } else if record.owner_command && record.owner_command_sender.is_empty() {
                        record.stop_owner_command("请本人在原群直接发送 /电脑 打开项目，并只发送这一条指令");
                    } else if !binding.allowed_senders.is_empty() && !binding.allowed_senders.contains(&record.sender_id) {
                        record.status = status::IGNORED.into();
                        record.notes.push("发送人不在这个群的允许名单里，没有处理".into());
                    } else if inner.rates.runs(&binding.id, now) >= config.max_runs_per_hour as usize {
                        record.status = status::IGNORED.into();
                        record.notes.push(format!("这个群一小时内触发超过 {} 次，已跳过", config.max_runs_per_hour));
                    } else if record.owner_command {
                        record.status = status::RUNNING.into();
                        record.draft_run = uuid::Uuid::new_v4().to_string();
                        command = Some((record.id.clone(), record.draft_run.clone()));
                    } else if incoming.at_all {
                        // 广播不属于个人 @ 的自动触发范围。保留在收件箱，可手动起草。
                        record.status = status::NEEDS_YOU.into();
                        record.needs_human = true;
                        record.notes.push("这条 @ 了所有人，没有自动起草；要回复就点「重新起草」".into());
                    } else {
                        record.status = status::QUEUED.into();
                        record.thread_id = draft_context::linked_root(&record, &inner.inbox, inner.ledger_for_thread(&record));
                        if record.status == status::QUEUED {
                            announce = Some(record.clone());
                        }
                    }
                    // 群名只用来展示；事件带了群名就顺手更新，免得列表里一排 cid。
                    if !incoming.title.is_empty() && binding.title != incoming.title {
                        let (id, title) = (binding.id.clone(), incoming.title.clone());
                        if let Some(binding) = inner.config.bindings.iter_mut().find(|b| b.id == id) {
                            binding.title = title;
                            self.persist_config(&inner);
                        }
                    }
                }
            }
            if !record.binding_id.is_empty() && record.status != status::IGNORED && !incoming.at_all {
                inner.rates.observe(&record, now);
                self.persist_rates(&inner);
            }
            inner.inbox.push(record);
            if let Err(error) = self.write_inbox(&mut inner) {
                log::warn!("dingtalk: could not save inbox: {error}");
                if let Some((id, _)) = command.take() {
                    if let Some(record) = inner.inbox.iter_mut().find(|r| r.id == id) {
                        record.stop_owner_command("电脑指令未能保存，请检查存储后重新发起");
                    }
                }
            }
        }
        self.sink.changed();
        if let Some(record) = announce {
            self.sink.message(&record);
        }
        command
    }

    /* -------------------------------------------------------- 发送 */

    pub(crate) fn send(self: &Arc<Self>, id: &str, text: &str, auto: bool) -> Result<Record, String> {
        self.send_inner(id, text, auto, false)
    }

    /// 在任务转入开发/续做、实时 `steer` 或长耗时起草期间，向钉钉群同步发送一条简短自然的非终态受理回执，
    /// 避免用户干等。强制经过账号归属、自动模式、自动开发开关、内容脱敏与小时限流校验；
    /// 不改变记录的 `status`/`draft_run`/`attempts`，使用独立幂等键 `orbit-dingtalk-ack-{id}`，
    /// 且每条记录至多发出一次。未满足自动发送条件时静默返回 `Ok(false)`。
    pub(crate) fn send_progress_ack(self: &Arc<Self>, id: &str, text: &str) -> Result<bool, String> {
        let now = now_ms();
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return Ok(false);
        }
        let (record, config, resolved, sanitized_text, quote, to_myself) = {
            let (mut inner, owner) = self.verified_owner()?;
            if !inner.config.enabled {
                return Ok(false);
            }
            let Some(index) = inner.inbox.iter().position(|r| r.id == id && r.owner_profile == owner) else {
                return Ok(false);
            };
            let existing = &inner.inbox[index];
            if existing.status != status::RUNNING
                || existing.ack_sent
                || existing.owner_command
                || existing.assignment.is_some()
                || !existing.parent_id.is_empty()
                || inner.sending.contains_key(id)
            {
                return Ok(false);
            }
            let Some(binding) = inner.config.binding(&existing.binding_id) else {
                return Ok(false);
            };
            if !binding.enabled
                || binding.cwd != existing.cwd
                || binding.conversation_id != existing.conversation_id
                || (!binding.allowed_senders.is_empty() && !binding.allowed_senders.contains(&existing.sender_id))
                || inner.config.effective_mode(binding) != MODE_AUTO
                || (existing.orbit_only && !binding.allow_auto_develop.unwrap_or(false))
            {
                return Ok(false);
            }
            let reserved = inner
                .sending
                .iter()
                .filter(|(rid, group)| group.as_deref() == Some(&binding.id) && !inner.rates.delivered(rid))
                .count();
            if inner.rates.sent(&binding.id, now) + reserved >= inner.config.max_replies_per_hour as usize {
                return Ok(false);
            }
            let cwd = if existing.cwd.is_empty() { binding.cwd.clone() } else { existing.cwd.clone() };
            let quote = inner.config.reply_style == "quote" && !existing.message_id.is_empty();
            let sanitized = guard::sanitize(
                trimmed,
                &GuardOptions {
                    cwd: &cwd,
                    allow_code: false,
                    preserve_markdown: !quote,
                    max_chars: 280,
                },
            );
            let clean = sanitized.text.trim().to_owned();
            if clean.is_empty() {
                return Ok(false);
            }
            let resolved = dws::resolve(&inner.config.dws_path, &self.dir)?;
            let me = inner
                .auth
                .as_ref()
                .filter(|(_, auth)| auth.owner_profile == existing.owner_profile)
                .map(|(_, auth)| auth.user_name.clone())
                .unwrap_or_default();
            let to_myself = !me.is_empty() && me == existing.sender;
            let config = inner.config.clone();
            // 先在内存占位，防止并发定时器或多次触发重复发送两条回执。
            inner.inbox[index].ack_sent = true;
            let record = inner.inbox[index].clone();
            (record, config, resolved, clean, quote, to_myself)
        };

        let key = format!("orbit-dingtalk-ack-{}", record.id);
        let ai_tag = match config.ai_tag.as_str() {
            "always" => true,
            "never" => false,
            _ => true,
        };
        let args = dws::send_args(&SendRequest {
            conversation_id: &record.conversation_id,
            message_id: &record.message_id,
            sender_id: &record.sender_id,
            text: &sanitized_text,
            quote,
            at_sender: config.at_sender && !to_myself,
            ai_tag,
            idempotency_key: &key,
            profile: &record.owner_profile,
        });
        let mut uncertain = false;
        let outcome = run(&resolved.path, &args, None, Duration::from_secs(30)).and_then(|output| {
            if output.success() && !stdout_reports_failure(&output.stdout) {
                return dws::delivery_id(&output.stdout, &record.conversation_id, &key).ok_or_else(|| {
                    uncertain = true;
                    "受理回执已提交，投递回执待核对".to_string()
                });
            }
            let detail = describe_failure(&output);
            uncertain = output.timed_out
                || dws::is_duplicate_send(&detail)
                || detail.contains("回执")
                || detail.contains("投递");
            Err(detail)
        });

        let mut inner = self.lock();
        match outcome {
            Ok(sent_id) => {
                inner.self_sent.insert(
                    format!("{}\0{}\0{sent_id}", record.owner_profile, record.conversation_id),
                    Instant::now(),
                );
                if let Some(stored) = inner.inbox.iter_mut().find(|r| r.id == record.id) {
                    stored.ack_sent = true;
                    let preview: String = sanitized_text.chars().take(80).collect();
                    stored.notes.push(format!("已同步发出受理回执：{preview}"));
                }
                self.persist_inbox(&mut inner);
                drop(inner);
                self.sink.changed();
                Ok(true)
            }
            Err(error) => {
                if !uncertain {
                    if let Some(stored) = inner.inbox.iter_mut().find(|r| r.id == record.id) {
                        stored.ack_sent = false;
                    }
                } else {
                    self.persist_inbox(&mut inner);
                }
                Err(error)
            }
        }
    }

    fn send_background(self: &Arc<Self>, id: &str, text: &str) -> Result<Record, String> {
        self.send_inner(id, text, true, true)
    }

    fn send_inner(self: &Arc<Self>, id: &str, text: &str, auto: bool, background: bool) -> Result<Record, String> {
        let now = now_ms();
        let (record, config, resolved) = {
            let (mut inner, owner) = self.verified_owner()?;
            let record = inner.inbox.iter().find(|record| record.id == id).cloned().ok_or("找不到这条消息")?;
            if owner != record.owner_profile { return Err("这条消息不属于当前钉钉账号，不能发送".into()); }
            if record.owner_command && (!matches!(record.status.as_str(), status::DRAFTED | status::FAILED)
                || !inner.config.enabled || !inner.config.binding(&record.binding_id).is_some_and(|b| b.enabled
                    && b.conversation_id == record.conversation_id && b.cwd == record.cwd && b.owner_computer == record.owner_profile)) {
                return Err("电脑指令未完成，或账号、群及项目授权已变更".into());
            }
            if record.status == status::SENT {
                return Err("这条回复已经发出".into());
            }
            if let Some(work) = &record.assignment {
                // 流程的最终交付默认由人确认发送；显式启用自动发送的定时计划走完后允许经出站过滤与限流闸自动发。
                if !work.finished || (auto && !work.auto_send) || record.status != status::DRAFTED && record.status != status::FAILED {
                    return Err("流程结果需要走完并由你确认后发送".into());
                }
                if !inner.config.binding(&record.binding_id).is_some_and(|b| b.enabled && b.cwd == record.cwd && b.conversation_id == record.conversation_id) {
                    return Err("群或项目绑定已变更，不能发送".into());
                }
            }
            if auto && record.orbit_only {
                return Err("这条任务的处理说明仅在 Orbit 中显示".into());
            }
            if record.orbit_only && record.status == status::RUNNING {
                return Err("这条开发任务还在执行中，请等执行完成后再发送".into());
            }
            if record.status == status::IGNORED { return Err("这条消息已忽略".into()); }
            if record.status == status::UNBOUND {
                return Err("这个群还没有绑定项目".into());
            }
            if inner.sending.contains_key(id) {
                return Err("正在发送，请稍候".into());
            }
            let config = inner.config.clone();
            let binding = config.binding(&record.binding_id);
            if auto {
                if background && !config.enabled { return Err("钉钉监听已关闭".into()); }
                // 自动发送的最后一道闸在这里，而不在界面：界面算错了也发不出去。
                let binding = binding.ok_or("这个群的绑定已经删除，不能自动发送")?;
                if !binding.enabled || binding.cwd != record.cwd || binding.conversation_id != record.conversation_id {
                    return Err("这个群的项目绑定已变更，不能自动发送".into());
                }
                if background && !binding.allowed_senders.is_empty() && !binding.allowed_senders.contains(&record.sender_id) {
                    return Err("发送人已移出本群名单".into());
                }
                if config.effective_mode(binding) != MODE_AUTO {
                    return Err("这个群没有开启自动回复".into());
                }
                if record.needs_human {
                    return Err("agent 判断这条需要你本人处理，不会自动发送".into());
                }
                let workflow_auto_send = record.assignment.as_ref().is_some_and(|w| w.finished && w.auto_send);
                if !workflow_auto_send && record.confidence.is_none_or(|confidence| confidence < config.min_confidence) {
                    return Err("agent 的把握不足，不会自动发送".into());
                }
                if record.delivery_uncertain { return Err("上次投递结果待核对，请先查看原群消息".into()); }
                if record.status != status::DRAFTED || text.trim() != record.draft.trim() {
                    return Err("自动发送只适用于当前已完成的原草稿".into());
                }
                if record.owner_profile.is_empty() { return Err("这条消息缺少钉钉账号归属，请人工确认".into()); }
                let reserved = inner.sending.iter().filter(|(id, group)| group.as_deref() == Some(&binding.id) && !inner.rates.delivered(id)).count();
                if inner.rates.sent(&binding.id, now) + reserved >= config.max_replies_per_hour as usize {
                    return Err(format!("这个群一小时内已自动回复 {} 条，到上限了", config.max_replies_per_hour));
                }
            }
            let resolved = dws::resolve(&config.dws_path, &self.dir)?;
            inner.sending.insert(id.to_string(), auto.then(|| record.binding_id.clone()));
            (record, config, resolved)
        };
        let result = self.send_now(record, &config, &resolved.path, text, auto);
        self.lock().sending.remove(id);
        if let Ok(sent) = &result {
            self.schedule_hindsight_sync(&sent.owner_profile);
        }
        self.sink.changed();
        result
    }

    fn send_now(&self, record: Record, config: &Config, dws_path: &Path, text: &str, auto: bool) -> Result<Record, String> {
        let binding = config.binding(&record.binding_id);
        let cwd = if record.cwd.is_empty() { binding.map(|b| b.cwd.clone()).unwrap_or_default() } else { record.cwd.clone() };
        let quote = config.reply_style == "quote" && !record.message_id.is_empty();
        let sanitized = guard::sanitize(
            text,
            &GuardOptions {
                cwd: &cwd,
                allow_code: binding.is_some_and(|b| b.allow_code),
                preserve_markdown: !quote,
                max_chars: config.max_reply_chars,
            },
        );
        let remainder: String = sanitized.text.replace(guard::CODE_OMITTED, "");
        if sanitized.text.trim().is_empty() {
            return Err("过滤之后没有可发送的内容".into());
        }
        if remainder.trim().is_empty() {
            return Err("回复里只有代码块，而这个群未开启「允许代码块」".into());
        }
        let attempt = record.attempts + 1;
        let key = if attempt == 1 { format!("orbit-dingtalk-{}", record.id) } else { format!("orbit-dingtalk-{}-r{attempt}", record.id) };
        let ai_tag = match config.ai_tag.as_str() {
            "always" => true,
            "never" => false,
            _ => auto,
        };
        // 自己 @ 自己（测试）：回复不再 @ 回去，否则这条回复会再触发一个事件。
        let me = self.lock().auth.as_ref().filter(|(_, auth)| auth.owner_profile == record.owner_profile)
            .map(|(_, auth)| auth.user_name.clone()).unwrap_or_default();
        let to_myself = !me.is_empty() && me == record.sender;
        let args = dws::send_args(&SendRequest {
            conversation_id: &record.conversation_id,
            message_id: &record.message_id,
            sender_id: &record.sender_id,
            text: &sanitized.text,
            quote,
            at_sender: config.at_sender && !to_myself,
            ai_tag,
            idempotency_key: &key,
            profile: &record.owner_profile,
        });
        let mut uncertain = false;
        let outcome = run(dws_path, &args, None, Duration::from_secs(60)).and_then(|output| {
            if output.success() && !stdout_reports_failure(&output.stdout) {
                return dws::delivery_id(&output.stdout, &record.conversation_id, &key).ok_or_else(|| {
                    uncertain = true;
                    "发送请求已提交，投递回执待核对，请查看原群消息".to_string()
                });
            }
            let detail = describe_failure(&output);
            uncertain = output.timed_out || dws::is_duplicate_send(&detail) || detail.contains("回执") || detail.contains("投递")
                || output.stdout.contains("delivery_unknown") || output.stderr.contains("delivery_unknown");
            Err(if uncertain { format!("消息可能已经发出，请到原群核对（{detail}）") } else { detail })
        });
        let mut inner = self.lock();
        let memory_enabled = inner.config.memory;
        let learn = memory_enabled && inner.config.learn_from_drafts && !record.owner_profile.is_empty()
            && record.source == crate::channels::record::SOURCE_DINGTALK && matches!(record.status.as_str(), status::DRAFTED | status::FAILED) && !record.needs_human
            && inner.config.binding(&record.binding_id).is_some_and(|b| b.enabled && b.cwd == record.cwd && b.conversation_id == record.conversation_id);
        let thread_subject = if memory_enabled {
            draft_context::turns(&record, &inner.inbox, inner.ledger_for_thread(&record), &inner.reviews(&record)).into_iter()
                .find_map(|turn| memory::searchable(&turn.text)).unwrap_or_default()
        } else {
            String::new()
        };
        let parent_injected = if !record.task_origin_id.is_empty() {
            inner
                .inbox
                .iter()
                .find(|r| r.id == record.task_origin_id)
                .map(|r| r.injected_skills.clone())
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        let stored = inner.inbox.iter_mut().find(|r| r.id == record.id).ok_or("发送记录已变更，请到原群核对投递结果")?;
        stored.attempts = attempt;
        stored.delivery_uncertain = uncertain;
        stored.draft_run.clear();
        if to_myself {
            stored.notes.push("这条是你自己发的，回复没有 @ 回去".into());
        }
        let mut remembered: Option<memory::Entry> = None;
        let mut sent_id: Option<String> = None;
        let mut delivery_telemetry: Option<(String, Vec<crate::channels::record::InjectedSkillRef>, Vec<String>, bool)> = None;
        let result = match outcome {
            Ok(sent) => {
                stored.reply_message_id.clone_from(&sent);
                sent_id = Some(sent);
                stored.status = status::SENT.into();
                stored.orbit_only = false;
                stored.needs_human = false;
                stored.reply = sanitized.text;
                stored.sent_at = Some(now_ms());
                stored.auto = auto;
                stored.error = String::new();
                stored.last_error.clear();
                stored.base_branch_prompt = None;
                stored.notes.extend(sanitized.notes);
                // 记进项目记忆：问的是 @ 我的那条，答的是真正发出去的这条。`record` 是发送前的
                // 快照，它的 draft 还是 agent 的原稿——和你发出去的不一样，就是你改过它。
                let edited = !auto && !record.draft.trim().is_empty() && text.trim() != record.draft.trim();
                if edited && stored.original_draft.is_empty() {
                    stored.original_draft = record.draft.clone();
                }
                let recalled_ids: Vec<String> = stored
                    .memory_receipt
                    .as_ref()
                    .map(|rec| rec.reads.iter().map(|item| item.source_id.clone()).collect())
                    .unwrap_or_default();
                delivery_telemetry = Some((
                    stored.owner_profile.clone(),
                    stored.injected_skills.clone(),
                    recalled_ids,
                    edited,
                ));
                let lesson = stored.pending_lesson.take().filter(|lesson| learn && !edited
                    && record.pending_lesson.as_ref() == Some(lesson)
                    && (lesson.matches_reply(text) || lesson.matches_reply(&stored.reply)));
                stored.learned_method = lesson.is_some();
                stored.pending_lesson = lesson;
                stored.draft = text.to_string();
                // 记不记进账本由起草会话的 agent 判断（输出里的「记忆」行）；没说就记。ignore 的回复
                // 被标成不记，寒暄、致谢因此不会占账本名额，也不靠词表。
                if memory_enabled && stored.memory_worth != Some(false) {
                    let mut entry = memory::Entry::from_sent(stored, edited, thread_subject);
                    entry.cwd = cwd.clone();
                    remembered = Some(entry);
                }
                Ok(stored.clone())
            }
            Err(error) => {
                stored.status = status::FAILED.into();
                stored.error = error.clone();
                Err(error)
            }
        };
        if let Ok(sent) = &result {
            if sent.auto {
                inner.rates.observe(sent, now_ms());
                self.persist_rates(&inner);
            }
        }
        if let Some(id) = sent_id {
            inner.self_sent.insert(format!("{}\0{}\0{id}", record.owner_profile, record.conversation_id), Instant::now());
        }
        let mut memory_dirty = false;
        if let Some((_, _, ref recalled_ids, edited)) = delivery_telemetry {
            memory_dirty = memory::observe_recall_delivery(recalled_ids, edited, now_ms(), &mut inner.memory);
        }
        if let Some(entry) = remembered {
            memory::record(entry, &mut inner.memory);
            // 先写记忆并回填 memory_receipt.writes，再统一写一次收件箱，避免单次发送双重写盘。
            self.persist_memory_with_inbox(&mut inner, false);
        } else if memory_dirty {
            let _ = write_json(&self.dir.join(MEMORY_FILE), &inner.memory);
        }
        self.persist_inbox(&mut inner);
        let final_record = result.map(|sent| inner.inbox.iter().find(|row| row.id == sent.id).cloned().unwrap_or(sent));
        drop(inner);
        if let Some((owner, injected, _, edited)) = delivery_telemetry {
            self.record_delivery_telemetry(&owner, &injected, edited, &parent_injected);
        }
        final_record
    }

    /// 给这条记录发附件（`--msg-type file`）：草稿发出之后单独补的文件消息。
    ///
    /// 钉钉的文件消息与正文互斥，一条文件一条消息，@ 也挂不上去——所以调用方先发正文，
    /// 再发附件；已经发过的记录还可以继续补。每个文件单独一个幂等键，重试不会重复发。
    pub(crate) fn send_files(self: &Arc<Self>, id: &str, paths: &[String]) -> Result<Record, String> {
        let files = validate_uploads(paths)?;
        let (record, config, resolved) = {
            let (mut inner, owner) = self.verified_owner()?;
            let record = inner.inbox.iter().find(|record| record.id == id).cloned().ok_or("找不到这条消息")?;
            if owner != record.owner_profile {
                return Err("这条消息不属于当前钉钉账号，不能发送".into());
            }
            if record.owner_command || record.source != crate::channels::record::SOURCE_DINGTALK {
                return Err("只有钉钉群消息可以带附件".into());
            }
            if record.status == status::IGNORED || record.status == status::UNBOUND {
                return Err("这条记录不能发送附件".into());
            }
            if !matches!(record.status.as_str(), status::DRAFTED | status::NEEDS_YOU | status::FAILED | status::SENT) {
                return Err("回复还没起草好，暂时不能带附件".into());
            }
            if inner.sending.contains_key(id) {
                return Err("正在发送，请稍候".into());
            }
            let config = inner.config.clone();
            // 群 / 项目绑定变了就不该再把本机文件发进这个群。
            if !config.binding(&record.binding_id).is_some_and(|b| b.enabled
                && b.cwd == record.cwd && b.conversation_id == record.conversation_id)
            {
                return Err("群或项目绑定已变更，不能发送".into());
            }
            let resolved = dws::resolve(&config.dws_path, &self.dir)?;
            inner.sending.insert(id.to_string(), None);
            (record, config, resolved)
        };
        let result = self.send_files_now(&record, &config, &resolved.path, &files, false);
        self.lock().sending.remove(id);
        self.sink.changed();
        result
    }

    /// Agent 自动交付 / 自动回复后附带发出媒体（截图内联图、录屏视频、音频或文件）：
    /// 强制校验自动回复模式、账号与群绑定，并经 `validate_agent_uploads` 限制路径在安全工作区/临时目录内。
    pub(crate) fn send_agent_files(
        self: &Arc<Self>,
        id: &str,
        paths: &[String],
        extra_roots: &[String],
    ) -> Result<Record, String> {
        let (record, config, resolved, uploads) = {
            let (mut inner, owner) = self.verified_owner()?;
            let record = inner.inbox.iter().find(|record| record.id == id).cloned().ok_or("找不到这条消息")?;
            if owner != record.owner_profile {
                return Err("这条消息不属于当前钉钉账号，不能发送附件".into());
            }
            if record.owner_command || record.source != crate::channels::record::SOURCE_DINGTALK {
                return Err("只有钉钉群消息可以带附件".into());
            }
            if !matches!(record.status.as_str(), status::SENT | status::DRAFTED) {
                return Err("当前消息状态不允许自动发送附件".into());
            }
            if inner.sending.contains_key(id) {
                return Err("正在发送，请稍候".into());
            }
            let config = inner.config.clone();
            let binding = config
                .binding(&record.binding_id)
                .filter(|b| b.enabled && b.cwd == record.cwd && b.conversation_id == record.conversation_id)
                .ok_or("群或项目绑定已变更，不能自动发送附件")?;
            if config.effective_mode(binding) != MODE_AUTO {
                return Err("该群未开启自动回复，附件已保留在草稿中等待手动确认".into());
            }
            let uploads = validate_agent_uploads(paths, &record, &self.dir, extra_roots)?;
            let resolved = dws::resolve(&config.dws_path, &self.dir)?;
            inner.sending.insert(id.to_string(), Some(binding.id.clone()));
            (record, config, resolved, uploads)
        };
        let result = self.send_files_now(&record, &config, &resolved.path, &uploads, true);
        self.lock().sending.remove(id);
        self.sink.changed();
        result
    }

    pub(super) fn send_files_now(
        &self,
        record: &Record,
        config: &Config,
        dws_path: &Path,
        files: &[Upload],
        auto: bool,
    ) -> Result<Record, String> {
        let ai_tag = match config.ai_tag.as_str() {
            "always" => true,
            "never" => false,
            _ => auto,
        };
        let base_offset = record.attachments.len();
        let mut sent: Vec<String> = Vec::new();
        let mut sent_ids: Vec<String> = Vec::new();
        let mut failures: Vec<String> = Vec::new();
        for (index, file) in files.iter().enumerate() {
            let key = format!("orbit-dingtalk-{}-file{}", record.id, base_offset + index + 1);
            let args = dws::send_file_args(&dws::SendFileRequest {
                conversation_id: &record.conversation_id,
                name: &file.name,
                kind: file.kind,
                ai_tag,
                idempotency_key: &key,
                profile: &record.owner_profile,
            });
            let timeout = if file.kind == dws::MediaKind::Video {
                Duration::from_secs(180)
            } else {
                Duration::from_secs(120)
            };
            // dws 只收工作目录内的相对路径：cd 到文件所在目录，只传文件名。
            let outcome = run(dws_path, &args, Some(&file.directory), timeout).and_then(|output| {
                if output.success() && !stdout_reports_failure(&output.stdout) {
                    let msg_id = if file.kind == dws::MediaKind::Image {
                        dws::delivery_id(&output.stdout, &record.conversation_id, &key)
                            .or_else(|| dws::sent_file_id(&output.stdout, &record.conversation_id))
                    } else {
                        dws::sent_file_id(&output.stdout, &record.conversation_id)
                    };
                    return Ok(msg_id);
                }
                Err(describe_failure(&output))
            });
            match outcome {
                Ok(msg_id) => {
                    sent.push(file.name.clone());
                    if let Some(id) = msg_id {
                        sent_ids.push(id);
                    }
                }
                Err(error) => failures.push(format!("{}：{error}", file.name)),
            }
        }
        let mut inner = self.lock();
        for msg_id in sent_ids {
            inner.self_sent.insert(
                format!("{}\0{}\0{msg_id}", record.owner_profile, record.conversation_id),
                Instant::now(),
            );
        }
        let stored = inner.inbox.iter_mut().find(|row| row.id == record.id).ok_or("发送记录已变更，请到原群核对投递结果")?;
        if !sent.is_empty() {
            stored.attachments.extend(sent.iter().cloned());
            stored.notes.push(format!("已发送附件：{}", sent.join("、")));
        }
        if failures.is_empty() {
            stored.pending_attachments.clear();
        } else {
            stored.error = format!("附件发送失败：{}", failures.join("；"));
        }
        let result = stored.clone();
        self.persist_inbox(&mut inner);
        if failures.is_empty() {
            Ok(result)
        } else {
            Err(result.error.clone())
        }
    }

    /// 我加入的群：设置页绑定群时列出来选。
    pub(crate) fn groups(&self, expected_owner: Option<&str>) -> Result<Vec<dws::Group>, String> {        let config = self.config();
        let resolved = dws::resolve(&config.dws_path, &self.dir)?;
        let profile = match expected_owner {
            Some(owner) if !owner.is_empty() && authenticated_owner(&resolved.path, &config.profile) == owner => owner,
            Some(_) => return Err("钉钉账号已变更，请刷新群列表".into()),
            None => &config.profile,
        };
        let output = run(&resolved.path, &dws::groups_args(profile), None, Duration::from_secs(60))?;
        if !output.success() || stdout_reports_failure(&output.stdout) {
            return Err(describe_failure(&output));
        }
        Ok(dws::parse_groups(&output.stdout))
    }

    /// 群里最近的几条消息，给 agent 当上下文。拿不到不是大事，调用方当没有。
    pub(crate) fn context(&self, conversation_id: &str, limit: u32, exclude_message_id: &str) -> Result<Vec<ContextMessage>, String> {
        let (inner, owner) = self.verified_owner()?;
        if !conversation_id.is_empty() && inner.config.binding_for(conversation_id).is_none() {
            return Err("该群未绑定项目，拒绝拉取群聊上下文".into());
        }
        drop(inner);
        self.context_as(conversation_id, limit, exclude_message_id, &owner)
    }

    fn context_as(&self, conversation_id: &str, limit: u32, exclude_message_id: &str, owner: &str) -> Result<Vec<ContextMessage>, String> {
        let config = self.config();
        let profile = if owner.is_empty() { &config.profile } else { owner };
        let limit = limit.min(200);
        if limit == 0 || conversation_id.is_empty() {
            return Ok(Vec::new());
        }
        let resolved = dws::resolve(&config.dws_path, &self.dir)?;
        let output = run(
            &resolved.path,
            &dws::context_args(conversation_id, limit + 1, profile),
            None,
            Duration::from_secs(20),
        )?;
        if !output.success() || stdout_reports_failure(&output.stdout) {
            return Err(describe_failure(&output));
        }
        Ok(dws::parse_context(&output.stdout, exclude_message_id, limit as usize))
    }

    /* -------------------------------------------------------- 监听 */

    fn is_current(&self, generation: u64) -> bool {
        self.lock().generation == generation
    }

    fn is_live(&self, generation: u64, token: u64) -> bool {
        let inner = self.lock();
        inner.generation == generation && inner.token == token
    }

    fn set_listener(&self, generation: u64, state: &str, error: &str, retry_in: Option<u64>, pid: Option<u32>) {
        {
            let mut inner = self.lock();
            if inner.generation != generation {
                return;
            }
            let keep_event_time = inner.listener.last_event_at;
            let owner_command_error = std::mem::take(&mut inner.listener.owner_command_error);
            inner.listener = ListenerStatus { state: state.into(), since: now_ms(), last_event_at: keep_event_time, error: error.into(), owner_command_error, retry_in, pid };
        }
        self.sink.changed();
    }

    fn set_online(&self, generation: u64, token: u64) {
        {
            let mut inner = self.lock();
            if inner.generation != generation || inner.token != token {
                return;
            }
            inner.listener.state = "online".into();
            inner.listener.error = String::new();
            inner.listener.retry_in = None;
            inner.listener.since = now_ms();
        }
        self.sink.changed();
    }

    fn note_listener_error(&self, generation: u64, token: u64, message: &str) {
        {
            let mut inner = self.lock();
            if inner.generation != generation || inner.token != token {
                return;
            }
            inner.listener.error = message.to_string();
        }
        self.sink.changed();
    }

    fn handle_line(self: &Arc<Self>, generation: u64, token: u64, owner: &str, line: &str) {
        if !self.is_live(generation, token) {
            return;
        }
        match event::parse_line(line, now_ms()) {
            Line::Message(mut incoming) => {
                incoming.owner_profile = owner.to_string();
                self.dispatch_incoming(*incoming, owner_watch::Source::Event { generation, token });
            }
            Line::Failure(message) => self.note_listener_error(generation, token, &message),
            Line::Ignored => {}
        }
    }

    /// 重新读配置、找 dws：每次起子进程前都来一遍，所以设置改了、dws 装好了，重试时就生效。
    fn prepare(&self) -> Result<(PathBuf, String), String> {
        let config = self.config();
        let resolved = dws::resolve(&config.dws_path, &self.dir)?;
        Ok((resolved.path, config.profile))
    }

    fn subscriptions_cleared(&self, dws_path: &Path, profile: &str) -> bool {
        run(dws_path, &dws::status_args(profile), None, Duration::from_secs(15))
            .map(|output| dws::subscriptions_cleared(&format!("{}\n{}", output.stdout, output.stderr)))
            .unwrap_or(false)
    }

    /// 让监听状态与配置一致：开着就保证在跑，关了就停掉。
    pub(crate) fn reconcile(self: &Arc<Self>) {
        let (enabled, state) = {
            let inner = self.lock();
            (inner.config.enabled, inner.listener.state.clone())
        };
        if enabled && state == "stopped" {
            self.start();
        } else if !enabled && state != "stopped" {
            self.stop();
        }
        if enabled && !self.lock().host_dispatch {
            if let Err(error) = self.employee_tick() {
                log::warn!("dingtalk: scheduled employee work did not run: {error}");
            }
        }
    }

    pub(crate) fn start(self: &Arc<Self>) {
        let generation = {
            let mut inner = self.lock();
            if !inner.config.enabled || inner.listener.state != "stopped" {
                return;
            }
            inner.generation += 1;
            inner.listener = ListenerStatus { state: "starting".into(), ..ListenerStatus::default() };
            let config = inner.config.clone();
            inner.refresh_owner_grants(&config, true);
            inner.generation
        };
        self.sink.changed();
        let core = self.clone();
        thread::spawn(move || listener_loop(core, generation));
        let core = self.clone();
        thread::spawn(move || core.watch_owner_commands(generation));
    }

    /// 停监听。同步：返回时 dws 已经退出（或被强杀），应用退出前调用它不会留下孤儿进程。
    pub(crate) fn stop(&self) {
        let child = {
            let mut inner = self.lock();
            inner.generation += 1;
            inner.token += 1;
            inner.listener = ListenerStatus::default();
            inner.child.take()
        };
        if let Some(child) = child {
            let mut child = child.lock().unwrap_or_else(|p| p.into_inner());
            terminate(&mut child, Duration::from_secs(3));
        }
        self.sink.changed();
    }

    /* -------------------------------------------------------- 状态 / 登录 / 安装 */

    pub(crate) fn status(self: &Arc<Self>, refresh: bool) -> Value {
        let config = self.config();
        let resolved = dws::resolve(&config.dws_path, &self.dir);
        let mut version = Value::Null;
        let mut auth = json!({ "authenticated": false, "message": "", "who": "" });
        if let Ok(found) = &resolved {
            version = self.cached_version(&found.path).map_or(Value::Null, Value::String);
            let fresh = {
                let inner = self.lock();
                inner.auth.as_ref().is_some_and(|(at, snapshot)| {
                    let ttl = if snapshot.failed { AUTH_FAIL_TTL } else { AUTH_TTL };
                    !refresh && at.elapsed() < ttl
                })
            };
            if !fresh {
                let output = run(&found.path, &dws::auth_status_args(&config.profile), None, AUTH_STATUS_TIMEOUT);
                let snapshot = match output {
                    Ok(output) => {
                        let parsed = dws::parse_auth_status(&output);
                        AuthSnapshot { authenticated: parsed.authenticated, owner_profile: parsed.owner_profile, message: parsed.message, who: parsed.who, user_name: parsed.user_name, failed: !output.success() && !parsed.authenticated }
                    }
                    Err(error) => AuthSnapshot { authenticated: false, owner_profile: String::new(), message: error, who: String::new(), user_name: String::new(), failed: true },
                };
                let mut inner = self.lock();
                if inner.config.dws_path == config.dws_path && inner.config.profile == config.profile {
                    inner.auth = Some((Instant::now(), snapshot));
                }
            }
            if let Some((_, snapshot)) = &self.lock().auth {
                auth = json!({ "authenticated": snapshot.authenticated, "message": snapshot.message, "who": snapshot.who, "ownerProfile": snapshot.owner_profile, "failed": snapshot.failed });
            }
        }
        let inner = self.lock();
        let owner = auth.get("ownerProfile").and_then(Value::as_str).filter(|id| !id.is_empty() && auth["authenticated"] == true);
        let open = |wanted: &[&str]| inner.inbox.iter().filter(|r| Some(r.owner_profile.as_str()) == owner && wanted.contains(&r.status.as_str())).count();
        let mut visible_config = inner.config.clone();
        for binding in &mut visible_config.bindings {
            if auth.get("ownerProfile").and_then(Value::as_str) != Some(binding.session_owner.as_str()) {
                binding.session_path.clear();
            }
        }
        json!({
            "supported": true,
            "supportsOpenProject": cfg!(target_os = "macos"),
            "dws": {
                "installed": resolved.is_ok(),
                "path": resolved.as_ref().map(|r| r.path.to_string_lossy().into_owned()).unwrap_or_default(),
                "managed": resolved.as_ref().is_ok_and(|r| r.managed),
                "version": version,
                "error": resolved.as_ref().err().cloned().unwrap_or_default(),
            },
            "auth": auth,
            "login": inner.login,
            "install": inner.install,
            "listener": inner.listener,
            "counts": {
                "waiting": open(&[status::DRAFTED, status::NEEDS_YOU]),
                "working": open(&[status::QUEUED, status::RUNNING]),
                "unbound": open(&[status::UNBOUND]),
            },
            "memoryStatus": {
                "local": inner.memory.len(),
                "learned": inner.memory.iter().filter(|entry| entry.lesson.is_some()).count(),
                "indexed": inner.hindsight_index.values().map(hindsight::BankIndex::indexed_count).sum::<usize>(),
                "error": inner.hindsight_error,
            },
            "config": visible_config,
        })
    }

    fn cached_version(&self, path: &Path) -> Option<String> {
        if let Some((cached, version)) = &self.lock().version {
            if cached == path {
                return Some(version.clone());
            }
        }
        let output = run(path, &["version".to_string()], None, Duration::from_secs(10)).ok()?;
        let version = dws::parse_version(&output.stdout)?;
        self.lock().version = Some((path.to_path_buf(), version.clone()));
        Some(version)
    }

    pub(crate) fn start_login(self: &Arc<Self>) -> Result<(), String> {
        let config = self.config();
        let resolved = dws::resolve(&config.dws_path, &self.dir)?;
        {
            let mut inner = self.lock();
            if inner.login.state == "running" {
                return Err("正在登录，请到浏览器里完成钉钉授权".into());
            }
            inner.login = Progress { state: "running".into(), message: "请在弹出的浏览器里完成钉钉授权…".into() };
        }
        self.sink.changed();
        let core = self.clone();
        thread::spawn(move || {
            let output = run(&resolved.path, &dws::login_args(&config.profile), None, Duration::from_secs(300));
            let (state, message) = match output {
                Ok(output) if output.success() && !stdout_reports_failure(&output.stdout) => ("ok", "已登录".to_string()),
                Ok(output) => ("failed", describe_failure(&output)),
                Err(error) => ("failed", error),
            };
            {
                let mut inner = core.lock();
                inner.login = Progress { state: state.into(), message };
                inner.auth = None;
                inner.verified_auth = None;
            }
            core.sink.changed();
            if state == "ok" {
                // 登录前监听可能在报鉴权错误并退避等待：让它马上用新的登录态重连。
                core.stop();
                core.reconcile();
            }
        });
        Ok(())
    }

    pub(crate) fn logout(self: &Arc<Self>, expected_owner: Option<&str>) -> Result<(), String> {
        let config = self.config();
        let resolved = dws::resolve(&config.dws_path, &self.dir)?;
        let owner = authenticated_owner(&resolved.path, &config.profile);
        if owner.is_empty() || expected_owner.is_some_and(|expected| owner != expected) {
            return Err("请刷新并确认要退出的钉钉账号".into());
        }
        self.stop();
        let output = run(&resolved.path, &dws::logout_args(&owner), None, Duration::from_secs(30));
        {
            let mut inner = self.lock();
            inner.auth = None;
            inner.verified_auth = None;
        }
        self.sink.changed();
        match output {
            Ok(out) if out.success() && !stdout_reports_failure(&out.stdout) => Ok(()),
            result => {
                self.reconcile();
                Err(result.map(|out| describe_failure(&out)).unwrap_or_else(|message| message))
            }
        }
    }

    /// 在应用数据目录里装一份 dws（`npm install --prefix`），不动全局环境。
    pub(crate) fn start_install(self: &Arc<Self>) -> Result<(), String> {
        let npm = crate::github_inbox::resolve_gui_binary("npm")
            .ok_or("没有找到 npm。请先安装 Node.js，或自己安装 dws：npm install -g dingtalk-workspace-cli")?;
        {
            let mut inner = self.lock();
            if inner.install.state == "running" {
                return Err("正在安装".into());
            }
            inner.install = Progress { state: "running".into(), message: "正在下载并安装 dws（约 50 MB）…".into() };
        }
        self.sink.changed();
        let core = self.clone();
        thread::spawn(move || {
            let result = core.install_with(&npm);
            {
                let mut inner = core.lock();
                inner.install = match &result {
                    Ok(()) => Progress { state: "ok".into(), message: "已安装".into() },
                    Err(error) => Progress { state: "failed".into(), message: error.clone() },
                };
                inner.version = None;
            }
            core.sink.changed();
            if result.is_ok() {
                core.reconcile();
            }
        });
        Ok(())
    }

    fn install_with(&self, npm: &Path) -> Result<(), String> {
        let prefix = dws::managed_prefix(&self.dir);
        std::fs::create_dir_all(&prefix).map_err(|e| e.to_string())?;
        let output = run(npm, &dws::npm_install_args(&prefix), Some(&prefix), Duration::from_secs(900))?;
        if !output.success() {
            return Err(describe_failure(&output));
        }
        let binary = dws::managed_binary(&self.dir);
        if !binary.is_file() {
            // npm 配置了 ignore-scripts 时，包自带的下载步骤不会跑：自己补上。
            let package = dws::managed_package_dir(&self.dir);
            let node = crate::github_inbox::resolve_gui_binary("node").ok_or("安装脚本没有运行，而且找不到 node 来补跑它")?;
            let output = run(&node, &["install.js".to_string()], Some(&package), Duration::from_secs(600))?;
            if !output.success() {
                return Err(describe_failure(&output));
            }
        }
        if !binary.is_file() {
            return Err("安装完成了，但没有找到 dws 可执行文件".into());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o755));
        }
        Ok(())
    }
}

/// 监听循环：起 `dws event consume`，读它的 NDJSON，退出了就退避重连，直到被叫停。
fn authenticated_owner(program: &Path, profile: &str) -> String {
    run(program, &dws::auth_status_args(profile), None, AUTH_STATUS_TIMEOUT).ok()
        .filter(|output| output.success())
        .map(|output| dws::parse_auth_status(&output).owner_profile)
        .unwrap_or_default()
}

fn listener_loop(core: Arc<Core>, generation: u64) {
    let mut attempt: u32 = 0;
    // 可中断的等待：叫停监听时不用等满退避时间。
    let wait = |core: &Core, seconds: u64| -> bool {
        let until = Instant::now() + Duration::from_secs(seconds);
        while Instant::now() < until {
            if !core.is_current(generation) {
                return false;
            }
            thread::sleep(Duration::from_millis(100));
        }
        core.is_current(generation)
    };
    while core.is_current(generation) {
        let (program, profile) = match core.prepare() {
            Ok(found) => found,
            Err(message) => {
                attempt += 1;
                let delay = backoff_seconds(attempt);
                core.set_listener(generation, "error", &message, Some(delay), None);
                if !wait(&core, delay) {
                    break;
                }
                continue;
            }
        };
        let owner = authenticated_owner(&program, &profile);
        if !core.is_current(generation) {
            break;
        }
        if owner.is_empty() {
            attempt += 1;
            let delay = backoff_seconds(attempt);
            core.set_listener(generation, "error", "等待 dws 确认钉钉账号，稍后重试", Some(delay), None);
            if !wait(&core, delay) { break; }
            continue;
        }
        core.schedule_hindsight_sync(&owner);
        let profile = owner.clone();
        core.set_listener(generation, "starting", "", None, None);
        let mut command = Command::new(&program);
        command
            .args(dws::listener_args(&profile))
            .env("NO_COLOR", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        crate::hide_window_console(&mut command);
        #[cfg(windows)]
        crate::channels::cli_process::own_process_group(&mut command);
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(error) => {
                attempt += 1;
                let delay = backoff_seconds(attempt);
                core.set_listener(generation, "error", &format!("无法启动 dws：{error}"), Some(delay), None);
                if !wait(&core, delay) {
                    break;
                }
                continue;
            }
        };
        let pid = child.id();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let child = Arc::new(Mutex::new(child));
        let token = {
            let mut inner = core.lock();
            if inner.generation != generation {
                drop(inner);
                terminate(&mut child.lock().unwrap_or_else(|p| p.into_inner()), Duration::from_secs(3));
                break;
            }
            inner.token += 1;
            inner.child = Some(child.clone());
            inner.token
        };
        core.set_listener(generation, "starting", "", None, Some(pid));

        // 读线程不 join：`dws event consume` 可能留下继承了管道的后台进程（本地 bus），
        // 管道不关，join 会永远卡住。旧进程迟到的行靠 token 丢掉。
        let ready_at: Arc<Mutex<Option<Instant>>> = Arc::new(Mutex::new(None));
        let stderr_tail: Arc<Mutex<String>> = Arc::new(Mutex::new(String::new()));
        if let Some(stream) = stdout {
            let core = core.clone();
            thread::spawn(move || {
                for line in BufReader::new(stream).lines().map_while(Result::ok) {
                    core.handle_line(generation, token, &owner, &line);
                }
            });
        }
        if let Some(stream) = stderr {
            let (core, ready_at, tail) = (core.clone(), ready_at.clone(), stderr_tail.clone());
            thread::spawn(move || {
                for line in BufReader::new(stream).lines().map_while(Result::ok) {
                    if line.contains(READY_MARKER) {
                        *ready_at.lock().unwrap_or_else(|p| p.into_inner()) = Some(Instant::now());
                        core.set_online(generation, token);
                        continue;
                    }
                    let mut tail = tail.lock().unwrap_or_else(|p| p.into_inner());
                    tail.push_str(&line);
                    tail.push('\n');
                    let excess = tail.len().saturating_sub(2000);
                    if excess > 0 {
                        let cut = (excess..tail.len()).find(|i| tail.is_char_boundary(*i)).unwrap_or(tail.len());
                        tail.drain(..cut);
                    }
                }
            });
        }

        let mut next_health = Instant::now() + HEALTH_EVERY;
        let mut cleared = false;
        let exit_code: Option<Option<i32>> = loop {
            if !core.is_current(generation) {
                break None;
            }
            if let Ok(Some(status)) = child.lock().unwrap_or_else(|p| p.into_inner()).try_wait() {
                break Some(status.code());
            }
            if Instant::now() >= next_health {
                next_health += HEALTH_EVERY;
                // 订阅在服务端被清空时，监听还连着却再也收不到消息：重建它。
                if core.subscriptions_cleared(&program, &profile) {
                    cleared = true;
                    terminate(&mut child.lock().unwrap_or_else(|p| p.into_inner()), Duration::from_secs(3));
                    break Some(None);
                }
            }
            thread::sleep(Duration::from_millis(200));
        };
        {
            let mut inner = core.lock();
            if inner.generation == generation {
                inner.child = None;
                inner.token += 1;
            }
        }
        let Some(code) = exit_code else {
            // 被叫停：确保子进程走了。
            terminate(&mut child.lock().unwrap_or_else(|p| p.into_inner()), Duration::from_secs(3));
            break;
        };
        let stable = ready_at.lock().unwrap_or_else(|p| p.into_inner()).is_some_and(|at| at.elapsed() > STABLE_AFTER);
        attempt = if stable { 1 } else { attempt + 1 };
        let delay = backoff_seconds(attempt);
        let tail = stderr_tail.lock().unwrap_or_else(|p| p.into_inner()).clone();
        let reason = if cleared {
            format!("订阅被服务端清空了，{delay} 秒后重建监听")
        } else {
            error_line(&tail).unwrap_or_else(|| {
                format!("事件监听已退出（退出码 {}），{delay} 秒后重连", code.map_or("未知".to_string(), |c| c.to_string()))
            })
        };
        core.set_listener(generation, "error", &reason, Some(delay), None);
        if !wait(&core, delay) {
            break;
        }
    }
}

#[cfg(test)]
mod tests;
