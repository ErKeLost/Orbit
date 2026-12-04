//! 频道收件箱的记录：一条来的消息、agent 起草的回复、发出去的结果。
//!
//! 钉钉和抖音共用这个形状：`conversation_id` 是消息来自哪里（钉钉群 / 抖音作品），
//! `message_id` 是回的是什么（钉钉消息 / 抖音评论），`sender` 是谁说的。两边各自的
//! 发送代码知道该怎么用这三个字段。

use serde::{Deserialize, Serialize};

use super::status;

pub(crate) const MAX_INBOX: usize = 300;

pub(crate) const MODE_DRAFT: &str = "draft";
pub(crate) const MODE_AUTO: &str = "auto";

/// `source`：`dingtalk` / `douyin`；旧文件里没有这个字段时按钉钉算。
pub(crate) const SOURCE_DINGTALK: &str = "dingtalk";
pub(crate) const SOURCE_DOUYIN: &str = "douyin";

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Record {
    pub id: String,
    /// 去重键：消息 id，没有就用事件 id。
    pub event_key: String,
    pub message_id: String,
    pub conversation_id: String,
    pub title: String,
    pub sender: String,
    pub sender_id: String,
    pub text: String,
    pub quoted: String,
    /// 消息时间（毫秒）。
    pub created_at: i64,
    pub received_at: i64,
    pub status: String,
    pub binding_id: String,
    pub cwd: String,
    pub session_path: String,
    pub draft: String,
    pub confidence: Option<f64>,
    pub needs_human: bool,
    /// 真正发出去的内容（过了出站过滤之后）。
    pub reply: String,
    pub sent_at: Option<i64>,
    /// 是自动发的，还是你点了确认。
    pub auto: bool,
    /// 发送尝试次数：钉钉的幂等键不能重复用，重发要换新键。
    pub attempts: u32,
    pub notes: Vec<String>,
    pub error: String,
    /// 哪个频道：`dingtalk` / `douyin`。旧文件里没有，按钉钉算。
    #[serde(default = "default_source")]
    pub source: String,
}

fn default_source() -> String {
    SOURCE_DINGTALK.into()
}

fn clamp<T: PartialOrd>(value: T, min: T, max: T) -> T {
    if value < min {
        min
    } else if value > max {
        max
    } else {
        value
    }
}

impl Default for Record {
    fn default() -> Self {
        Self {
            id: String::new(),
            event_key: String::new(),
            message_id: String::new(),
            conversation_id: String::new(),
            title: String::new(),
            sender: String::new(),
            sender_id: String::new(),
            text: String::new(),
            quoted: String::new(),
            created_at: 0,
            received_at: 0,
            status: status::QUEUED.into(),
            binding_id: String::new(),
            cwd: String::new(),
            session_path: String::new(),
            draft: String::new(),
            confidence: None,
            needs_human: false,
            reply: String::new(),
            sent_at: None,
            auto: false,
            attempts: 0,
            notes: Vec::new(),
            error: String::new(),
            source: SOURCE_DINGTALK.into(),
        }
    }
}

/// 界面能改的字段。发送结果（reply / sentAt / attempts）只有 `send` 能写。
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RecordPatch {
    pub status: Option<String>,
    pub draft: Option<String>,
    pub confidence: Option<f64>,
    pub needs_human: Option<bool>,
    pub session_path: Option<String>,
    pub error: Option<String>,
    pub notes: Option<Vec<String>>,
}

impl Record {
    pub(crate) fn apply(&mut self, patch: RecordPatch) -> Result<(), String> {
        if let Some(next) = patch.status {
            if !status::is_known(&next) {
                return Err(format!("未知的状态：{next}"));
            }
            // 发出去的消息不能被改回别的状态：否则能再发一次。
            if self.status == status::SENT && next != status::SENT {
                return Err("这条回复已经发出".into());
            }
            self.status = next;
        }
        if let Some(draft) = patch.draft {
            self.draft = draft;
        }
        if let Some(confidence) = patch.confidence {
            self.confidence = confidence.is_finite().then(|| clamp(confidence, 0.0, 1.0));
        }
        if let Some(needs_human) = patch.needs_human {
            self.needs_human = needs_human;
        }
        if let Some(path) = patch.session_path {
            self.session_path = path;
        }
        if let Some(error) = patch.error {
            self.error = error;
        }
        if let Some(notes) = patch.notes {
            self.notes = notes;
        }
        Ok(())
    }
}

