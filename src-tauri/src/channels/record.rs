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

/// 当模型建议的基线分支无法自动核实时，保留候选分支供 Orbit 收件箱一键选分支开工。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BaseBranchPrompt {
    pub requested: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_branch: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub candidates: Vec<String>,
}

/// 本条记录起草/开发时实际注入的自进化 Skill 引用，用于事后统计各版本采纳率与退化预警。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InjectedSkillRef {
    pub skill_id: String,
    pub version: u64,
}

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
    /// Reserved DingTalk commands are exclusively handled by the desktop.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub owner_command: bool,
    /// Verified input provenance only. The desktop checks this open ID against the signed-in owner.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub owner_command_sender: String,
    pub text: String,
    pub quoted: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub quoted_message_id: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub reply_message_id: String,
    /// 非终态受理回执在钉钉侧生成的消息 ID，用于回声过滤与群聊上下文归属标注。
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub ack_message_id: String,
    /// 根消息的收件箱记录 ID。空表示这条消息发起独立的需求。
    #[serde(skip_serializing_if = "String::is_empty")]
    pub thread_id: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub owner_profile: String,
    /// 消息时间（毫秒）。
    pub created_at: i64,
    pub received_at: i64,
    pub status: String,
    pub binding_id: String,
    pub cwd: String,
    pub session_path: String,
    /// The user-started development session has its own worktree and lifecycle.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) dev_task: Option<crate::dingtalk::development::Task>,
    /// Ordinary Pi session in the bound project, independent of historical worktree sessions.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) task_session: Option<crate::dingtalk::development::ProjectSession>,
    /// 开发会话每个 root 的工作目录（独立工作树）；第一项与 task_session 对应。
    /// 旧记录没有这个字段，会话仍在群绑定的目录里。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) task_workspaces: Option<Vec<crate::dingtalk::development::TaskWorkspace>>,
    /// Original inbox record for a verified continuation of a development task.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub(crate) task_origin_id: String,
    /// 基线由本轮起草选出，经宿主核对原文，手动开始开发时也沿用。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) requested_base_branch: Option<String>,
    /// MR 合入的目标分支（允许与切出基线 `requested_base_branch` 分离，例如从某特性分支切出、合回 dev）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) requested_target_branch: Option<String>,
    /// 当模型建议的基线分支无法自动核实时，向界面提供一键确认候选分支。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_branch_prompt: Option<BaseBranchPrompt>,
    /// 起草阶段结合跨轮上下文与截图收敛出的内部需求要点（不发群，仅透传给开发会话承接）。
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub(crate) task_brief: String,
    /// 本条记录上一次开单/处理失败原因（点击「重新处理」时保留，防止长会话脑补上一轮已成功开单）。
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub(crate) last_error: String,
    /// 多仓库项目中本任务单元实际需要检出 Worktree 的目标 root 子集；为空表示按全部绑定 root 处理。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) target_roots: Vec<String>,
    /// 一拆多派单（`1 Envelope -> N WorkUnits`）时，子任务指向父委托记录的 ID。
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub parent_id: String,
    /// 父委托记录拆分出的子任务 ID 列表（按执行拓扑排序）。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sub_task_ids: Vec<String>,
    /// 串行/堆叠分支（Stacked Worktree）任务依赖的上游兄弟子任务 ID。
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub depends_on_id: String,
    /// 由消息路由模型判定并 `steer` 插入到某个正在运行的钉钉会话时，记录目标主任务 ID。
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub steered_into_id: String,
    /// 该回复/草稿是否由目标进行中会话通过 `dingtalk_reply` 工具中途产出。
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub mid_turn_reply: bool,
    /// 是否已针对本条消息发出过一次非终态的「受理/进度」即时回执（不改变 status，每条记录至多发一次）。
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub ack_sent: bool,
    /// 数字员工发出诊断方案/澄清问题后等待群内拍板确认的状态标记。
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub awaiting_confirm: bool,
    /// 发送前若经主人人工改稿，保留 Agent 原稿用于负反馈 Diff 自进化复盘。
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub(crate) original_draft: String,
    /// 当前 `RUNNING` 轮次被认领的时间戳（毫秒），用于 WebView 重载/断连后的僵尸租约超时自动回收。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) claimed_at: Option<i64>,
    /// 租约超时自动回收重试次数，超过上限转 `needs_you` 避免无限死循环。
    #[serde(default, skip_serializing_if = "is_zero")]
    pub(crate) claim_attempts: u32,
    /// 旧版本记录的绑定目录分支，保留用于读取历史。
    #[serde(skip_serializing_if = "String::is_empty")]
    pub(crate) task_branch: String,
    /// 开发会话开始的时间（毫秒）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) task_started_at: Option<i64>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub(crate) development_completed: bool,
    /// 这条记录按群级数字员工的流程走时的进度；没有 = 普通起草。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) assignment: Option<crate::dingtalk::employee::Assignment>,
    /// 起草会话的 agent 对「这条问答值不值得记进项目记忆」的判断；没说就当值得。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) memory_worth: Option<bool>,
    /// Identifies the currently claimed DingTalk turn, including before Pi creates its file.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub draft_run: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub(crate) host_run: bool,
    /// Project-aware work is handed to the existing desktop session once classified.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub(crate) host_deferred: bool,
    pub draft: String,
    pub confidence: Option<f64>,
    pub needs_human: bool,
    /// Internal development notes and blockers have no outbound message.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub orbit_only: bool,
    /// 真正发出去的内容（过了出站过滤之后）。
    pub reply: String,
    pub sent_at: Option<i64>,
    /// 是自动发的，还是你点了确认。
    pub auto: bool,
    /// 正文之外单独发出的附件（文件名，按发送顺序）。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<String>,
    /// Agent 起草/开发或中途回复声明随正文一起发出的本机媒体/文件路径（待发草稿可在界面展示编辑，自动发送经安全路径闸校验发出后清空）。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pending_attachments: Vec<String>,
    /// 发送尝试次数：钉钉的幂等键不能重复用，重发要换新键。
    pub attempts: u32,
    /// A timeout, duplicate key or incomplete delivery receipt requires a human check before retry.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub delivery_uncertain: bool,
    pub notes: Vec<String>,
    /// Desktop-captured evidence awaiting a successful DingTalk send. Read-only in RecordPatch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) pending_lesson: Option<crate::dingtalk::learning::Lesson>,
    /// Enables inspection on the sent record. The ledger decides whether it is still current.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(crate) learned_method: bool,
    /// Local receipts scoped to this inbox record. They never enter the outgoing reply.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) memory_receipt: Option<crate::dingtalk::memory::Receipt>,
    /// 本轮起草/开发实际注入的自进化 Skill 版本列表（零额外模型调用的线上效用归因依据）。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) injected_skills: Vec<InjectedSkillRef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) mr_follow_up: Option<crate::dingtalk::MrFollowUp>,
    pub error: String,
    /// 哪个频道：`dingtalk` / `douyin`。旧文件里没有，按钉钉算。
    #[serde(default = "default_source")]
    pub source: String,
}

