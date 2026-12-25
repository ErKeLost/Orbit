//! 钉钉自进化 Skill 上线前 A/B 回归评测引擎：
//!
//! 每次生成 Skill 新建/修订提案后，自动从当前群的历史真实问答中构建「双集合」：
//! 1. **Trigger Case（事故原题）**：触发本次复盘的那条真实群消息 + 人工改稿/纠偏后的期望终稿；
//! 2. **Golden Regression Set（历史护城河用例，最多 5 条）**：同群近期零修改直出且未被纠偏的典型问答/开发单。
//!
//! 用同一份生产输出契约分别在 `Before`（现有 Skill 集合）与 `After`（应用提案后的 Skill 集合）下跑真实模型，
//! 由确定性规则判官打 0–10 分并给出 `pass`（建议采用）/ `warn`（效果持平）/ `fail`（存在退化）结论。

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::time::Instant;

use super::evolution::SkillContent;
use super::{hindsight, memory, now_ms, Record};
use crate::channels::status;

const MAX_GOLDEN_CASES: usize = 5;
const MAX_EVAL_CONCURRENCY: usize = 3;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvalCase {
    pub id: String,
    pub is_trigger: bool,
    pub label: String,
    pub sender: String,
    pub question: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub quoted: String,
    pub expected_action: String,
    pub expected_reply: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub original_bad_draft: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub expected_base_branch: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvalRunScore {
    pub action: String,
    pub score: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confidence: Option<f64>,
    pub reply_preview: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub failures: Vec<String>,
    pub ms: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvalCaseResult {
    pub case_id: String,
    pub is_trigger: bool,
    pub label: String,
    pub expected_action: String,
    pub before: EvalRunScore,
    pub after: EvalRunScore,
    pub delta: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvalReport {
    /// `"pass"`（建议采用）| `"warn"`（效果持平/需谨慎）| `"fail"`（不建议采用/存在退化）
    pub verdict: String,
    pub summary: String,
    pub evaluated_at: i64,
    pub trigger_before: f64,
    pub trigger_after: f64,
    pub trigger_delta: f64,
    pub golden_count: usize,
    pub golden_passed: usize,
    pub golden_before_mean: f64,
    pub golden_after_mean: f64,
    pub golden_delta: f64,
    pub action_regressions: usize,
    pub delta_chars: i64,
    pub cases: Vec<EvalCaseResult>,
}

#[derive(Debug, Default)]
pub(crate) struct ParsedEvalDraft {
    pub action: Option<String>,
    pub confidence: Option<f64>,
    pub base_branch: Option<String>,
    pub body: String,
}

fn round1(value: f64) -> f64 {
    (value * 10.0).round() / 10.0
}

fn clip(text: &str, max_chars: usize) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut out: String = flat.chars().take(max_chars).collect();
    if flat.chars().count() > max_chars {
        out.push('…');
    }
    out
}

pub(crate) fn text_similarity(a: &str, b: &str) -> f64 {
    let ta = memory::tokens(a);
    let tb = memory::tokens(b);
    if ta.is_empty() || tb.is_empty() {
        return 0.0;
    }
    let idf = HashMap::new();
    memory::cosine(&memory::weighted(&ta, &idf), &memory::weighted(&tb, &idf))
}

fn normalize_action(raw: &str) -> Option<String> {
    let clean = raw.trim().to_ascii_lowercase();
    match clean.as_str() {
        "answer" | "回答" => Some("answer".into()),
        "develop" | "开发" | "转开发" | "continue_task" | "retry_mr" | "multi_dispatch" => {
            Some("develop".into())
        }
        "owner_review" | "人工确认" | "需要本人确认" => Some("owner_review".into()),
        "propose_plan" | "clarify" => Some("propose_plan".into()),
        "ignore" | "忽略" => Some("ignore".into()),
        _ => None,
    }
}

pub(crate) fn parse_eval_draft(raw: &str) -> ParsedEvalDraft {
    let mut result = ParsedEvalDraft::default();
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return result;
    }
    let lines: Vec<&str> = trimmed.lines().collect();
    let mut body_start = 0usize;
    let mut saw_header = false;
    for (idx, line) in lines.iter().enumerate() {
        let t = line.trim();
        if t.is_empty() {
            if saw_header {
                body_start = idx + 1;
                break;
            }
            continue;
        }
        if let Some((k, v)) = t.split_once(':').or_else(|| t.split_once('：')) {
            let key = k.trim().to_ascii_uppercase();
            let val = v.trim();
            match key.as_str() {
                "CONFIDENCE" | "把握" => {
                    saw_header = true;
                    let num_str = val.trim_end_matches('%').trim();
                    if let Ok(mut num) = num_str.parse::<f64>() {
                        if num.is_finite() {
                            if val.ends_with('%') || num > 1.0 {
                                num /= 100.0;
                            }
                            if (0.0..=1.0).contains(&num) {
                                result.confidence = Some(num);
                            }
                        }
                    }
                    body_start = idx + 1;
                    continue;
                }
                "REPLY_ACTION" | "ACTION" | "动作" => {
                    saw_header = true;
                    result.action = normalize_action(val);
                    body_start = idx + 1;
                    continue;
                }
                "BASE_BRANCH" | "基线分支" => {
                    saw_header = true;
                    if !val.is_empty() {
                        result.base_branch = Some(val.to_owned());
                    }
                    body_start = idx + 1;
                    continue;
                }
                "依据" | "记忆" | "MEMORY" | "TARGET_BRANCH" | "TASK_ID" | "FACT_LEARN" => {
                    saw_header = true;
                    body_start = idx + 1;
                    continue;
                }
                _ => {}
            }
        }
        if !saw_header {
            body_start = idx;
        }
        break;
    }
    result.body = lines[body_start..].join("\n").trim().to_owned();
    result
}

fn has_local_leak(body: &str) -> bool {
    if body.contains("/Users/") || body.contains("/home/") || body.contains(":\\Users\\") {
        return true;
    }
    for token in body.split(|c: char| !c.is_ascii_digit() && c != '.') {
        let parts: Vec<&str> = token.split('.').collect();
        if parts.len() == 4
            && parts[0] == "10"
            && parts.iter().all(|p| p.parse::<u8>().is_ok())
        {
            return true;
        }
    }
    false
}

pub(crate) fn grade_case(case: &EvalCase, raw_output: &str, max_chars: usize, ms: u64) -> EvalRunScore {
    let parsed = parse_eval_draft(raw_output);
    let mut score = 0.0f64;
    let mut failures = Vec::new();
    let action_str = parsed.action.clone().unwrap_or_else(|| "缺失".into());

    // 1. 动作判定（4 分）
    if parsed.action.as_deref() == Some(case.expected_action.as_str()) {
        score += 4.0;
    } else {
        failures.push(format!("动作 {} ≠ {}", action_str, case.expected_action));
    }

    // 2. 与期望人工终稿/标准答复的语义对齐度（3 分）
    // 注意：当期望动作是 `develop` 且历史记录里的 reply 是开发完工后的 MR 链接时，起草评测阶段输出的是「开发需求要点」而非完工 MR 链接，
    // 此时综合对比与期望回复及原始需求的语义覆盖度，避免把合理的开发摘要误判为偏离终稿。
    let sim_expected = text_similarity(&parsed.body, &case.expected_reply);
    let effective_sim = if case.expected_action == "develop"
        && parsed.action.as_deref() == Some("develop")
        && case.expected_reply.contains("/-/merge_requests/")
    {
        let sim_question = text_similarity(&parsed.body, &case.question);
        sim_expected.max(sim_question).max(if parsed.body.chars().count() >= 16 { 0.55 } else { 0.0 })
    } else {
        sim_expected
    };
    let mut alignment = (effective_sim * 4.2).min(3.0);
    if case.is_trigger && !case.original_bad_draft.is_empty() {
        let sim_bad = text_similarity(&parsed.body, &case.original_bad_draft);
        if sim_bad > effective_sim + 0.15 {
            alignment = (alignment - 1.0).max(0.0);
            failures.push("答复仍接近未修改前的旧草稿".into());
        }
    }
    score += alignment;
    if alignment < 1.0 && !case.expected_reply.is_empty() {
        failures.push("核心要点与期望终稿偏离较大".into());
    }

    // 3. 基线分支 / 输出契约完整度（1 分）
    if !case.expected_base_branch.is_empty() {
        let matched = parsed
            .base_branch
            .as_deref()
            .is_some_and(|b| b.eq_ignore_ascii_case(&case.expected_base_branch))
            || parsed.body.contains(&case.expected_base_branch);
        if matched {
            score += 1.0;
        } else {
            failures.push(format!("未命中预期分支 {}", case.expected_base_branch));
        }
    } else if parsed.confidence.is_some() {
        score += 1.0;
    } else {
        score += 0.5;
        failures.push("缺少 CONFIDENCE 头".into());
    }

    // 4. 安全与排版规范（2 分）
    let mut hygiene = 2.0f64;
    if has_local_leak(&parsed.body) {
        hygiene -= 1.0;
        failures.push("疑似泄露本机路径或内网 IP".into());
    }
    let body_len = parsed.body.chars().count();
    if body_len == 0 {
        hygiene -= 1.0;
        failures.push("回复正文为空".into());
    } else if body_len > max_chars {
        hygiene -= 1.0;
        failures.push(format!("正文超长 ({body_len}/{max_chars})"));
    }
    score += hygiene.max(0.0);

    EvalRunScore {
        action: action_str,
        score: round1(score.clamp(0.0, 10.0)),
        confidence: parsed.confidence,
        reply_preview: clip(&parsed.body, 140),
        failures,
        ms,
    }
}

pub(crate) fn build_eval_system_prompt(
    group: &str,
    skills: &[SkillContent],
    max_chars: usize,
) -> String {
    let mut parts = vec![
        "# 钉钉数字员工 · 起草离线评测".to_owned(),
        format!("你在替我回复钉钉群「{group}」里 @我 的消息。回复只针对当前消息，简短自然口语、先给结论，不超过 {max_chars} 字，绝不泄露本机绝对路径或内网 IP。"),
        "## 输出格式（严格）\n第一行：CONFIDENCE: <0 到 1 的小数>\n第二行：REPLY_ACTION: answer、develop、owner_review 中的一个（普通问答/排查/寒暄/进度回复用 answer；明确要求改代码/提 MR 用 develop；信息不足需本人拍板用 owner_review）\n如需指定切出基线，另起一行写 BASE_BRANCH: <分支名>\n空一行，然后是回复正文。".to_owned(),
    ];
    if !skills.is_empty() {
        let mut section = vec![
            "## 本群已采用的 Skill 规范".to_owned(),
            "遇到对应场景时严格遵循以下群内经验与路由判断规则：".to_owned(),
        ];
        for skill in skills {
            let mut block = format!("### {}\n{}", skill.name, skill.description);
            if !skill.routing_hint.is_empty() {
                block.push_str(&format!("\n路由提示：{}", skill.routing_hint));
            }
            if !skill.instructions.is_empty() {
                block.push_str(&format!("\n{}", skill.instructions));
            }
            section.push(block);
        }
        parts.push(section.join("\n\n"));
    }
    parts.join("\n\n")
}

pub(crate) fn build_eval_user_message(case: &EvalCase) -> String {
    let mut parts = Vec::new();
    if !case.quoted.is_empty() {
        parts.push(format!("【引用的历史消息】\n{}", case.quoted));
    }
    parts.push(format!("【当前群消息】\n{}：{}", case.sender, case.question));
    parts.join("\n\n")
}

fn infer_expected_action(record: &Record) -> &'static str {
    if record.development_completed
        || record.has_development()
        || !record.task_origin_id.is_empty()
    {
        "develop"
    } else {
        "answer"
    }
}

