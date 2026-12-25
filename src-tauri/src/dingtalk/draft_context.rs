//! Context for a DingTalk draft. A quote relates messages by platform ID within
//! the same account, group, and bound project. Similar words are search hints.

use serde::Serialize;
use std::collections::HashSet;

use super::dws::ContextMessage;
use super::memory::{self, Entry, Scope};
use super::model::{status, Record};

const MAX_THREAD_TURNS: usize = 4;

/// Apply owner reviews by source ID, never by matching the wording of a group message.
pub(crate) struct ReviewedReplies<'a> {
    entries: Vec<&'a Entry>,
    memory_enabled: bool,
}

impl<'a> ReviewedReplies<'a> {
    pub(crate) fn new(record: &Record, ledger: &'a [Entry], memory_enabled: bool) -> Self {
        let scope = Scope::from(record);
        Self { entries: ledger.iter().filter(|e| scope.contains(e) && e.group_correction.is_some()).collect(), memory_enabled }
    }

    fn text(&self, entry: &'a Entry) -> &'a str {
        if self.memory_enabled { entry.group_answer() } else { "" }
    }

    fn by_record(&self, id: &str) -> Option<&'a str> {
        self.entries.iter().find(|entry| entry.id == id).map(|entry| self.text(entry))
    }

    pub(crate) fn by_message(&self, id: &str) -> Option<&'a str> {
        if id.is_empty() { return None; }
        self.entries.iter().find(|entry| entry.reply_message_id == id).map(|entry| self.text(entry))
    }

    pub(crate) fn update_work(&self, work: &mut [WorkItem]) {
        for item in work {
            if let Some(text) = self.by_record(&item.id) {
                item.reply = review_notice(text);
            }
        }
    }

    /// A long-running Pi session may still contain an earlier answer. Refer to the
    /// original question so that a relevant invalidation also reaches an unquoted follow-up.
    pub(crate) fn history_notices(&self, query: &str) -> Vec<String> {
        if !self.memory_enabled || query.is_empty() { return Vec::new(); }
        let relevance = memory::relevance_to(query);
        let mut matches: Vec<_> = self.entries.iter().filter_map(|entry| {
            let score = relevance(&entry.question).max(relevance(&entry.answer)).max(relevance(entry.group_answer()));
            (score >= memory::MIN_SCORE).then_some((score, *entry))
        }).collect();
        matches.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| b.1.sent_at.cmp(&a.1.sent_at)));
        matches.into_iter().take(memory::DEFAULT_HITS).map(|(_, entry)| {
            format!("关于「{}」的旧回复：{}", chars(&entry.question, 120), review_notice(self.text(entry)))
        }).collect()
    }
}

