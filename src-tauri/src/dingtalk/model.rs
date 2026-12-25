//! 钉钉桥接的数据：配置、群绑定、收件箱记录，以及它们的校验规则。
//!
//! 这些都是纯数据和纯函数，不碰进程也不碰 Tauri，所以规则（谁能触发、什么模式、
//! 哪些数值合法）可以被单测逐条钉住。

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::path::Path;

pub(crate) use crate::channels::record::{trim_inbox_keeping, Record, RecordPatch};
pub(crate) use crate::channels::status;
pub(crate) use crate::channels::{MODE_AUTO, MODE_DRAFT};

const DEFAULT_MIN_CONFIDENCE: f64 = 0.65;
pub(crate) const MAX_BINDINGS: usize = 100;

pub(crate) const PERMISSION_READONLY: &str = "readonly";
pub(crate) const PERMISSION_FULL: &str = "full";

/// 钉钉里一个群对应 Orbit 里的一个项目（approot）：这个群里 @ 你的消息，会在这个项目
/// 的会话里回答——agent 才知道问题属于哪个项目、能读哪份代码。
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Binding {
    pub id: String,
    /// 钉钉的 openConversationId，回复和过滤都以它为准（群名会改，它不会）。
    pub conversation_id: String,
    /// 只用于展示；事件带群名时会被更新。
    pub title: String,
    /// 项目目录：会话在这里开，只读围栏也以它为根。
    pub cwd: String,
    pub enabled: bool,
    /// 空 = 继承全局模式。
    pub mode: String,
    /// Independent of reply mode. Older clients may omit this field when saving.
    pub allow_auto_develop: Option<bool>,
    /// `readonly`（默认，硬限制）或 `full`（与你自己的会话一样，只有你明确打开才会用）。
    pub permission: String,
    /// 允许触发的发送人 openDingTalkId；空 = 群里任何人 @ 你都行。
    pub allowed_senders: Vec<String>,
    /// 群内负责人/领导 openDingTalkId：允许跨人续接开发分支、声明本群 L2 发版事实与术语纠偏。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub lead_senders: Vec<String>,
    /// 允许同群其他成员（如测试/产品）在同一任务分支上续做补充，而不是强行拒单或另开新分支。
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub allow_collaborator_continue: bool,
    /// 需求模糊或需先给排查方案再拍板时，允许在群里发方案/一句确认（否则静默留在 Orbit）。
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub allow_group_clarify: bool,
    /// 回复里是否允许贴代码块。默认不允许：代码留在会话里，群里只说结论。
    pub allow_code: bool,
    /// 只为这个群、它绑定的项目启用 Hindsight 语义记忆。
    pub hindsight: bool,
    /// Only this verified account may request the bound project in Finder.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub owner_computer: String,
    /// Present only when the settings form explicitly changes the grant.
    #[serde(default, skip_serializing)]
    pub expected_owner_computer: Option<String>,
    /// Optional context supplied by the owner of this group binding.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub task_instructions: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub include_gitlab: bool,
    /// 这个群勾选的数字员工技能（Agent Skills 的 name）。没有 = 跟随全局默认技能；
    /// 空列表 = 这个群不用技能。起草和开发会话开工前都会先读它们。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skills: Option<Vec<String>>,
    /// 开发会话为每个项目 root 检出独立工作树时的基线分支，键是 root 路径。
    /// 没写的 root 使用绑定工作目录的当前提交。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_branches: Option<BTreeMap<String, String>>,
    /// 这个群最近一次起草的会话文件，供界面定位。
    pub session_path: String,
    /// Authenticated DingTalk account that populated session_path.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub session_owner: String,
}

impl Default for Binding {
    fn default() -> Self {
        Self {
            id: String::new(),
            conversation_id: String::new(),
            title: String::new(),
            cwd: String::new(),
            enabled: true,
            mode: String::new(),
            allow_auto_develop: None,
            permission: PERMISSION_READONLY.into(),
            allowed_senders: Vec::new(),
            lead_senders: Vec::new(),
            allow_collaborator_continue: false,
            allow_group_clarify: false,
            allow_code: false,
            hindsight: false,
            owner_computer: String::new(),
            expected_owner_computer: None,
            task_instructions: String::new(),
            include_gitlab: false,
            skills: None,
            base_branches: None,
            session_path: String::new(),
            session_owner: String::new(),
        }
    }
}

