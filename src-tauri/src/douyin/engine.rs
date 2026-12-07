//! 抖音频道的核心：状态、收件箱、轮询评论、发送。不碰 Tauri（事件通过 [`Sink`] 发出），
//! 所以整条链路可以用一个假的 CLI 脚本在测试里跑通。
//!
//! 和钉钉的差别：没有推送，只有定时拉 `comment list`；写入没有幂等键，所以发送失败
//! （尤其超时）不自动重发，由人去评论区核对。

use base64::Engine as _;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

use super::cli::{self, AuthStatus, Comment, LoginBegin};
use super::model::{self, Config, WATCH_ALL};
use crate::channels::cli_process::run;
use crate::channels::guard::{self, GuardOptions};
use crate::channels::record::{auto_sent_since, runs_since, trim_inbox, Record, RecordPatch};
use crate::channels::{status, ContextMessage, MODE_AUTO, SOURCE_DOUYIN};

const HOUR_MS: i64 = 3_600_000;
const SEEN_TTL: Duration = Duration::from_secs(24 * 3600);
const SEEN_MAX: usize = 20_000;
const AUTH_TTL: Duration = Duration::from_secs(60);
const AUTH_FAIL_TTL: Duration = Duration::from_secs(30);
/// 登录要等设备 SDK 采集，第一次慢。
const LOGIN_TIMEOUT: Duration = Duration::from_secs(120);
const POLL_TIMEOUT: Duration = Duration::from_secs(45);
const SEND_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_TEXT_CHARS: usize = 2000;

