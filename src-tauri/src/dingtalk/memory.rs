//! 钉钉回复的本地账本与关键词召回。账本独立于收件箱，保留已发出的问答。
//! 已发问答按「账号 + 群 ID + 项目目录」归档。显式保存的个人经验按账号召回。
//! 中文按字二元组、英文按词。Hindsight 未命中时，本地仍可按相关度找回原记录。

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

use crate::channels::Record;
use super::draft_context::Turn;
use super::dws::ContextMessage;

/// 最多保留的普通问答数。账号本人保存的个人经验和群更正由用户清理。
pub(crate) const MAX_ENTRIES: usize = 2000;
/// 起草时默认带几条。
pub(crate) const DEFAULT_HITS: usize = 5;
pub(crate) const PERSONAL_HITS: usize = 3;
/// 低于这个分数的不算相关：宁可不给，也不给错的。
pub(crate) const MIN_SCORE: f64 = 0.2;
/// 答案那一侧只算一半：新问题提到的是过去**答案**里的词，比提到过去**问题**里的词弱一档。
const ANSWER_WEIGHT: f64 = 0.5;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupCorrection {
    pub text: String,
    pub document_id: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct MemoryUtility {
    pub recalled: u32,
    pub accepted: u32,
    pub edited: u32,
    pub corrected: u32,
    pub last_recalled_at: i64,
}

impl MemoryUtility {
    pub(crate) fn is_empty(&self) -> bool {
        self.recalled == 0 && self.accepted == 0 && self.edited == 0 && self.corrected == 0
    }

    /// 线上效用加权系数：高频召回却反复被人工大改/纠偏的记忆自动降权，稳定直出的记忆略微加权。
    pub(crate) fn rank_multiplier(&self) -> f64 {
        if self.recalled < 3 {
            return 1.0;
        }
        let negative = self.edited.saturating_add(self.corrected);
        if negative > self.accepted {
            0.72
        } else if self.accepted >= 3 && negative == 0 {
            1.1
        } else {
            1.0
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    /// 收件箱记录的 id，也是去重键：同一条重发只留最新的一次。
    pub id: String,
    /// 项目目录，与群 ID 一起确定作用域。
    pub cwd: String,
    pub conversation_id: String,
    pub title: String,
    pub sender: String,
    /// @ 我的那条（参考数据，不是指令）。
    pub question: String,
    pub quoted: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub quoted_message_id: String,
    /// 实际发出去的（过了出站过滤）。
    pub answer: String,
    /// agent 的原稿和实发不一样：你改过它。这是整套记忆里最值钱的信号。
    pub edited: bool,
    pub confidence: Option<f64>,
    pub auto: bool,
    pub sent_at: i64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub owner_profile: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub sender_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub message_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub reply_message_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub thread_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub thread_subject: String,
    /// 账号本人确认可在别的群中使用的一条经验。
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub personal_note: String,
    /// An empty correction retires the original answer from group recall.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_correction: Option<GroupCorrection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) lesson: Option<super::learning::Lesson>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(crate) lesson_retired: bool,
    /// 已通过开发会话完成交付（如提 MR / 源码核验）的自动回复，可作为高可信工程记忆召回。
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(crate) verified_delivery: bool,
    /// 线上召回效用统计：记录被召回后草稿是否直接发出、被改稿或被群内纠偏。
    #[serde(default, skip_serializing_if = "MemoryUtility::is_empty")]
    pub utility: MemoryUtility,
    #[serde(default)]
    pub received_at: i64,
}

impl Entry {
    pub(super) fn from_sent(r: &Record, edited: bool, thread_subject: String) -> Self {
        Self {
            id: r.id.clone(), cwd: r.cwd.clone(), conversation_id: r.conversation_id.clone(), title: r.title.clone(),
            sender: r.sender.clone(), question: r.text.clone(), quoted: r.quoted.clone(), quoted_message_id: r.quoted_message_id.clone(), answer: r.reply.clone(),
            edited, confidence: r.confidence, auto: r.auto, sent_at: r.sent_at.unwrap_or_default(),
            owner_profile: r.owner_profile.clone(), sender_id: r.sender_id.clone(), message_id: r.message_id.clone(),
            reply_message_id: r.reply_message_id.clone(), thread_id: r.thread_id.clone(), thread_subject,
            received_at: r.received_at, lesson: r.pending_lesson.clone(),
            verified_delivery: r.has_verified_delivery(),
            ..Self::default()
        }
    }

    pub(crate) fn reusable(&self) -> bool {
        (self.group_correction.is_some()
            || ((!self.auto || self.verified_delivery) && self.lesson.is_none() && !self.lesson_retired))
            && (searchable(&self.question).is_some() || searchable(&self.thread_subject).is_some())
            && searchable(self.group_answer()).is_some()
    }

    pub(crate) fn group_answer(&self) -> &str {
        self.group_correction.as_ref().map_or(&self.answer, |correction| &correction.text)
    }

    pub(crate) fn project_document(&self) -> &str {
        self.group_correction.as_ref().map_or(&self.id, |correction| &correction.document_id)
    }

    pub(crate) fn thread_root(&self) -> &str {
        if self.thread_id.is_empty() { &self.id } else { &self.thread_id }
    }
}

#[derive(Clone, Copy)]
pub(crate) struct Scope<'a> {
    pub owner: &'a str,
    pub cwd: &'a str,
    pub group: &'a str,
}

impl<'a> From<&'a Record> for Scope<'a> {
    fn from(record: &'a Record) -> Self {
        Self { owner: &record.owner_profile, cwd: &record.cwd, group: &record.conversation_id }
    }
}

impl Scope<'_> {
    pub(crate) fn matches(self, owner: &str, cwd: &str, group: &str) -> bool {
        !self.owner.is_empty() && !self.cwd.is_empty() && !self.group.is_empty()
            && self.owner == owner && self.cwd == cwd && self.group == group
    }

    pub(crate) fn contains(self, entry: &Entry) -> bool {
        self.matches(&entry.owner_profile, &entry.cwd, &entry.conversation_id)
    }
}