impl Binding {
    /// 这个 root 的开发会话从哪个分支切出独立工作树。
    pub(crate) fn base_branch_for(&self, root: &str) -> Option<&str> {
        let branches = self.base_branches.as_ref()?;
        branches.get(root).or_else(|| branches.get(root.trim_end_matches(['/', '\\'])))
            .map(String::as_str).filter(|branch| !branch.is_empty())
    }
}

/// Mirrors `git check-ref-format --branch` closely enough to refuse names Git
/// would reject at checkout time. Keeps the data layer free of processes.
pub(super) fn valid_branch_name(name: &str) -> bool {
    if name.is_empty() || name.len() > 200 || name.starts_with('-') || name.starts_with('/') || name.ends_with('/') || name.ends_with('.') {
        return false;
    }
    if name == "@" || name.contains("..") || name.contains("@{") || name.contains("\\") {
        return false;
    }
    if name.chars().any(|c| c.is_ascii_control() || c.is_whitespace() || "~^:?*[".contains(c)) {
        return false;
    }
    name.split('/').all(|part| !part.is_empty() && !part.starts_with('.') && !part.ends_with(".lock"))
}

fn clean_base_branches(branches: Option<BTreeMap<String, String>>) -> Result<Option<BTreeMap<String, String>>, String> {
    let Some(branches) = branches else { return Ok(None) };
    let mut cleaned = BTreeMap::new();
    for (root, branch) in branches {
        let root = root.trim().trim_end_matches(['/', '\\']).to_owned();
        let branch = branch.trim().to_owned();
        if root.is_empty() || branch.is_empty() {
            continue;
        }
        if !valid_branch_name(&branch) {
            return Err(format!("基线分支名无效：{branch}"));
        }
        cleaned.insert(root, branch);
    }
    Ok((!cleaned.is_empty()).then_some(cleaned))
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Config {
    pub enabled: bool,
    /// Use the host for eligible read-only text replies while the window is closed.
    pub host_drafts: bool,
    /// 手动指定的 `dws` 路径；空 = 自动找（Orbit 自己装的 → PATH）。
    pub dws_path: String,
    /// 多组织时指定 `--profile`；空 = dws 当前账号。
    pub profile: String,
    /// Pi provider for DingTalk turns. Empty uses the session's existing model selection.
    pub session_provider: String,
    /// Empty preserves provider-only selection from older configs.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub session_model: String,
    /// Optional Effort / thinking level override for DingTalk sessions (`off|minimal|low|medium|high|xhigh|max`).
    #[serde(skip_serializing_if = "String::is_empty")]
    pub session_thinking_level: String,
    /// Dedicated fast model for cross-group real-time incoming message routing (`steer` vs `new_session`).
    /// Empty falls back to the main DingTalk session model with low thinking effort.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub router_provider: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub router_model: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub router_thinking_level: String,
    /// 默认直接发送；`draft` 让你确认草稿再发。
    pub mode: String,
    /// `plain` 普通消息；`quote` 引用原消息回复。
    pub reply_style: String,
    pub at_sender: bool,
    /// 钉钉的 AI 发送角标：`auto` 只在自动发送的回复上带（你确认过再发的不带），
    /// `always` 都带，`never` 都不带。
    pub ai_tag: String,
    /// 群聊上下文，照 Mastra Memory 的三层（`draft_context::ChatWindow`）：这是「最近几条总是带」的那一层；
    /// 后面三个是这条 @ 的前后几句，再往后是按相似度找的相关片段和它往前翻的范围。
    pub context_messages: u32,
    pub context_before: u32,
    pub context_after: u32,
    pub context_recall: u32,
    pub context_window: u32,
    /// 比这更早的事件（重连重放）不处理。
    pub max_message_age_secs: u64,
    /// 每个群每小时最多触发多少次会话（防刷、防烧 token）。
    pub max_runs_per_hour: u32,
    /// 每个群每小时最多自动发送多少条。
    pub max_replies_per_hour: u32,
    /// 自动发送要求 agent 自评的把握不低于它。
    pub min_confidence: f64,
    pub max_reply_chars: usize,
    /// 一个回合最长等多久。
    pub turn_timeout_secs: u64,
    /// 没绑定的群 @ 你：`inbox` 记到收件箱里等你绑定，`ignore` 直接忽略。
    pub unbound: String,
    /// 项目记忆：发出去的问答记在本机，起草前把类似的几条给 agent 当参考。
    /// 只记 @ 你的那条和你发出去的那条，不记群聊上下文。关掉就既不记也不查。
    pub memory: bool,
    /// 只把账号本人明确保存的可跨群经验交给 Hindsight 索引。
    pub hindsight_personal: bool,
    /// Capture cited methods only from DingTalk draft turns while project memory is enabled.
    pub learn_from_drafts: bool,
    /// 没有单独勾选技能的群用这一份。只能选用户目录里的技能：默认技能不知道会落在哪个项目。
    pub default_skills: Vec<String>,
    /// 开着时，起草会话可以把骂人、刷屏、乱码这类 @ 判为 ignore，记为已忽略。寒暄、致谢、闲聊照常回。
    /// 判断由 agent 做，不靠词表；关掉就什么都答。
    pub junk_filter: bool,
    pub bindings: Vec<Binding>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            enabled: false,
            host_drafts: false,
            dws_path: String::new(),
            profile: String::new(),
            session_provider: String::new(),
            session_model: String::new(),
            session_thinking_level: String::new(),
            router_provider: String::new(),
            router_model: String::new(),
            router_thinking_level: String::new(),
            mode: MODE_AUTO.into(),
            reply_style: "plain".into(),
            at_sender: true,
            ai_tag: "auto".into(),
            context_messages: 10,
            context_before: 3,
            context_after: 1,
            context_recall: 3,
            context_window: 80,
            max_message_age_secs: 600,
            max_runs_per_hour: 20,
            max_replies_per_hour: 30,
            min_confidence: DEFAULT_MIN_CONFIDENCE,
            max_reply_chars: 1200,
            turn_timeout_secs: 600,
            unbound: "inbox".into(),
            memory: true,
            hindsight_personal: false,
            learn_from_drafts: true,
            default_skills: Vec::new(),
            junk_filter: true,
            bindings: Vec::new(),
        }
    }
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

