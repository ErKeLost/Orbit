//! 钉钉开发任务的基线分支三层决策与核验引擎（Single Source of Truth）。
//!
//! 设计目标：彻底消除「Prompt 让 AI 根据事实/上下文填 `BASE_BRANCH`，后端却只盯单条消息字面而频繁误杀」的割裂，
//! 同时守住两条真正的安全底线：
//! 1. 不允许凭空编造不存在/非法的 Git 引用；
//! 2. 不允许在原文明确指向某条分支（例如 `release/qa` 或 `4.35`）时静默截断（`qa`）或误切到冲突分支。
//!
//! 决策分级：
//! - **Accepted**：命中可信来源（原文/引用、群绑定配置、owner/lead 权威 L2 事实、仓库默认分支、待确认方案、口语唯一映射、同人近 30 分钟上下文）直接放行；
//! - **FallbackToDefault**：原文完全未提及任何分支意图，模型却擅自猜了未核实的非默认分支，则安全回退到项目默认基线并留痕，避免卡死正常需求；
//! - **NeedsConfirmation**：存在真实分支冲突、截断风险、原文明确关心分支却无法核实，或缺少可靠默认基线时，输出结构化候选列表供 Orbit 一键选分支开工。

use std::collections::HashSet;

use super::task_route::mentions_branch;
use crate::dingtalk::{draft_context, facts, model};
use crate::dingtalk::model::{status, Record};

const RECENT_SENDER_WINDOW_MS: i64 = 30 * 60 * 1000;
const MAX_CANDIDATES: usize = 5;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum BranchSource {
    ExplicitText,
    ConfiguredBinding,
    TrustedTeamFact,
    VerifiedTeamFact,
    RepoDefault,
    AwaitingPlan,
    ColloquialAlias,
    RecentContext,
}

impl BranchSource {
    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::ExplicitText => "需求原文",
            Self::ConfiguredBinding => "群默认基线配置",
            Self::TrustedTeamFact => "团队活跃主线/发版事实",
            Self::VerifiedTeamFact => "群动态发版事实",
            Self::RepoDefault => "仓库默认分支",
            Self::AwaitingPlan => "待确认排查方案",
            Self::ColloquialAlias => "口语版本映射",
            Self::RecentContext => "近期同人上下文",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Resolution {
    Accepted {
        branch: String,
        source: BranchSource,
    },
    FallbackToDefault {
        requested: String,
        fallback: String,
        reason: String,
    },
    NeedsConfirmation {
        requested: String,
        default_base: Option<String>,
        candidates: Vec<String>,
        message: String,
    },
}

pub(crate) struct Context<'a> {
    pub record: &'a Record,
    pub configured_base: Option<&'a str>,
    pub repo_default_branch: Option<&'a str>,
    pub repo_branches: &'a [String],
    pub release_facts: &'a [facts::ReleaseBranchFact],
    pub awaiting_plans: &'a [draft_context::AwaitingPlan],
    pub recent_sender_texts: &'a [String],
}

/// 收集同一发送人近 30 分钟或同引用链的前序消息正文，用于跨轮补图/追问场景的分支核验。
pub(crate) fn recent_sender_texts(record: &Record, inbox: &[Record]) -> Vec<String> {
    let mut rows: Vec<&Record> = inbox
        .iter()
        .filter(|other| {
            other.id != record.id
                && other.binding_id == record.binding_id
                && other.owner_profile == record.owner_profile
                && other.cwd == record.cwd
                && other.conversation_id == record.conversation_id
                && other.received_at <= record.received_at
                && !matches!(other.status.as_str(), status::IGNORED | status::UNBOUND)
                && ((!record.thread_id.is_empty() && draft_context::root(other) == record.thread_id)
                    || (!record.sender_id.is_empty()
                        && other.sender_id == record.sender_id
                        && record.received_at.saturating_sub(other.received_at) <= RECENT_SENDER_WINDOW_MS))
        })
        .collect();
    rows.sort_by_key(|row| std::cmp::Reverse(row.received_at));
    rows.into_iter()
        .take(6)
        .map(|row| row.text.trim().to_owned())
        .filter(|text| !text.is_empty())
        .collect()
}