fn default_source() -> String {
    SOURCE_DINGTALK.into()
}

fn is_zero(value: &u32) -> bool {
    *value == 0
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
            owner_command: false,
            owner_command_sender: String::new(),
            text: String::new(),
            quoted: String::new(),
            quoted_message_id: String::new(),
            reply_message_id: String::new(),
            ack_message_id: String::new(),
            thread_id: String::new(),
            owner_profile: String::new(),
            created_at: 0,
            received_at: 0,
            status: status::QUEUED.into(),
            binding_id: String::new(),
            cwd: String::new(),
            session_path: String::new(),
            dev_task: None,
            task_session: None,
            task_workspaces: None,
            task_origin_id: String::new(),
            requested_base_branch: None,
            requested_target_branch: None,
            base_branch_prompt: None,
            task_brief: String::new(),
            last_error: String::new(),
            target_roots: Vec::new(),
            parent_id: String::new(),
            sub_task_ids: Vec::new(),
            depends_on_id: String::new(),
            steered_into_id: String::new(),
            mid_turn_reply: false,
            ack_sent: false,
            awaiting_confirm: false,
            original_draft: String::new(),
            claimed_at: None,
            claim_attempts: 0,
            task_branch: String::new(),
            task_started_at: None,
            development_completed: false,
            assignment: None,
            memory_worth: None,
            draft_run: String::new(),
            host_run: false,
            host_deferred: false,
            draft: String::new(),
            confidence: None,
            needs_human: false,
            orbit_only: false,
            reply: String::new(),
            sent_at: None,
            auto: false,
            attachments: Vec::new(),
            pending_attachments: Vec::new(),
            attempts: 0,
            delivery_uncertain: false,
            notes: Vec::new(),
            pending_lesson: None,
            learned_method: false,
            memory_receipt: None,
            injected_skills: Vec::new(),
            mr_follow_up: None,
            error: String::new(),
            source: SOURCE_DINGTALK.into(),
        }
    }
}