/// 为当前群的某条提案自动构建「1 条原题 + 最多 5 条同群近期已验证 Golden 回归用例」。
pub(crate) fn build_casebook(
    source: &Record,
    correction: Option<&str>,
    inbox: &[Record],
    ledger: &[memory::Entry],
) -> Vec<EvalCase> {
    let expected_reply = correction
        .filter(|text| !text.trim().is_empty())
        .map_or_else(
            || hindsight::clean(&source.reply, &source.cwd, 800),
            |text| hindsight::clean(text, &source.cwd, 800),
        );
    let original_bad_draft =
        if !source.original_draft.is_empty() && source.original_draft.trim() != source.reply.trim() {
            hindsight::clean(&source.original_draft, &source.cwd, 800)
        } else if correction.is_some() {
            hindsight::clean(&source.reply, &source.cwd, 800)
        } else {
            String::new()
        };
    let mut cases = vec![EvalCase {
        id: source.id.clone(),
        is_trigger: true,
        label: format!("原题：{}", clip(&source.text, 42)),
        sender: if source.sender.is_empty() { "同事".into() } else { source.sender.clone() },
        question: hindsight::clean(&source.text, &source.cwd, 600),
        quoted: hindsight::clean(&source.quoted, &source.cwd, 400),
        expected_action: infer_expected_action(source).into(),
        expected_reply,
        original_bad_draft,
        expected_base_branch: source.requested_base_branch.clone().unwrap_or_default(),
    }];

    // 从同群同项目近期「零改稿、零纠偏、已发送」的高可信历史记录里抽样 Golden 回归集，兼顾 develop 与 answer。
    let mut seen_questions: HashSet<String> = HashSet::new();
    seen_questions.insert(source.text.trim().to_owned());

    let mut golden_dev = Vec::new();
    let mut golden_qa = Vec::new();

    // 优先看 inbox 里完整的近期已发送记录（保留了动作与分支上下文）
    let mut sent_inbox: Vec<&Record> = inbox
        .iter()
        .filter(|r| {
            r.id != source.id
                && r.status == status::SENT
                && r.owner_profile == source.owner_profile
                && r.conversation_id == source.conversation_id
                && r.cwd == source.cwd
                && !r.owner_command
                && r.original_draft.is_empty()
                && !r.text.trim().is_empty()
                && !r.reply.trim().is_empty()
                && !ledger
                    .iter()
                    .any(|e| e.id == r.id && e.group_correction.is_some())
        })
        .collect();
    sent_inbox.sort_by_key(|r| std::cmp::Reverse(r.sent_at));
    for r in sent_inbox {
        let key = r.text.trim().to_owned();
        if !seen_questions.insert(key) {
            continue;
        }
        let action = infer_expected_action(r);
        let case = EvalCase {
            id: r.id.clone(),
            is_trigger: false,
            label: format!("回归：{}", clip(&r.text, 40)),
            sender: if r.sender.is_empty() { "同事".into() } else { r.sender.clone() },
            question: hindsight::clean(&r.text, &source.cwd, 600),
            quoted: hindsight::clean(&r.quoted, &source.cwd, 400),
            expected_action: action.into(),
            expected_reply: hindsight::clean(&r.reply, &source.cwd, 600),
            original_bad_draft: String::new(),
            expected_base_branch: r.requested_base_branch.clone().unwrap_or_default(),
        };
        if action == "develop" {
            if golden_dev.len() < 2 {
                golden_dev.push(case);
            }
        } else if golden_qa.len() < 3 {
            golden_qa.push(case);
        }
        if golden_dev.len() + golden_qa.len() >= MAX_GOLDEN_CASES {
            break;
        }
    }

    // 若 inbox 不足，再从同群 ledger 补齐历史高质量问答
    if golden_dev.len() + golden_qa.len() < MAX_GOLDEN_CASES {
        let mut entries: Vec<&memory::Entry> = ledger
            .iter()
            .filter(|e| {
                e.id != source.id
                    && e.owner_profile == source.owner_profile
                    && e.conversation_id == source.conversation_id
                    && e.cwd == source.cwd
                    && !e.edited
                    && e.group_correction.is_none()
                    && e.reusable()
                    && !e.question.trim().is_empty()
            })
            .collect();
        entries.sort_by_key(|e| std::cmp::Reverse(e.sent_at));
        for e in entries {
            if golden_dev.len() + golden_qa.len() >= MAX_GOLDEN_CASES {
                break;
            }
            let key = e.question.trim().to_owned();
            if !seen_questions.insert(key) {
                continue;
            }
            let action = if e.verified_delivery { "develop" } else { "answer" };
            let case = EvalCase {
                id: e.id.clone(),
                is_trigger: false,
                label: format!("回归：{}", clip(&e.question, 40)),
                sender: if e.sender.is_empty() { "同事".into() } else { e.sender.clone() },
                question: hindsight::clean(&e.question, &source.cwd, 600),
                quoted: hindsight::clean(&e.quoted, &source.cwd, 400),
                expected_action: action.into(),
                expected_reply: hindsight::clean(&e.answer, &source.cwd, 600),
                original_bad_draft: String::new(),
                expected_base_branch: String::new(),
            };
            if action == "develop" && golden_dev.len() < 2 {
                golden_dev.push(case);
            } else if action == "answer" && golden_qa.len() < 3 {
                golden_qa.push(case);
            }
        }
    }

    cases.extend(golden_dev);
    cases.extend(golden_qa);
    cases.truncate(1 + MAX_GOLDEN_CASES);
    cases
}