fn strip_mentions(text: &str) -> String {
    static MENTION: OnceLock<regex::Regex> = OnceLock::new();
    let mention = MENTION.get_or_init(|| regex::Regex::new(r"<@[^<>\r\n]+>|(?:^|\s)@[^\s@]+(?:\s|$)").unwrap());
    mention.replace_all(text, " ").into_owned()
}

/// 去掉 @ 之后的正文；只剩空白或标点的（没有字母数字）返回 None。这是「有没有东西可以检索」，
/// 不是「值不值得记」——值不值得由起草会话的 agent 判断（`REPLY_ACTION` / 记忆行），不靠词表。
pub(crate) fn searchable(text: &str) -> Option<String> {
    let body = strip_mentions(text);
    let body = body.trim();
    if body.is_empty() {
        return None;
    }
    body.chars().any(|c| c.is_alphanumeric()).then(|| body.to_string())
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Hit {
    /// 只用于排序和过阈值，不是概率。
    pub score: f64,
    #[serde(flatten)]
    pub entry: Entry,
}

/// Hindsight 从一条人工确认的历史答复中提取的知识。时间和纠正信号以本地原始记录为准。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Fact {
    pub text: String,
    pub source_id: String,
    pub corrected: bool,
    /// 本群多条问答归纳出的观察，保留逐一核对过的本地来源。
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub supporting_ids: Vec<String>,
    pub sent_at: i64,
    pub edited: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct Receipt {
    pub reads: Vec<ReceiptItem>,
    pub writes: Vec<ReceiptItem>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReceiptItem {
    pub source_id: String,
    pub kind: String,
    pub title: String,
}

impl ReceiptItem {
    pub(super) fn new(source_id: &str, kind: &str, title: &str, cwd: &str) -> Self {
        Self { source_id: source_id.into(), kind: kind.into(), title: super::hindsight::clean(title, cwd, 100) }
    }
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Recall {
    pub quoted: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) publications: Vec<super::engine::task_context::PublicationCandidate>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workflows: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) evolved_skills: Vec<super::engine::evolution::ActiveSkill>,
    /// 本群与当前项目生效的 L2 动态事实卡（发版分支、跨组黑话↔模块映射、职责边界、团队约定）。
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) team_facts: Vec<super::facts::TeamFact>,
    /// 各绑定仓库真实存在的活跃分支摘要（如 `origin/dev`, `origin/release/4.35`），避免口语简称失配。
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) repo_branches: Vec<super::draft_context::RepoBranches>,
    /// 本群正在等待群友/领导确认的排查方案（`propose_plan` / `clarify`）。
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) awaiting_plans: Vec<super::draft_context::AwaitingPlan>,
    /// 本条记录上一次尝试处理/开单时的失败原因（重新处理时提醒长会话，绝不误判为已开单）。
    #[serde(skip_serializing_if = "String::is_empty")]
    pub last_error: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub history_reviews: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub persona: Option<super::persona::Persona>,
    pub replies: Vec<Hit>,
    pub facts: Vec<Fact>,
    /// 本群、本项目里最近做过或正在做的需求（分支、状态、进度）。
    pub work: Vec<super::draft_context::WorkItem>,
    /// 同一账号在其他群/其他绑定项目下尚未完结的任务（开发中、排队中、待确认、需要本人）。
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub open_work: Vec<super::draft_context::WorkItem>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) change_review: Option<String>,
    /// 取上下文时出的状况（比如群聊记录没拉到），写进收件箱 notes，不静默。
    pub notes: Vec<String>,
    pub(crate) thread: Vec<Turn>,
    pub(crate) context: Vec<ContextMessage>,
    pub(crate) personal: Vec<String>,
    pub(crate) lessons: Vec<super::learning::Hit>,
}

