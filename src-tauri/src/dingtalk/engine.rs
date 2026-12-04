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
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use super::dws::{self, ContextMessage, SendRequest};
use crate::channels::cli_process::{describe_failure, run, terminate};
use crate::channels::record::{auto_sent_since, runs_since};
use super::event::{self, Incoming, Line};
use super::{hindsight, memory};
use crate::channels::guard::{self, GuardOptions};
use super::model::{self, status, Config, Record, RecordPatch, MODE_AUTO};

const READY_MARKER: &str = "[event] ready";
const HEALTH_EVERY: Duration = Duration::from_secs(300);
const STABLE_AFTER: Duration = Duration::from_secs(30);
const SEEN_TTL: Duration = Duration::from_secs(10 * 60);
const SEEN_MAX: usize = 4000;
const AUTH_TTL: Duration = Duration::from_secs(60);
/// 没拿到登录态（超时、dws 出错）时也缓存一小会儿：别让每次刷新都再起一个卡住的 dws。
const AUTH_FAIL_TTL: Duration = Duration::from_secs(30);
/// dws 第一次跑会往 ~/.dws 铺一遍 skills，慢；之后就是一两秒的事。
const AUTH_STATUS_TIMEOUT: Duration = Duration::from_secs(25);
const HOUR_MS: i64 = 3_600_000;
const MEMORY_FILE: &str = "dingtalk-memory.json";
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
    pub retry_in: Option<u64>,
    pub pid: Option<u32>,
}

impl Default for ListenerStatus {
    fn default() -> Self {
        Self { state: "stopped".into(), since: now_ms(), last_event_at: None, error: String::new(), retry_in: None, pid: None }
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
    /// Orbit 自己发出去的消息 id：这些消息触发的 @ 事件不处理（自己 @ 自己的测试会绕一圈回来）。
    self_sent: HashSet<String>,
    sending: HashSet<String>,
    login: Progress,
    install: Progress,
    auth: Option<(Instant, AuthSnapshot)>,
    version: Option<(PathBuf, String)>,
    /// 发出去的问答，起草前按相似度取回（见 `memory.rs`）。单独落盘：收件箱会被清。
    memory: Vec<memory::Entry>,
    hindsight_index: hindsight::Index,
    hindsight_error: Option<String>,
}

impl Inner {
    fn draft_scope(&self, id: &str) -> Option<(&Record, &model::Binding)> {
        if !self.config.memory {
            return None;
        }
        let record = self.inbox.iter().find(|record| record.id == id && record.status == status::RUNNING)?;
        let binding = self.config.binding_for(&record.conversation_id)?;
        (binding.enabled && record.binding_id == binding.id && record.cwd == binding.cwd).then_some((record, binding))
    }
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
    let temp = path.with_extension("json.tmp");
    std::fs::write(&temp, body).map_err(|e| e.to_string())?;
    std::fs::rename(&temp, path).map_err(|e| e.to_string())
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
        let config: Config = read_json(&dir.join("dingtalk.json"));
        let mut inbox: Vec<Record> = read_json(&dir.join("dingtalk-inbox.json"));
        let memory = read_json(&dir.join(MEMORY_FILE));
        let hindsight_index = read_json(&dir.join(HINDSIGHT_INDEX_FILE));
        let now = now_ms();
        let max_age = config.max_message_age_secs as i64 * 1000;
        for record in &mut inbox {
            if record.status == status::RUNNING {
                record.status = status::FAILED.into();
                record.error = "Orbit 在处理这条消息的中途退出了".into();
            } else if record.status == status::QUEUED && now - record.created_at > max_age {
                record.status = status::IGNORED.into();
                record.notes.push("Orbit 重启时已经过了处理时限".into());
            }
        }
        let inner = Inner { config, inbox, memory, hindsight_index, ..Inner::default() };
        Arc::new(Core { dir, sink, inner: Mutex::new(inner), hindsight, hindsight_io: Mutex::new(()) })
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
        model::trim_inbox(&mut inner.inbox);
        if let Err(error) = write_json(&self.dir.join("dingtalk-inbox.json"), &inner.inbox) {
            log::warn!("dingtalk: could not save inbox: {error}");
        }
    }