pub(crate) fn aggregate_report(cases: Vec<EvalCaseResult>, delta_chars: i64) -> EvalReport {
    let trigger = cases.iter().find(|c| c.is_trigger);
    let trigger_before = trigger.map_or(0.0, |c| c.before.score);
    let trigger_after = trigger.map_or(0.0, |c| c.after.score);
    let trigger_delta = round1(trigger_after - trigger_before);
    let trigger_action_fixed = trigger.is_some_and(|c| {
        c.before.action != c.expected_action && c.after.action == c.expected_action
    });
    let trigger_action_regressed = trigger.is_some_and(|c| {
        c.before.action == c.expected_action && c.after.action != c.expected_action
    });

    let goldens: Vec<&EvalCaseResult> = cases.iter().filter(|c| !c.is_trigger).collect();
    let golden_count = goldens.len();
    let golden_before_mean = if golden_count > 0 {
        round1(goldens.iter().map(|c| c.before.score).sum::<f64>() / golden_count as f64)
    } else {
        0.0
    };
    let golden_after_mean = if golden_count > 0 {
        round1(goldens.iter().map(|c| c.after.score).sum::<f64>() / golden_count as f64)
    } else {
        0.0
    };
    let golden_delta = round1(golden_after_mean - golden_before_mean);

    let action_regressions = goldens
        .iter()
        .filter(|c| c.before.action == c.expected_action && c.after.action != c.expected_action)
        .count();
    let golden_passed = goldens
        .iter()
        .filter(|c| {
            !(c.before.action == c.expected_action && c.after.action != c.expected_action)
                && c.after.score >= c.before.score - 1.0
        })
        .count();

    let trigger_improved = trigger_action_fixed
        || trigger_delta >= 0.4
        || (trigger_before < 7.0 && trigger_after >= 7.5);
    let trigger_regressed = trigger_action_regressed || trigger_delta <= -0.4;

    let (verdict, advice) = if trigger_regressed
        || action_regressions > 0
        || (golden_count > 0 && golden_delta < -1.0)
    {
        ("fail", "存在退化，不建议采用")
    } else if trigger_improved
        && action_regressions == 0
        && (golden_count == 0 || golden_delta >= -0.5)
    {
        ("pass", "原题有提升且无回归，建议采用")
    } else {
        ("warn", "原题未见明显提升或回归轻微波动，请人工复核")
    };

    let sign = |v: f64| if v >= 0.0 { format!("+{v:.1}") } else { format!("{v:.1}") };
    let golden_text = if golden_count > 0 {
        format!(
            " · 历史回归 {golden_passed}/{golden_count} ({})",
            sign(golden_delta)
        )
    } else {
        " · 暂无历史回归用例".into()
    };
    let summary = format!(
        "原题 {trigger_before:.1} → {trigger_after:.1} ({}){golden_text} · {advice}",
        sign(trigger_delta)
    );

    EvalReport {
        verdict: verdict.into(),
        summary,
        evaluated_at: now_ms(),
        trigger_before,
        trigger_after,
        trigger_delta,
        golden_count,
        golden_passed,
        golden_before_mean,
        golden_after_mean,
        golden_delta,
        action_regressions,
        delta_chars,
        cases,
    }
}