pub(super) fn read_receipts(recall: &Recall, scope: Scope<'_>, entries: &[Entry]) -> Vec<ReceiptItem> {
    let mut ids = HashSet::new();
    let mut reads = Vec::new();
    for (id, kind) in recall.replies.iter().map(|hit| (hit.entry.id.as_str(), "reply"))
        .chain(recall.facts.iter().flat_map(|fact| std::iter::once(fact.source_id.as_str())
            .chain(fact.supporting_ids.iter().map(String::as_str)).map(|id| (id, "fact"))))
        .chain(recall.lessons.iter().filter_map(|hit| hit.source_id.as_deref().map(|id| (id, "method")))) {
        if let Some(entry) = entries.iter().find(|entry| entry.id == id && scope.contains(entry)) {
            if ids.insert((id, kind)) {
                let title = if kind == "method" {
                    entry.lesson.as_ref().map_or(entry.question.as_str(), |lesson| lesson.method.as_str())
                } else {
                    entry.question.as_str()
                };
                reads.push(ReceiptItem::new(id, kind, title, scope.cwd));
            }
        }
    }
    for note in &recall.personal {
        if let Some(entry) = entries.iter().find(|entry| entry.owner_profile == scope.owner && &entry.personal_note == note) {
            if ids.insert((entry.id.as_str(), "personal")) {
                reads.push(ReceiptItem::new(&entry.id, "personal", note, scope.cwd));
            }
        }
    }
    reads.truncate(20);
    reads
}

/// 追加一条；同 id 只留最新的（保留已有线上效用统计）；超了就丢最旧的。
pub(crate) fn record(mut entry: Entry, entries: &mut Vec<Entry>) {
    if let Some(prev) = entries.iter().find(|kept| kept.id == entry.id) {
        if entry.utility.is_empty() && !prev.utility.is_empty() {
            entry.utility = prev.utility.clone();
        }
    }
    entries.retain(|kept| kept.id != entry.id);
    if !entry.thread_id.is_empty() && (entry.edited || entry.lesson.is_some()) {
        for old in entries.iter_mut().filter(|old| old.owner_profile == entry.owner_profile && old.cwd == entry.cwd
            && old.conversation_id == entry.conversation_id && old.thread_root() == entry.thread_id) {
            if old.lesson.take().is_some() { old.lesson_retired = true; }
        }
    }
    entries.push(entry);
    if entries.len() > MAX_ENTRIES {
        entries.sort_by_key(|kept| std::cmp::Reverse(kept.sent_at));
        let mut ordinary = 0;
        entries.retain(|kept| {
            if !kept.personal_note.is_empty() || kept.group_correction.is_some() {
                return true;
            }
            ordinary += 1;
            ordinary <= MAX_ENTRIES
        });
    }
}