    fn persist_memory(&self, inner: &Inner) {
        if let Err(error) = write_json(&self.dir.join(MEMORY_FILE), &inner.memory) {
            log::warn!("dingtalk: could not save memory: {error}");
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

    /// 是否在替用户盯着钉钉：窗口关掉时据此决定隐藏而不是退出。
    pub(crate) fn is_active(&self) -> bool {
        let inner = self.lock();
        inner.config.enabled && matches!(inner.listener.state.as_str(), "starting" | "online")
    }

    /* -------------------------------------------------------- 配置 */

    pub(crate) fn save_config(self: &Arc<Self>, config: Config) -> Result<Config, String> {
        let (saved, restart) = {
            let mut inner = self.lock();
            let previous = inner.config.clone();
            let saved = config.normalized(&previous)?;
            let restart = saved.profile != previous.profile || saved.dws_path != previous.dws_path;
            inner.config = saved.clone();
            self.persist_config(&inner);
            (saved, restart)
        };
        if restart {
            self.stop();
        }
        self.reconcile();
        self.schedule_hindsight_sync();
        self.sink.changed();
        Ok(saved)
    }

    /// 收件箱里的快捷开关只写当前群的模式，避免覆盖其他设置或运行中的绑定状态。
    pub(crate) fn set_binding_mode(&self, conversation_id: &str, mode: &str) -> Result<model::Binding, String> {
        if !matches!(mode, MODE_AUTO | model::MODE_DRAFT) {
            return Err("回复模式只能是 draft 或 auto".into());
        }
        let updated = {
            let mut inner = self.lock();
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
            let mut inner = self.lock();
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
            self.persist_config(&inner);
        }
        self.sink.changed();
        Ok(())
    }

    /* -------------------------------------------------------- 收件箱 */

    pub(crate) fn update_record(&self, id: &str, patch: RecordPatch) -> Result<Record, String> {
        let record = {
            let mut inner = self.lock();
            let index = inner.inbox.iter().position(|record| record.id == id).ok_or("找不到这条消息")?;
            let unbound = &inner.inbox[index];
            let new_scope = if unbound.status == status::UNBOUND && patch.status.as_deref() == Some(status::QUEUED) {
                let binding = inner.config.binding_for(&unbound.conversation_id).filter(|b| b.enabled)
                    .ok_or("请先为这个群选择项目")?;
                Some((binding.id.clone(), binding.cwd.clone()))
            } else {
                None
            };
            let record = &mut inner.inbox[index];
            record.apply(patch)?;
            if let Some((id, cwd)) = new_scope {
                record.binding_id = id;
                record.cwd = cwd;
            }
            let record = record.clone();
            self.persist_inbox(&mut inner);
            record
        };
        self.sink.changed();
        Ok(record)
    }

    /// 清掉已经处理完的记录；`all` 时连等着你的也清。返回清了几条。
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
        memory::recall(query, cwd, &inner.memory, limit, conversation_id)
    }

    pub(crate) fn recall_for_draft(self: &Arc<Self>, id: &str) -> memory::Recall {
        let (cwd, conversation_id, query, use_hindsight, bank, can_recall) = {
            let inner = self.lock();
            let Some((record, binding)) = inner.draft_scope(id) else {
                return memory::Recall::default();
            };
            let bank = hindsight::bank_id(&binding.cwd, &binding.conversation_id);
            let can_recall = inner.hindsight_index.get(&bank).is_some_and(|ids| !ids.is_empty());
            (binding.cwd.clone(), binding.conversation_id.clone(), record.text.clone(), binding.hindsight, bank, can_recall)
        };
        let mut hits = Vec::new();
        if use_hindsight {
            self.schedule_hindsight_sync();
            let query = hindsight::clean(&query, &cwd, 1600);
            if can_recall && !query.trim().is_empty() {
                match self.hindsight.recall(&bank, &query) {
                    Ok(recalled) => hits = recalled,
                    Err(error) => log::debug!("dingtalk: using local recall: {error}"),
                }
            }
        }
        // Read the source again after HTTP. Clearing memory or changing a binding can race a recall.
        let inner = self.lock();
        let Some((record, binding)) = inner.draft_scope(id).filter(|(_, binding)| {
            binding.cwd == cwd && binding.conversation_id == conversation_id
        }) else {
            return memory::Recall::default();
        };
        if binding.hindsight {
            let mut seen = HashSet::new();
            let facts: Vec<_> = hits.into_iter().filter_map(|hit| {
                let id = hit.source_id()?;
                if !inner.hindsight_index.get(&bank).is_some_and(|ids| ids.contains(id)) {
                    return None;
                }
                let source = inner.memory.iter().find(|entry| !entry.auto && entry.id == id
                    && entry.belongs_to(&cwd, &conversation_id))?;
                let text = hindsight::clean(&hit.text, &cwd, 400);
                (!text.trim().is_empty() && seen.insert(text.clone())).then(|| memory::Fact {
                    text, source_id: source.id.clone(), sent_at: source.sent_at, edited: source.edited,
                })
            }).take(memory::DEFAULT_HITS).collect();
            if !facts.is_empty() {
                return memory::Recall { facts, ..memory::Recall::default() };
            }
        }
        let query = format!("{}\n{}", record.text, record.quoted);
        memory::Recall {
            replies: memory::recall(&query, &cwd, &inner.memory, memory::DEFAULT_HITS, &conversation_id),
            ..memory::Recall::default()
        }
    }

    /// 本地账本是写入队列。最多一次同步一个小批次，失败时留到下次起草或发送再试。
    pub(crate) fn schedule_hindsight_sync(self: &Arc<Self>) {
        let pending = {
            let inner = self.lock();
            inner.config.memory && inner.config.bindings.iter().any(|b| b.enabled && b.hindsight)
        };
        if !pending { return; }
        let core = self.clone();
        thread::spawn(move || {
            let Ok(_sync) = core.hindsight_io.try_lock() else { return; };
            if let Err(error) = core.sync_hindsight_batch() {
                log::warn!("dingtalk: memory sync failed: {error}");
                core.lock().hindsight_error = Some(error);
                core.sink.changed();
            }
        });
    }

    fn sync_hindsight_batch(&self) -> Result<(), String> {
        let (bank, entries) = {
            let mut inner = self.lock();
            if !inner.config.memory { return Ok(()); }
            let pending = inner.config.bindings.iter().filter(|b| b.enabled && b.hindsight).find_map(|binding| {
                let bank = hindsight::bank_id(&binding.cwd, &binding.conversation_id);
                let uploaded = inner.hindsight_index.get(&bank);
                let mut entries: Vec<_> = inner.memory.iter().filter(|entry| {
                    !entry.auto && !entry.question.trim().is_empty() && !entry.answer.trim().is_empty()
                        && entry.belongs_to(&binding.cwd, &binding.conversation_id)
                        && uploaded.is_none_or(|ids| !ids.contains(&entry.id))
                }).collect();
                entries.sort_by_key(|entry| std::cmp::Reverse(entry.sent_at));
                entries.truncate(hindsight::SYNC_BATCH);
                (!entries.is_empty()).then(|| (bank, entries.into_iter().cloned().collect::<Vec<_>>()))
            });
            let Some((bank, entries)) = pending else { return Ok(()); };
            // Register the bank before I/O so a timed-out retain can still be cleared later.
            inner.hindsight_index.entry(bank.clone()).or_default();
            write_json(&self.dir.join(HINDSIGHT_INDEX_FILE), &inner.hindsight_index)?;
            (bank, entries)
        };
        self.hindsight.retain(&bank, &entries)?;
        {
            let mut inner = self.lock();
            let mut index = inner.hindsight_index.clone();
            index.entry(bank).or_default().extend(entries.into_iter().map(|entry| entry.id));
            let live: HashSet<&str> = inner.memory.iter().map(|entry| entry.id.as_str()).collect();
            for ids in index.values_mut() {
                ids.retain(|id| live.contains(id.as_str()));
            }
            write_json(&self.dir.join(HINDSIGHT_INDEX_FILE), &index)?;
            inner.hindsight_index = index;
            inner.hindsight_error = None;
        }
        self.sink.changed();
        Ok(())
    }

    pub(crate) fn clear_memory(&self) -> Result<usize, String> {
        let _sync = self.hindsight_io.try_lock().map_err(|_| "记忆正在同步，请稍后再清空".to_string())?;
        let banks: Vec<_> = self.lock().hindsight_index.keys().cloned().collect();
        for bank in banks {
            self.hindsight.delete_bank(&bank).map_err(|error| format!("无法清空语义记忆，本地记录已保留。{error}"))?;
        }
        let count = {
            let mut inner = self.lock();
            write_json(&self.dir.join(MEMORY_FILE), &Vec::<memory::Entry>::new())?;
            let count = inner.memory.len();
            inner.memory.clear();
            write_json(&self.dir.join(HINDSIGHT_INDEX_FILE), &hindsight::Index::new())?;
            inner.hindsight_index.clear();
            inner.hindsight_error = None;
            count
        };
        self.sink.changed();
        Ok(count)
    }

    /* -------------------------------------------------------- 收消息 */

    /// 一条 @ 消息进来：去重 → 过年龄 → 找群的绑定 → 过发送人和频率 → 记下并通知界面。
    pub(crate) fn intake(&self, incoming: Incoming) {
        let now = now_ms();
        let mut announce: Option<Record> = None;
        {
            let mut inner = self.lock();
            inner.seen.retain(|_, at| at.elapsed() < SEEN_TTL);
            if inner.seen.len() > SEEN_MAX {
                inner.seen.clear();
            }
            let key = incoming.key();
            if inner.self_sent.contains(&incoming.message_id) {
                log::info!("dingtalk: skipped the echo of our own reply ({})", incoming.message_id);
                return;
            }
            if inner.seen.contains_key(&key) || inner.inbox.iter().any(|record| record.event_key == key) {
                return;
            }
            inner.seen.insert(key.clone(), Instant::now());

            let config = inner.config.clone();
            if now - incoming.created_at > config.max_message_age_secs as i64 * 1000 {
                log::info!("dingtalk: dropped a stale event ({} s old)", (now - incoming.created_at) / 1000);
                return;
            }
            let mut record = Record {
                id: uuid::Uuid::new_v4().to_string(),
                event_key: key,
                message_id: incoming.message_id.clone(),
                conversation_id: incoming.conversation_id.clone(),
                title: incoming.title.clone(),
                sender: incoming.sender.clone(),
                sender_id: incoming.sender_id.clone(),
                text: incoming.text.clone(),
                quoted: incoming.quoted.clone(),
                created_at: incoming.created_at,
                received_at: now,
                ..Record::default()
            };
            match config.binding_for(&incoming.conversation_id) {
                None => {
                    if config.unbound != "inbox" {
                        return;
                    }
                    record.status = status::UNBOUND.into();
                }
                Some(binding) if !binding.enabled => return,
                Some(binding) => {
                    record.binding_id = binding.id.clone();
                    record.cwd = binding.cwd.clone();
                    record.session_path = binding.session_path.clone();
                    if record.title.is_empty() {
                        record.title = model::display_title(binding);
                    }
                    if !binding.allowed_senders.is_empty() && !binding.allowed_senders.contains(&record.sender_id) {
                        record.status = status::IGNORED.into();
                        record.notes.push("发送人不在这个群的允许名单里，没有处理".into());
                    } else if runs_since(&inner.inbox, &binding.id, now - HOUR_MS) >= config.max_runs_per_hour as usize {
                        record.status = status::IGNORED.into();
                        record.notes.push(format!("这个群一小时内触发超过 {} 次，已跳过", config.max_runs_per_hour));
                    } else if incoming.at_all {
                        // @所有人 多半是通知，不是在问你：留着，但不花一轮起草。要回就点「重新起草」。
                        record.status = status::NEEDS_YOU.into();
                        record.needs_human = true;
                        record.notes.push("这条 @ 了所有人，没有自动起草；要回复就点「重新起草」".into());
                    } else {
                        record.status = status::QUEUED.into();
                        announce = Some(record.clone());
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
            inner.inbox.push(record);
            self.persist_inbox(&mut inner);
        }
        self.sink.changed();
        if let Some(record) = announce {
            self.sink.message(&record);
        }
    }

    /* -------------------------------------------------------- 发送 */

    pub(crate) fn send(self: &Arc<Self>, id: &str, text: &str, auto: bool) -> Result<Record, String> {
        let now = now_ms();
        let (record, config, resolved) = {
            let mut inner = self.lock();
            let record = inner.inbox.iter().find(|record| record.id == id).cloned().ok_or("找不到这条消息")?;
            if record.status == status::SENT {
                return Err("这条回复已经发出".into());
            }
            if record.status == status::UNBOUND {
                return Err("这个群还没有绑定项目".into());
            }
            if inner.sending.contains(id) {
                return Err("正在发送，请稍候".into());
            }
            let config = inner.config.clone();
            let binding = config.binding(&record.binding_id);
            if auto {
                // 自动发送的最后一道闸在这里，而不在界面：界面算错了也发不出去。
                let binding = binding.ok_or("这个群的绑定已经删除，不能自动发送")?;
                if config.effective_mode(binding) != MODE_AUTO {
                    return Err("这个群没有开启自动回复".into());
                }
                if record.needs_human {
                    return Err("agent 判断这条需要你本人处理，不会自动发送".into());
                }
                if record.confidence.is_none_or(|confidence| confidence < config.min_confidence) {
                    return Err("agent 的把握不足，不会自动发送".into());
                }
                if auto_sent_since(&inner.inbox, &binding.id, now - HOUR_MS) >= config.max_replies_per_hour as usize {
                    return Err(format!("这个群一小时内已自动回复 {} 条，到上限了", config.max_replies_per_hour));
                }
            }
            let resolved = dws::resolve(&config.dws_path, &self.dir)?;
            inner.sending.insert(id.to_string());
            (record, config, resolved)
        };
        let result = self.send_now(record, &config, &resolved.path, text, auto);
        self.lock().sending.remove(id);
        if !auto && result.is_ok() {
            self.schedule_hindsight_sync();
        }
        self.sink.changed();
        result
    }

    fn send_now(&self, record: Record, config: &Config, dws_path: &Path, text: &str, auto: bool) -> Result<Record, String> {
        let binding = config.binding(&record.binding_id);
        let cwd = if record.cwd.is_empty() { binding.map(|b| b.cwd.clone()).unwrap_or_default() } else { record.cwd.clone() };
        let sanitized = guard::sanitize(
            text,
            &GuardOptions { cwd: &cwd, allow_code: binding.is_some_and(|b| b.allow_code), max_chars: config.max_reply_chars },
        );
        let remainder: String = sanitized.text.replace(guard::CODE_OMITTED, "");
        if sanitized.text.trim().is_empty() {
            return Err("过滤之后没有可发送的内容".into());
        }
        if remainder.trim().is_empty() {
            return Err("回复里只有代码块。钉钉的纯文本消息放不了代码；确实需要发代码的话，在这个群的绑定里打开「允许代码」".into());
        }
        let attempt = record.attempts + 1;
        let key = if attempt == 1 { format!("orbit-dingtalk-{}", record.id) } else { format!("orbit-dingtalk-{}-r{attempt}", record.id) };
        let ai_tag = match config.ai_tag.as_str() {
            "always" => true,
            "never" => false,
            _ => auto,
        };
        // 自己 @ 自己（测试）：回复不再 @ 回去，否则这条回复会再触发一个事件。
        let me = self.lock().auth.as_ref().map(|(_, snapshot)| snapshot.user_name.clone()).unwrap_or_default();
        let to_myself = !me.is_empty() && me == record.sender;
        let args = dws::send_args(&SendRequest {
            conversation_id: &record.conversation_id,
            message_id: &record.message_id,
            sender_id: &record.sender_id,
            text: &sanitized.text,
            quote: config.reply_style == "quote",
            at_sender: config.at_sender && !to_myself,
            ai_tag,
            idempotency_key: &key,
            profile: &config.profile,
        });
        let outcome = run(dws_path, &args, None, Duration::from_secs(60)).map(|output| {
            let ok = output.success() && !stdout_reports_failure(&output.stdout);
            let sent = if ok { dws::sent_message_id(&output.stdout) } else { None };
            let verdict = if ok {
                Ok(())
            } else {
                let detail = describe_failure(&output);
                Err(if dws::is_duplicate_send(&detail) {
                    format!("钉钉提示这条消息已经提交过，可能已经发出，请到群里确认后再决定要不要重发（{detail}）")
                } else {
                    detail
                })
            };
            (sent, verdict)
        });
        let mut inner = self.lock();
        let memory_enabled = inner.config.memory;
        let Some(stored) = inner.inbox.iter_mut().find(|r| r.id == record.id) else {
            return outcome.map(|_| record);
        };
        stored.attempts = attempt;
        if to_myself {
            stored.notes.push("这条是你自己发的，回复没有 @ 回去".into());
        }
        let mut remembered: Option<memory::Entry> = None;
        let mut sent_id: Option<String> = None;
        let result = match outcome {
            Ok((sent, Ok(()))) => {
                sent_id = sent;
                stored.status = status::SENT.into();
                stored.reply = sanitized.text;
                stored.sent_at = Some(now_ms());
                stored.auto = auto;
                stored.error = String::new();
                stored.notes.extend(sanitized.notes);
                // 记进项目记忆：问的是 @ 我的那条，答的是真正发出去的这条。`record` 是发送前的
                // 快照，它的 draft 还是 agent 的原稿——和你发出去的不一样，就是你改过它。
                let edited = !auto && !record.draft.trim().is_empty() && text.trim() != record.draft.trim();
                stored.draft = text.to_string();
                if memory_enabled {
                    remembered = Some(memory::Entry {
                        id: stored.id.clone(),
                        cwd: cwd.clone(),
                        conversation_id: stored.conversation_id.clone(),
                        title: stored.title.clone(),
                        sender: stored.sender.clone(),
                        question: stored.text.clone(),
                        quoted: stored.quoted.clone(),
                        answer: stored.reply.clone(),
                        edited,
                        confidence: stored.confidence,
                        auto,
                        sent_at: stored.sent_at.unwrap_or_default(),
                    });
                }
                Ok(stored.clone())
            }
            Ok((_, Err(error))) | Err(error) => {
                stored.status = status::FAILED.into();
                stored.error = error.clone();
                Err(error)
            }
        };
        self.persist_inbox(&mut inner);
        if let Some(id) = sent_id {
            inner.self_sent.insert(id);
        }
        if let Some(entry) = remembered {
            memory::record(entry, &mut inner.memory);
            self.persist_memory(&inner);
        }
        result
    }

    /// 我加入的群：设置页绑定群时列出来选。
    pub(crate) fn groups(&self) -> Result<Vec<dws::Group>, String> {
        let config = self.config();
        let resolved = dws::resolve(&config.dws_path, &self.dir)?;
        let output = run(&resolved.path, &dws::groups_args(&config.profile), None, Duration::from_secs(60))?;
        if !output.success() {
            return Err(describe_failure(&output));
        }
        Ok(dws::parse_groups(&output.stdout))
    }

    /// 群里最近的几条消息，给 agent 当上下文。拿不到不是大事，调用方当没有。
    pub(crate) fn context(&self, conversation_id: &str, limit: u32, exclude_message_id: &str) -> Result<Vec<ContextMessage>, String> {
        let config = self.config();
        let limit = limit.min(30);
        if limit == 0 || conversation_id.is_empty() {
            return Ok(Vec::new());
        }
        let resolved = dws::resolve(&config.dws_path, &self.dir)?;
        let output = run(
            &resolved.path,
            &dws::context_args(conversation_id, limit + 1, &config.profile),
            None,
            Duration::from_secs(20),
        )?;
        if !output.success() {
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
            inner.listener = ListenerStatus { state: state.into(), since: now_ms(), last_event_at: keep_event_time, error: error.into(), retry_in, pid };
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

    fn handle_line(&self, generation: u64, token: u64, line: &str) {
        if !self.is_live(generation, token) {
            return;
        }
        match event::parse_line(line, now_ms()) {
            Line::Message(incoming) => {
                {
                    let mut inner = self.lock();
                    inner.listener.last_event_at = Some(now_ms());
                }
                self.intake(incoming);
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
    }

    pub(crate) fn start(self: &Arc<Self>) {
        let generation = {
            let mut inner = self.lock();
            if !inner.config.enabled || inner.listener.state != "stopped" {
                return;
            }
            inner.generation += 1;
            inner.listener = ListenerStatus { state: "starting".into(), ..ListenerStatus::default() };
            inner.generation
        };
        self.sink.changed();
        let core = self.clone();
        thread::spawn(move || listener_loop(core, generation));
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
                let output = run(&found.path, &dws::auth_status_args(), None, AUTH_STATUS_TIMEOUT);
                let snapshot = match output {
                    Ok(output) => {
                        let parsed = dws::parse_auth_status(&output);
                        AuthSnapshot { authenticated: parsed.authenticated, message: parsed.message, who: parsed.who, user_name: parsed.user_name, failed: !output.success() && !parsed.authenticated }
                    }
                    Err(error) => AuthSnapshot { authenticated: false, message: error, who: String::new(), user_name: String::new(), failed: true },
                };
                self.lock().auth = Some((Instant::now(), snapshot));
            }
            if let Some((_, snapshot)) = &self.lock().auth {
                auth = json!({ "authenticated": snapshot.authenticated, "message": snapshot.message, "who": snapshot.who, "failed": snapshot.failed });
            }
        }
        let inner = self.lock();
        let open = |wanted: &[&str]| inner.inbox.iter().filter(|r| wanted.contains(&r.status.as_str())).count();
        json!({
            "supported": true,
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
                "indexed": inner.hindsight_index.values().map(HashSet::len).sum::<usize>(),
                "error": inner.hindsight_error,
            },
            "config": inner.config,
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
        let resolved = dws::resolve(&self.config().dws_path, &self.dir)?;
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
            let output = run(&resolved.path, &dws::login_args(), None, Duration::from_secs(300));
            let (state, message) = match output {
                Ok(output) if output.success() => ("ok", "已登录".to_string()),
                Ok(output) => ("failed", describe_failure(&output)),
                Err(error) => ("failed", error),
            };
            {
                let mut inner = core.lock();
                inner.login = Progress { state: state.into(), message };
                inner.auth = None;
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

    pub(crate) fn logout(self: &Arc<Self>) -> Result<(), String> {
        let resolved = dws::resolve(&self.config().dws_path, &self.dir)?;
        // 先停监听：退出登录后它只会反复报鉴权失败。
        self.stop();
        let output = run(&resolved.path, &dws::logout_args(), None, Duration::from_secs(30))?;
        self.lock().auth = None;
        self.sink.changed();
        if output.success() {
            Ok(())
        } else {
            Err(describe_failure(&output))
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
        core.set_listener(generation, "starting", "", None, None);
        let mut command = Command::new(&program);
        command
            .args(dws::listener_args(&profile))
            .env("NO_COLOR", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        crate::hide_window_console(&mut command);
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
                    core.handle_line(generation, token, &line);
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