pub(crate) fn review_notice(text: &str) -> String {
    if text.is_empty() { "本人已停用当时的回复作为参考".to_owned() }
    else { format!("本人更正：{text}") }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Turn {
    pub sender: String,
    pub text: String,
    pub reply: String,
    pub auto: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub correction: Option<String>,
}

pub(crate) fn root(record: &Record) -> &str {
    if record.thread_id.is_empty() { &record.id } else { &record.thread_id }
}

fn same_scope(record: &Record, candidate: &Record) -> bool {
    Scope::from(record).matches(&candidate.owner_profile, &candidate.cwd, &candidate.conversation_id)
        && candidate.id != record.id
        && candidate.received_at <= record.received_at
        && !matches!(candidate.status.as_str(), status::UNBOUND | status::IGNORED)
}

/// Existing inbox data has priority. Sent replies remain linkable through the
/// ledger after the user clears the processed inbox.
pub(crate) fn linked_root(record: &Record, inbox: &[Record], ledger: &[Entry]) -> String {
    let quote = &record.quoted_message_id;
    if quote.is_empty() || !record.thread_id.is_empty() {
        return record.thread_id.clone();
    }
    if let Some(parent) = inbox.iter().find(|parent| same_scope(record, parent)
        && (parent.message_id == *quote || parent.reply_message_id == *quote)) {
        return root(parent).to_string();
    }
    let scope = Scope::from(record);
    ledger.iter().find(|entry| scope.contains(entry) && entry.id != record.id
        && entry.received_at <= record.received_at
        && (entry.message_id == *quote || entry.reply_message_id == *quote))
        .map(|entry| entry.thread_root().to_string()).unwrap_or_default()
}

pub(crate) fn turns(record: &Record, inbox: &[Record], ledger: &[Entry], reviews: &ReviewedReplies<'_>) -> Vec<Turn> {
    let topic = &record.thread_id;
    if topic.is_empty() {
        return Vec::new();
    }
    let scope = Scope::from(record);
    let mut seen = HashSet::new();
    let mut eligible = Vec::new();
    for prior in inbox.iter().filter(|prior| same_scope(record, prior) && root(prior) == topic) {
        if seen.insert(prior.id.as_str()) {
            let reply = if prior.status == status::SENT { prior.reply.as_str() } else { "" };
            eligible.push((prior.id.as_str(), prior.received_at, prior.sender.as_str(), prior.text.as_str(), reply, prior.auto));
        }
    }
    for entry in ledger.iter().filter(|entry| scope.contains(entry) && entry.id != record.id
        && entry.thread_root() == topic && entry.received_at <= record.received_at) {
        if seen.insert(entry.id.as_str()) {
            eligible.push((entry.id.as_str(), entry.received_at, entry.sender.as_str(), entry.question.as_str(), entry.answer.as_str(), entry.auto));
        }
    }
    // Keep the original request and the newest updates, including siblings
    // that other people sent while quoting the same original message.
    eligible.sort_by_key(|(id, time, ..)| (*id != topic, *time));
    if eligible.len() > MAX_THREAD_TURNS {
        eligible.drain(1..eligible.len() - (MAX_THREAD_TURNS - 1));
    }
    eligible.into_iter().map(|(id, _, sender, text, reply, auto)| {
        let correction = reviews.by_record(id).map(str::to_owned);
        Turn {
            sender: chars(sender, 80), text: chars(text, 500),
            reply: if correction.is_some() { String::new() } else { chars(reply, 350) },
            auto, correction,
        }
    }).collect()
}

pub(crate) fn query(record: &Record, thread: &[Turn], quoted: &str) -> String {
    let mut parts = Vec::new();
    let subject = thread.iter().find_map(|turn| memory::searchable(&turn.text));
    for text in [memory::searchable(&record.text), subject, memory::searchable(quoted)].into_iter().flatten() {
        let text: String = text.chars().take(500).collect();
        if !parts.contains(&text) {
            parts.push(text);
        }
    }
    parts.join("\n")
}

/// 群聊上下文怎么取，照 Mastra Memory 的三层来（`lastMessages` / `messageRange` / `semanticRecall`）：
///
/// 1. **最近几条**（`last`）：群里最新的几条总是带，不管和这条 @ 有没有关系——在群里就该知道刚才发生了什么。
/// 2. **这条 @ 的前后几句**（`before` / `after`）：以 @ 那条为命中，前后各带几句；@ 之后、处理之前又来的补充也算。
/// 3. **相关片段**（`recall`）：再往前翻 `window` 条，按用词相似度找几条，每条各带前后一句；命中的那一行标 `highlight`，
///    提示词里用 ▶ 标出来，agent 知道哪几行是在回答它。相似度是本地账本用的那套 TF-IDF 余弦，不另起服务。
///
/// 三层合并后按时间排，同一行只出现一次。
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct ChatWindow {
    pub last: usize,
    pub before: usize,
    pub after: usize,
    pub recall: usize,
    pub window: usize,
}

impl Default for ChatWindow {
    fn default() -> Self {
        Self { last: 10, before: 3, after: 1, recall: 3, window: 80 }
    }
}

impl ChatWindow {
    /// 三层都关着：一条群聊都不拉。
    pub(crate) fn is_off(&self) -> bool {
        self.last == 0 && self.before == 0 && self.after == 0 && self.recall == 0
    }

    /// 要向平台拉多少条：最大的那一层再加一（@ 那条自己会被排除）。
    pub(crate) fn fetch(&self) -> u32 {
        if self.is_off() { 0 } else { self.last.max(self.before + self.after + 1).max(self.window) as u32 + 1 }
    }
}

/// 相关片段每条带的前后各几句（Mastra `semanticRecall.messageRange`）。
const RECALL_RANGE: usize = 1;

pub(crate) fn chat_window(messages: Vec<ContextMessage>, anchor_at: Option<i64>, query: &str, window: ChatWindow) -> Vec<ContextMessage> {
    if window.last == 0 && window.before == 0 && window.after == 0 && window.recall == 0 {
        return Vec::new();
    }
    let total = messages.len();
    // @ 那条被排除在列表之外：按时间找插入点，它前面是 before，后面是 after。
    let anchor = anchor_at.map_or(total, |at| messages.iter().position(|message| message.at.is_some_and(|m| m > at)).unwrap_or(total));
    let history_from = total.saturating_sub(window.last);
    let around_from = anchor.saturating_sub(window.before);
    let around_to = (anchor + window.after).min(total);
    let mut picked: Vec<usize> = (history_from..total).chain(around_from..around_to).collect();
    picked.sort_unstable();
    picked.dedup();

    let mut messages = messages;
    if window.recall > 0 && history_from > 0 {
        // 更早的记录：TF-IDF 余弦打分，命中的标 highlight，并各带前后一句。
        let docs: Vec<(usize, Vec<String>, Vec<String>)> = (0..history_from)
            .filter(|index| !(*index >= around_from && *index < around_to))
            .map(|index| (index, memory::tokens(&memory::searchable(&messages[index].text).unwrap_or_default()), Vec::new()))
            .collect();
        let idf = memory::document_frequency(&docs);
        let query_tokens = memory::tokens(query);
        let query_weight = memory::weighted(&query_tokens, &idf);
        let mut hits: Vec<(f64, usize)> = docs
            .iter()
            .filter_map(|(index, tokens, _)| {
                let score = memory::cosine(&query_weight, &memory::weighted(tokens, &idf));
                (score >= memory::MIN_SCORE).then_some((score, *index))
            })
            .collect();
        hits.sort_by(|a, b| b.0.total_cmp(&a.0).then(a.1.cmp(&b.1)));
        hits.truncate(window.recall);
        for (_, index) in &hits {
            messages[*index].highlight = true;
            for neighbour in index.saturating_sub(RECALL_RANGE)..(*index + RECALL_RANGE + 1).min(history_from) {
                picked.push(neighbour);
            }
        }
        picked.sort_unstable();
        picked.dedup();
    }
    picked.into_iter().map(|index| messages[index].clone()).collect()
}

/* ------------------------------------------------------------ 本群的工作 */

const MAX_WORK_ITEMS: usize = 8;
const MAX_CROSS_GROUP_OPEN_ITEMS: usize = 6;

/// 同一群、同一项目里最近做过或正在做的需求。起草会话是新的，得知道「上一条在干什么」，
/// 别人问「做完了吗、在哪个分支」时答案就在这里，而不是转给本人。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkItem {
    pub id: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub quoted: bool,
    /// 跨群未完结任务展示来源群名。
    #[serde(skip_serializing_if = "String::is_empty")]
    pub group: String,
    /// 对方当时 @ 过来的原话。
    pub ask: String,
    pub sender: String,
    /// 开发中 / 等确认 / 需要本人 / 已回复。
    pub state: String,
    /// 开发会话开工、收工时项目的分支；正在开发时由调用方换成当前分支。
    pub branch: String,
    /// GitLab MR 最新跟进状态（如 `MR已合并` / `MR已关闭` / `MR待合并`），避免把已合入的旧草稿误报为待 review。
    #[serde(skip_serializing_if = "String::is_empty")]
    pub mr_status: String,
    /// 开发会话的文件名，给界面定位用。
    pub session: String,
    /// 开发会话文件的全路径，只在 Rust 里读进度用，不出到界面。
    #[serde(skip)]
    pub session_path: String,
    /// 开发会话最后一条回复（开发中时就是当前进度）。
    pub progress: String,
    /// 已发出或待确认的回复。
    pub reply: String,
    pub received_at: i64,
    pub started_at: Option<i64>,
}

