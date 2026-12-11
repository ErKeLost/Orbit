//! L2 结构化团队动态事实与跨组黑话词典（Team Facts & Cross-Team Glossary）。
//!
//! 解决两类高频真实职场痛点：
//! 1. **跨组鸡同鸭讲**：测试/运营/领导说「内测包」「基座白屏」「35 版本」，代码库里搜不到这些词；
//!    通过 `glossary`（术语↔模块/分支映射）与 `ownership`（职责边界）在诊断前完成语义对齐。
//! 2. **动态发版基线演进**：群里宣布「本周封版切 release/4.35，紧急修复合这里」，通过 `release_branch`
//!    结构化记住当前活跃基线（带可选过期时间 TTL），同一键的新声明自动覆盖旧结论并保留修订号。
//!
//! 安全隔离：群内自动提取的事实严格绑定 `(owner_profile, conversation_id, cwd)`，绝不跨群串味；
//! 仅主人显式保存为项目通用词条时（`conversation_id == "*"`）才在同一账号、同一项目目录的其他群共享。

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

use super::{hindsight, memory, model};
use crate::channels::guard;

pub(crate) const FACTS_FILE: &str = "dingtalk-facts.json";
const MAX_FACTS_PER_SCOPE: usize = 80;
const MAX_TOTAL_FACTS: usize = 1200;
const DEFAULT_RELEASE_TTL_MS: i64 = 21 * 24 * 60 * 60 * 1000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FactCategory {
    /// 当前活跃发版/封版/热修分支映射（如 `35版本` -> `release/4.35`）。
    ReleaseBranch,
    /// 跨组黑话、业务现象词与代码模块/目录/环境的映射。
    Glossary,
    /// 模块归属与跨组职责边界（哪些问题不归本仓改、应该转交谁）。
    Ownership,
    /// 领导/团队交付与群汇报约定。
    Convention,
}

impl FactCategory {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "release_branch" | "branch" | "release" | "发版分支" | "分支" => Some(Self::ReleaseBranch),
            "glossary" | "term" | "slang" | "术语" | "黑话" => Some(Self::Glossary),
            "ownership" | "owner" | "boundary" | "归属" | "职责" => Some(Self::Ownership),
            "convention" | "rule" | "preference" | "约定" | "规范" => Some(Self::Convention),
            _ => None,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::ReleaseBranch => "发版/分支基线",
            Self::Glossary => "术语/模块映射",
            Self::Ownership => "职责边界",
            Self::Convention => "团队约定",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamFact {
    pub id: String,
    pub owner_profile: String,
    /// 群 `openConversationId`；`"*""` 表示主人显式确认为该项目跨群通用的术语。
    pub conversation_id: String,
    pub cwd: String,
    pub category: FactCategory,
    pub key: String,
    pub value: String,
    /// 若该事实指向具体 Git 分支名（经 `valid_branch_name` 校验），供分支路由直接核验。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    pub revision: u32,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub previous_value: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub source_id: String,
    /// `"owner"`（本人确认/录入）、`"lead"`（授权负责人声明）、`"verified"`（经核实的对话提取）。
    pub authority: String,
    pub updated_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FactUpsert {
    pub category: FactCategory,
    pub key: String,
    pub value: String,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default)]
    pub project_wide: bool,
    #[serde(default)]
    pub ttl_days: Option<u32>,
}