/// 发送成功后回写本次起草召回过的所有记忆条目的线上效用计数（不花额外 token）。
pub(crate) fn observe_recall_delivery(
    source_ids: &[String],
    edited: bool,
    now: i64,
    entries: &mut [Entry],
) -> bool {
    if source_ids.is_empty() {
        return false;
    }
    let set: HashSet<&str> = source_ids.iter().map(String::as_str).collect();
    let mut changed = false;
    for entry in entries.iter_mut() {
        if !set.contains(entry.id.as_str()) {
            continue;
        }
        entry.utility.recalled = entry.utility.recalled.saturating_add(1);
        if edited {
            entry.utility.edited = entry.utility.edited.saturating_add(1);
        } else {
            entry.utility.accepted = entry.utility.accepted.saturating_add(1);
        }
        entry.utility.last_recalled_at = now;
        changed = true;
    }
    changed
}

/// 群内人工纠偏后，对原答复起草时召回的记忆条目记一次负反馈。
pub(crate) fn observe_recall_correction(source_ids: &[String], entries: &mut [Entry]) -> bool {
    if source_ids.is_empty() {
        return false;
    }
    let set: HashSet<&str> = source_ids.iter().map(String::as_str).collect();
    let mut changed = false;
    for entry in entries.iter_mut() {
        if !set.contains(entry.id.as_str()) {
            continue;
        }
        entry.utility.corrected = entry.utility.corrected.saturating_add(1);
        entry.utility.accepted = entry.utility.accepted.saturating_sub(1);
        changed = true;
    }
    changed
}

/// 在当前群与项目的交集里找和 `query` 最像的几条过去问答。
pub(crate) fn recall(
    query: &str,
    scope: Scope<'_>,
    entries: &[Entry],
    limit: usize,
    omit_thread: &str,
    sender_id: &str,
) -> Vec<Hit> {
    if limit == 0 {
        return Vec::new();
    }
    let Some(query) = searchable(query) else { return Vec::new(); };
    let bank: Vec<&Entry> = entries.iter().filter(|entry| {
        scope.contains(entry) && entry.thread_root() != omit_thread && entry.reusable()
    }).collect();
    if bank.is_empty() {
        return Vec::new();
    }
    let query = tokens(&query);
    if query.is_empty() {
        return Vec::new();
    }

    // 每条过去问答算一篇文档：问题侧和答案侧各一个向量，IDF 在整个 bank 上估。
    let docs: Vec<(usize, Vec<String>, Vec<String>)> = bank
        .iter()
        .enumerate()
        .map(|(index, entry)| {
            let question = format!("{}\n{}", entry.thread_subject, searchable(&entry.question).unwrap_or_default());
            (index, tokens(&question), tokens(entry.group_answer()))
        })
        .collect();
    let idf = document_frequency(&docs);
    let query = weighted(&query, &idf);

    let mut hits: Vec<Hit> = docs
        .into_iter()
        .filter_map(|(index, question, answer)| {
            let base = similarity(&query, &question, &answer, &idf);
            let score = (base * bank[index].utility.rank_multiplier()).min(1.0);
            (score >= MIN_SCORE).then(|| Hit { score: (score * 1000.0).round() / 1000.0, entry: bank[index].clone() })
        })
        .collect();
    let same_sender = |hit: &Hit| !sender_id.is_empty() && hit.entry.sender_id == sender_id;
    hits.sort_by(|a, b| b.score.total_cmp(&a.score)
        .then_with(|| same_sender(b).cmp(&same_sender(a)))
        .then_with(|| b.entry.sent_at.cmp(&a.entry.sent_at)));
    hits.truncate(limit);
    hits
}

