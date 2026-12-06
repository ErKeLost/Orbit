//! Context for a DingTalk draft. A quote relates messages by platform ID within
//! the same account, group, and bound project. Similar words are search hints.

use serde::Serialize;
use std::collections::HashSet;

use super::dws::ContextMessage;
use super::memory::{self, Entry, Scope};
use super::model::{status, Record};

const MAX_THREAD_TURNS: usize = 4;
/// 最近几条（无论相不相关）和更早的相关片段各取几条。
const MAX_RECENT_LINES: usize = 3;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Turn {
    pub sender: String,
    pub text: String,
    pub reply: String,
    pub auto: bool,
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

pub(crate) fn turns(record: &Record, inbox: &[Record], ledger: &[Entry]) -> Vec<Turn> {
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
    eligible.into_iter().map(|(_, _, sender, text, reply, auto)| Turn {
        sender: sender.chars().take(80).collect(),
        text: text.chars().take(500).collect(),
        reply: reply.chars().take(350).collect(),
        auto,
    }).collect()
}

pub(crate) fn query(record: &Record, thread: &[Turn]) -> String {
    let mut parts = Vec::new();
    let subject = thread.iter().find_map(|turn| memory::searchable(&turn.text));
    for text in [memory::searchable(&record.text), subject, memory::searchable(&record.quoted)].into_iter().flatten() {
        let text: String = text.chars().take(500).collect();
        if !parts.contains(&text) {
            parts.push(text);
        }
    }
    parts.join("\n")
}

/// 群里最近几条总是带上——数字员工在群里就该知道刚才发生了什么，哪怕和这条 @ 无关；再往前
/// 只挑和这条 @ 用词重叠的，最多几条。
pub(crate) fn relevant_recent(query: &str, messages: Vec<ContextMessage>) -> Vec<ContextMessage> {
    let latest_from = messages.len().saturating_sub(MAX_RECENT_LINES);
    let mut picked: Vec<(usize, &ContextMessage)> = messages.iter().enumerate().skip(latest_from).collect();
    let terms: HashSet<String> = memory::tokens(query).into_iter().collect();
    if !terms.is_empty() {
        let mut matched: Vec<_> = messages.iter().enumerate().take(latest_from).filter_map(|(index, message)| {
            let text = memory::searchable(&message.text)?;
            let words: HashSet<_> = memory::tokens(&text).into_iter().collect();
            let common = terms.intersection(&words).count();
            (common >= terms.len().min(2)).then_some((common, index, message))
        }).collect();
        matched.sort_by_key(|(score, index, _)| std::cmp::Reverse((*score, *index)));
        matched.truncate(MAX_RECENT_LINES);
        picked.extend(matched.into_iter().map(|(_, index, message)| (index, message)));
    }
    picked.sort_by_key(|(index, _)| *index);
    picked.into_iter().map(|(_, message)| message.clone()).collect()
}

/* ------------------------------------------------------------ 本群的工作 */

const MAX_WORK_ITEMS: usize = 5;

/// 同一群、同一项目里最近做过或正在做的需求。起草会话是新的，得知道「上一条在干什么」，
/// 别人问「做完了吗、在哪个分支」时答案就在这里，而不是转给本人。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkItem {
    pub id: String,
    /// 对方当时 @ 过来的原话。
    pub ask: String,
    pub sender: String,
    /// 开发中 / 等确认 / 需要本人 / 已回复。
    pub state: String,
    /// 开发会话开工、收工时项目的分支；正在开发时由调用方换成当前分支。
    pub branch: String,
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

pub(crate) fn work(record: &Record, inbox: &[Record]) -> Vec<WorkItem> {
    let scope = Scope::from(record);
    let mut items: Vec<WorkItem> = inbox
        .iter()
        .filter(|other| other.id != record.id && other.has_development() && scope.matches(&other.owner_profile, &other.cwd, &other.conversation_id))
        .filter_map(|other| {
            let state = match other.status.as_str() {
                status::RUNNING => "开发中",
                status::DRAFTED => "等确认",
                status::NEEDS_YOU => "需要本人",
                status::SENT => "已回复",
                _ => return None,
            };
            let session_path = other.task_session.as_ref().map(|s| s.session_path.clone()).unwrap_or_default();
            let session = session_path.rsplit('/').next().unwrap_or("").to_string();
            Some(WorkItem {
                id: other.id.clone(),
                ask: chars(other.text.trim(), 160),
                sender: chars(&other.sender, 80),
                state: state.into(),
                branch: other.task_branch.clone(),
                session,
                session_path,
                progress: String::new(),
                reply: chars(if other.status == status::SENT { other.reply.trim() } else { other.draft.trim() }, 200),
                received_at: other.received_at,
                started_at: other.task_started_at,
            })
        })
        .collect();
    items.sort_by_key(|item| std::cmp::Reverse(item.received_at));
    items.truncate(MAX_WORK_ITEMS);
    items
}

#[cfg(test)]
mod tests {
    use super::*;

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
        let items = work(&current, &inbox);
        assert_eq!(items.iter().map(|item| item.id.as_str()).collect::<Vec<_>>(), ["running", "old"], "newest first, failures and other groups excluded, the current message excluded");
        assert_eq!(items[0].state, "开发中");
        assert_eq!(items[0].session, "orbit-abc.jsonl");
        let plain = Record::default();
        assert!(work(&plain, &inbox).is_empty(), "a message without an account, project or group has no scope");
    }
}