fn normalize_key(key: &str) -> String {
    key.trim()
        .to_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn extract_branch_token(value: &str) -> Option<String> {
    for raw in value.split(|ch: char| ch.is_whitespace() || "，。；、：:（）()[]【】\"'`<>".contains(ch)) {
        let token = raw.trim_matches(|ch: char| ch == '\'' || ch == '"' || ch == '`');
        let stripped = token.strip_prefix("origin/").unwrap_or(token);
        if !stripped.is_empty()
            && stripped != "HEAD"
            && (stripped.contains('/') || matches!(stripped, "dev" | "main" | "master" | "alpha" | "beta" | "staging"))
            && model::valid_branch_name(stripped)
        {
            return Some(stripped.to_owned());
        }
    }
    None
}

impl TeamFact {
    pub fn is_active(&self, now_ms: i64) -> bool {
        self.expires_at.is_none_or(| expiry | expiry > now_ms)
    }

    fn matches_scope(&self, scope: memory::Scope<'_>) -> bool {
        !scope.owner.is_empty()
            && !scope.cwd.is_empty()
            && self.owner_profile == scope.owner
            && self.cwd == scope.cwd
            && (self.conversation_id == scope.group || self.conversation_id == "*")
    }
}

pub(crate) fn path(dir: &Path) -> PathBuf {
    dir.join(FACTS_FILE)
}

/// 校验并写入/覆盖一条事实；同作用域、同类别、同归一化 key 的旧事实会被原地升级版本。
pub(crate) fn upsert(
    facts: &mut Vec<TeamFact>,
    scope: memory::Scope<'_>,
    input: FactUpsert,
    authority: &str,
    source_id: &str,
    now_ms: i64,
) -> Result<TeamFact, String> {
    if scope.owner.is_empty() || scope.cwd.is_empty() || (!input.project_wide && scope.group.is_empty()) {
        return Err("缺少事实归属的账号、群或项目目录".into());
    }
    let key = hindsight::clean(input.key.trim(), scope.cwd, 80);
    let value = hindsight::clean(input.value.trim(), scope.cwd, 360);
    if key.is_empty() || value.is_empty() || key.contains(['\r', '\n']) {
        return Err("事实名称与内容不能为空，且名称需为单行".into());
    }
    if guard::has_sensitive_content(&key, scope.cwd) || guard::has_sensitive_content(&value, scope.cwd) {
        return Err("事实包含敏感路径、密钥或内网凭据，已拒绝保存".into());
    }
    let branch = match input.branch.as_deref().map(str::trim).filter(|b| !b.is_empty()) {
        Some(explicit) => {
            let clean = explicit.strip_prefix("origin/").unwrap_or(explicit);
            if !model::valid_branch_name(clean) {
                return Err(format!("事实关联的分支名不合法：{explicit}"));
            }
            Some(clean.to_owned())
        }
        None if input.category == FactCategory::ReleaseBranch => extract_branch_token(&value).or_else(|| extract_branch_token(&key)),
        None => None,
    };
    let conversation_id = if input.project_wide && authority == "owner" {
        "*".to_owned()
    } else {
        scope.group.to_owned()
    };
    let expires_at = match input.ttl_days {
        Some(0) => None,
        Some(days) => Some(now_ms + i64::from(days.min(365)) * 24 * 60 * 60 * 1000),
        None if input.category == FactCategory::ReleaseBranch => Some(now_ms + DEFAULT_RELEASE_TTL_MS),
        None => None,
    };
    let norm = normalize_key(&key);
    facts.retain(|f| f.is_active(now_ms));

    if let Some(existing) = facts.iter_mut().find(|f| {
        f.owner_profile == scope.owner
            && f.cwd == scope.cwd
            && f.conversation_id == conversation_id
            && f.category == input.category
            && normalize_key(&f.key) == norm
    }) {
        if existing.value != value || existing.branch != branch {
            existing.previous_value = std::mem::replace(&mut existing.value, value);
            existing.revision = existing.revision.saturating_add(1);
        }
        existing.key = key;
        existing.branch = branch;
        existing.authority = authority.to_owned();
        existing.source_id = source_id.to_owned();
        existing.updated_at = now_ms;
        existing.expires_at = expires_at;
        return Ok(existing.clone());
    }

    let in_scope_count = facts
        .iter()
        .filter(|f| f.owner_profile == scope.owner && f.cwd == scope.cwd && f.conversation_id == conversation_id)
        .count();
    if in_scope_count >= MAX_FACTS_PER_SCOPE {
        if let Some(oldest_idx) = facts
            .iter()
            .enumerate()
            .filter(|(_, f)| f.owner_profile == scope.owner && f.cwd == scope.cwd && f.conversation_id == conversation_id)
            .min_by_key(|(_, f)| f.updated_at)
            .map(|(idx, _)| idx)
        {
            facts.remove(oldest_idx);
        }
    }
    if facts.len() >= MAX_TOTAL_FACTS {
        if let Some(oldest_idx) = facts.iter().enumerate().min_by_key(|(_, f)| f.updated_at).map(|(idx, _)| idx) {
            facts.remove(oldest_idx);
        }
    }
    let created = TeamFact {
        id: uuid::Uuid::new_v4().to_string(),
        owner_profile: scope.owner.to_owned(),
        conversation_id,
        cwd: scope.cwd.to_owned(),
        category: input.category,
        key,
        value,
        branch,
        revision: 1,
        previous_value: String::new(),
        source_id: source_id.to_owned(),
        authority: authority.to_owned(),
        updated_at: now_ms,
        expires_at,
    };
    facts.push(created.clone());
    Ok(created)
}

pub(crate) fn remove(facts: &mut Vec<TeamFact>, owner: &str, id: &str) -> bool {
    let before = facts.len();
    facts.retain(|f| !(f.id == id && f.owner_profile == owner));
    facts.len() != before
}

/// 解析起草/复盘输出中的结构化事实提取行：`category | key => value`
pub(crate) fn parse_learned_line(line: &str) -> Option<FactUpsert> {
    let (cat_raw, rest) = line.split_once(['|', '｜'])?;
    let category = FactCategory::parse(cat_raw)?;
    let (key, value) = rest
        .split_once("=>")
        .or_else(|| rest.split_once("->"))
        .or_else(|| rest.split_once(['=', '：', ':']))?;
    let key = key.trim();
    let value = value.trim();
    if key.is_empty() || value.is_empty() {
        return None;
    }
    Some(FactUpsert {
        category,
        key: key.to_owned(),
        value: value.to_owned(),
        branch: None,
        project_wide: false,
        ttl_days: None,
    })
}

/// 按当前问题召回本群生效的 L2 动态事实：
/// - `ReleaseBranch` 与 `Convention` 属于全局背景，按最新时间优先常驻带入（最多 4 条）；
/// - `Glossary` 与 `Ownership` 按子串命中或词项相关度召回（最多 6 条），解决跨组黑话翻译。
pub(crate) fn recall(facts: &[TeamFact], scope: memory::Scope<'_>, query: &str, now_ms: i64) -> Vec<TeamFact> {
    let mut scoped: Vec<&TeamFact> = facts
        .iter()
        .filter(|f| f.is_active(now_ms) && f.matches_scope(scope))
        .collect();
    if scoped.is_empty() {
        return Vec::new();
    }
    // Group-specific fact wins over project-wide "*" fact with the same category + key.
    scoped.sort_by(|a, b| {
        let a_exact = a.conversation_id == scope.group;
        let b_exact = b.conversation_id == scope.group;
        b_exact.cmp(&a_exact).then_with(|| b.updated_at.cmp(&a.updated_at))
    });
    let mut deduped: Vec<&TeamFact> = Vec::new();
    for item in scoped {
        let norm = normalize_key(&item.key);
        if !deduped.iter().any(|kept| kept.category == item.category && normalize_key(&kept.key) == norm) {
            deduped.push(item);
        }
    }

    let mut always: Vec<TeamFact> = deduped
        .iter()
        .filter(|f| matches!(f.category, FactCategory::ReleaseBranch | FactCategory::Convention))
        .take(4)
        .map(|f| (*f).clone())
        .collect();

    let lower_query = query.to_lowercase();
    let relevance = memory::relevance_to(query);
    let mut matched: Vec<(f64, &TeamFact)> = deduped
        .into_iter()
        .filter(|f| matches!(f.category, FactCategory::Glossary | FactCategory::Ownership))
        .filter_map(|f| {
            let key_norm = normalize_key(&f.key);
            let direct = (!key_norm.is_empty() && lower_query.contains(&key_norm))
                || f.branch.as_ref().is_some_and(|b| lower_query.contains(&b.to_lowercase()));
            let score = if direct {
                1.0
            } else {
                relevance(&f.key).max(relevance(&f.value) * 0.7)
            };
            (score >= 0.16).then_some((score, f))
        })
        .collect();
    matched.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| b.1.updated_at.cmp(&a.1.updated_at)));
    always.extend(matched.into_iter().take(6).map(|(_, f)| f.clone()));
    always
}