fn branch_exists_or_unchecked(branch: &str, repo_branches: &[String]) -> bool {
    repo_branches.is_empty() || repo_branches.iter().any(|candidate| candidate == branch)
}

fn is_trusted_authority(authority: &str) -> bool {
    matches!(authority, "owner" | "lead")
}

/// 从活跃的 `owner`/`lead` 权威发版事实中推断项目默认日常开发基线：
/// 1) 优先选用明确标注「默认 / default / 日常」且在仓库真实存在的事实（本群词条优先于跨群 `*`）；
/// 2) 否则仅当活跃权威事实唯一指向同一分支时返回，多条并行主线（如 v1 + v2）不盲猜。
pub(crate) fn default_from_facts(
    release_facts: &[facts::ReleaseBranchFact],
    repo_branches: &[String],
) -> Option<String> {
    let eligible: Vec<&facts::ReleaseBranchFact> = release_facts
        .iter()
        .filter(|f| {
            is_trusted_authority(&f.authority)
                && model::valid_branch_name(&f.branch)
                && f.branch != "HEAD"
                && branch_exists_or_unchecked(&f.branch, repo_branches)
        })
        .collect();
    if eligible.is_empty() {
        return None;
    }
    let has_default_cue = |fact: &facts::ReleaseBranchFact| {
        let lower_val = fact.value.to_lowercase();
        let lower_key = fact.key.to_lowercase();
        ["默认", "default", "日常"].iter().any(|cue| lower_val.contains(cue) || lower_key.contains(cue))
    };
    if let Some(exact_default) = eligible.iter().find(|f| f.group_exact && has_default_cue(f)) {
        return Some(exact_default.branch.clone());
    }
    if let Some(any_default) = eligible.iter().find(|f| has_default_cue(f)) {
        return Some(any_default.branch.clone());
    }
    let mut unique: Vec<&str> = Vec::new();
    for fact in &eligible {
        if !unique.contains(&fact.branch.as_str()) {
            unique.push(fact.branch.as_str());
        }
    }
    (unique.len() == 1).then(|| unique[0].to_owned())
}

/// 计算当前上下文的权威默认基线：群绑定显式配置 > 权威 L2 默认主线事实 > 仓库远端默认分支。
pub(crate) fn default_base(ctx: &Context<'_>) -> Option<String> {
    if let Some(configured) = ctx
        .configured_base
        .map(str::trim)
        .filter(|b| !b.is_empty() && *b != "HEAD" && model::valid_branch_name(b))
    {
        return Some(configured.to_owned());
    }
    if let Some(from_fact) = default_from_facts(ctx.release_facts, ctx.repo_branches) {
        return Some(from_fact);
    }
    ctx.repo_default_branch
        .map(str::trim)
        .filter(|b| !b.is_empty() && *b != "HEAD" && model::valid_branch_name(b))
        .map(str::to_owned)
}

fn mentions_release_cue(text: &str) -> bool {
    let lower = text.to_lowercase();
    ["发版", "封版", "版本", "热修", "线上", "hotfix", "release", "alpha", "内测"]
        .iter()
        .any(|cue| lower.contains(cue))
}

fn text_cares_about_branch(text: &str) -> bool {
    if mentions_release_cue(text) {
        return true;
    }
    let lower = text.to_lowercase();
    ["分支", "基线", "branch", "切出", "合入", "合到", "提向", "提给"]
        .iter()
        .any(|cue| lower.contains(cue))
}

fn matches_colloquial_alias(text: &str, branch: &str, repo_branches: &[String]) -> bool {
    if !repo_branches.iter().any(|b| b == branch) {
        return false;
    }
    let Some(tail) = branch.rsplit('/').next().filter(|t| t.len() >= 2) else {
        return false;
    };
    let matches_text = mentions_branch(text, tail)
        || (tail.chars().any(|c| c.is_ascii_digit()) && text.contains(tail));
    if !matches_text {
        return false;
    }
    repo_branches
        .iter()
        .filter(|candidate| candidate.rsplit('/').next().is_some_and(|t| t == tail))
        .count()
        == 1
}