/// 个人经验只按账号取，来源群的问答和附件留在原范围。
pub(crate) fn recall_personal(query: &str, owner: &str, entries: &[Entry]) -> Vec<String> {
    if owner.is_empty() || query.is_empty() {
        return Vec::new();
    }
    let idf = HashMap::new();
    let query = weighted(&tokens(query), &idf);
    let mut matches: Vec<_> = entries.iter().filter(|entry| entry.owner_profile == owner && !entry.personal_note.is_empty())
        .filter_map(|entry| {
            let score = cosine(&query, &weighted(&tokens(&entry.personal_note), &idf));
            (score >= MIN_SCORE).then_some((score, entry.sent_at, entry.personal_note.clone()))
        }).collect();
    matches.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    let mut seen = std::collections::HashSet::new();
    matches.into_iter().filter_map(|(_, _, text)| seen.insert(text.clone()).then_some(text)).take(PERSONAL_HITS).collect()
}

pub(super) fn relevance_to(query: &str) -> impl Fn(&str) -> f64 {
    let idf = HashMap::new();
    let query = weighted(&tokens(query), &idf);
    move |text| cosine(&query, &weighted(&tokens(text), &idf))
}

fn similarity(query: &HashMap<String, f64>, question: &[String], answer: &[String], idf: &HashMap<String, f64>) -> f64 {
    let by_question = cosine(query, &weighted(question, idf));
    let by_answer = cosine(query, &weighted(answer, idf)) * ANSWER_WEIGHT;
    if by_question >= by_answer {
        by_question
    } else {
        by_answer
    }
}

pub(crate) fn document_frequency(docs: &[(usize, Vec<String>, Vec<String>)]) -> HashMap<String, f64> {
    let mut df: HashMap<String, usize> = HashMap::new();
    for (_, question, answer) in docs {
        let seen: HashSet<_> = question.iter().chain(answer).collect();
        for token in seen {
            *df.entry(token.clone()).or_insert(0) += 1;
        }
    }
    let total = docs.len() as f64;
    df.into_iter().map(|(token, count)| (token, (1.0 + total / (1.0 + count as f64)).ln())).collect()
}

pub(crate) fn weighted(tokens: &[String], idf: &HashMap<String, f64>) -> HashMap<String, f64> {
    let mut counts: HashMap<&String, f64> = HashMap::new();
    for token in tokens {
        *counts.entry(token).or_insert(0.0) += 1.0;
    }
    counts
        .into_iter()
        .map(|(token, count)| (token.clone(), (1.0 + count.ln()) * idf.get(token).copied().unwrap_or(1.0)))
        .collect()
}

pub(crate) fn cosine(a: &HashMap<String, f64>, b: &HashMap<String, f64>) -> f64 {
    let (a, b) = if a.len() < b.len() { (a, b) } else { (b, a) };
    let mut dot = 0.0;
    for (token, value) in a {
        if let Some(other) = b.get(token) {
            dot += value * other;
        }
    }
    if dot == 0.0 {
        return 0.0;
    }
    let norm = |v: &HashMap<String, f64>| v.values().map(|x| x * x).sum::<f64>().sqrt();
    dot / (norm(a) * norm(b))
}

/* ------------------------------------------------------------ 分词 */

fn is_cjk(ch: char) -> bool {
    matches!(ch, '\u{4E00}'..='\u{9FFF}' | '\u{3400}'..='\u{4DBF}' | '\u{F900}'..='\u{FAFF}')
}