/// 返回本群当前生效的发版/基线分支事实（供 `tasks.rs` 校验领导口语指代的发版分支）。
pub(crate) fn active_release_branches(facts: &[TeamFact], scope: memory::Scope<'_>, now_ms: i64) -> Vec<(String, String)> {
    facts
        .iter()
        .filter(|f| f.is_active(now_ms) && f.matches_scope(scope) && f.category == FactCategory::ReleaseBranch)
        .filter_map(|f| f.branch.as_ref().map(|b| (f.key.clone(), b.clone())))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scope<'a>() -> memory::Scope<'a> {
        memory::Scope { owner: "corp:me", cwd: "/repo", group: "cid-1" }
    }

    #[test]
    fn updating_same_key_supersedes_previous_fact_and_extracts_branch() {
        let mut ledger = Vec::new();
        let first = upsert(
            &mut ledger,
            scope(),
            FactUpsert {
                category: FactCategory::ReleaseBranch,
                key: "当前封版分支".into(),
                value: "本周走 origin/release/4.35 发版".into(),
                branch: None,
                project_wide: false,
                ttl_days: None,
            },
            "lead",
            "msg-1",
            1_000,
        )
        .unwrap();
        assert_eq!(first.branch.as_deref(), Some("release/4.35"));
        assert_eq!(first.revision, 1);

        let second = upsert(
            &mut ledger,
            scope(),
            FactUpsert {
                category: FactCategory::ReleaseBranch,
                key: "当前封版分支".into(),
                value: "切到 release/4.36 了".into(),
                branch: None,
                project_wide: false,
                ttl_days: None,
            },
            "owner",
            "msg-2",
            2_000,
        )
        .unwrap();
        assert_eq!(ledger.len(), 1);
        assert_eq!(second.revision, 2);
        assert_eq!(second.branch.as_deref(), Some("release/4.36"));
        assert!(second.previous_value.contains("release/4.35"));
    }

    #[test]
    fn glossary_translates_cross_team_slang_and_isolates_groups() {
        let mut ledger = Vec::new();
        upsert(
            &mut ledger,
            scope(),
            FactUpsert {
                category: FactCategory::Glossary,
                key: "内测包".into(),
                value: "对应 alpha 分支构建产物，路由入口在 packages/app-Bootstrap".into(),
                branch: Some("alpha".into()),
                project_wide: false,
                ttl_days: None,
            },
            "owner",
            "m1",
            1_000,
        )
        .unwrap();

        let hits = recall(&ledger, scope(), "刚打的内测包点分享没反应", 2_000);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].key, "内测包");

        let other_group = memory::Scope { owner: "corp:me", cwd: "/repo", group: "cid-2" };
        assert!(recall(&ledger, other_group, "刚打的内测包点分享没反应", 2_000).is_empty());
    }

    #[test]
    fn parses_compact_fact_learning_header() {
        let parsed = parse_learned_line("glossary | 分享卡片 => 位于 src/share/Card.vue").unwrap();
        assert_eq!(parsed.category, FactCategory::Glossary);
        assert_eq!(parsed.key, "分享卡片");
        assert_eq!(parsed.value, "位于 src/share/Card.vue");
    }
}