impl Config {
    pub(crate) fn binding_for(&self, conversation_id: &str) -> Option<&Binding> {
        if conversation_id.is_empty() {
            return None;
        }
        self.bindings
            .iter()
            .find(|binding| binding.conversation_id == conversation_id)
    }

    pub(crate) fn binding(&self, id: &str) -> Option<&Binding> {
        self.bindings.iter().find(|binding| binding.id == id)
    }

    pub(crate) fn chat_window(&self) -> super::draft_context::ChatWindow {
        super::draft_context::ChatWindow {
            last: self.context_messages as usize,
            before: self.context_before as usize,
            after: self.context_after as usize,
            recall: self.context_recall as usize,
            window: self.context_window as usize,
        }
    }

    /// 这个群实际生效的模式：群自己的设置优先，没有就用全局。
    pub(crate) fn effective_mode(&self, binding: &Binding) -> String {
        if binding.mode.is_empty() {
            self.mode.clone()
        } else {
            binding.mode.clone()
        }
    }

    /// 校验并规整一份来自界面的配置。
    ///
    /// `previous` 是磁盘上的旧配置：群的 `sessionPath` 是 Orbit 运行时记下的，界面不该能
    /// 覆盖它（设置页打开期间，会话可能刚好开出来）。项目换了就清掉——那个会话属于
    /// 另一个项目。
    pub(crate) fn normalized(mut self, previous: &Config) -> Result<Config, String> {
        if !matches!(self.mode.as_str(), MODE_DRAFT | MODE_AUTO) {
            return Err("回复模式只能是 draft 或 auto".into());
        }
        if !matches!(self.reply_style.as_str(), "plain" | "quote") {
            return Err("回复方式只能是 plain 或 quote".into());
        }
        if !matches!(self.ai_tag.as_str(), "auto" | "always" | "never") {
            return Err("AI 角标只能是 auto、always 或 never".into());
        }
        if !matches!(self.unbound.as_str(), "inbox" | "ignore") {
            return Err("未绑定群的处理方式只能是 inbox 或 ignore".into());
        }
        self.dws_path = self.dws_path.trim().to_string();
        self.profile = self.profile.trim().to_string();
        self.session_provider = self.session_provider.trim().to_owned();
        self.session_model = if self.session_provider.is_empty() {
            String::new()
        } else {
            self.session_model.trim().to_owned()
        };
        self.session_thinking_level = self.session_thinking_level.trim().to_ascii_lowercase();
        if !self.session_thinking_level.is_empty()
            && !matches!(
                self.session_thinking_level.as_str(),
                "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
            )
        {
            return Err("思考强度只能是 off、minimal、low、medium、high、xhigh 或 max".into());
        }
        self.router_provider = self.router_provider.trim().to_owned();
        self.router_model = if self.router_provider.is_empty() {
            String::new()
        } else {
            self.router_model.trim().to_owned()
        };
        self.router_thinking_level = self.router_thinking_level.trim().to_ascii_lowercase();
        if !self.router_thinking_level.is_empty()
            && !matches!(
                self.router_thinking_level.as_str(),
                "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
            )
        {
            return Err("路由模型思考强度只能是 off、minimal、low、medium、high、xhigh 或 max".into());
        }
        self.context_messages = clamp(self.context_messages, 0, 30);
        self.context_before = clamp(self.context_before, 0, 20);
        self.context_after = clamp(self.context_after, 0, 10);
        self.context_recall = clamp(self.context_recall, 0, 10);
        self.context_window = clamp(self.context_window, 10, 200);
        self.max_message_age_secs = clamp(self.max_message_age_secs, 30, 24 * 3600);
        self.max_runs_per_hour = clamp(self.max_runs_per_hour, 1, 200);
        self.max_replies_per_hour = clamp(self.max_replies_per_hour, 1, 200);
        self.min_confidence = if self.min_confidence.is_finite() {
            clamp(self.min_confidence, 0.0, 1.0)
        } else {
            DEFAULT_MIN_CONFIDENCE
        };
        self.max_reply_chars = clamp(self.max_reply_chars, 100, 4000);
        self.turn_timeout_secs = clamp(self.turn_timeout_secs, 30, 3600);
        if self.bindings.len() > MAX_BINDINGS {
            return Err(format!("最多绑定 {MAX_BINDINGS} 个群"));
        }
        self.default_skills = clean_skills(std::mem::take(&mut self.default_skills), "默认技能")?;

        let mut seen_conversations = HashSet::new();
        let mut seen_ids = HashSet::new();
        for binding in &mut self.bindings {
            binding.conversation_id = binding.conversation_id.trim().to_string();
            binding.title = binding.title.trim().to_string();
            binding.cwd = binding.cwd.trim().trim_end_matches(['/', '\\']).to_string();
            if binding.conversation_id.is_empty() {
                return Err("每个绑定都需要群的 openConversationId".into());
            }
            if !seen_conversations.insert(binding.conversation_id.clone()) {
                return Err(format!("群 {} 绑定了不止一次", binding.conversation_id));
            }
            if binding.cwd.is_empty() {
                return Err(format!("请为群「{}」选择项目", display_title(binding)));
            }
            if !Path::new(&binding.cwd).is_dir() {
                return Err(format!("项目目录不存在：{}", binding.cwd));
            }
            if !matches!(binding.mode.as_str(), "" | MODE_DRAFT | MODE_AUTO) {
                return Err("群的回复模式只能留空、draft 或 auto".into());
            }
            if !matches!(binding.permission.as_str(), PERMISSION_READONLY | PERMISSION_FULL) {
                return Err("会话权限只能是 readonly 或 full".into());
            }
            let old = if binding.id.is_empty() {
                None
            } else {
                let old = previous.binding(&binding.id).ok_or("这个群绑定已删除，请刷新后重新添加")?;
                if old.conversation_id != binding.conversation_id {
                    return Err("不能更换已保存绑定的群，请删除后添加新群".into());
                }
                Some(old)
            };
            // A binding id also owns running tasks and saved employee schedules.
            // A different workspace needs a new id even if the same group stays bound.
            if old.is_none_or(|b| b.cwd != binding.cwd) {
                binding.id = uuid::Uuid::new_v4().to_string();
            }
            let old_grant = old.map_or("", |old| old.owner_computer.as_str());
            if let Some(expected) = binding.expected_owner_computer.take() {
                if expected != old_grant {
                    return Err("本群的电脑指令授权已变更，请刷新后重新选择".into());
                }
            } else {
                binding.owner_computer = old_grant.to_owned();
            }
            if old.is_some_and(|old| old.cwd != binding.cwd) {
                binding.owner_computer.clear();
            }
            if !seen_ids.insert(binding.id.clone()) {
                return Err("群绑定重复，请刷新后重试".into());
            }
            binding.task_instructions = binding.task_instructions.trim().to_string();
            if binding.task_instructions.chars().count() > 4000 {
                return Err("任务补充说明最多 4000 字".into());
            }
            if let Some(skills) = binding.skills.as_mut() {
                *skills = clean_skills(std::mem::take(skills), "群勾选的技能")?;
            }
            binding.base_branches = clean_base_branches(binding.base_branches.take())?;
            let mut senders = HashSet::new();
            binding.allowed_senders = binding
                .allowed_senders
                .iter()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty() && senders.insert(value.clone()))
                .collect();
            let mut leads = HashSet::new();
            binding.lead_senders = binding
                .lead_senders
                .iter()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty() && leads.insert(value.clone()))
                .collect();
            // 群名和会话文件都是运行时记下的：事件带来群名、首次起草带来会话。设置页保存的是
            // 它打开时看到的那份，不该把它们冲掉。
            let existing = previous.binding(&binding.id).filter(|old| old.cwd == binding.cwd && old.conversation_id == binding.conversation_id);
            binding.allow_auto_develop.get_or_insert_with(|| existing.and_then(|old| old.allow_auto_develop).unwrap_or(false));
            match existing {
                Some(old) => {
                    if binding.title.is_empty() {
                        binding.title = old.title.clone();
                    }
                    binding.session_path = old.session_path.clone();
                    binding.session_owner = old.session_owner.clone();
                }
                None => {
                    binding.session_path.clear();
                    binding.session_owner.clear();
                }
            }
        }
        Ok(self)
    }
}