/// 向界面发消息。Tauri 一侧用 `AppHandle::emit` 实现，测试里是一个记录器。
pub(crate) trait Sink: Send + Sync {
    fn changed(&self);
    /// 一条新评论已经收下、等界面在对应项目里起会话。
    fn message(&self, record: &Record);
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PollerStatus {
    /// `stopped` / `idle` / `polling` / `error`
    pub state: String,
    pub since: i64,
    pub last_poll_at: Option<i64>,
    pub error: String,
    pub next_poll_at: Option<i64>,
}

impl Default for PollerStatus {
    fn default() -> Self {
        Self { state: "stopped".into(), since: crate::channels::now_ms(), last_poll_at: None, error: String::new(), next_poll_at: None }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LoginProgress {
    /// `idle` / `running` / `ok` / `failed`
    pub state: String,
    pub message: String,
    /// 二维码 PNG（base64），给界面直接显示。
    pub qr_png: String,
    pub verification_url: String,
}

impl Default for LoginProgress {
    fn default() -> Self {
        Self { state: "idle".into(), message: String::new(), qr_png: String::new(), verification_url: String::new() }
    }
}

#[derive(Clone, Debug, Serialize)]
pub(crate) struct Progress {
    pub state: String,
    pub message: String,
}

impl Default for Progress {
    fn default() -> Self {
        Self { state: "idle".into(), message: String::new() }
    }
}

/// 起草一条评论回复时给 agent 的上下文。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DraftContext {
    pub item_id: String,
    pub video_title: String,
    pub video_text: String,
    /// 这条评论下已有的回复（别人的、或我之前的）。
    pub replies: Vec<ContextMessage>,
}

#[derive(Default)]
struct Inner {
    config: Config,
    inbox: Vec<Record>,
    /// 轮询循环的代数：改一下，旧的循环下一次醒来就知道该退出了。
    generation: u64,
    poller: PollerStatus,
    seen: HashMap<String, Instant>,
    sending: HashSet<String>,
    login: LoginProgress,
    install: Progress,
    auth: Option<(Instant, AuthStatus)>,
    version: Option<(PathBuf, String)>,
    /// 最近一次 `video list` 拿到的作品：`watch = all` 时据此决定看哪些。
    recent: Vec<cli::Video>,
    /// 作品标题：轮询学到的，绑定里标题为空时用。
    titles: HashMap<String, String>,
    /// 已经记过结构的作品：只记一次，别刷日志。
    logged_structure: HashSet<String>,
}

pub(crate) struct Core {
    dir: PathBuf,
    sink: Arc<dyn Sink>,
    inner: Mutex<Inner>,
}

fn write_json<T: Serialize>(path: &std::path::Path, value: &T) -> Result<(), String> {
    let body = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    let temp = path.with_extension("json.tmp");
    std::fs::write(&temp, body).map_err(|e| e.to_string())?;
    std::fs::rename(&temp, path).map_err(|e| e.to_string())
}

fn read_json<T: serde::de::DeserializeOwned + Default>(path: &std::path::Path) -> T {
    std::fs::read_to_string(path).ok().and_then(|body| serde_json::from_str(&body).ok()).unwrap_or_default()
}

fn spawn_error(error: String) -> cli::CliError {
    cli::CliError { code: "SPAWN".into(), message: error, retryable: false, log_id: String::new(), outcome_unknown: false }
}

/// 跑一条查询命令并拆信封；拿到的就是 `data`。
fn call(cli_path: &std::path::Path, args: &[String], timeout: Duration) -> Result<Value, cli::CliError> {
    let output = run(cli_path, args, None, timeout).map_err(spawn_error)?;
    cli::parse_envelope(&output)
}

fn describe(error: cli::CliError) -> String {
    if error.log_id.is_empty() {
        error.message
    } else {
        format!("{}（LogID {}）", error.message, error.log_id)
    }
}

/// 把 JSON 的结构（只有键名，不含内容）画出来：响应字段文档没写，第一次拿到真实数据时靠它校准。
fn structure_of(value: &Value, depth: usize) -> String {
    match value {
        Value::Object(object) if depth < 3 => {
            let inner: Vec<String> = object.iter().map(|(key, child)| format!("{key}: {}", structure_of(child, depth + 1))).collect();
            format!("{{{}}}", inner.join(", "))
        }
        Value::Array(items) if depth < 3 => format!("[{}×{}]", items.first().map(|item| structure_of(item, depth + 1)).unwrap_or_default(), items.len()),
        Value::Object(_) => "{…}".into(),
        Value::Array(_) => "[…]".into(),
        Value::Null => "null".into(),
        Value::Bool(_) => "bool".into(),
        Value::Number(_) => "num".into(),
        Value::String(_) => "str".into(),
    }
}

impl Core {
    pub(crate) fn new(dir: PathBuf, sink: Arc<dyn Sink>) -> Arc<Core> {
        let _ = std::fs::create_dir_all(&dir);
        let config: Config = read_json(&dir.join("douyin.json"));
        let mut inbox: Vec<Record> = read_json(&dir.join("douyin-inbox.json"));
        let now = crate::channels::now_ms();
        for record in &mut inbox {
            record.source = SOURCE_DOUYIN.into();
            if record.status == status::RUNNING {
                record.status = status::FAILED.into();
                record.error = "Orbit 在处理这条评论的中途退出了".into();
            } else if record.status == status::QUEUED && now - record.created_at > config.max_comment_age_secs as i64 * 1000 {
                record.status = status::IGNORED.into();
                record.notes.push("Orbit 重启时这条评论已经太旧".into());
            }
        }
        let inner = Inner { config, inbox, ..Inner::default() };
        Arc::new(Core { dir, sink, inner: Mutex::new(inner) })
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn persist_config(&self, inner: &Inner) {
        if let Err(error) = write_json(&self.dir.join("douyin.json"), &inner.config) {
            log::warn!("douyin: could not save config: {error}");
        }
    }

    fn persist_inbox(&self, inner: &mut Inner) {
        trim_inbox(&mut inner.inbox);
        if let Err(error) = write_json(&self.dir.join("douyin-inbox.json"), &inner.inbox) {
            log::warn!("douyin: could not save inbox: {error}");
        }
    }

    pub(crate) fn config(&self) -> Config {
        self.lock().config.clone()
    }

    pub(crate) fn inbox(&self) -> Vec<Record> {
        let mut records = self.lock().inbox.clone();
        records.sort_by_key(|record| std::cmp::Reverse(record.received_at));
        records
    }

    /// 正在替用户盯着评论区：窗口关掉时据此隐藏窗口而不是退出。
    pub(crate) fn is_active(&self) -> bool {
        let inner = self.lock();
        inner.config.enabled && inner.poller.state != "stopped"
    }

    /* -------------------------------------------------------- 配置 / 收件箱 */

    pub(crate) fn save_config(self: &Arc<Self>, config: Config) -> Result<Config, String> {
        let (saved, restart) = {
            let mut inner = self.lock();
            let previous = inner.config.clone();
            let saved = config.normalized(&previous)?;
            let restart = saved.enabled != previous.enabled || saved.cli_path != previous.cli_path || saved.poll_interval_secs != previous.poll_interval_secs || saved.watch != previous.watch;
            inner.config = saved.clone();
            self.persist_config(&inner);
            (saved, restart)
        };
        if restart {
            self.stop();
        }
        self.reconcile();
        self.sink.changed();
        Ok(saved)
    }

    pub(crate) fn set_binding_session(&self, binding_id: &str, session_path: &str) -> Result<(), String> {
        {
            let mut inner = self.lock();
            let binding = inner.config.bindings.iter_mut().find(|binding| binding.id == binding_id).ok_or("这条作品的绑定已经不存在")?;
            if binding.session_path == session_path {
                return Ok(());
            }
            binding.session_path = session_path.to_string();
            self.persist_config(&inner);
        }
        self.sink.changed();
        Ok(())
    }

    pub(crate) fn update_record(&self, id: &str, patch: RecordPatch) -> Result<Record, String> {
        let record = {
            let mut inner = self.lock();
            let record = inner.inbox.iter_mut().find(|record| record.id == id).ok_or("找不到这条评论")?;
            record.apply(patch)?;
            let record = record.clone();
            self.persist_inbox(&mut inner);
            record
        };
        self.sink.changed();
        Ok(record)
    }

    pub(crate) fn clear_inbox(&self, all: bool) -> usize {
        let removed = {
            let mut inner = self.lock();
            let before = inner.inbox.len();
            inner.inbox.retain(|record| !all && status::is_open(&record.status));
            self.persist_inbox(&mut inner);
            before - inner.inbox.len()
        };
        self.sink.changed();
        removed
    }

    /// 删掉一条记录（不管什么状态）。
    pub(crate) fn remove_record(&self, id: &str) -> Result<(), String> {
        {
            let mut inner = self.lock();
            let before = inner.inbox.len();
            inner.inbox.retain(|record| record.id != id);
            if inner.inbox.len() == before {
                return Err("找不到这条评论".into());
            }
            self.persist_inbox(&mut inner);
        }
        self.sink.changed();
        Ok(())
    }

    /* -------------------------------------------------------- 收评论 */

    fn rate_key(binding_id: &str, item_id: &str) -> String {
        if binding_id.is_empty() {
            format!("video:{item_id}")
        } else {
            binding_id.to_string()
        }
    }

    /// 一条评论进来：去重 → 跳过自己的和回复的回复 → 过年龄 → 限额 → 记下并通知界面。
    pub(crate) fn intake(&self, comment: Comment, item_id: &str, title: &str) {
        let now = crate::channels::now_ms();
        let mut announce: Option<Record> = None;
        {
            let mut inner = self.lock();
            inner.seen.retain(|_, at| at.elapsed() < SEEN_TTL);
            if inner.seen.len() > SEEN_MAX {
                inner.seen.clear();
            }
            let key = format!("{SOURCE_DOUYIN}:{item_id}:{}", comment.id);
            if inner.seen.contains_key(&key) || inner.inbox.iter().any(|record| record.event_key == key) {
                return;
            }
            inner.seen.insert(key.clone(), Instant::now());
            if comment.is_author || !comment.parent_id.is_empty() || comment.text.trim().is_empty() {
                return;
            }
            let config = inner.config.clone();
            let binding = config.binding_for(item_id);
            let cwd = binding.map(|binding| binding.cwd.clone()).unwrap_or_else(|| config.workspace.clone());
            if cwd.is_empty() {
                log::info!("douyin: comment on {item_id} has nowhere to draft (no workspace, no binding)");
                return;
            }
            let learned = if title.is_empty() { inner.titles.get(item_id).cloned().unwrap_or_default() } else { title.to_string() };
            if !learned.is_empty() {
                inner.titles.insert(item_id.to_string(), learned.clone());
            }
            let mut record = Record {
                id: uuid::Uuid::new_v4().to_string(),
                event_key: key,
                message_id: comment.id.clone(),
                conversation_id: item_id.to_string(),
                title: learned,
                sender: comment.author.clone(),
                sender_id: comment.author_id.clone(),
                text: comment.text.chars().take(MAX_TEXT_CHARS).collect(),
                created_at: comment.created_at,
                received_at: now,
                cwd,
                binding_id: binding.map(|binding| binding.id.clone()).unwrap_or_default(),
                session_path: binding.map(|binding| binding.session_path.clone()).unwrap_or_default(),
                source: SOURCE_DOUYIN.into(),
                ..Record::default()
            };
            record.binding_id = Self::rate_key(&record.binding_id, item_id);
            if comment.created_at > 0 && now - comment.created_at > config.max_comment_age_secs as i64 * 1000 {
                return;
            }
            if runs_since(&inner.inbox, &record.binding_id, now - HOUR_MS) >= config.max_runs_per_hour as usize {
                record.status = status::IGNORED.into();
                record.notes.push(format!("这条作品一小时内触发超过 {} 次，已跳过", config.max_runs_per_hour));
            } else {
                record.status = status::QUEUED.into();
                announce = Some(record.clone());
            }
            inner.inbox.push(record);
            self.persist_inbox(&mut inner);
        }
        self.sink.changed();
        if let Some(record) = announce {
            self.sink.message(&record);
        }
    }

    /* -------------------------------------------------------- 发送 */

    pub(crate) fn send(&self, id: &str, text: &str, auto: bool) -> Result<Record, String> {
        let now = crate::channels::now_ms();
        let (record, config, resolved) = {
            let mut inner = self.lock();
            let record = inner.inbox.iter().find(|record| record.id == id).cloned().ok_or("找不到这条评论")?;
            if record.status == status::SENT {
                return Err("这条回复已经发出".into());
            }
            if inner.sending.contains(id) {
                return Err("正在发送，请稍候".into());
            }
            let config = inner.config.clone();
            if auto {
                // 自动发送的最后一道闸在这里，而不在界面。
                if config.effective_mode() != MODE_AUTO {
                    return Err("没有开启自动回复".into());
                }
                if record.needs_human {
                    return Err("agent 判断这条需要你本人处理，不会自动发送".into());
                }
                if record.confidence.is_none_or(|confidence| confidence < config.min_confidence) {
                    return Err("agent 的把握不足，不会自动发送".into());
                }
                if auto_sent_since(&inner.inbox, &record.binding_id, now - HOUR_MS) >= config.max_replies_per_hour as usize {
                    return Err(format!("这条作品一小时内已自动回复 {} 条，到上限了", config.max_replies_per_hour));
                }
            }
            let resolved = cli::resolve(&config.cli_path, &self.dir)?;
            inner.sending.insert(id.to_string());
            (record, config, resolved)
        };
        let result = self.send_now(record, &config, &resolved.path, text, auto);
        self.lock().sending.remove(id);
        self.sink.changed();
        result
    }

    fn send_now(&self, record: Record, config: &Config, cli_path: &std::path::Path, text: &str, auto: bool) -> Result<Record, String> {
        let sanitized = guard::sanitize(text, &GuardOptions { cwd: &record.cwd, allow_code: false, preserve_markdown: false, max_chars: config.max_reply_chars });
        if sanitized.text.trim().is_empty() {
            return Err("过滤之后没有可发送的内容".into());
        }
        let args = cli::reply_args(&record.conversation_id, &record.message_id, &cli::safe_text(&sanitized.text));
        let output = run(cli_path, &args, None, SEND_TIMEOUT);
        let outcome = match output {
            Ok(output) => match cli::parse_envelope(&output) {
                Ok(_) => Ok(()),
                Err(error) if error.outcome_unknown => Err(format!("结果不确定，可能已经发出去：{}。先去评论区核对，再决定要不要重发", describe(error))),
                Err(error) => Err(describe(error)),
            },
            Err(error) => Err(format!("结果不确定，可能已经发出去：{error}。先去评论区核对，再决定要不要重发")),
        };
        let attempt = record.attempts + 1;
        let mut inner = self.lock();
        let Some(stored) = inner.inbox.iter_mut().find(|r| r.id == record.id) else {
            return outcome.map(|_| record);
        };
        stored.attempts = attempt;
        stored.draft = text.to_string();
        let result = match outcome {
            Ok(()) => {
                stored.status = status::SENT.into();
                stored.reply = sanitized.text;
                stored.sent_at = Some(crate::channels::now_ms());
                stored.auto = auto;
                stored.error = String::new();
                stored.notes.extend(sanitized.notes);
                Ok(stored.clone())
            }
            Err(error) => {
                stored.status = status::FAILED.into();
                stored.error = error.clone();
                Err(error)
            }
        };
        self.persist_inbox(&mut inner);
        result
    }

    /* -------------------------------------------------------- 上下文 / 作品 */

    /// 起草用的上下文：作品文案 + 这条评论下已有的回复。拿不到不是大事，调用方当没有。
    pub(crate) fn context(&self, record: &Record) -> DraftContext {
        let config = self.config();
        let mut context = DraftContext { item_id: record.conversation_id.clone(), video_title: record.title.clone(), video_text: String::new(), replies: Vec::new() };
        let Ok(resolved) = cli::resolve(&config.cli_path, &self.dir) else { return context };
        if let Ok(output) = run(&resolved.path, &cli::video_text_args(&record.conversation_id), None, POLL_TIMEOUT) {
            if let Ok(data) = cli::parse_envelope(&output) {
                context.video_text = cli::parse_video_text(&data).chars().take(4000).collect();
            }
        }
        if let Ok(output) = run(&resolved.path, &cli::replies_args(&record.conversation_id, &record.message_id, 20), None, POLL_TIMEOUT) {
            if let Ok(data) = cli::parse_envelope(&output) {
                context.replies = cli::parse_comments(&data).into_iter().map(|comment| ContextMessage { sender: comment.author, text: comment.text, at: (comment.created_at > 0).then_some(comment.created_at), ..Default::default() }).collect();
            }
        }
        context
    }

    /// 我最近发布的作品：设置页绑定作品时列出来选。
    pub(crate) fn videos(&self) -> Result<Vec<cli::Video>, String> {
        let config = self.config();
        let resolved = cli::resolve(&config.cli_path, &self.dir)?;
        let data = call(&resolved.path, &cli::videos_args(30), POLL_TIMEOUT).map_err(describe)?;
        Ok(cli::parse_videos(&data))
    }

    /* -------------------------------------------------------- 轮询 */

    fn is_current(&self, generation: u64) -> bool {
        self.lock().generation == generation
    }

    fn set_poller(&self, generation: u64, state: &str, error: &str, next_poll_at: Option<i64>) {
        {
            let mut inner = self.lock();
            if inner.generation != generation {
                return;
            }
            let keep = inner.poller.last_poll_at;
            inner.poller = PollerStatus { state: state.into(), since: crate::channels::now_ms(), last_poll_at: keep, error: error.into(), next_poll_at };
        }
        self.sink.changed();
    }

    /// 拉一轮：`video list` 决定看哪些作品（看全部时），然后每条作品 `comment list` 一页。
    pub(crate) fn poll_once(&self) -> Result<usize, String> {
        let (config, resolved) = {
            let inner = self.lock();
            (inner.config.clone(), cli::resolve(&inner.config.cli_path, &self.dir)?)
        };
        let mut announced = 0usize;
        if config.watch == WATCH_ALL {
            let data = call(&resolved.path, &cli::videos_args(config.recent_videos), POLL_TIMEOUT).map_err(describe)?;
            let videos = cli::parse_videos(&data);
            if videos.is_empty() {
                self.log_structure_once("video-list", &data);
            }
            let titles: Vec<(String, String)> = videos.iter().map(|video| (video.item_id.clone(), video.title.clone())).collect();
            let mut inner = self.lock();
            inner.recent = videos;
            for (item_id, title) in titles {
                if !title.is_empty() {
                    inner.titles.insert(item_id, title);
                }
            }
        }
        let recent: Vec<String> = self.lock().recent.iter().map(|video| video.item_id.clone()).collect();
        let titles = self.lock().titles.clone();
        for item_id in model::watched_items(&config, &recent) {
            let data = call(&resolved.path, &cli::comments_args(&item_id, 20, "0"), POLL_TIMEOUT).map_err(describe)?;
            let comments = cli::parse_comments(&data);
            if comments.is_empty() {
                self.log_structure_once(&format!("comments:{item_id}"), &data);
            }
            let title = titles.get(&item_id).cloned().unwrap_or_default();
            for comment in comments {
                let before = self.lock().inbox.len();
                self.intake(comment, &item_id, &title);
                if self.lock().inbox.len() > before {
                    announced += 1;
                }
            }
        }
        Ok(announced)
    }

    /// 响应字段文档没写：第一次拿到数据时把结构（只有键名）记进日志，方便校准解析器。
    fn log_structure_once(&self, what: &str, data: &Value) {
        let fresh = self.lock().logged_structure.insert(what.to_string());
        if fresh {
            log::info!("douyin: {what} response shape: {}", structure_of(data, 0));
        }
    }

    /// 让轮询状态与配置一致：开着就保证在跑，关了就停掉。
    pub(crate) fn reconcile(self: &Arc<Self>) {
        let (enabled, state) = {
            let inner = self.lock();
            (inner.config.enabled, inner.poller.state.clone())
        };
        if enabled && state == "stopped" {
            self.start();
        } else if !enabled && state != "stopped" {
            self.stop();
        }
    }

    pub(crate) fn start(self: &Arc<Self>) {
        let generation = {
            let mut inner = self.lock();
            if !inner.config.enabled || inner.poller.state != "stopped" {
                return;
            }
            inner.generation += 1;
            inner.poller = PollerStatus { state: "idle".into(), ..PollerStatus::default() };
            inner.generation
        };
        self.sink.changed();
        let core = self.clone();
        thread::spawn(move || poll_loop(core, generation));
    }

    /// 同步停掉：返回时不会再有 CLI 子进程在跑（正在跑的那一次会自己结束，结果丢掉）。
    pub(crate) fn stop(&self) {
        {
            let mut inner = self.lock();
            inner.generation += 1;
            inner.poller = PollerStatus::default();
        }
        self.sink.changed();
    }

    /* -------------------------------------------------------- 状态 / 登录 / 安装 */

    fn auth_status_of(&self, cli_path: &std::path::Path, refresh: bool) -> AuthStatus {
        let fresh = {
            let inner = self.lock();
            inner.auth.as_ref().is_some_and(|(at, snapshot)| {
                let ttl = if snapshot.failed { AUTH_FAIL_TTL } else { AUTH_TTL };
                !refresh && at.elapsed() < ttl
            })
        };
        if !fresh {
            let output = run(cli_path, &cli::auth_status_args(), None, Duration::from_secs(30));
            let snapshot = cli::parse_auth_status(output.map_err(spawn_error).and_then(|output| cli::parse_envelope(&output)));
            self.lock().auth = Some((Instant::now(), snapshot));
        }
        self.lock().auth.as_ref().map(|(_, snapshot)| snapshot.clone()).unwrap_or_else(|| AuthStatus { logged_in: false, credential_status: String::new(), open_id: String::new(), missing_scopes: Vec::new(), can_reply: false, can_publish: false, message: String::new(), failed: true })
    }

    pub(crate) fn status(self: &Arc<Self>, refresh: bool) -> Value {
        let config = self.config();
        let resolved = cli::resolve(&config.cli_path, &self.dir);
        let mut cli_json = json!({ "installed": false, "path": "", "managed": false, "version": null, "error": "" });
        let mut auth = AuthStatus { logged_in: false, credential_status: String::new(), open_id: String::new(), missing_scopes: Vec::new(), can_reply: false, can_publish: false, message: String::new(), failed: true };
        if let Ok(found) = &resolved {
            let version = self.cached_version(&found.path);
            auth = self.auth_status_of(&found.path, refresh);
            cli_json = json!({ "installed": true, "path": found.path.to_string_lossy(), "managed": found.managed, "version": version, "error": "" });
        } else if let Err(error) = &resolved {
            cli_json["error"] = json!(error);
        }
        let inner = self.lock();
        let open = |wanted: &[&str]| inner.inbox.iter().filter(|r| wanted.contains(&r.status.as_str())).count();
        json!({
            "supported": true,
            "cli": cli_json,
            "auth": {
                "loggedIn": auth.logged_in, "credentialStatus": auth.credential_status, "openId": auth.open_id,
                "missingScopes": auth.missing_scopes, "canReply": auth.can_reply, "canPublish": auth.can_publish,
                "message": auth.message, "failed": auth.failed,
            },
            "login": inner.login,
            "install": inner.install,
            "poller": inner.poller,
            "recent": inner.recent,
            "counts": {
                "waiting": open(&[status::DRAFTED, status::NEEDS_YOU]),
                "working": open(&[status::QUEUED, status::RUNNING]),
            },
            "config": inner.config,
        })
    }

    fn cached_version(&self, cli_path: &std::path::Path) -> Option<String> {
        if let Some((cached, version)) = &self.lock().version {
            if cached == cli_path {
                return Some(version.clone());
            }
        }
        let output = run(cli_path, &cli::version_args(), None, Duration::from_secs(20)).ok()?;
        let version = cli::parse_version(&format!("{}\n{}", output.stdout, output.stderr))?;
        self.lock().version = Some((cli_path.to_path_buf(), version.clone()));
        Some(version)
    }

    /// 开始扫码登录：立即返回，二维码在状态里的 `login.qrPng`，结果看 `login.state`。
    pub(crate) fn start_login(self: &Arc<Self>) -> Result<(), String> {
        let resolved = cli::resolve(&self.config().cli_path, &self.dir)?;
        {
            let mut inner = self.lock();
            if inner.login.state == "running" {
                return Err("正在登录，请用抖音扫码".into());
            }
            inner.login = LoginProgress { state: "running".into(), message: "正在获取二维码…".into(), ..LoginProgress::default() };
        }
        self.sink.changed();
        let begin: LoginBegin = match run(&resolved.path, &cli::login_begin_args(), None, LOGIN_TIMEOUT) {
            Ok(output) => match cli::parse_envelope(&output).and_then(|data| cli::parse_login_begin(Ok(data))) {
                Ok(begin) => begin,
                Err(error) => {
                    self.finish_login("failed", describe(error));
                    return Ok(());
                }
            },
            Err(error) => {
                self.finish_login("failed", error);
                return Ok(());
            }
        };
        let qr_png = if begin.qr_path.is_empty() {
            String::new()
        } else {
            std::fs::read(&begin.qr_path).map(|bytes| base64::engine::general_purpose::STANDARD.encode(bytes)).unwrap_or_default()
        };
        {
            let mut inner = self.lock();
            inner.login.qr_png = qr_png;
            inner.login.verification_url = begin.verification_url.clone();
            inner.login.message = "请用抖音「扫一扫」扫描二维码".into();
        }
        self.sink.changed();
        let core = self.clone();
        thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_millis((begin.expires_at - crate::channels::now_ms()).clamp(30_000, 10 * 60_000) as u64);
            loop {
                thread::sleep(Duration::from_secs(begin.retry_after_secs));
                if !core.login_running() || Instant::now() > deadline {
                    core.finish_login("failed", "二维码已过期，请重新登录".into());
                    return;
                }
                let output = run(&resolved.path, &cli::login_complete_args(), None, LOGIN_TIMEOUT);
                match output.map(|output| cli::parse_envelope(&output)) {
                    Ok(Ok(data)) => {
                        let pending = data.get("status").and_then(Value::as_str).is_some_and(|status| status.eq_ignore_ascii_case("pending"))
                            || data.get("pending").and_then(Value::as_bool).unwrap_or(false);
                        if pending {
                            continue;
                        }
                        core.lock().auth = None;
                        core.lock().version = None;
                        core.finish_login("ok", "已登录".into());
                        core.reconcile();
                        return;
                    }
                    Ok(Err(error)) if error.code.eq_ignore_ascii_case("pending") || error.message.to_lowercase().contains("pending") => continue,
                    Ok(Err(error)) => {
                        core.finish_login("failed", describe(error));
                        return;
                    }
                    Err(error) => {
                        core.finish_login("failed", error);
                        return;
                    }
                }
            }
        });
        Ok(())
    }

