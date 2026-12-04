//! 钉钉回复的本地账本与关键词召回。账本独立于收件箱，保留已发出的问答。
//! 每条记忆的范围是「群 ID + 项目目录」。关键词召回也是 Hindsight 不可用时的回退路径。
//! 中文按字二元组、英文按词，用加权余弦排序。

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// 最多留多少条；超了丢最旧的。
pub(crate) const MAX_ENTRIES: usize = 2000;
/// 起草时默认带几条。
pub(crate) const DEFAULT_HITS: usize = 5;
/// 低于这个分数的不算相关：宁可不给，也不给错的。
pub(crate) const MIN_SCORE: f64 = 0.2;
/// 答案那一侧只算一半：新问题提到的是过去**答案**里的词，比提到过去**问题**里的词弱一档。
const ANSWER_WEIGHT: f64 = 0.5;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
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
    /// 实际发出去的（过了出站过滤）。
    pub answer: String,
    /// agent 的原稿和实发不一样：你改过它。这是整套记忆里最值钱的信号。
    pub edited: bool,
    pub confidence: Option<f64>,
    pub auto: bool,
    pub sent_at: i64,
}

impl Entry {
    pub(crate) fn belongs_to(&self, cwd: &str, conversation_id: &str) -> bool {
        !cwd.is_empty() && !conversation_id.is_empty()
            && self.cwd == cwd && self.conversation_id == conversation_id
    }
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
    pub sent_at: i64,
    pub edited: bool,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Recall {
    pub replies: Vec<Hit>,
    pub facts: Vec<Fact>,
}

/// 追加一条；同 id 只留最新的；超了就丢最旧的。
pub(crate) fn record(entry: Entry, entries: &mut Vec<Entry>) {
    entries.retain(|kept| kept.id != entry.id);
    entries.push(entry);
    if entries.len() > MAX_ENTRIES {
        entries.sort_by_key(|kept| std::cmp::Reverse(kept.sent_at));
        entries.truncate(MAX_ENTRIES);
    }
}

/// 在当前群与项目的交集里找和 `query` 最像的几条过去问答。
pub(crate) fn recall(query: &str, cwd: &str, entries: &[Entry], limit: usize, conversation_id: &str) -> Vec<Hit> {
    recall_with_threshold(query, cwd, entries, limit, conversation_id, MIN_SCORE)
}

pub(crate) fn recall_with_threshold(
    query: &str,
    cwd: &str,
    entries: &[Entry],
    limit: usize,
    conversation_id: &str,
    min_score: f64,
) -> Vec<Hit> {
    if limit == 0 {
        return Vec::new();
    }
    let bank: Vec<&Entry> = entries.iter().filter(|entry| entry.belongs_to(cwd, conversation_id)).collect();
    if bank.is_empty() {
        return Vec::new();
    }
    let query = tokens(query);
    if query.is_empty() {
        return Vec::new();
    }

    // 每条过去问答算一篇文档：问题侧和答案侧各一个向量，IDF 在整个 bank 上估。
    let docs: Vec<(usize, Vec<String>, Vec<String>)> = bank
        .iter()
        .enumerate()
        .map(|(index, entry)| (index, tokens(&entry.question), tokens(&entry.answer)))
        .collect();
    let idf = document_frequency(&docs);

    let mut hits: Vec<Hit> = docs
        .into_iter()
        .filter_map(|(index, question, answer)| {
            let score = similarity(&query, &question, &answer, &idf);
            (score >= min_score).then(|| Hit { score: (score * 1000.0).round() / 1000.0, entry: bank[index].clone() })
        })
        .collect();
    hits.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal).then_with(|| b.entry.sent_at.cmp(&a.entry.sent_at)));
    hits.truncate(limit);
    hits
}

fn similarity(query: &[String], question: &[String], answer: &[String], idf: &HashMap<String, f64>) -> f64 {
    let q = weighted(query, idf);
    let by_question = cosine(&q, &weighted(question, idf));
    let by_answer = cosine(&q, &weighted(answer, idf)) * ANSWER_WEIGHT;
    if by_question >= by_answer {
        by_question
    } else {
        by_answer
    }
}

fn document_frequency(docs: &[(usize, Vec<String>, Vec<String>)]) -> HashMap<String, f64> {
    let mut df: HashMap<String, usize> = HashMap::new();
    for (_, question, answer) in docs {
        let mut seen: Vec<&String> = Vec::new();
        for token in question.iter().chain(answer.iter()) {
            if !seen.contains(&token) {
                seen.push(token);
            }
        }
        for token in seen {
            *df.entry(token.clone()).or_insert(0) += 1;
        }
    }
    let total = docs.len() as f64;
    df.into_iter().map(|(token, count)| (token, (1.0 + total / (1.0 + count as f64)).ln())).collect()
}

fn weighted(tokens: &[String], idf: &HashMap<String, f64>) -> HashMap<String, f64> {
    let mut counts: HashMap<&String, f64> = HashMap::new();
    for token in tokens {
        *counts.entry(token).or_insert(0.0) += 1.0;
    }
    counts
        .into_iter()
        .map(|(token, count)| (token.clone(), (1.0 + count.ln()) * idf.get(token).copied().unwrap_or(1.0)))
        .collect()
}

fn cosine(a: &HashMap<String, f64>, b: &HashMap<String, f64>) -> f64 {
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

    fn entry(id: &str, question: &str, answer: &str) -> Entry {
        Entry {
            id: id.into(),
            cwd: "/p".into(),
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