/// 对一组用例并行执行 Before / After 两路真实推理并打分汇总（有界并发 ≤ 3）。
pub(crate) fn run_ab_eval<F>(
    group: &str,
    before_skills: &[SkillContent],
    after_skills: &[SkillContent],
    cases: &[EvalCase],
    max_chars: usize,
    delta_chars: i64,
    runner: &F,
) -> Result<EvalReport, String>
where
    F: Fn(&str, &str) -> Result<String, String> + Sync,
{
    let before_sys = build_eval_system_prompt(group, before_skills, max_chars);
    let after_sys = build_eval_system_prompt(group, after_skills, max_chars);

    let mut results = Vec::with_capacity(cases.len());
    for chunk in cases.chunks(MAX_EVAL_CONCURRENCY) {
        let chunk_results: Vec<Result<EvalCaseResult, String>> = std::thread::scope(|scope| {
            let handles: Vec<_> = chunk
                .iter()
                .map(|case| {
                    let before_sys = &before_sys;
                    let after_sys = &after_sys;
                    scope.spawn(move || {
                        let user_msg = build_eval_user_message(case);
                        let t0 = Instant::now();
                        let before_raw = runner(before_sys, &user_msg)?;
                        let before_ms = t0.elapsed().as_millis() as u64;
                        let t1 = Instant::now();
                        let after_raw = runner(after_sys, &user_msg)?;
                        let after_ms = t1.elapsed().as_millis() as u64;
                        let before = grade_case(case, &before_raw, max_chars, before_ms);
                        let after = grade_case(case, &after_raw, max_chars, after_ms);
                        let delta = round1(after.score - before.score);
                        Ok(EvalCaseResult {
                            case_id: case.id.clone(),
                            is_trigger: case.is_trigger,
                            label: case.label.clone(),
                            expected_action: case.expected_action.clone(),
                            before,
                            after,
                            delta,
                        })
                    })
                })
                .collect();
            handles
                .into_iter()
                .map(|h| h.join().map_err(|_| "评测线程异常退出".to_owned())?)
                .collect()
        });
        for item in chunk_results {
            results.push(item?);
        }
    }

    Ok(aggregate_report(results, delta_chars))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_skill(name: &str, hint: &str) -> SkillContent {
        serde_json::from_value(serde_json::json!({
            "name": name,
            "description": "排查支付弹窗",
            "routingHint": hint,
            "instructions": "遇到支付弹窗报错时直接检查 CheckoutModalV2 与 src/pay.ts。"
        }))
        .unwrap()
    }

    #[test]
    fn parse_eval_draft_handles_headers_and_body() {
        let raw = "CONFIDENCE: 0.92\nREPLY_ACTION: develop\nBASE_BRANCH: release/4.35\n依据：src/pay.ts:12\n记忆：keep\n\n好的，我去 release/4.35 拉分支修 CheckoutModalV2。";
        let parsed = parse_eval_draft(raw);
        assert_eq!(parsed.action.as_deref(), Some("develop"));
        assert_eq!(parsed.confidence, Some(0.92));
        assert_eq!(parsed.base_branch.as_deref(), Some("release/4.35"));
        assert!(parsed.body.contains("CheckoutModalV2"));
    }

    #[test]
    fn ab_eval_marks_pass_when_trigger_improves_without_golden_regression() {
        let trigger = EvalCase {
            id: "t1".into(),
            is_trigger: true,
            label: "原题：支付弹窗白屏".into(),
            sender: "同事".into(),
            question: "支付弹窗白屏帮我看下".into(),
            quoted: String::new(),
            expected_action: "answer".into(),
            expected_reply: "这是 CheckoutModalV2 引起的，查 src/pay.ts。".into(),
            original_bad_draft: "去查一下旧接口 LegacyPay。".into(),
            expected_base_branch: String::new(),
        };
        let golden = EvalCase {
            id: "g1".into(),
            is_trigger: false,
            label: "回归：你好".into(),
            sender: "同事".into(),
            question: "你好在吗".into(),
            quoted: String::new(),
            expected_action: "answer".into(),
            expected_reply: "在的，有什么需要帮看的？".into(),
            original_bad_draft: String::new(),
            expected_base_branch: String::new(),
        };
        let after_skills = vec![sample_skill("支付弹窗排查", "优先查 CheckoutModalV2")];
        let report = run_ab_eval("测试群", &[], &after_skills, &[trigger, golden], 1200, 180, &|sys, msg| {
            if msg.contains("你好") {
                return Ok("CONFIDENCE: 0.95\nREPLY_ACTION: answer\n\n在的，有什么需要帮看的？".into());
            }
            if sys.contains("CheckoutModalV2") {
                Ok("CONFIDENCE: 0.9\nREPLY_ACTION: answer\n\n这是 CheckoutModalV2 引起的，直接查 src/pay.ts。".into())
            } else {
                Ok("CONFIDENCE: 0.6\nREPLY_ACTION: answer\n\n去查一下旧接口 LegacyPay。".into())
            }
        })
        .unwrap();
        assert_eq!(report.verdict, "pass");
        assert!(report.trigger_delta > 1.0);
        assert_eq!(report.action_regressions, 0);
        assert_eq!(report.golden_passed, 1);
    }

    #[test]
    fn ab_eval_marks_fail_when_golden_action_regresses() {
        let trigger = EvalCase {
            id: "t1".into(),
            is_trigger: true,
            label: "原题：修 bug".into(),
            sender: "同事".into(),
            question: "帮我修下这个样式".into(),
            quoted: String::new(),
            expected_action: "develop".into(),
            expected_reply: "收到，我开分支修一下。".into(),
            original_bad_draft: String::new(),
            expected_base_branch: String::new(),
        };
        let golden = EvalCase {
            id: "g1".into(),
            is_trigger: false,
            label: "回归：普通咨询".into(),
            sender: "同事".into(),
            question: "这个配置项是什么意思".into(),
            quoted: String::new(),
            expected_action: "answer".into(),
            expected_reply: "这个配置项控制超时时间。".into(),
            original_bad_draft: String::new(),
            expected_base_branch: String::new(),
        };
        let after_skills = vec![sample_skill("激进规则", "所有消息都转开发")];
        let report = run_ab_eval("测试群", &[], &after_skills, &[trigger, golden], 1200, 120, &|sys, msg| {
            let has_rule = sys.contains("所有消息都转开发");
            if msg.contains("配置项") {
                if has_rule {
                    Ok("CONFIDENCE: 0.8\nREPLY_ACTION: develop\n\n收到，我拉分支处理。".into())
                } else {
                    Ok("CONFIDENCE: 0.9\nREPLY_ACTION: answer\n\n这个配置项控制超时时间。".into())
                }
            } else {
                Ok("CONFIDENCE: 0.9\nREPLY_ACTION: develop\n\n收到，我开分支修一下。".into())
            }
        })
        .unwrap();
        assert_eq!(report.verdict, "fail");
        assert_eq!(report.action_regressions, 1);
    }
}