    fn login_running(&self) -> bool {
        self.lock().login.state == "running"
    }

    fn finish_login(&self, state: &str, message: String) {
        {
            let mut inner = self.lock();
            inner.login = LoginProgress { state: state.into(), message, qr_png: String::new(), verification_url: String::new() };
        }
        self.sink.changed();
    }

    pub(crate) fn logout(&self) -> Result<(), String> {
        let resolved = cli::resolve(&self.config().cli_path, &self.dir)?;
        self.stop();
        let output = run(&resolved.path, &cli::logout_args(), None, Duration::from_secs(30))?;
        match cli::parse_envelope(&output) {
            Ok(_) => {
                self.lock().auth = None;
                self.sink.changed();
                Ok(())
            }
            Err(error) => Err(describe(error)),
        }
    }

    /// 装一份官方发行包到应用数据目录：问版本 → 挑平台包 → 校验 SHA256 → 只解出可执行文件。
    pub(crate) fn start_install(self: &Arc<Self>) -> Result<(), String> {
        {
            let mut inner = self.lock();
            if inner.install.state == "running" {
                return Err("正在安装".into());
            }
            inner.install = Progress { state: "running".into(), message: "正在下载 douyin-open-cli…".into() };
        }
        self.sink.changed();
        let core = self.clone();
        thread::spawn(move || {
            let result = (|| -> Result<String, String> {
                let version = cli::fetch_latest_version()?;
                let sums = cli::fetch_text(&format!("{}/SHA256SUMS-{version}", cli::release_base()))?;
                let release = cli::pick_release(&version, &sums)?;
                cli::install(&release, &cli::managed_bin(&core.dir))?;
                Ok(version)
            })();
            {
                let mut inner = core.lock();
                inner.version = None;
                inner.install = match &result {
                    Ok(version) => Progress { state: "ok".into(), message: format!("已安装 {version}") },
                    Err(error) => Progress { state: "failed".into(), message: error.clone() },
                };
            }
            core.sink.changed();
            if result.is_ok() {
                core.reconcile();
            }
        });
        Ok(())
    }