/// 检查文本是否明确指向了仓库里**另一条**真实存在的分支（用于防止静默覆盖用户显式指定的分支）。
fn explicit_other_branch(text: &str, repo_branches: &[String], requested: &str) -> Option<String> {
    if text.trim().is_empty() || repo_branches.is_empty() {
        return None;
    }
    let mut sorted: Vec<&String> = repo_branches.iter().filter(|b| b.as_str() != requested).collect();
    sorted.sort_by_key(|b| std::cmp::Reverse(b.len()));
    for candidate in &sorted {
        if mentions_branch(text, candidate) {
            return Some((*candidate).clone());
        }
    }
    for candidate in &sorted {
        if matches_colloquial_alias(text, candidate, repo_branches) {
            return Some((*candidate).clone());
        }
    }
    None
}

fn build_candidates(
    ctx: &Context<'_>,
    requested: &str,
    default: Option<&str>,
    explicit_other: Option<&str>,
) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    let mut push = |branch: &str| {
        let trimmed = branch.trim();
        if out.len() < MAX_CANDIDATES
            && !trimmed.is_empty()
            && trimmed != "HEAD"
            && model::valid_branch_name(trimmed)
            && seen.insert(trimmed.to_owned())
        {
            out.push(trimmed.to_owned());
        }
    };
    if let Some(other) = explicit_other {
        push(other);
    }
    if let Some(def) = default {
        push(def);
    }
    if model::valid_branch_name(requested)
        && requested != "HEAD"
        && branch_exists_or_unchecked(requested, ctx.repo_branches)
    {
        push(requested);
    }
    for fact in ctx.release_facts {
        if is_trusted_authority(&fact.authority)
            && branch_exists_or_unchecked(&fact.branch, ctx.repo_branches)
        {
            push(&fact.branch);
        }
    }
    if let Some(repo_def) = ctx.repo_default_branch {
        push(repo_def);
    }
    for branch in ctx.repo_branches {
        if matches!(branch.as_str(), "dev" | "main" | "master")
            || branch.starts_with("release/")
            || branch.starts_with("hotfix/")
        {
            push(branch);
        }
    }
    out
}