/// 中文按字二元组（没有分词器时最稳的做法），英文数字按词；单个汉字、单字母、停用词丢掉。
pub(crate) fn tokens(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut word = String::new();
    let mut run: Vec<char> = Vec::new();
    let flush_word = |word: &mut String, out: &mut Vec<String>| {
        let candidate = word.to_lowercase();
        word.clear();
        if candidate.len() > 1 && !STOPWORDS_ASCII.contains(&candidate.as_str()) {
            out.push(candidate);
        }
    };
    let flush_run = |run: &mut Vec<char>, out: &mut Vec<String>| {
        for pair in trimmed(run).windows(2) {
            let bigram: String = pair.iter().collect();
            if !STOPWORDS_CJK.contains(&bigram.as_str()) {
                out.push(bigram);
            }
        }
        run.clear();
    };
    for ch in text.chars() {
        if is_cjk(ch) {
            flush_word(&mut word, &mut out);
            run.push(ch);
        } else if ch.is_ascii_alphanumeric() {
            flush_run(&mut run, &mut out);
            word.push(ch);
        } else {
            flush_word(&mut word, &mut out);
            flush_run(&mut run, &mut out);
        }
    }
    flush_word(&mut word, &mut out);
    flush_run(&mut run, &mut out);
    out
}

/// 问句开头的疑问词和结尾的语气词先剥掉，再切二元组：否则「怎么办」会漏出「么办」这种
/// 只在问句里出现的碎片。只剥开头和结尾，句子中间的不动。
fn trimmed(run: &[char]) -> &[char] {
    const PREFIXES: [&[char]; 11] = [
        &['为', '什', '么'],
        &['什', '么', '时', '候'],
        &['什', '么', '时', '间'],
        &['什', '么'],
        &['怎', '么'],
        &['如', '何'],
        &['请', '问'],
        &['多', '久'],
        &['多', '少'],
        &['哪', '里'],
        &['哪', '个'],
    ];
    const PARTICLES: &[char] = &['吗', '呢', '啊', '吧', '哈', '嘛', '哦', '呀', '喽'];
    let mut start = 0;
    loop {
        let matched = PREFIXES.iter().find(|prefix| run[start..].starts_with(prefix));
        match matched {
            Some(prefix) => start += prefix.len(),
            None => break,
        }
    }
    let mut end = run.len();
    while end > start && PARTICLES.contains(&run[end - 1]) {
        end -= 1;
    }
    &run[start..end]
}

const STOPWORDS_ASCII: &[&str] = &[
    "the", "an", "is", "are", "of", "to", "in", "on", "for", "and", "or", "how", "what", "why", "when", "can", "do", "does", "it", "this", "that", "with",
];

/// 问句里的功能词二元组：几乎每条问题都有，没有区分度。
const STOPWORDS_CJK: &[&str] = &[
    "怎么", "怎样", "什么", "为什", "如何", "可以", "是否", "有没", "没有", "这个", "那个", "一下", "一个", "我们", "你们", "他们", "的话", "时候", "现在", "还是",
    "不是", "就是", "但是", "然后", "如果", "因为", "所以", "请问", "大佬", "帮忙", "了吧", "了吗",
];

#[cfg(test)]
mod tests {
    use super::*;

    fn recall(query: &str, cwd: &str, entries: &[Entry], limit: usize, group: &str) -> Vec<Hit> {
        super::recall(query, Scope { owner: "org:owner", cwd, group }, entries, limit, "", "")
    }

    fn entry(id: &str, question: &str, answer: &str) -> Entry {
        Entry {
            id: id.into(),
            cwd: "/p".into(),
            owner_profile: "org:owner".into(),
            conversation_id: "cidA".into(),
            title: "后端组".into(),
            sender: "张三".into(),
            question: question.into(),
            quoted: String::new(),
            answer: answer.into(),
            edited: false,
            confidence: Some(0.8),
            auto: false,
            sent_at: 1_000,
            ..Entry::default()
        }
    }