fn chars(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}

/// 绑定仓库真实存在的活跃分支清单：让起草规划层把领导口语（「35 发版分支」「内测分支」）准确映射到真实分支。
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoBranches {
    pub root: String,
    pub repo: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub default_branch: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub configured_base: String,
    pub branches: Vec<String>,
}

/// 正在等待群内确认/拍板的排查方案（`propose_plan` / `clarify`）。
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AwaitingPlan {
    pub id: String,
    pub ask: String,
    pub sender: String,
    pub plan: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub base_branch: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub target_branch: String,
    pub sent_at: i64,
}

/// 扫描单个 Git 仓库当前本地与 `origin/*` 的活跃分支（纯只读、不联网、不碰工作区，毫秒级）。
pub(crate) fn discover_repo_branches(root: &str, configured_base: Option<&str>) -> Option<RepoBranches> {
    let path = crate::git::expand_home(root);
    if !path.is_dir() || crate::git::git_stdout(&path, &["rev-parse", "--show-toplevel"]).is_none() {
        return None;
    }
    let repo = path.file_name().and_then(|n| n.to_str()).unwrap_or(root).to_owned();
    let default_branch = crate::git::git_stdout(&path, &["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"])
        .map(|s| s.strip_prefix("origin/").unwrap_or(&s).to_owned())
        .or_else(|| crate::git::git_stdout(&path, &["symbolic-ref", "--quiet", "--short", "HEAD"]))
        .unwrap_or_default();
    let raw = crate::git::git_stdout(
        &path,
        &[
            "for-each-ref",
            "--sort=-committerdate",
            "--format=%(refname:short)",
            "refs/remotes/origin",
            "refs/heads",
        ],
    )
    .unwrap_or_default();
    let mut seen = HashSet::new();
    let mut branches = Vec::new();
    for line in raw.lines().map(str::trim).filter(|l| !l.is_empty()) {
        if line == "origin" || line == "origin/HEAD" || line.ends_with("/HEAD") {
            continue;
        }
        let short = line.strip_prefix("origin/").unwrap_or(line);
        if short.starts_with("orbit/") || !super::model::valid_branch_name(short) {
            continue;
        }
        if seen.insert(short.to_owned()) {
            branches.push(short.to_owned());
            if branches.len() >= 24 {
                break;
            }
        }
    }
    Some(RepoBranches {
        root: root.to_owned(),
        repo,
        default_branch,
        configured_base: configured_base.unwrap_or_default().to_owned(),
        branches,
    })
}