pub(crate) fn resolve(requested: &str, ctx: &Context<'_>) -> Resolution {
    let requested = requested.trim();
    let default = default_base(ctx);
    let text = &ctx.record.text;
    let quoted = &ctx.record.quoted;

    if !model::valid_branch_name(requested) || requested == "HEAD" {
        let candidates = build_candidates(ctx, requested, default.as_deref(), None);
        return Resolution::NeedsConfirmation {
            requested: requested.to_owned(),
            default_base: default.clone(),
            candidates,
            message: format!("无法从本条需求核实指定的基线分支：分支名「{requested}」无效，请在 Orbit 中选择基线分支。"),
        };
    }

    // 1. 原文或引用明确写出完整分支名：直接放行。
    if mentions_branch(text, requested) || mentions_branch(quoted, requested) {
        return Resolution::Accepted {
            branch: requested.to_owned(),
            source: BranchSource::ExplicitText,
        };
    }

    // 2. 前缀/片段截断拦截：原文写了 `release/qa`，却给出片段 `qa`，严格转确认。
    if text.contains(&format!("/{requested}")) || text.contains(&format!("{requested}/")) {
        let explicit_other = explicit_other_branch(text, ctx.repo_branches, requested);
        let candidates = build_candidates(ctx, requested, default.as_deref(), explicit_other.as_deref());
        let hint = explicit_other
            .as_deref()
            .map(|b| format!("（原文指向「{b}」）"))
            .unwrap_or_default();
        return Resolution::NeedsConfirmation {
            requested: requested.to_owned(),
            default_base: default,
            candidates,
            message: format!("无法从本条需求核实指定的基线分支「{requested}」{hint}，请在 Orbit 中确认。"),
        };
    }

    let explicit_other = explicit_other_branch(text, ctx.repo_branches, requested)
        .or_else(|| explicit_other_branch(quoted, ctx.repo_branches, requested));

    // 3. 命中群绑定显式配置的默认基线（且原文没有显式要求别的分支）。
    if explicit_other.is_none()
        && ctx.configured_base.is_some_and(|configured| configured.trim() == requested)
    {
        return Resolution::Accepted {
            branch: requested.to_owned(),
            source: BranchSource::ConfiguredBinding,
        };
    }

    // 4. 命中活跃 L2 发版/主线事实：
    //    - owner/lead 权威录入且仓库真实存在：无需原文念「发版/封版」咒语，直接信任放行；
    //    - verified 自动提取级：仍需命中发版线索词或事实名称，防止低权限注入。
    if explicit_other.is_none() {
        let lower_text = text.to_lowercase();
        let release_cue = mentions_release_cue(text);
        if ctx.release_facts.iter().any(|fact| {
            fact.branch == requested
                && is_trusted_authority(&fact.authority)
                && branch_exists_or_unchecked(requested, ctx.repo_branches)
        }) {
            return Resolution::Accepted {
                branch: requested.to_owned(),
                source: BranchSource::TrustedTeamFact,
            };
        }
        if ctx.release_facts.iter().any(|fact| {
            fact.branch == requested
                && branch_exists_or_unchecked(requested, ctx.repo_branches)
                && (release_cue
                    || (!fact.key.trim().is_empty() && lower_text.contains(&fact.key.trim().to_lowercase())))
        }) {
            return Resolution::Accepted {
                branch: requested.to_owned(),
                source: BranchSource::VerifiedTeamFact,
            };
        }
    }

    // 5. 命中仓库默认分支 origin/HEAD（且原文没有指向别的分支）。
    if explicit_other.is_none()
        && ctx.repo_default_branch.is_some_and(|def| def.trim() == requested)
    {
        return Resolution::Accepted {
            branch: requested.to_owned(),
            source: BranchSource::RepoDefault,
        };
    }

    // 6. 命中本群近 4 小时待确认方案（`propose_plan`）里已声明的基线分支。
    if explicit_other.is_none()
        && branch_exists_or_unchecked(requested, ctx.repo_branches)
        && ctx.awaiting_plans.iter().any(|plan| plan.base_branch.trim() == requested)
    {
        return Resolution::Accepted {
            branch: requested.to_owned(),
            source: BranchSource::AwaitingPlan,
        };
    }

    // 7. 口语版本/后缀唯一匹配（如原文说「4.35 分支」→ 唯一命中 `release/4.35`）。
    if matches_colloquial_alias(text, requested, ctx.repo_branches)
        || matches_colloquial_alias(quoted, requested, ctx.repo_branches)
    {
        return Resolution::Accepted {
            branch: requested.to_owned(),
            source: BranchSource::ColloquialAlias,
        };
    }

    // 8. 跨轮上下文匹配（同发送人近 30 分钟或同引用链提过该分支，且该分支真实存在于仓库）。
    if explicit_other.is_none()
        && !ctx.repo_branches.is_empty()
        && ctx.repo_branches.iter().any(|b| b == requested)
        && ctx.recent_sender_texts.iter().any(|prior| {
            mentions_branch(prior, requested) || matches_colloquial_alias(prior, requested, ctx.repo_branches)
        })
    {
        return Resolution::Accepted {
            branch: requested.to_owned(),
            source: BranchSource::RecentContext,
        };
    }

    // 9. 无法直接核实时的安全分流：
    //    - 若原文明确提及了其他分支或包含分支/发版意图词，必须交由 Orbit 人工确认；
    //    - 若原文完全没有分支意图且存在可信默认基线，安全回退默认基线开工并留痕，避免死锁。
    let cares_about_branch = explicit_other.is_some()
        || text_cares_about_branch(text)
        || text_cares_about_branch(quoted);
    if !cares_about_branch {
        if let Some(fallback) = default {
            return Resolution::FallbackToDefault {
                requested: requested.to_owned(),
                fallback: fallback.clone(),
                reason: format!("模型建议基线「{requested}」无法从需求核实，已按默认基线「{fallback}」开工"),
            };
        }
    }

    let candidates = build_candidates(ctx, requested, default.as_deref(), explicit_other.as_deref());
    let mut details = Vec::new();
    if let Some(other) = &explicit_other {
        details.push(format!("原文更接近「{other}」"));
    }
    if let Some(def) = &default {
        details.push(format!("默认基线：{def}"));
    }
    let suffix = if details.is_empty() {
        String::new()
    } else {
        format!("（{}）", details.join("，"))
    };
    Resolution::NeedsConfirmation {
        requested: requested.to_owned(),
        default_base: default,
        candidates,
        message: format!("无法从本条需求核实指定的基线分支「{requested}」{suffix}，请在 Orbit 中确认。"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fact(key: &str, value: &str, branch: &str, authority: &str, group_exact: bool) -> facts::ReleaseBranchFact {
        facts::ReleaseBranchFact {
            key: key.into(),
            value: value.into(),
            branch: branch.into(),
            authority: authority.into(),
            group_exact,
        }
    }

    #[test]
    fn accepts_owner_release_branch_fact_without_release_cue_words() {
        let record = Record { text: "@俞波[图片]我说的这个".into(), ..Default::default() };
        let branches = vec!["main".into(), "dev".into(), "feat/opencode-v2".into()];
        let release_facts = vec![
            fact("v1 线上主线", "日常修复默认基于 origin/dev 切出并提向 dev", "dev", "owner", false),
            fact("v2 开发主线", "原生沙盒与 v2 改造走 feat/opencode-v2", "feat/opencode-v2", "owner", false),
        ];
        let ctx = Context {
            record: &record,
            configured_base: None,
            repo_default_branch: Some("main"),
            repo_branches: &branches,
            release_facts: &release_facts,
            awaiting_plans: &[],
            recent_sender_texts: &[],
        };
        assert_eq!(
            resolve("dev", &ctx),
            Resolution::Accepted { branch: "dev".into(), source: BranchSource::TrustedTeamFact }
        );
        assert_eq!(
            resolve("feat/opencode-v2", &ctx),
            Resolution::Accepted { branch: "feat/opencode-v2".into(), source: BranchSource::TrustedTeamFact }
        );
        assert_eq!(default_base(&ctx).as_deref(), Some("dev"));
    }

    #[test]
    fn guards_verified_fact_against_prompt_injection_without_cue() {
        let record = Record { text: "把按钮间距调大一点".into(), ..Default::default() };
        let branches = vec!["dev".into(), "release/4.35".into()];
        let release_facts = vec![fact("封版", "封版走 release/4.35", "release/4.35", "verified", true)];
        let ctx = Context {
            record: &record,
            configured_base: Some("dev"),
            repo_default_branch: Some("dev"),
            repo_branches: &branches,
            release_facts: &release_facts,
            awaiting_plans: &[],
            recent_sender_texts: &[],
        };
        // Verified fact without cue falls back safely to configured default `dev` instead of deadlocking.
        assert!(matches!(
            resolve("release/4.35", &ctx),
            Resolution::FallbackToDefault { ref fallback, .. } if fallback == "dev"
        ));
        // With release cue, verified fact is accepted.
        let record2 = Record { text: "这个 bug 急，走当前封版分支修".into(), ..Default::default() };
        let ctx2 = Context { record: &record2, ..ctx };
        assert_eq!(
            resolve("release/4.35", &ctx2),
            Resolution::Accepted { branch: "release/4.35".into(), source: BranchSource::VerifiedTeamFact }
        );
    }

    #[test]
    fn rejects_truncated_branch_and_conflicting_explicit_branch_with_candidates() {
        let record = Record { text: "以 release/qa 分支为基线增加测试".into(), ..Default::default() };
        let branches = vec!["main".into(), "dev".into(), "release/qa".into()];
        let ctx = Context {
            record: &record,
            configured_base: Some("dev"),
            repo_default_branch: Some("main"),
            repo_branches: &branches,
            release_facts: &[],
            awaiting_plans: &[],
            recent_sender_texts: &[],
        };
        match resolve("qa", &ctx) {
            Resolution::NeedsConfirmation { requested, candidates, message, .. } => {
                assert_eq!(requested, "qa");
                assert!(message.contains("无法从本条需求核实"));
                assert_eq!(candidates.first().map(String::as_str), Some("release/qa"));
                assert!(candidates.contains(&"dev".to_string()));
            }
            other => panic!("expected NeedsConfirmation, got {other:?}"),
        }

        // User asked for 4.35, model proposed 4.36 -> must ask confirmation, never silently switch.
        let r2 = Record { text: "请在 4.35 那个分支上修复登录闪退".into(), ..Default::default() };
        let branches2 = vec!["dev".into(), "release/4.35".into(), "release/4.36".into()];
        let ctx2 = Context {
            record: &r2,
            configured_base: Some("dev"),
            repo_default_branch: Some("dev"),
            repo_branches: &branches2,
            release_facts: &[],
            awaiting_plans: &[],
            recent_sender_texts: &[],
        };
        assert_eq!(
            resolve("release/4.35", &ctx2),
            Resolution::Accepted { branch: "release/4.35".into(), source: BranchSource::ColloquialAlias }
        );
        match resolve("release/4.36", &ctx2) {
            Resolution::NeedsConfirmation { candidates, message, .. } => {
                assert!(message.contains("release/4.35"));
                assert_eq!(candidates.first().map(String::as_str), Some("release/4.35"));
            }
            other => panic!("expected NeedsConfirmation, got {other:?}"),
        }
    }

    #[test]
    fn accepts_recent_same_sender_context_and_awaiting_plan() {
        let record = Record { text: "确认，就这么改吧".into(), ..Default::default() };
        let branches = vec!["dev".into(), "release/4.35".into()];
        let recent = vec!["帮我在 4.35 分支修一下弹窗遮挡".to_string()];
        let ctx = Context {
            record: &record,
            configured_base: Some("dev"),
            repo_default_branch: Some("dev"),
            repo_branches: &branches,
            release_facts: &[],
            awaiting_plans: &[],
            recent_sender_texts: &recent,
        };
        assert_eq!(
            resolve("release/4.35", &ctx),
            Resolution::Accepted { branch: "release/4.35".into(), source: BranchSource::RecentContext }
        );

        let plans = vec![draft_context::AwaitingPlan {
            id: "p1".into(),
            ask: "排查崩溃".into(),
            sender: "王总".into(),
            plan: "基于 release/4.35 修复".into(),
            base_branch: "release/4.35".into(),
            target_branch: "dev".into(),
            sent_at: 1000,
        }];
        let ctx_plan = Context {
            awaiting_plans: &plans,
            recent_sender_texts: &[],
            ..ctx
        };
        assert_eq!(
            resolve("release/4.35", &ctx_plan),
            Resolution::Accepted { branch: "release/4.35".into(), source: BranchSource::AwaitingPlan }
        );
    }

    #[test]
    fn falls_back_safely_when_user_has_no_branch_intent_and_model_guesses_unknown_branch() {
        let record = Record { text: "把 hover 间距调大一点".into(), ..Default::default() };
        let branches = vec!["main".into(), "dev".into()];
        let ctx = Context {
            record: &record,
            configured_base: Some("dev"),
            repo_default_branch: Some("main"),
            repo_branches: &branches,
            release_facts: &[],
            awaiting_plans: &[],
            recent_sender_texts: &[],
        };
        match resolve("qa", &ctx) {
            Resolution::FallbackToDefault { requested, fallback, reason } => {
                assert_eq!(requested, "qa");
                assert_eq!(fallback, "dev");
                assert!(reason.contains("dev"));
            }
            other => panic!("expected FallbackToDefault, got {other:?}"),
        }
    }
}
