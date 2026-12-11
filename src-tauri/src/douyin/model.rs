//! 抖音频道的数据：配置、作品 ↔ 项目绑定，以及它们的校验规则。纯数据和纯函数。
//!
//! 记录（收件箱条目）用的是频道共用的 [`Record`]：`conversation_id` 是作品 ID，
//! `message_id` 是评论 ID，`sender` 是评论人。

use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::Path;

pub(crate) use crate::channels::{MODE_AUTO, MODE_DRAFT};

pub(crate) const MAX_BINDINGS: usize = 100;
/// 看哪些作品：`all` = 我最近发布的几条都看；`bound` = 只看绑定了项目的。
pub(crate) const WATCH_ALL: &str = "all";
pub(crate) const WATCH_BOUND: &str = "bound";

/// 一条抖音作品对应 Orbit 里的一个项目（可选）：这条作品下的评论，会在这个项目的会话里
/// 回答——开发日志类的内容就能从代码里答「这是怎么做的」。没绑定的作品用 `workspace`。
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct VideoBinding {
    pub id: String,
    /// 作品 ID（正整数，字符串存）。
    pub item_id: String,
    /// 作品标题，只用来展示。
    pub title: String,
    pub cwd: String,
    pub enabled: bool,
    /// Orbit 运行时记下的会话文件，界面不能写。
    pub session_path: String,
}