/// 收集本群近 4 小时内已发出或待确认的「排查方案 / 澄清追问」，让领导无需点击引用回复也能直接拍板推进。
pub(crate) fn awaiting_plans(record: &Record, inbox: &[Record], now_ms: i64) -> Vec<AwaitingPlan> {
    const WINDOW_MS: i64 = 4 * 60 * 60 * 1000;
    let scope = Scope::from(record);
    let mut plans: Vec<_> = inbox
        .iter()
        .filter(|other| {
            other.id != record.id
                && other.binding_id == record.binding_id
                && other.awaiting_confirm
                && other.status == status::SENT
                && other.sent_at.is_some_and(|at| now_ms.saturating_sub(at) <= WINDOW_MS)
                && scope.matches(&other.owner_profile, &other.cwd, &other.conversation_id)
        })
        .map(|other| AwaitingPlan {
            id: other.id.clone(),
            ask: chars(other.text.trim(), 160),
            sender: chars(&other.sender, 80),
            plan: chars(other.reply.trim(), 280),
            base_branch: other.requested_base_branch.clone().unwrap_or_default(),
            target_branch: other.requested_target_branch.clone().unwrap_or_default(),
            sent_at: other.sent_at.unwrap_or(other.received_at),
        })
        .collect();
    plans.sort_by_key(|p| std::cmp::Reverse(p.sent_at));
    plans.truncate(3);
    plans
}

fn format_mr_follow_state(state: &str, pipeline: &str) -> String {
    match state {
        "merged" => "MR已合并".into(),
        "closed" => "MR已关闭".into(),
        "opened" if !pipeline.is_empty() => format!("MR待合并（CI {pipeline}）"),
        "opened" => "MR待合并".into(),
        _ => String::new(),
    }
}

fn resolve_mr_status(other: &Record, root_id: &str, branch: Option<&str>, inbox: &[Record]) -> String {
    let mut urls = Vec::new();
    if let Some(url) = other
        .dev_task
        .as_ref()
        .and_then(|t| t.mr.as_ref())
        .map(|m| m.url.clone())
    {
        urls.push(url);
    }
    for url in super::engine::mr_follow_up::extract_mr_urls(&other.reply)
        .into_iter()
        .chain(super::engine::mr_follow_up::extract_mr_urls(&other.draft))
    {
        if !urls.contains(&url) {
            urls.push(url);
        }
    }
    if let Some(follow) = &other.mr_follow_up {
        if !follow.url.is_empty() && !urls.contains(&follow.url) {
            urls.push(follow.url.clone());
        }
    }

    let best_follow = inbox
        .iter()
        .filter(|sib| sib.owner_profile == other.owner_profile)
        .filter_map(|sib| {
            let follow = sib.mr_follow_up.as_ref()?;
            let same_root = sib.root_task_id(inbox) == root_id;
            let same_branch = branch.is_some_and(|b| !b.is_empty() && sib.primary_task_branch() == Some(b));
            let same_url = !follow.url.is_empty() && urls.contains(&follow.url);
            (same_root || same_branch || same_url).then_some(follow)
        })
        .max_by_key(|f| f.checked_at);

    if let Some(follow) = best_follow {
        let formatted = format_mr_follow_state(&follow.state, &follow.pipeline);
        if !formatted.is_empty() {
            return formatted;
        }
    }

    if !urls.is_empty() {
        if let Some(notif) = inbox
            .iter()
            .filter(|row| {
                row.owner_profile == other.owner_profile
                    && row.event_key.starts_with("mr-follow:")
                    && urls.iter().any(|u| row.reply.contains(u) || row.draft.contains(u))
            })
            .max_by_key(|row| row.received_at)
        {
            let body = if !notif.reply.is_empty() { &notif.reply } else { &notif.draft };
            if body.contains("· merged") {
                return "MR已合并".into();
            }
            if body.contains("· closed") {
                return "MR已关闭".into();
            }
            if body.contains("· opened") {
                return "MR待合并".into();
            }
        }
    }
    String::new()
}