    /// 立刻拉一轮（界面上的「现在拉一次」），返回收下几条。
    pub(crate) fn poll_now(&self) -> Result<usize, String> {
        let generation = self.lock().generation;
        self.set_poller(generation, "polling", "", None);
        let result = self.poll_once();
        match &result {
            Ok(_) => self.set_poller(generation, "idle", "", None),
            Err(error) => self.set_poller(generation, "error", error, None),
        }
        let mut inner = self.lock();
        inner.poller.last_poll_at = Some(crate::channels::now_ms());
        result
    }
}

/// 轮询循环：按配置的间隔拉评论，直到被叫停。
fn poll_loop(core: Arc<Core>, generation: u64) {
    // 可中断的等待：叫停时不用等满一个周期。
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
    let mut first = true;
    while core.is_current(generation) {
        let interval = core.config().poll_interval_secs;
        if !first && !wait(&core, interval) {
            break;
        }
        first = false;
        core.set_poller(generation, "polling", "", None);
        let result = core.poll_once();
        match &result {
            Ok(_) => {
                let next = crate::channels::now_ms() + interval as i64 * 1000;
                core.set_poller(generation, "idle", "", Some(next));
                {
                    let mut inner = core.lock();
                    if inner.generation == generation {
                        inner.poller.last_poll_at = Some(crate::channels::now_ms());
                        inner.poller.next_poll_at = Some(next);
                    }
                }
            }
            Err(error) => {
                // 出错就按周期重试：鉴权失败、网络问题都在状态里显示原因，由人处理。
                let next = crate::channels::now_ms() + interval as i64 * 1000;
                core.set_poller(generation, "error", error, Some(next));
            }
        }
    }
}

#[cfg(test)]
mod tests;