/// 界面能改的字段。发送结果（reply / sentAt / attempts）只有 `send` 能写。
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RecordPatch {
    /// Compare-and-set for writes from a DingTalk worker. Manual inbox actions omit it.
    pub expected_draft_run: Option<String>,
    /// A worker can withhold a reply. Only a verified task result can release it.
    pub orbit_only: Option<bool>,
    pub requested_base_branch: Option<String>,
    pub requested_target_branch: Option<String>,
    pub task_brief: Option<String>,
    pub target_roots: Option<Vec<String>>,
    pub steered_into_id: Option<String>,
    pub awaiting_confirm: Option<bool>,
    pub status: Option<String>,
    pub draft: Option<String>,
    pub confidence: Option<f64>,
    pub needs_human: Option<bool>,
    pub session_path: Option<String>,
    pub error: Option<String>,
    pub notes: Option<Vec<String>>,
    /// 起草/开发阶段由 Agent 声明随正文附带的本机图片/视频/文件路径（发前由 Rust 做安全根目录白名单校验）。
    pub pending_attachments: Option<Vec<String>>,
    /// 起草会话的 agent 对「值不值得记」的判断，随草稿一起写回。
    pub memory_worth: Option<bool>,
}

impl Record {
    pub(crate) fn development_id(&self) -> &str {
        if self.task_origin_id.is_empty() { &self.id } else { &self.task_origin_id }
    }

    /// 沿 `task_origin_id` 向上回溯最多 8 跳（带环保护），解析多轮续做链路的根任务 ID。
    pub(crate) fn root_task_id<'a>(&'a self, inbox: &'a [Record]) -> &'a str {
        let mut cur = self;
        for _ in 0..8 {
            if cur.task_origin_id.is_empty() {
                return &cur.id;
            }
            let Some(parent) = inbox.iter().find(|r| r.id == cur.task_origin_id) else {
                return &cur.task_origin_id;
            };
            if parent.id == cur.id {
                return &cur.id;
            }
            cur = parent;
        }
        cur.development_id()
    }

    pub(crate) fn has_development(&self) -> bool {
        self.task_session.is_some()
            || self.task_workspaces.is_some()
            || self.dev_task.is_some()
            || !self.sub_task_ids.is_empty()
            || !self.parent_id.is_empty()
    }

    /// 统一新旧两代开发任务（`task_session` / `dev_task`）与群绑定目录的主工作目录读取。
    pub(crate) fn primary_task_cwd(&self) -> &str {
        self.task_session
            .as_ref()
            .map(|s| s.cwd.as_str())
            .filter(|s| !s.is_empty())
            .or_else(|| self.dev_task.as_ref().map(|t| t.worktree.as_str()).filter(|s| !s.is_empty()))
            .unwrap_or(self.cwd.as_str())
    }

    /// 统一新旧开发工作树（`task_workspaces` / `dev_task` / `task_branch`）的主工作分支读取。
    pub(crate) fn primary_task_branch(&self) -> Option<&str> {
        self.task_workspaces
            .as_ref()
            .and_then(|roots| {
                roots.iter().find_map(|root| {
                    root.worktree
                        .as_ref()
                        .map(|tree| tree.branch.as_str())
                        .filter(|b| !b.is_empty())
                })
            })
            .or_else(|| self.dev_task.as_ref().map(|task| task.branch.as_str()).filter(|b| !b.is_empty()))
            .or_else(|| (!self.task_branch.is_empty()).then_some(self.task_branch.as_str()))
    }