pub(crate) fn work(record: &Record, inbox: &[Record], quoted_task: Option<&str>) -> Vec<WorkItem> {
    const FAILED_DISPATCH_WINDOW_MS: i64 = 6 * 60 * 60 * 1000;
    let scope = Scope::from(record);
    let is_recent_failed_dispatch = |other: &Record| {
        !other.has_development()
            && other.assignment.is_none()
            && !other.owner_command
            && other.orbit_only
            && matches!(other.status.as_str(), status::NEEDS_YOU | status::FAILED)
            && !other.error.trim().is_empty()
            && record.received_at.saturating_sub(other.received_at) <= FAILED_DISPATCH_WINDOW_MS
    };
    let mut items: Vec<_> = inbox
        .iter()
        .filter(|other| other.id != record.id && other.binding_id == record.binding_id
            && (other.has_development() || other.assignment.is_some() || is_recent_failed_dispatch(other))
            && scope.matches(&other.owner_profile, &other.cwd, &other.conversation_id))
        .filter_map(|other| {
            let failed_dispatch = is_recent_failed_dispatch(other);
            let task_id = other.root_task_id(inbox);
            let branch = other.primary_task_branch();
            let mr_status = if failed_dispatch {
                String::new()
            } else {
                resolve_mr_status(other, task_id, branch, inbox)
            };
            let state = if failed_dispatch {
                "开单失败（未执行）"
            } else if let Some(assignment) = &other.assignment {
                if assignment.finished {
                    if other.status == status::SENT { "流程已回复" } else { "流程待确认" }
                } else if !assignment.waiting.is_empty() {
                    "流程等本人"
                } else {
                    match other.status.as_str() {
                        status::RUNNING | status::QUEUED => "流程执行中",
                        status::NEEDS_YOU => "流程需要本人",
                        _ => return None,
                    }
                }
            } else {
                match other.status.as_str() {
                    status::RUNNING => "开发中",
                    status::DRAFTED => if mr_status == "MR已合并" || mr_status == "MR已关闭" { "已收口" } else { "等确认" },
                    status::NEEDS_YOU => if mr_status == "MR已合并" || mr_status == "MR已关闭" { "已收口" } else { "需要本人" },
                    status::SENT => "已回复",
                    _ => return None,
                }
            };
            let session_path = other.task_session_path().to_owned();
            let session = session_path.rsplit(['/', '\\']).next().unwrap_or("").to_string();
            let workflow_summary = other.assignment.as_ref().and_then(|work| {
                work.history.last().map(|last| format!("流程「{}」阶段「{}」：{}", work.flow, last.stage, chars(last.text.trim(), 140)))
            });
            let reply_text = if failed_dispatch {
                format!("未开单，原因：{}", chars(other.error.trim(), 160))
            } else if other.status == status::SENT {
                chars(other.reply.trim(), 200)
            } else if !other.draft.trim().is_empty() {
                chars(other.draft.trim(), 200)
            } else {
                workflow_summary.unwrap_or_default()
            };
            let is_quoted = quoted_task.is_some_and(|q| q == task_id || q == other.development_id());
            Some((task_id, WorkItem {
                id: other.id.clone(),
                quoted: is_quoted,
                group: String::new(),
                ask: chars(other.text.trim(), 160),
                sender: chars(&other.sender, 80),
                state: state.into(),
                branch: branch.unwrap_or_default().to_owned(),
                mr_status,
                session,
                session_path,
                progress: String::new(),
                reply: reply_text,
                received_at: other.received_at,
                started_at: other.task_started_at,
            }))
        })
        .collect();
    // 同一条链路/同一开发分支可能有多条续做记录：若其中某条仍在「开发中」，优先保留运行中条目，否则取最新一条。
    let active_roots: HashSet<&str> = items
        .iter()
        .filter(|(_, item)| item.state == "开发中" || item.state == "流程执行中")
        .map(|(id, _)| *id)
        .collect();
    let active_branches: HashSet<String> = items
        .iter()
        .filter(|(_, item)| (item.state == "开发中" || item.state == "流程执行中") && !item.branch.is_empty())
        .map(|(_, item)| item.branch.clone())
        .collect();
    items.sort_by_key(|(id, item)| {
        let running_on_same_unit = (active_roots.contains(id) || (!item.branch.is_empty() && active_branches.contains(&item.branch)))
            && (item.state == "开发中" || item.state == "流程执行中");
        (
            std::cmp::Reverse(item.quoted),
            std::cmp::Reverse(running_on_same_unit),
            std::cmp::Reverse(item.received_at),
        )
    });
    let mut seen_ids = HashSet::new();
    let mut seen_branches = HashSet::new();
    let mut deduped: Vec<WorkItem> = items
        .into_iter()
        .filter_map(|(id, item)| {
            let new_id = seen_ids.insert(id);
            let new_branch = item.branch.is_empty() || seen_branches.insert(item.branch.clone());
            (new_id && new_branch).then_some(item)
        })
        .collect();
    deduped.sort_by_key(|item| (std::cmp::Reverse(item.quoted), std::cmp::Reverse(item.received_at)));
    deduped.truncate(MAX_WORK_ITEMS);
    deduped
}