impl Default for VideoBinding {
    fn default() -> Self {
        Self { id: String::new(), item_id: String::new(), title: String::new(), cwd: String::new(), enabled: true, session_path: String::new() }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Config {
    /// 开着就定时拉评论。
    pub enabled: bool,
    /// douyin-open-cli 的路径；留空自动找。
    pub cli_path: String,
    /// 没绑定项目的作品在哪起草：放文案、人设、素材的目录。
    pub workspace: String,
    /// 多久拉一次评论。
    pub poll_interval_secs: u64,
    /// 看哪些作品：`all` / `bound`。
    pub watch: String,
    /// `watch = all` 时看最近几条作品。
    pub recent_videos: u32,
    pub mode: String,
    /// 自动发送要求的把握：评论区是公开的，默认比钉钉高。
    pub min_confidence: f64,
    /// 评论很短。
    pub max_reply_chars: usize,
    pub max_runs_per_hour: u32,
    pub max_replies_per_hour: u32,
    /// 多久之前的评论还值得回。
    pub max_comment_age_secs: u64,
    /// 你是谁、用什么口吻说话：给 agent 的人设说明。
    pub persona: String,
    pub bindings: Vec<VideoBinding>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            enabled: false,
            cli_path: String::new(),
            workspace: String::new(),
            poll_interval_secs: 300,
            watch: WATCH_ALL.into(),
            recent_videos: 5,
            mode: MODE_DRAFT.into(),
            min_confidence: 0.8,
            max_reply_chars: 300,
            max_runs_per_hour: 20,
            max_replies_per_hour: 6,
            max_comment_age_secs: 3 * 24 * 3600,
            persona: String::new(),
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

pub(crate) fn is_numeric_id(value: &str) -> bool {
    !value.is_empty() && value.chars().all(|c| c.is_ascii_digit())
}

impl Config {
    pub(crate) fn binding_for(&self, item_id: &str) -> Option<&VideoBinding> {
        if item_id.is_empty() {
            return None;
        }
        self.bindings.iter().find(|binding| binding.item_id == item_id)
    }

    pub(crate) fn binding(&self, id: &str) -> Option<&VideoBinding> {
        self.bindings.iter().find(|binding| binding.id == id)
    }

    pub(crate) fn effective_mode(&self) -> &str {
        &self.mode
    }

    /// 校验并规整一份来自界面的配置。`previous` 是磁盘上的旧配置：会话文件是运行时记的，
    /// 界面不该能覆盖；作品换了就清掉。
    pub(crate) fn normalized(mut self, previous: &Config) -> Result<Config, String> {
        if !matches!(self.mode.as_str(), MODE_DRAFT | MODE_AUTO) {
            return Err("回复模式只能是 draft 或 auto".into());
        }
        if !matches!(self.watch.as_str(), WATCH_ALL | WATCH_BOUND) {
            return Err("看哪些作品只能是 all 或 bound".into());
        }
        self.cli_path = self.cli_path.trim().to_string();
        self.workspace = self.workspace.trim().trim_end_matches(['/', '\\']).to_string();
        self.persona = self.persona.trim().to_string();
        if self.persona.chars().count() > 2000 {
            return Err("人设说明太长了（最多 2000 字）".into());
        }
        self.poll_interval_secs = clamp(self.poll_interval_secs, 60, 6 * 3600);
        self.recent_videos = clamp(self.recent_videos, 1, 30);
        self.min_confidence = if self.min_confidence.is_finite() { clamp(self.min_confidence, 0.0, 1.0) } else { 0.8 };
        self.max_reply_chars = clamp(self.max_reply_chars, 50, 1000);
        self.max_runs_per_hour = clamp(self.max_runs_per_hour, 1, 200);
        self.max_replies_per_hour = clamp(self.max_replies_per_hour, 1, 200);
        self.max_comment_age_secs = clamp(self.max_comment_age_secs, 60, 30 * 24 * 3600);
        // 看最近的作品就一定会有没绑定的：它们要在工作目录里起草。
        if self.watch == WATCH_ALL && self.workspace.is_empty() {
            return Err("请选一个工作目录：没绑定项目的作品在那里起草".into());
        }
        if !self.workspace.is_empty() && !Path::new(&self.workspace).is_dir() {
            return Err(format!("工作目录不存在：{}", self.workspace));
        }
        if self.bindings.len() > MAX_BINDINGS {
            return Err(format!("最多绑定 {MAX_BINDINGS} 条作品"));
        }

        let mut seen_items = HashSet::new();
        let mut seen_ids = HashSet::new();
        for binding in &mut self.bindings {
            binding.item_id = binding.item_id.trim().to_string();
            binding.title = binding.title.trim().to_string();
            binding.cwd = binding.cwd.trim().trim_end_matches(['/', '\\']).to_string();
            if !is_numeric_id(&binding.item_id) {
                return Err(format!("作品「{}」的 ID 必须是数字", display_title(binding)));
            }
            if !seen_items.insert(binding.item_id.clone()) {
                return Err(format!("作品 {} 绑定了不止一次", binding.item_id));
            }
            if binding.cwd.is_empty() {
                return Err(format!("请为作品「{}」选择项目", display_title(binding)));
            }
            if !Path::new(&binding.cwd).is_dir() {
                return Err(format!("项目目录不存在：{}", binding.cwd));
            }
            if binding.id.is_empty() || !seen_ids.insert(binding.id.clone()) {
                binding.id = uuid::Uuid::new_v4().to_string();
                seen_ids.insert(binding.id.clone());
            }
            binding.session_path = match previous.binding(&binding.id).filter(|old| old.item_id == binding.item_id && old.cwd == binding.cwd) {
                Some(old) => {
                    if binding.title.is_empty() {
                        binding.title = old.title.clone();
                    }
                    old.session_path.clone()
                }
                None => String::new(),
            };
        }
        Ok(self)
    }
}

pub(crate) fn display_title(binding: &VideoBinding) -> String {
    if binding.title.is_empty() {
        binding.item_id.clone()
    } else {
        binding.title.clone()
    }
}

/// 看哪些作品：绑定的 + （`watch = all` 时）最近发布的；去重，绑定的排前面。
pub(crate) fn watched_items<'a>(config: &'a Config, recent: &'a [String]) -> Vec<String> {
    let mut items: Vec<String> = config.bindings.iter().filter(|binding| binding.enabled).map(|binding| binding.item_id.clone()).collect();
    if config.watch == WATCH_ALL {
        for item in recent {
            if !items.contains(item) {
                items.push(item.clone());
            }
        }
    }
    items
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir() -> String {
        std::env::temp_dir()
            .to_string_lossy()
            .trim_end_matches(['/', '\\'])
            .to_string()
    }

    fn base() -> Config {
        Config { workspace: temp_dir(), ..Config::default() }
    }

    fn binding(item_id: &str, cwd: &str) -> VideoBinding {
        VideoBinding { item_id: item_id.into(), cwd: cwd.into(), ..VideoBinding::default() }
    }

    #[test]
    fn defaults_are_the_cautious_ones() {
        let config = Config::default();
        assert!(!config.enabled);
        assert_eq!(config.mode, MODE_DRAFT);
        assert_eq!(config.min_confidence, 0.8, "public comments need more confidence than a work group");
        assert!(config.max_reply_chars <= 300, "comments are short");
        assert_eq!(config.watch, WATCH_ALL);
    }

    #[test]
    fn config_survives_a_json_round_trip_and_missing_fields() {
        let config = base();
        let text = serde_json::to_string(&config).unwrap();
        assert_eq!(serde_json::from_str::<Config>(&text).unwrap(), config);
        let partial: Config = serde_json::from_str(r#"{"enabled":true,"bindings":[{"itemId":"730","cwd":"/tmp"}]}"#).unwrap();
        assert_eq!(partial.bindings[0].item_id, "730");
        assert!(partial.bindings[0].enabled);
    }

    #[test]
    fn normalizing_clamps_numbers_and_assigns_ids() {
        let dir = temp_dir();
        let mut config = base();
        config.poll_interval_secs = 1;
        config.recent_videos = 99;
        config.min_confidence = 7.0;
        config.max_reply_chars = 5;
        config.bindings = vec![binding("730", &dir)];
        let saved = config.normalized(&Config::default()).unwrap();
        assert_eq!(saved.poll_interval_secs, 60);
        assert_eq!(saved.recent_videos, 30);
        assert_eq!(saved.min_confidence, 1.0);
        assert_eq!(saved.max_reply_chars, 50);
        assert!(!saved.bindings[0].id.is_empty());
    }

    #[test]
    fn normalizing_rejects_what_would_be_ambiguous_or_unsafe() {
        let dir = temp_dir();
        let mut config = base();
        config.mode = "yolo".into();
        assert!(config.normalized(&Config::default()).is_err());
        let mut config = base();
        config.watch = "some".into();
        assert!(config.normalized(&Config::default()).is_err());
        let mut config = base();
        config.bindings = vec![binding("not-a-number", &dir)];
        assert!(config.normalized(&Config::default()).unwrap_err().contains("数字"));
        let mut config = base();
        config.bindings = vec![binding("730", &dir), binding("730", &dir)];
        assert!(config.normalized(&Config::default()).unwrap_err().contains("不止一次"));
        let mut config = base();
        config.bindings = vec![binding("730", "/no/such/dir")];
        assert!(config.normalized(&Config::default()).unwrap_err().contains("不存在"));
        let mut config = base();
        config.workspace = "/no/such/dir".into();
        assert!(config.normalized(&Config::default()).is_err());
        let mut config = Config::default();
        config.workspace = String::new();
        assert!(config.normalized(&Config::default()).unwrap_err().contains("工作目录"), "unbound videos need somewhere to draft");
        let mut config = Config::default();
        config.watch = WATCH_BOUND.into();
        config.bindings = vec![binding("730", &dir)];
        assert!(config.normalized(&Config::default()).is_ok(), "bound-only needs no workspace");
    }

    #[test]
    fn the_runtime_session_path_is_kept_across_saves_and_dropped_when_the_item_changes() {
        let dir = temp_dir();
        let mut previous = base();
        previous.bindings = vec![VideoBinding { id: "b1".into(), item_id: "730".into(), title: "旧标题".into(), cwd: dir, session_path: "/s.jsonl".into(), ..VideoBinding::default() }];
        let mut next = previous.clone();
        next.bindings[0].session_path = String::new();
        next.bindings[0].title = String::new();
        let saved = next.clone().normalized(&previous).unwrap();
        assert_eq!(saved.bindings[0].session_path, "/s.jsonl");
        assert_eq!(saved.bindings[0].title, "旧标题", "the title the poller learned is not overwritten by a blank one");
        next.bindings[0].item_id = "731".into();
        assert_eq!(next.clone().normalized(&previous).unwrap().bindings[0].session_path, "", "another video means another project context");
    }

    #[test]
    fn watched_items_are_the_bound_ones_plus_the_recent_when_watching_all() {
        let dir = temp_dir();
        let recent = vec!["2".to_string(), "3".to_string()];
        let mut config = base();
        config.bindings = vec![VideoBinding { item_id: "1".into(), cwd: dir.clone(), ..VideoBinding::default() }, VideoBinding { item_id: "4".into(), cwd: dir, enabled: false, ..VideoBinding::default() }];
        assert_eq!(watched_items(&config, &recent), ["1", "2", "3"]);
        config.watch = WATCH_BOUND.into();
        assert_eq!(watched_items(&config, &recent), ["1"]);
    }

    #[test]
    fn binding_lookup_is_by_item_and_never_matches_empty() {
        let dir = temp_dir();
        let mut config = base();
        config.bindings = vec![binding("730", &dir)];
        assert!(config.binding_for("730").is_some());
        assert!(config.binding_for("").is_none());
        assert!(config.binding_for("0").is_none());
    }
}