pub(crate) fn display_title(binding: &Binding) -> String {
    if binding.title.is_empty() {
        binding.conversation_id.clone()
    } else {
        binding.title.clone()
    }
}

/// 技能名去空白、去重；名字要像 Agent Skills 的 name，数量有上限。不检查存不存在：
/// 项目里的技能随检出变化，保存设置时不在场是正常的。
fn clean_skills(skills: Vec<String>, label: &str) -> Result<Vec<String>, String> {
    let mut seen = HashSet::new();
    let skills: Vec<String> = skills.into_iter().map(|name| name.trim().to_string()).filter(|name| !name.is_empty() && seen.insert(name.clone())).collect();
    if skills.len() > super::skills::MAX_SKILLS_PER_BINDING {
        return Err(format!("{label}最多选 {} 个", super::skills::MAX_SKILLS_PER_BINDING));
    }
    match skills.iter().find(|name| !super::skills::valid_name(name)) {
        Some(name) => Err(format!("{label}里有无效的技能名：{name}")),
        None => Ok(skills),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn dir() -> String {
        std::env::temp_dir().to_string_lossy().trim_end_matches(['/', '\\']).to_string()
    }
    fn binding(conversation: &str) -> Binding {
        Binding {
            conversation_id: conversation.into(),
            title: "后端组".into(),
            cwd: dir(),
            ..Binding::default()
        }
    }
    #[test]
    fn new_bindings_inherit_direct_sending_when_the_bridge_is_enabled() {
        let config = Config::default();
        assert!(!config.enabled, "off until the user turns it on");
        assert_eq!(config.effective_mode(&Binding::default()), MODE_AUTO);
        assert_eq!(Binding::default().permission, PERMISSION_READONLY);
        assert!(!Binding::default().allow_code);
        assert_eq!(config.ai_tag, "auto", "automatic replies say they are automatic");
    }
    #[test]
    fn config_survives_a_json_round_trip_and_missing_fields() {
        let config = Config { enabled: true, session_provider: "relay".into(), session_model: "model-a".into(), session_thinking_level: "high".into(), bindings: vec![binding("cidA")], ..Config::default() };
        let text = serde_json::to_string(&config).unwrap();
        assert!(text.contains(r#""sessionProvider":"relay""#));
        assert!(text.contains(r#""sessionModel":"model-a""#));
        assert!(text.contains(r#""sessionThinkingLevel":"high""#));
        assert_eq!(serde_json::from_str::<Config>(&text).unwrap(), config);
        // 旧版本写下的文件缺字段：补默认，不是整份丢掉。
        let partial: Config = serde_json::from_str(r#"{"enabled":true,"bindings":[{"conversationId":"cidA","cwd":"/x"}]}"#).unwrap();
        assert!(partial.enabled);
        assert!(partial.session_provider.is_empty());
        assert!(partial.session_model.is_empty());
        assert!(partial.session_thinking_level.is_empty());
        assert!(!partial.hindsight_personal);
        assert!(partial.junk_filter, "the draft agent may ignore abuse and spam unless the user turns the filter off");
        assert_eq!(partial.mode, MODE_AUTO);
        assert_eq!(partial.bindings[0].permission, PERMISSION_READONLY);
        assert!(partial.bindings[0].enabled);
        let saved: Config = serde_json::from_str(r#"{"mode":"draft"}"#).unwrap();
        assert_eq!(saved.mode, MODE_DRAFT, "an explicitly saved reply mode wins over the default");
    }
    #[test]
    fn binding_lookup_is_by_conversation_and_never_matches_empty() {
        let config = Config { bindings: vec![binding("cidA"), binding("cidB")], ..Config::default() };
        assert_eq!(config.binding_for("cidB").map(|b| b.conversation_id.as_str()), Some("cidB"));
        assert!(config.binding_for("cidZ").is_none());
        assert!(config.binding_for("").is_none());
    }
    #[test]
    fn a_group_can_override_the_global_mode() {
        let config = Config { mode: MODE_AUTO.into(), ..Config::default() };
        let mut group = binding("cidA");
        assert_eq!(config.effective_mode(&group), MODE_AUTO);
        group.mode = MODE_DRAFT.into();
        assert_eq!(config.effective_mode(&group), MODE_DRAFT);
    }
    #[test]
    fn normalizing_rejects_what_would_be_ambiguous_or_unsafe() {
        let previous = Config::default();
        let bad_mode = Config { mode: "yolo".into(), ..Config::default() };
        assert!(bad_mode.normalized(&previous).is_err());

        let mut duplicate = Config::default();
        duplicate.bindings = vec![binding("cidA"), binding("cidA")];
        assert!(duplicate.normalized(&previous).unwrap_err().contains("不止一次"));

        let mut no_group = Config::default();
        no_group.bindings = vec![binding("")];
        assert!(no_group.normalized(&previous).is_err());

        let mut no_project = Config::default();
        let mut b = binding("cidA");
        b.cwd = String::new();
        no_project.bindings = vec![b];
        assert!(no_project.normalized(&previous).unwrap_err().contains("选择项目"));

        let mut missing_dir = Config::default();
        let mut b = binding("cidA");
        b.cwd = "/definitely/not/a/real/dir".into();
        missing_dir.bindings = vec![b];
        assert!(missing_dir.normalized(&previous).unwrap_err().contains("不存在"));

        let mut bad_permission = Config::default();
        let mut b = binding("cidA");
        b.permission = "root".into();
        bad_permission.bindings = vec![b];
        assert!(bad_permission.normalized(&previous).is_err());
    }
    #[test]
    fn normalizing_clamps_numbers_and_assigns_ids() {
        let mut config = Config::default();
        config.context_messages = 999;
        config.context_before = 999;
        config.context_window = 999;
        config.max_runs_per_hour = 0;
        config.min_confidence = f64::NAN;
        config.max_reply_chars = 1;
        config.bindings = vec![binding("cidA"), binding("cidB")];
        let config = config.normalized(&Config::default()).unwrap();
        assert_eq!(config.context_messages, 30);
        assert_eq!(config.context_before, 20);
        assert_eq!(config.context_window, 200);
        assert_eq!(config.max_runs_per_hour, 1);
        assert_eq!(config.min_confidence, 0.65);
        assert_eq!(config.max_reply_chars, 100);
        assert!(!config.bindings[0].id.is_empty());
        assert_ne!(config.bindings[0].id, config.bindings[1].id);
    }
    #[test]
    fn the_ui_cannot_overwrite_the_runtime_session_path() {
        let mut stored = binding("cidA");
        stored.id = "b1".into();
        stored.session_path = "/sessions/a.jsonl".into();
        let previous = Config { bindings: vec![stored.clone()], ..Config::default() };

        let mut edited = stored.clone();
        edited.session_path = "/sessions/evil.jsonl".into();
        edited.title = "改了名".into();
        let kept = Config { bindings: vec![edited], ..Config::default() }.normalized(&previous).unwrap();
        assert_eq!(kept.bindings[0].session_path, "/sessions/a.jsonl");
        assert_eq!(kept.bindings[0].title, "改了名");

        // 换了项目：那个会话属于另一个项目，不能带过去。
        let other = std::env::temp_dir().join("orbit-dingtalk-other");
        std::fs::create_dir_all(&other).unwrap();
        let mut moved = stored;
        moved.cwd = other.to_string_lossy().into_owned();
        let cleared = Config { bindings: vec![moved], ..Config::default() }.normalized(&previous).unwrap();
        assert_eq!(cleared.bindings[0].session_path, "");
    }
    #[test]
    fn allowed_senders_are_trimmed_and_deduplicated() {
        let mut config = Config::default();
        let mut b = binding("cidA");
        b.allowed_senders = vec![" u1 ".into(), "u1".into(), "".into(), "u2".into()];
        config.bindings = vec![b];
        let config = config.normalized(&Config::default()).unwrap();
        assert_eq!(config.bindings[0].allowed_senders, vec!["u1", "u2"]);
    }
    #[test]
    fn a_group_keeps_its_own_skill_choice_apart_from_the_default() {
        // 生效规则（群没勾过 = 跟随默认；勾过哪怕是空 = 用群的）在网页端 `effectiveSkills`。
        let mut config = Config::default();
        config.default_skills = vec!["deliver-mr".into()];
        let inherits = binding("cidA");
        let mut own = binding("cidB");
        own.skills = Some(vec![" ide-agent-team ".into(), "ide-agent-team".into(), "".into()]);
        let mut none = binding("cidC");
        none.skills = Some(Vec::new());
        config.bindings = vec![inherits, own, none];
        let config = config.normalized(&Config::default()).unwrap();
        assert_eq!(config.bindings[0].skills, None);
        assert_eq!(config.bindings[1].skills, Some(vec!["ide-agent-team".to_string()]));
        assert_eq!(config.bindings[2].skills, Some(Vec::new()), "an explicit empty list means no skills");
        let text = serde_json::to_string(&config).unwrap();
        assert!(!text.contains("\"skills\":[\"deliver-mr\"]}"), "a binding without its own choice is stored without a skills key: {text}");
        assert!(text.contains("\"skills\":[]"), "an explicit empty list survives the round trip");
        let restored: Config = serde_json::from_str(&text).unwrap();
        assert_eq!(restored, config);
    }
    #[test]
    fn skill_names_are_validated_like_agent_skills() {
        let mut config = Config::default();
        config.default_skills = vec!["Bad_Name".into()];
        assert!(config.normalized(&Config::default()).unwrap_err().contains("无效的技能名"));
        let mut config = Config::default();
        let mut b = binding("cidA");
        b.skills = Some((1..=super::super::skills::MAX_SKILLS_PER_BINDING as u8 + 1).map(|i| format!("s{i}")).collect());
        config.bindings = vec![b];
        assert!(config.normalized(&Config::default()).unwrap_err().contains("最多选"));
        let escaped_dir = dir().replace('\\', "\\\\");
        let partial: Config = serde_json::from_str(&format!(r#"{{"defaultSkills":["a","a"],"bindings":[{{"conversationId":"cidA","cwd":"{escaped_dir}","skills":["b"]}}]}}"#)).unwrap();
        let normalized = partial.normalized(&Config::default()).unwrap();
        assert_eq!(normalized.default_skills, ["a"]);
        assert_eq!(normalized.bindings[0].skills, Some(vec!["b".to_string()]));
        let partial: Config = serde_json::from_str(&format!(r#"{{"bindings":[{{"conversationId":"cidA","cwd":"{escaped_dir}"}}]}}"#)).unwrap();
        assert!(partial.bindings[0].skills.is_none(), "bindings saved before skills existed inherit the default");
    }
}