/// 跨群未完结任务台账：汇总同一钉钉账号在**其他群/其他绑定项目**下尚未收口的任务（开发中、排队中、待确认、需要本人），
/// 过滤掉 MR 已经合并/关闭的历史卡片，让任何群问「还有没做完的任务吗」都能直接拿到全局真实状态。
pub(crate) fn cross_group_open_work(record: &Record, inbox: &[Record]) -> Vec<WorkItem> {
    if record.owner_profile.is_empty() {
        return Vec::new();
    }
    let same_local_scope = Scope::from(record);
    let mut items: Vec<_> = inbox
        .iter()
        .filter(|other| {
            other.id != record.id
                && other.owner_profile == record.owner_profile
                && !other.owner_command
                && !other.event_key.starts_with("mr-follow:")
                && !same_local_scope.matches(&other.owner_profile, &other.cwd, &other.conversation_id)
                && matches!(
                    other.status.as_str(),
                    status::RUNNING | status::QUEUED | status::DRAFTED | status::NEEDS_YOU
                )
        })
        .filter_map(|other| {
            let task_id = other.root_task_id(inbox);
            let branch = other.primary_task_branch();
            let mr_status = resolve_mr_status(other, task_id, branch, inbox);
            if mr_status == "MR已合并" || mr_status == "MR已关闭" {
                return None;
            }
            let state = match other.status.as_str() {
                status::RUNNING if other.has_development() => "开发中",
                status::RUNNING => "处理中",
                status::QUEUED => "排队中",
                status::DRAFTED => "等确认",
                status::NEEDS_YOU => "需要本人",
                _ => return None,
            };
            let session_path = other.task_session_path().to_owned();
            let session = session_path.rsplit(['/', '\\']).next().unwrap_or("").to_string();
            let reply_text = if !other.draft.trim().is_empty() {
                chars(other.draft.trim(), 160)
            } else if !other.task_brief.trim().is_empty() {
                chars(other.task_brief.trim(), 160)
            } else if !other.error.trim().is_empty() {
                chars(other.error.trim(), 160)
            } else {
                String::new()
            };
            let group = if !other.title.trim().is_empty() {
                chars(other.title.trim(), 60)
            } else {
                chars(other.conversation_id.trim(), 40)
            };
            Some((
                task_id,
                WorkItem {
                    id: other.id.clone(),
                    quoted: false,
                    group,
                    ask: chars(other.text.trim(), 140),
                    sender: chars(&other.sender, 60),
                    state: state.into(),
                    branch: branch.unwrap_or_default().to_owned(),
                    mr_status,
                    session,
                    session_path,
                    progress: String::new(),
                    reply: reply_text,
                    received_at: other.received_at,
                    started_at: other.task_started_at,
                },
            ))
        })
        .collect();
    items.sort_by_key(|(_, item)| {
        (
            std::cmp::Reverse(item.state == "开发中" || item.state == "处理中"),
            std::cmp::Reverse(item.received_at),
        )
    });
    let mut seen_ids = HashSet::new();
    let mut seen_branches = HashSet::new();
    items
        .into_iter()
        .filter_map(|(id, item)| {
            let new_id = seen_ids.insert(id);
            let new_branch = item.branch.is_empty() || seen_branches.insert(item.branch.clone());
            (new_id && new_branch).then_some(item)
        })
        .take(MAX_CROSS_GROUP_OPEN_ITEMS)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(text: &str, at: i64) -> ContextMessage {
        ContextMessage { sender: "张三".into(), text: text.into(), at: Some(at), highlight: false, message_id: text.into() }
    }

    #[test]
    fn the_chat_window_merges_latest_lines_the_around_the_and_semantic_hits_in_time_order() {
        // 12 条按时间排，每条一个不同的词；@ 那条在 10 和 11 之间（时间 105）。
        let words = ["登录", "分包", "暗色", "构建", "发布", "审核", "回滚", "缓存", "灰度", "监控", "日志", "权限"];
        let messages: Vec<ContextMessage> = words.iter().enumerate().map(|(i, word)| line(&format!("{word}出了问题"), i as i64 * 10 + 10)).collect();
        let query = "暗色主题的按钮看不清";
        // last=3 → 10,11,12（日志、权限 + 监控）；before=2/after=1 围绕 105 → 灰度、监控在前，日志在后；
        // recall=1 → 「暗色」那条命中（▶），各带前后一句 → 分包、暗色、构建。
        let got = chat_window(messages.clone(), Some(105), query, ChatWindow { last: 3, before: 2, after: 1, recall: 1, window: 12 });
        let texts: Vec<(&str, bool)> = got.iter().map(|m| (m.text.as_str(), m.highlight)).collect();
        assert_eq!(texts, [
            ("分包出了问题", false), ("暗色出了问题", true), ("构建出了问题", false),
            ("灰度出了问题", false), ("监控出了问题", false), ("日志出了问题", false), ("权限出了问题", false),
        ]);
        // 全关就一条不拉；只关召回就只剩最近几条 + 前后。
        assert!(chat_window(messages.clone(), Some(105), query, ChatWindow { last: 0, before: 0, after: 0, recall: 0, window: 12 }).is_empty());
        let got = chat_window(messages.clone(), Some(105), query, ChatWindow { last: 3, before: 2, after: 1, recall: 0, window: 12 });
        assert_eq!(got.iter().map(|m| m.text.as_str()).collect::<Vec<_>>(), ["灰度出了问题", "监控出了问题", "日志出了问题", "权限出了问题"]);
        // @ 是最新一条：after 为空，before 接在最近几条前面。
        let got = chat_window(messages, Some(130), query, ChatWindow { last: 1, before: 2, after: 1, recall: 0, window: 12 });
        assert_eq!(got.iter().map(|m| m.text.as_str()).collect::<Vec<_>>(), ["日志出了问题", "权限出了问题"]);
        assert_eq!(ChatWindow { last: 10, before: 3, after: 1, recall: 3, window: 80 }.fetch(), 81);
        assert_eq!(ChatWindow { last: 0, before: 0, after: 0, recall: 0, window: 80 }.fetch(), 0);
    }

    fn dev_record(id: &str, status_name: &str, at: i64) -> Record {
        let mut record = Record::default();
        record.id = id.into();
        record.owner_profile = "org:me".into();
        record.cwd = "/project".into();
        record.conversation_id = "cid".into();
        record.status = status_name.into();
        record.received_at = at;
        record.task_session = Some(crate::dingtalk::development::ProjectSession { cwd: "/project".into(), session_path: "/sessions/orbit-abc.jsonl".into() });
        record
    }

    #[test]
    fn the_work_ledger_lists_recent_development_in_the_same_group_and_project_only() {
        let current = dev_record("now", status::RUNNING, 100);
        let mut other_group = dev_record("g", status::SENT, 90);
        other_group.conversation_id = "other".into();
        let inbox = vec![
            dev_record("old", status::SENT, 10),
            dev_record("running", status::RUNNING, 60),
            dev_record("failed", status::FAILED, 70),
            other_group,
            dev_record("now", status::RUNNING, 100),
        ];
        let items = work(&current, &inbox, None);
        assert_eq!(items.iter().map(|item| item.id.as_str()).collect::<Vec<_>>(), ["running", "old"], "newest first, failures and other groups excluded, the current message excluded");
        assert_eq!(items[0].state, "开发中");
        assert_eq!(items[0].session, "orbit-abc.jsonl");
        let mut win_task = dev_record("win", status::RUNNING, 80);
        win_task.task_session = Some(crate::dingtalk::development::ProjectSession {
            cwd: "/project".into(),
            session_path: r"C:\Users\dev\.pi\sessions\orbit-win.jsonl".into(),
        });
        let win_items = work(&current, &[win_task], None);
        assert_eq!(win_items[0].session, "orbit-win.jsonl");
        let plain = Record::default();
        assert!(work(&plain, &inbox, None).is_empty(), "a message without an account, project or group has no scope");
    }

    #[test]
    fn work_deduplicates_continuation_chains_surfaces_mr_merge_state_and_collects_cross_group_open_work() {
        let mut current = dev_record("ask-status", status::RUNNING, 500);
        current.binding_id = "b1".into();

        // 1. Multi-hop continuation chain on the same branch (!750): A -> B -> C should collapse to 1 item with MR已合并.
        let mut r_a = dev_record("750-a", status::SENT, 100);
        r_a.binding_id = "b1".into();
        r_a.dev_task = serde_json::from_value(serde_json::json!({
            "baseBranch": "dev",
            "baseSha": "111",
            "branch": "fix/todo-active-on-session-switch",
            "remote": "origin",
            "remoteFingerprint": "",
            "publishProject": "",
            "worktree": "/wt/750",
            "sessionPath": "/sessions/750.jsonl",
            "mr": null
        }))
        .unwrap();
        r_a.reply = "http://git.example.com/team/app/-/merge_requests/750 (Draft)".into();
        r_a.mr_follow_up = serde_json::from_value(serde_json::json!({
            "url": "http://git.example.com/team/app/-/merge_requests/750",
            "head": "abc",
            "state": "merged",
            "pipeline": "success",
            "checkedAt": 400,
            "summary": "",
            "fingerprint": "fp-750"
        }))
        .unwrap();

        let mut r_b = r_a.clone();
        r_b.id = "750-b".into();
        r_b.task_origin_id = "750-a".into();
        r_b.status = status::DRAFTED.into();
        r_b.received_at = 200;
        r_b.mr_follow_up = None;

        let mut r_c = r_b.clone();
        r_c.id = "750-c".into();
        r_c.task_origin_id = "750-b".into();
        r_c.status = status::SENT.into();
        r_c.received_at = 300;

        // 2. Stuck needs_you card (!744) whose MR was already merged (via mr-follow notification): marked 已收口 + MR已合并, never falsely open!
        let mut r_744 = dev_record("744", status::NEEDS_YOU, 150);
        r_744.binding_id = "b1".into();
        r_744.draft = "MR: http://git.example.com/team/app/-/merge_requests/744 (Draft)".into();
        let notif_744 = Record {
            id: "notif-744".into(),
            owner_profile: "org:me".into(),
            conversation_id: "cid".into(),
            event_key: "mr-follow:744:fp".into(),
            status: status::SENT.into(),
            reply: "MR !744 · merged · CI success\nhttp://git.example.com/team/app/-/merge_requests/744".into(),
            received_at: 350,
            ..Record::default()
        };

        // 3. Cross-group unfinished tasks: one active running task in another group, plus one already-merged card in another group.
        let mut other_open = dev_record("other-running", status::RUNNING, 450);
        other_open.binding_id = "b2".into();
        other_open.conversation_id = "cid-other".into();
        other_open.title = "产品反馈群".into();
        other_open.text = "修复导出 PDF 空白".into();

        let mut other_merged = dev_record("other-merged", status::NEEDS_YOU, 420);
        other_merged.binding_id = "b2".into();
        other_merged.conversation_id = "cid-other".into();
        other_merged.title = "产品反馈群".into();
        other_merged.mr_follow_up = serde_json::from_value(serde_json::json!({
            "url": "http://git.example.com/team/app/-/merge_requests/700",
            "head": "def",
            "state": "merged",
            "pipeline": "success",
            "checkedAt": 430,
            "summary": "",
            "fingerprint": "fp-700"
        }))
        .unwrap();

        let inbox = vec![r_a, r_b, r_c, r_744, notif_744, other_open, other_merged, current.clone()];
        let local = work(&current, &inbox, None);
        assert_eq!(local.len(), 2, "3 continuations of !750 collapse into 1 entry alongside !744");
        assert_eq!(local[0].id, "750-c");
        assert_eq!(local[0].mr_status, "MR已合并");
        assert_eq!(local[1].id, "744");
        assert_eq!(local[1].state, "已收口");
        assert_eq!(local[1].mr_status, "MR已合并");

        let cross = cross_group_open_work(&current, &inbox);
        assert_eq!(cross.len(), 1, "only genuinely unfinished cross-group work is surfaced");
        assert_eq!(cross[0].id, "other-running");
        assert_eq!(cross[0].group, "产品反馈群");
        assert_eq!(cross[0].state, "开发中");
    }
}