/// 某个群最近一小时触发了多少次（不含被忽略的），用来限流。
pub(crate) fn runs_since(records: &[Record], binding_id: &str, since_ms: i64) -> usize {
    records
        .iter()
        .filter(|record| {
            record.binding_id == binding_id
                && record.received_at >= since_ms
                && record.status != status::IGNORED
                && record.status != status::UNBOUND
        })
        .count()
}

/// 某个群最近一小时自动发出了多少条。
pub(crate) fn auto_sent_since(records: &[Record], binding_id: &str, since_ms: i64) -> usize {
    records
        .iter()
        .filter(|record| {
            record.binding_id == binding_id
                && record.auto
                && record.status == status::SENT
                && record.sent_at.is_some_and(|at| at >= since_ms)
        })
        .count()
}

/// 收件箱按「最近收到」排序并截到上限；没处理完的记录优先保留。
pub(crate) fn trim_inbox(records: &mut Vec<Record>) {
    if records.len() <= MAX_INBOX {
        return;
    }
    records.sort_by_key(|record| std::cmp::Reverse(record.received_at));
    let mut kept: Vec<Record> = Vec::with_capacity(MAX_INBOX);
    let mut finished: Vec<Record> = Vec::new();
    for record in records.drain(..) {
        if status::is_open(&record.status) {
            kept.push(record);
        } else {
            finished.push(record);
        }
    }
    let room = MAX_INBOX.saturating_sub(kept.len());
    finished.truncate(room);
    kept.extend(finished);
    kept.sort_by_key(|record| std::cmp::Reverse(record.received_at));
    *records = kept;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(binding: &str, received: i64, status: &str) -> Record {
        Record { id: format!("{binding}-{received}"), binding_id: binding.into(), received_at: received, status: status.into(), ..Record::default() }
    }
    #[test]
    fn a_sent_record_cannot_be_reopened() {
        let mut record = Record { status: status::SENT.into(), ..Record::default() };
        let patch = RecordPatch { status: Some(status::DRAFTED.into()), ..RecordPatch::default() };
        assert!(record.apply(patch).is_err());
        assert_eq!(record.status, status::SENT);
        // 未知状态同样拒绝。
        let mut record = Record::default();
        assert!(record.apply(RecordPatch { status: Some("weird".into()), ..RecordPatch::default() }).is_err());
    }
    #[test]
    fn a_patch_only_touches_what_it_names() {
        let mut record = Record { draft: "旧".into(), error: "x".into(), ..Record::default() };
        record
            .apply(RecordPatch { draft: Some("新".into()), confidence: Some(7.0), ..RecordPatch::default() })
            .unwrap();
        assert_eq!(record.draft, "新");
        assert_eq!(record.error, "x");
        assert_eq!(record.confidence, Some(1.0), "confidence is clamped to 0..1");
    }
    #[test]
    fn run_counting_is_per_group_and_windowed() {
        let records = vec![
            record("a", 1000, status::SENT),
            record("a", 2000, status::DRAFTED),
            record("a", 2500, status::IGNORED),
            record("a", 100, status::SENT),
            record("b", 2000, status::SENT),
        ];
        assert_eq!(runs_since(&records, "a", 500), 2, "ignored and old ones do not count");
        assert_eq!(runs_since(&records, "b", 500), 1);
        assert_eq!(runs_since(&records, "c", 0), 0);
    }
    #[test]
    fn auto_send_counting_only_counts_automatic_sends() {
        let mut auto = record("a", 1000, status::SENT);
        auto.auto = true;
        auto.sent_at = Some(1500);
        let mut manual = record("a", 1000, status::SENT);
        manual.sent_at = Some(1500);
        let mut old = auto.clone();
        old.sent_at = Some(10);
        assert_eq!(auto_sent_since(&[auto, manual, old], "a", 1000), 1);
    }
    #[test]
    fn trimming_keeps_open_items_even_when_old() {
        let mut records: Vec<Record> = (0..MAX_INBOX as i64 + 40).map(|i| record("a", i, status::SENT)).collect();
        records.push(record("a", -5, status::DRAFTED));
        trim_inbox(&mut records);
        assert_eq!(records.len(), MAX_INBOX);
        assert!(records.iter().any(|r| r.status == status::DRAFTED), "an unanswered draft is never trimmed away");
        assert!(records.windows(2).all(|w| w[0].received_at >= w[1].received_at), "newest first");
    }
}