    /// 统一读取开发会话 JSONL 路径（不含群共享起草会话）。
    pub(crate) fn task_session_path(&self) -> &str {
        self.task_session
            .as_ref()
            .map(|s| s.session_path.as_str())
            .filter(|p| !p.is_empty())
            .or_else(|| self.dev_task.as_ref().map(|t| t.session_path.as_str()).filter(|p| !p.is_empty()))
            .unwrap_or("")
    }

    /// 优先返回开发会话 JSONL 路径，若非开发任务则回退至起草会话路径。
    pub(crate) fn active_session_path(&self) -> &str {
        let task_path = self.task_session_path();
        if !task_path.is_empty() {
            task_path
        } else {
            self.session_path.as_str()
        }
    }

    /// 是否已完成经过验证的开发交付（新架构 `development_completed` 或旧架构已绑定 MR）。
    pub(crate) fn has_verified_delivery(&self) -> bool {
        self.development_completed || self.dev_task.as_ref().is_some_and(|t| t.mr.is_some())
    }

    /// 仍有未结束开发流转的记录（待运行/运行中/等确认），裁剪收件箱时才需要永久钉住；已发/已忽略的历史开发记录遵循上限裁剪。
    pub(crate) fn has_active_development(&self) -> bool {
        self.has_development() && status::is_open(&self.status)
    }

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
        if let Some(pending) = patch.pending_attachments {
            self.pending_attachments = pending
                .into_iter()
                .map(|p| p.trim().to_owned())
                .filter(|p| !p.is_empty())
                .take(5)
                .collect();
        }
        if let Some(worth) = patch.memory_worth {
            self.memory_worth = Some(worth);
        }
        if let Some(awaiting) = patch.awaiting_confirm {
            self.awaiting_confirm = awaiting;
        }
        if let Some(brief) = patch.task_brief {
            self.task_brief = brief.trim().chars().take(2000).collect();
        }
        if let Some(steered) = patch.steered_into_id {
            self.steered_into_id = steered.trim().to_owned();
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
    trim_inbox_keeping(records, |_| false);
}

pub(crate) fn trim_inbox_keeping(records: &mut Vec<Record>, keep: impl Fn(&Record) -> bool) {
    if records.len() <= MAX_INBOX {
        return;
    }
    records.sort_by_key(|record| std::cmp::Reverse(record.received_at));
    let mut kept: Vec<Record> = Vec::with_capacity(MAX_INBOX);
    let mut finished: Vec<Record> = Vec::new();
    for record in records.drain(..) {
        if status::is_open(&record.status) || keep(&record) {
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

    #[test]
    fn canonical_task_helpers_unify_modern_and_legacy_records() {
        let root = Record {
            id: "root-1".into(),
            cwd: "/project".into(),
            session_path: "/sessions/draft.jsonl".into(),
            task_branch: "legacy/branch".into(),
            ..Record::default()
        };
        let hop1 = Record {
            id: "hop-1".into(),
            task_origin_id: "root-1".into(),
            cwd: "/project".into(),
            task_session: Some(crate::dingtalk::development::ProjectSession {
                cwd: "/worktrees/hop-1".into(),
                session_path: "/worktrees/hop-1/task.jsonl".into(),
            }),
            ..Record::default()
        };
        let hop2 = Record {
            id: "hop-2".into(),
            task_origin_id: "hop-1".into(),
            ..Record::default()
        };
        let inbox = vec![root.clone(), hop1.clone(), hop2.clone()];
        assert_eq!(hop2.root_task_id(&inbox), "root-1");
        assert_eq!(root.primary_task_cwd(), "/project");
        assert_eq!(hop1.primary_task_cwd(), "/worktrees/hop-1");
        assert_eq!(root.primary_task_branch(), Some("legacy/branch"));
        assert_eq!(root.active_session_path(), "/sessions/draft.jsonl");
        assert_eq!(hop1.active_session_path(), "/worktrees/hop-1/task.jsonl");
    }
}