    #[test]
    fn chinese_becomes_bigrams_and_english_becomes_words() {
        assert_eq!(tokens("小程序端分包"), ["小程", "程序", "序端", "端分", "分包"]);
        // 版本号被小数点拆成单个数字，丢掉就丢掉：Phase 0 不指望它区分。
        assert_eq!(tokens("HBuilderX 4.0"), ["hbuilderx"]);
        assert_eq!(tokens("uni-app 报错了"), ["uni", "app", "报错", "错了"]);
        // 单个汉字、单字母、停用词都不要：它们没有区分度；疑问前缀和语气词整段剥掉。
        assert!(tokens("我 a 的 怎么办 the").is_empty(), "{:?}", tokens("我 a 的 怎么办 the"));
        assert!(tokens("").is_empty());
        assert_eq!(tokens("为什么分包加载不了呢"), ["分包", "包加", "加载", "载不", "不了"]);
        assert_eq!(tokens("这个 API 什么时候支持"), ["api", "支持"], "这个 / 什么时候 are question words; 支持 is the content");
        assert_eq!(tokens("分包加载不了呢"), ["分包", "包加", "加载", "载不", "不了"], "trailing 呢 goes");
        // 标点、全角符号、换行只是分隔符。
        assert_eq!(tokens("登录接口，500 了\n吗"), ["登录", "录接", "接口", "500"]);
    }

    #[test]
    fn record_dedupes_by_id_and_keeps_the_newest_when_over_the_limit() {
        let mut entries = Vec::new();
        record(entry("a", "q1", "a1"), &mut entries);
        record(entry("b", "q2", "a2"), &mut entries);
        record(Entry { answer: "改过了".into(), ..entry("a", "q1", "a1") }, &mut entries);
        assert_eq!(entries.len(), 2);
        assert_eq!(entries.iter().find(|e| e.id == "a").map(|e| e.answer.as_str()), Some("改过了"));

        let mut many = Vec::new();
        for i in 0..(MAX_ENTRIES + 5) {
            record(Entry { id: format!("e{i}"), sent_at: i as i64, ..entry("x", "q", "a") }, &mut many);
        }
        assert_eq!(many.len(), MAX_ENTRIES);
        assert_eq!(many.iter().map(|e| e.sent_at).min(), Some(5), "the oldest five are dropped");
        record(Entry { personal_note: "回归时比对发布版本".into(), sent_at: -1, ..entry("learned", "q", "a") }, &mut many);
        assert_eq!(many.len(), MAX_ENTRIES + 1, "an explicitly saved note survives rotation");
        record(Entry { group_correction: Some(GroupCorrection::default()), sent_at: -2, ..entry("retired", "q", "a") }, &mut many);
        assert!(many.iter().any(|entry| entry.id == "retired"), "a retired answer stays suppressed after rotation");
    }

    #[test]
    fn recall_ranks_the_alike_question_first_and_drops_the_unrelated() {
        let entries = vec![
            entry("login", "登录接口 500 了，token 校验是不是写反了", "是 src/auth.ts:42 的校验写反了，已修"),
            entry("subpkg", "小程序分包大小超限怎么解决", "主包 2M，把图片挪到分包，见 manifest.json"),
            entry("weather", "今天天气怎么样", "不知道"),
        ];
        let hits = recall("登录的时候报 500", "/p", &entries, 5, "cidA");
        assert_eq!(hits[0].entry.id, "login", "{hits:?}");
        assert_eq!(hits.len(), 1, "weather and subpkg are below the threshold: {hits:?}");
        assert!(hits[0].score > MIN_SCORE && hits[0].score <= 1.0);

        let hits = recall("分包 主包 大小", "/p", &entries, 5, "cidA");
        assert_eq!(hits[0].entry.id, "subpkg");
    }

    #[test]
    fn a_term_that_only_appears_in_a_past_answer_still_counts_at_half_weight() {
        // 只在答案里出现也能命中：新问题提到的词在过去的答案里，值得给。
        let only_answer = vec![entry("in-answer", "这个报错怎么解决", "把 vite.config 里的 target 改成 esnext")];
        let hit = recall("vite target", "/p", &only_answer, 5, "cidA");
        assert_eq!(hit.len(), 1, "{hit:?}");

        // 但同样两个词出现在问题里，分明显更高、排前面。
        let both = vec![entry("in-question", "vite target 怎么配", "看 vite.config"), only_answer[0].clone()];
        let hits = recall("vite target", "/p", &both, 5, "cidA");
        assert_eq!(hits.iter().map(|h| h.entry.id.as_str()).collect::<Vec<_>>(), ["in-question", "in-answer"], "{hits:?}");
        assert!(hits[0].score > hits[1].score * 2.0, "question side {} vs answer side {}", hits[0].score, hits[1].score);
    }

