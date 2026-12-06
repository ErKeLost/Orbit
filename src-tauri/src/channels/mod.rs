//! 频道：以用户本人的身份，在一个外部消息平台上替用户收话、回话。
//!
//! 钉钉（`dingtalk/`，推事件）和抖音（`douyin/`，轮询评论）各是一个适配器；它们共用的
//! 东西在这里：收件箱记录与状态、出站过滤、跑外部 CLI 的规矩。
//!
//! 分工见 docs/DINGTALK.md / docs/DOUYIN.md：Rust 管必须在窗口隐藏时也在跑、也不能被
//! 界面伪造的事（收、去重、限额、收件箱、过滤、真正发送）；网页端管会话（在绑定的
//! 项目里开 Pi 会话起草）。

pub(crate) mod cli_process;
pub(crate) mod guard;
pub(crate) mod record;
pub(crate) mod status;

pub(crate) use record::{Record, RecordPatch, MODE_AUTO, MODE_DRAFT, SOURCE_DOUYIN};

use serde::Serialize;
use std::time::{SystemTime, UNIX_EPOCH};

/// 给 agent 的几条上下文：谁在什么时候说了什么（群聊记录、评论的回复……）。
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ContextMessage {
    pub sender: String,
    pub text: String,
    pub at: Option<i64>,
    /// 语义召回命中的那一行（不是它的上下文）：提示词里用 ▶ 标出来，agent 知道哪几行是在回答它。
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub highlight: bool,
    /// 平台消息 id，用来认出哪些是数字员工自己发出去的回复；不出到界面。
    #[serde(skip)]
    pub message_id: String,
}

pub(crate) fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}