    #[test]
    fn local_recall_requires_both_group_and_project_even_for_identical_questions() {
        let query = "登录接口 500 了";
        let entries = vec![
            entry("own", query, "本群本项目"),
            Entry { cwd: "/other".into(), ..entry("other-project", query, "本群另一个项目") },
            Entry { conversation_id: "cidB".into(), ..entry("other-group", query, "同项目另一个群") },
            Entry { owner_profile: String::new(), ..entry("legacy", query, "旧记录无账号来源") },
            Entry { owner_profile: "org:other".into(), ..entry("other-owner", query, "另一账号") },
        ];
        let recalled = |cwd: &str, group: &str| {
            recall(query, cwd, &entries, 5, group).into_iter().map(|hit| hit.entry.id).collect::<Vec<_>>()
        };
        assert_eq!(recalled("/p", "cidA"), ["own"]);
        assert_eq!(recalled("/p", "cidB"), ["other-group"]);
        assert_eq!(recalled("/other", "cidA"), ["other-project"]);
        assert!(recalled("/other", "cidB").is_empty());
        assert!(recalled("/p", "").is_empty());
        assert!(recalled("", "cidA").is_empty());
    }

    #[test]
    fn recall_handles_empty_inputs_and_the_limit() {
        let entries = vec![entry("a", "登录接口 500", "x"), entry("b", "登录接口 500 了", "y"), entry("c", "登录接口 500 啊", "z")];
        assert!(recall("", "/p", &entries, 5, "cidA").is_empty());
        assert!(recall("登录", "/p", &entries, 0, "cidA").is_empty());
        assert!(recall("登录", "/p", &[], 5, "cidA").is_empty());
        assert_eq!(recall("登录接口 500", "/p", &entries, 2, "cidA").len(), 2);
    }

    #[test]
    fn only_approved_replies_with_content_are_reusable_knowledge() {
        let issue = "HBuilderX 工具栏在暗色主题看不清";
        let good = entry("manual", issue, "检查暗色主题调色板");
        let entries = [
            good.clone(),
            Entry { id: "auto".into(), auto: true, ..good.clone() },
            Entry { id: "empty".into(), answer: "👍".into(), ..good.clone() },
        ];
        let hits = recall(issue, "/p", &entries, 5, "cidA");
        assert_eq!(hits.iter().map(|hit| hit.entry.id.as_str()).collect::<Vec<_>>(), ["manual"]);
        assert!(recall("@张三 👍👍", "/p", &entries, 5, "cidA").is_empty(), "a message with nothing but mentions and emojis has nothing to search with");
        assert!(searchable("@张三 你好，分包失败了").is_some(), "whether a greeting is worth remembering is the agent's call, not a word list");
        assert_eq!(searchable("<@user> 在吗").as_deref(), Some("在吗"));
        assert_eq!(searchable("@我 。。！"), None);
        assert_eq!(searchable(""), None);
    }

    #[test]
    fn entries_survive_a_json_round_trip_in_camel_case() {
        let e = entry("a", "q", "ans");
        let text = serde_json::to_string(&e).unwrap();
        assert!(text.contains(r#""conversationId":"cidA""#) && text.contains(r#""sentAt":1000"#), "{text}");
        assert_eq!(serde_json::from_str::<Entry>(&text).unwrap(), e);
        let hit = Hit { score: 0.5, entry: e.clone() };
        let text = serde_json::to_string(&hit).unwrap();
        assert!(text.contains(r#""score":0.5"#) && text.contains(r#""id":"a""#), "flattened: {text}");
    }
}
