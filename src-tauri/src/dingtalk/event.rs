//! 把 `dws event consume user_im_message_receive_at --flatten -f ndjson` 吐出的一行
//! 解析成一条「有人 @ 了你」的消息。
//!
//! 字段名依据 dws 官方的 event-im-output 文档（`message_id` / `conversation_id` /
//! `sender` / `sender_open_dingtalk_id` / `content` / `create_time` …），同时容忍两种
//! 现实：没加 `--flatten` 时业务字段包在 `data` 这个 JSON 字符串里；以及各版本之间
//! 字段名和时间格式的小差异。认不出来的行一律忽略，绝不能因为一行脏数据让监听挂掉。

use regex::Regex;
use serde_json::{Map, Value};
use std::sync::OnceLock;
use super::engine::owner_command::{is_open_project_command, is_owner_command};

pub(crate) const EVENT_KEY: &str = "user_im_message_receive_at";

const MAX_TEXT_CHARS: usize = 4000;
const MAX_QUOTED_CHARS: usize = 1000;

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Incoming {
    pub event_id: String,
    pub message_id: String,
    pub conversation_id: String,
    pub title: String,
    pub sender: String,
    pub sender_id: String,
    pub owner_command: bool,
    pub owner_command_sender: String,
    pub text: String,
    pub quoted: String,
    pub quoted_message_id: String,
    /// 由监听进程按它实际使用的钉钉账号设置。
    pub owner_profile: String,
    /// 消息时间，毫秒。
    pub created_at: i64,
    /// @ 了所有人：多半是通知，不是在问你。事件里明说了就听事件的，否则看正文。
    pub at_all: bool,
}

impl Incoming {
    /// 去重键：消息 id 最稳，没有就退到事件 id。
    pub(crate) fn key(&self) -> String {
        if !self.message_id.is_empty() {
            self.message_id.clone()
        } else {
            self.event_id.clone()
        }
    }
}

#[derive(Debug, PartialEq)]
pub(crate) enum Line {
    Message(Box<Incoming>),
    /// dws 在 stdout 里报的错（鉴权过期、订阅被拒……）。
    Failure(String),
    Ignored,
}

fn regex(slot: &'static OnceLock<Regex>, pattern: &str) -> &'static Regex {
    slot.get_or_init(|| Regex::new(pattern).expect("static pattern"))
}

/// 取第一个 `{` 到最后一个 `}`：dws 偶尔会在 JSON 前面带日志前缀。
fn loose_json(line: &str) -> Option<Value> {
    let start = line.find('{')?;
    let end = line.rfind('}')?;
    if end <= start {
        return None;
    }
    serde_json::from_str(&line[start..=end]).ok()
}

fn string_at(object: &Map<String, Value>, keys: &[&str]) -> String {
    for key in keys {
        match object.get(*key) {
            Some(Value::String(text)) if !text.trim().is_empty() => return text.trim().to_string(),
            Some(Value::Number(number)) => return number.to_string(),
            _ => {}
        }
    }
    String::new()
}

fn image_references() -> &'static Regex {
    static IMAGE: OnceLock<Regex> = OnceLock::new();
    regex(&IMAGE, r"\[图片消息\]\s*\(\s*mediaId\s*=\s*([^\s)]+)\s*\)|!\[[^\]\r\n]*\]\((?:mediaid:)?([$@][^\s)/\\]+)\)")
}

pub(super) fn image_media_ids(raw: &str) -> impl Iterator<Item = &str> {
    image_references().captures_iter(raw).filter_map(|capture| {
        capture.get(1).or_else(|| capture.get(2)).map(|id| id.as_str())
    })
}

/// 消息里的文件/视频/音频标记：`[文件消息](mediaId=@x)`、`[视频消息](mediaId=@x)`、`[语音消息](mediaId=@x)`、
/// `[文件]报告.pdf(mediaId=@x)`，以及钉钉把附件渲染成的 `[报价单.pdf](mediaid:@x)` / `[录屏.mp4](fileid:$x)` 链接。
/// 图片已经先一步换掉了，碰不到这些。统一归一为 `[附件]` 触发 `files.rs` 自动下载落盘。
fn file_references() -> &'static Regex {
    static FILE: OnceLock<Regex> = OnceLock::new();
    regex(
        &FILE,
        r"\[(?:文件消息|文件|附件|视频消息|小视频|视频|语音消息|音频消息|语音|音频)\][^()\r\n]{0,120}\([^)]*\b(?:mediaId|fileId)\s*=\s*[^)]*\)|\[[^\]\r\n]{1,120}\.(?:pdf|docx?|xlsx?|pptx?|zip|rar|7z|tar|gz|txt|md|csv|json|log|ya?ml|xml|html|svg|mp4|mov|webm|m4v|mkv|avi|mp3|m4a|wav|ogg|flac|aac|amr|opus)\]\((?:mediaid|fileid):[@$][^\s)]+\)|\[(?:文件消息|文件|附件|视频消息|小视频|视频|语音消息|音频消息|语音|音频)\]",
    )
}

/// 清理一段消息正文：统一换行、去控制字符、把图片标记换成占位、去掉 dws 附带的下载提示。
pub(crate) fn clean_text(raw: &str) -> String {
    static HINT_A: OnceLock<Regex> = OnceLock::new();
    static HINT_B: OnceLock<Regex> = OnceLock::new();
    static BLANKS: OnceLock<Regex> = OnceLock::new();
    let normalized: String = raw
        .replace("\r\n", "\n")
        .chars()
        .filter(|c| *c == '\n' || *c == '\t' || !c.is_control())
        .collect();
    let text = image_references().replace_all(&normalized, "[图片]");
    // 附件保留一个占位：模型要知道「这条消息带了文件」，正文里的 mediaId 链接没有意义。
    let text = file_references().replace_all(&text, "[附件]");
    let text = regex(&HINT_A, r"(?s)注意[:：]\s*如需下载.*?命令下载").replace_all(&text, " ");
    let text = regex(&HINT_B, r"如需下载使用\s*dws[^\n]*?下载").replace_all(&text, " ");
    let text = regex(&BLANKS, r"\n{3,}").replace_all(&text, "\n\n");
    text.trim().to_string()
}

const TEXT_KEYS: [&str; 5] = ["text", "content", "markdown", "title", "fileName"];

fn nested_text(object: &Map<String, Value>, depth: u8) -> String {
    for key in TEXT_KEYS {
        if let Some(value) = object.get(key) {
            let found = text_of(value, depth + 1);
            if !found.is_empty() {
                return found;
            }
        }
    }
    String::new()
}

fn text_of(value: &Value, depth: u8) -> String {
    if depth > 3 {
        return String::new();
    }
    match value {
        Value::String(raw) => {
            let trimmed = raw.trim();
            if trimmed.starts_with('{') || trimmed.starts_with('[') {
                if let Ok(Value::Object(object)) = serde_json::from_str::<Value>(trimmed) {
                    let nested = nested_text(&object, depth);
                    if !nested.is_empty() {
                        return nested;
                    }
                }
            }
            clean_text(trimmed)
        }
        Value::Object(object) => nested_text(object, depth),
        _ => String::new(),
    }
}

/// 事件里的正文。`content` 可能是字符串，也可能是 `{content: "..."}` 这类结构。
pub(crate) fn extract_text(value: &Value) -> String {
    text_of(value, 0)
}

/// 年月日 → 自 1970-01-01 起的天数（Howard Hinnant 的 civil 算法）。
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let yoe = year - era * 400;
    let doy = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// `2026-11-14 11:31:27` / `2026-11-14T11:31:27+08:00` / `…Z`。没有时区的按东八区算
/// （钉钉国内版的事件就是北京时间）。
fn datetime_to_millis(text: &str) -> Option<i64> {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    let captures = regex(
        &PATTERN,
        r"^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2}):(\d{2})(?:\.\d+)?\s*(Z|[+-]\d{2}:?\d{2})?$",
    )
    .captures(text.trim())?;
    let number = |index: usize| captures.get(index)?.as_str().parse::<i64>().ok();
    let (year, month, day) = (number(1)?, number(2)?, number(3)?);
    let (hour, minute, second) = (number(4)?, number(5)?, number(6)?);
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || minute > 59 || second > 60 {
        return None;
    }
    let offset_minutes = match captures.get(7).map(|m| m.as_str()) {
        None => 8 * 60,
        Some("Z") => 0,
        Some(zone) => {
            let sign = if zone.starts_with('-') { -1 } else { 1 };
            let digits: String = zone.chars().filter(char::is_ascii_digit).collect();
            let hours: i64 = digits.get(0..2)?.parse().ok()?;
            let minutes: i64 = digits.get(2..4)?.parse().ok()?;
            sign * (hours * 60 + minutes)
        }
    };
    let seconds = days_from_civil(year, month, day) * 86_400 + hour * 3600 + minute * 60 + second - offset_minutes * 60;
    Some(seconds * 1000)
}

/// 一个时间值 → 毫秒。数字按量级判断是秒还是毫秒。
pub(crate) fn time_millis(value: &Value) -> Option<i64> {
    let number = match value {
        Value::Number(number) => number.as_f64()?,
        Value::String(text) => {
            let text = text.trim();
            match text.parse::<f64>() {
                Ok(number) => number,
                Err(_) => return datetime_to_millis(text),
            }
        }
        _ => return None,
    };
    if !number.is_finite() || number <= 0.0 {
        return None;
    }
    Some(if number < 1e11 { (number * 1000.0).round() as i64 } else { number.round() as i64 })
}

const TIME_KEYS: [&str; 8] = [
    "event_time",
    "timestamp",
    "event_born_time",
    "received_at_unix_ms",
    "create_time",
    "createTime",
    "created_at",
    "gmt_create",
];

/// 保留可解析的历史时间，交给入站时效限制。只有类似 Unix 零点的占位值和未来的异常值才回退。
pub(crate) fn message_time(sources: &[&Map<String, Value>], now_ms: i64) -> i64 {
    for key in TIME_KEYS {
        for source in sources {
            if let Some(ms) = source.get(key).and_then(time_millis) {
                const START_OF_2014: i64 = 1_388_534_400_000; // Before DingTalk launched.
                if (START_OF_2014..=now_ms.saturating_add(10 * 60_000)).contains(&ms) {
                    return ms;
                }
            }
        }
    }
    now_ms
}

fn truncate_chars(text: String, max: usize) -> String {
    if text.chars().count() <= max {
        return text;
    }
    let mut cut: String = text.chars().take(max).collect();
    cut.push('…');
    cut
}

/// 这条是不是「@所有人」：事件字段优先（各家拼法都认），没有就从正文判断。
fn at_all(payload: &Map<String, Value>, outer: &Map<String, Value>, text: &str) -> bool {
    for source in [payload, outer] {
        for key in ["is_at_all", "isAtAll", "at_all", "atAll", "at_all_flag"] {
            match source.get(key) {
                Some(Value::Bool(flag)) => return *flag,
                Some(Value::String(flag)) if !flag.is_empty() => return flag.eq_ignore_ascii_case("true") || flag == "1",
                _ => {}
            }
        }
        if let Some(Value::Array(users)) = source.get("at_users").or_else(|| source.get("atUsers")) {
            // 有名单时，名单里的 "all" 或 "isAtAll" 就是在说所有人。
            return users.iter().any(|user| match user {
                Value::String(id) => id.eq_ignore_ascii_case("all"),
                Value::Object(user) => user.get("isAtAll").and_then(Value::as_bool).unwrap_or(false),
                _ => false,
            });
        }
    }
    text.contains("@所有人") || text.contains("@ all")
}

fn failure_message(value: &Value) -> Option<String> {
    let error = value.get("error")?;
    let message = match error {
        Value::String(text) => text.clone(),
        Value::Object(object) => string_at(object, &["message", "msg", "error"]),
        _ => String::new(),
    };
    let message = message.trim();
    (!message.is_empty()).then(|| message.chars().take(500).collect())
}

pub(crate) fn parse_line(line: &str, now_ms: i64) -> Line {
    let Some(value) = loose_json(line) else {
        return Line::Ignored;
    };
    let Some(outer) = value.as_object() else {
        return Line::Ignored;
    };
    if let Some(message) = failure_message(&value) {
        return Line::Failure(message);
    }

    // 事件类型：扁平输出里在 `type`，transport envelope 里 `type` 是 "event"、类型在 `event_type`。
    let kind = ["event_type", "type"]
        .iter()
        .map(|key| string_at(outer, &[key]))
        .find(|text| !text.is_empty() && text != "event")
        .unwrap_or_default();
    if !kind.is_empty() && !kind.eq_ignore_ascii_case(EVENT_KEY) {
        return Line::Ignored;
    }

    // 没加 --flatten：业务字段在 `data` 里（JSON 字符串，也可能已经是对象）。
    let inner: Option<Map<String, Value>> = match outer.get("data") {
        Some(Value::String(text)) => match serde_json::from_str::<Value>(text) {
            Ok(Value::Object(object)) => Some(object),
            _ => None,
        },
        Some(Value::Object(object)) => Some(object.clone()),
        _ => None,
    };
    let payload = inner.as_ref().unwrap_or(outer);
    let pick = |keys: &[&str]| {
        let found = string_at(payload, keys);
        if found.is_empty() && inner.is_some() {
            string_at(outer, keys)
        } else {
            found
        }
    };

    let group_keys = ["conversation_id", "open_conversation_id", "openConversationId", "conversationId", "chat_id"];
    let conversation_id = pick(&group_keys);
    if conversation_id.is_empty() {
        return Line::Ignored;
    }
    let sender_id = pick(&["sender_open_dingtalk_id", "open_dingtalk_id", "senderOpenDingTalkId", "sender_id", "senderStaffId"]);
    let sender = {
        let name = pick(&["sender", "sender_nick", "senderNick", "sender_name"]);
        if name.is_empty() { sender_id.clone() } else { name }
    };
    let content = payload.get("content").or_else(|| payload.get("text")).or_else(|| outer.get("content"));
    let text = truncate_chars(content.map(extract_text).unwrap_or_default(), MAX_TEXT_CHARS);
    let quoted_message = payload.get("quoted_message").or_else(|| payload.get("quotedMessage")).and_then(Value::as_object)
        .filter(|object| {
            let group = string_at(object, &["conversation_id", "open_conversation_id", "openConversationId", "conversationId"]);
            group.is_empty() || group == conversation_id
        });
    let quoted_message_id = quoted_message.map_or_else(String::new, |object| {
        string_at(object, &["message_id", "messageId", "openMessageId", "open_message_id", "openMsgId"])
    });
    let quoted = quoted_message.map(|object| {
        let mut body = object.get("content").map(extract_text).unwrap_or_default();
        if body.is_empty() {
            let msg_type = string_at(object, &["msg_type", "msgType", "content_type", "contentType"]).to_ascii_lowercase();
            body = match msg_type.as_str() {
                "image" | "picture" => "[图片]".to_string(),
                "file" | "video" | "audio" | "voice" => "[附件]".to_string(),
                _ => String::new(),
            };
        }
        let who = string_at(object, &["sender", "sender_nick", "sender_open_dingtalk_id"]);
        if body.is_empty() { String::new() } else if who.is_empty() { body } else { format!("{who}：{body}") }
    }).unwrap_or_default();

    let at_all = at_all(payload, outer, &text);
    // The regular chat parser accepts rich text, cleans/truncates it, and falls back to
    // the envelope. A desktop action requires an intact direct message in a single payload.
    let direct = payload.get("content").or_else(|| payload.get("text"));
    let plain = direct.and_then(|v| match v {
        Value::String(s) => Some(s.as_str()),
        Value::Object(o) if o.len() == 1 => o.get("text").or_else(|| o.get("content")).and_then(Value::as_str),
        _ => None,
    });
    let quoted_or_forwarded = [payload, outer].iter().any(|o|
        ["quoted_message", "quotedMessage", "forward_messages", "forwardMessages"].iter().any(|key|
            o.get(*key).is_some_and(|v| !v.is_null() && !v.as_array().is_some_and(Vec::is_empty))));
    let quoted_command = quoted_message.and_then(|o| o.get("content")).is_some_and(|v| is_owner_command(&extract_text(v)));
    let owner_command = is_owner_command(&text) || plain.is_some_and(is_owner_command) || quoted_command;
    let owner_command_sender = if owner_command && !quoted_or_forwarded && !at_all
        && string_at(payload, &group_keys) == conversation_id && plain.is_some_and(is_open_project_command) {
        payload.get("sender_open_dingtalk_id").and_then(Value::as_str).unwrap_or_default().to_owned()
    } else { String::new() };
    let incoming = Incoming {
        event_id: pick(&["event_id", "eventId"]),
        message_id: pick(&["message_id", "messageId", "open_message_id", "openMessageId", "openMsgId", "msg_id"]),
        conversation_id,
        title: pick(&["conversation_title", "conversationTitle", "group_name", "chat_title", "title"]),
        sender,
        sender_id,
        owner_command,
        owner_command_sender,
        text,
        quoted: truncate_chars(quoted, MAX_QUOTED_CHARS),
        quoted_message_id,
        owner_profile: String::new(),
        created_at: message_time(&[payload, outer], now_ms),
        at_all,
    };
    if incoming.key().is_empty() {
        return Line::Ignored;
    }
    Line::Message(Box::new(incoming))
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_800_000_000_000; // 2027-01-15

    fn message(line: &str) -> Incoming {
        match parse_line(line, NOW) {
            Line::Message(message) => *message,
            other => panic!("expected a message, got {other:?}"),
        }
    }

    #[test]
    fn parses_a_flattened_at_me_event() {
        let incoming = message(
            r#"{"type":"user_im_message_receive_at","event_id":"e1","timestamp":1799999990000,"subscribe_id":"s1","message_id":"m1","conversation_id":"cidAAA","sender":"张三","sender_open_dingtalk_id":"u123","content":"@我 登录接口 500 了怎么回事","create_time":"2027-01-15 08:00:00"}"#,
        );
        assert_eq!(incoming.message_id, "m1");
        assert_eq!(incoming.event_id, "e1");
        assert_eq!(incoming.conversation_id, "cidAAA");
        assert_eq!(incoming.sender, "张三");
        assert_eq!(incoming.sender_id, "u123");
        assert_eq!(incoming.text, "@我 登录接口 500 了怎么回事");
        assert_eq!(incoming.created_at, 1_799_999_990_000);
        assert_eq!(incoming.key(), "m1");
    }

    #[test]
    fn parses_an_unflattened_transport_envelope() {
        let data = r#"{"message_id":"m2","conversation_id":"cidBBB","sender":"李四","sender_open_dingtalk_id":"u9","content":"看下这个","conversation_title":"后端组"}"#;
        let line = serde_json::json!({"type":"event","event_type":"user_im_message_receive_at","event_id":"e2","data":data}).to_string();
        let incoming = message(&line);
        assert_eq!(incoming.conversation_id, "cidBBB");
        assert_eq!(incoming.title, "后端组");
        assert_eq!(incoming.event_id, "e2", "ids on the envelope still count");
        assert_eq!(incoming.text, "看下这个");
    }

    #[test]
    fn tolerates_a_log_prefix_and_other_field_spellings() {
        let incoming = message(
            r#"2027-01-15T08:00:01Z INFO {"event_type":"user_im_message_receive_at","messageId":"m3","openConversationId":"cidC","senderNick":"王五","senderStaffId":"s5","content":{"content":"在吗"}}"#,
        );
        assert_eq!(incoming.message_id, "m3");
        assert_eq!(incoming.conversation_id, "cidC");
        assert_eq!(incoming.sender, "王五");
        assert_eq!(incoming.text, "在吗");
    }

    #[test]
    fn other_events_noise_and_unroutable_lines_are_ignored() {
        assert_eq!(parse_line("[event] ready", NOW), Line::Ignored);
        assert_eq!(parse_line("", NOW), Line::Ignored);
        assert_eq!(parse_line("{not json}", NOW), Line::Ignored);
        assert_eq!(parse_line("[1,2,3]", NOW), Line::Ignored);
        // 别的事件（撤回、已读……）不是一条要回答的消息。
        assert_eq!(parse_line(r#"{"type":"user_im_message_recall_group","message_id":"m","conversation_id":"c"}"#, NOW), Line::Ignored);
        // 没有会话 id，就没有地方可回。
        assert_eq!(parse_line(r#"{"type":"user_im_message_receive_at","message_id":"m","content":"hi"}"#, NOW), Line::Ignored);
        // 既没有消息 id 也没有事件 id，无法去重：不处理，免得重放时回复多遍。
        assert_eq!(parse_line(r#"{"type":"user_im_message_receive_at","conversation_id":"c","content":"hi"}"#, NOW), Line::Ignored);
    }

    #[test]
    fn a_missing_event_type_is_accepted_because_only_this_key_is_subscribed() {
        let incoming = message(r#"{"message_id":"m4","conversation_id":"cidD","sender":"赵六","content":"hi"}"#);
        assert_eq!(incoming.conversation_id, "cidD");
    }

    #[test]
    fn reports_errors_dws_writes_to_stdout() {
        assert_eq!(
            parse_line(r#"{"error":{"message":"token expired","retry_after_seconds":30}}"#, NOW),
            Line::Failure("token expired".into())
        );
        assert_eq!(parse_line(r#"{"error":"unauthorized"}"#, NOW), Line::Failure("unauthorized".into()));
    }

    #[test]
    fn the_sender_falls_back_to_the_id_and_a_quote_is_kept() {
        let incoming = message(
            r#"{"type":"user_im_message_receive_at","message_id":"m5","conversation_id":"cidE","sender_open_dingtalk_id":"u7","content":"这个呢","quoted_message":{"message_id":"q","sender":"孙七","content":"部署到哪个环境"}}"#,
        );
        assert_eq!(incoming.sender, "u7");
        assert_eq!(incoming.quoted, "孙七：部署到哪个环境");
        assert_eq!(incoming.quoted_message_id, "q");

        let foreign_quote = message(r#"{"message_id":"m6","conversation_id":"cidE","quoted_message":{"message_id":"q","conversation_id":"other","content":"另一个群"}}"#);
        assert!(foreign_quote.quoted_message_id.is_empty() && foreign_quote.quoted.is_empty());
    }

    #[test]
    fn text_extraction_handles_strings_objects_and_embedded_json() {
        assert_eq!(extract_text(&Value::String("  你好  ".into())), "你好");
        assert_eq!(extract_text(&serde_json::json!({"text": "hi"})), "hi");
        assert_eq!(extract_text(&serde_json::json!({"content": {"text": "deep"}})), "deep");
        assert_eq!(extract_text(&Value::String(r#"{"text":"嵌套 JSON"}"#.into())), "嵌套 JSON");
        assert_eq!(extract_text(&Value::String("[图片消息]开头的 markdown".into())), "[图片消息]开头的 markdown");
        assert_eq!(extract_text(&serde_json::json!(42)), "");
        assert_eq!(extract_text(&Value::Null), "");
    }

    #[test]
    fn image_markers_and_download_hints_do_not_reach_the_model() {
        let text = clean_text("看这个 [图片消息](mediaId=@abc123) 注意：如需下载图片请使用 dws 命令下载");
        assert!(text.contains("[图片]"));
        assert_eq!(clean_text("![截图](mediaid:$demo) 对比 ![截图](@other)"), "[图片] 对比 [图片]");
        assert!(!text.contains("mediaId"));
        assert!(!text.contains("如需下载"));
    }

    #[test]
    fn file_markers_become_one_placeholder_but_ordinary_links_survive() {
        assert_eq!(clean_text("[文件消息](mediaId=@pdf1) 麻烦看一下"), "[附件] 麻烦看一下");
        assert_eq!(clean_text("[文件]报价单.xlsx(mediaId=@x)"), "[附件]");
        assert_eq!(clean_text("[报价单.pdf](mediaid:@y) 第二页"), "[附件] 第二页");
        // 普通链接（没有 mediaId/fileId）不是附件，不能动。
        assert_eq!(clean_text("[文档](https://example.com/a.pdf) 在这里"), "[文档](https://example.com/a.pdf) 在这里");
    }

    #[test]
    fn cleaning_normalises_newlines_and_drops_control_characters() {
        assert_eq!(clean_text("a\r\nb\u{0007}c\n\n\n\n d "), "a\nbc\n\n d");
    }

    #[test]
    fn timestamps_are_read_in_every_shape_dws_has_used() {
        // 秒、毫秒、数字字符串。
        assert_eq!(time_millis(&serde_json::json!(1_799_999_990)), Some(1_799_999_990_000));
        assert_eq!(time_millis(&serde_json::json!(1_799_999_990_123_i64)), Some(1_799_999_990_123));
        assert_eq!(time_millis(&serde_json::json!("1799999990")), Some(1_799_999_990_000));
        // 日期字符串：没有时区按北京时间；有时区按它的。
        assert_eq!(datetime_to_millis("2027-01-15 08:00:00"), datetime_to_millis("2027-01-15T00:00:00Z"));
        assert_eq!(datetime_to_millis("2027-01-15T08:00:00+08:00"), datetime_to_millis("2027-01-15T00:00:00Z"));
        assert_eq!(datetime_to_millis("2027-01-15T00:00:00.500Z").map(|ms| ms / 1000), datetime_to_millis("2027-01-15T00:00:00Z").map(|ms| ms / 1000));
        assert_eq!(datetime_to_millis("2000-01-01T00:00:00Z"), Some(946_684_800_000));
        assert_eq!(datetime_to_millis("not a date"), None);
        assert_eq!(datetime_to_millis("2027-13-40 00:00:00"), None);
        assert_eq!(time_millis(&serde_json::json!(-5)), None);
        assert_eq!(time_millis(&serde_json::json!(null)), None);
    }

    #[test]
    fn an_implausible_time_means_now_so_a_fresh_message_is_not_dropped() {
        let line_with = |time: &str| {
            format!(r#"{{"type":"user_im_message_receive_at","message_id":"m","conversation_id":"c","content":"x","event_time":{time}}}"#)
        };
        assert_eq!(message(&line_with("1")).created_at, NOW, "1970 is not a message time");
        assert_eq!(message(&line_with("99999999999999")).created_at, NOW, "the far future is not either");
        assert_eq!(message(&line_with(&(NOW - 5000).to_string())).created_at, NOW - 5000);
        let replay = NOW - 45 * 24 * 3_600_000;
        assert_eq!(message(&line_with(&replay.to_string())).created_at, replay);
    }

    #[test]
    fn very_long_messages_are_cut() {
        let long = "字".repeat(MAX_TEXT_CHARS + 500);
        let line = format!(r#"{{"type":"user_im_message_receive_at","message_id":"m","conversation_id":"c","content":"{long}"}}"#);
        let incoming = message(&line);
        assert_eq!(incoming.text.chars().count(), MAX_TEXT_CHARS + 1);
        assert!(incoming.text.ends_with('…'));
    }

    #[test]
    fn at_all_is_read_from_the_event_or_the_text() {
        let line = |id: &str, content: &str| {
            serde_json::json!({"type":"user_im_message_receive_at","event_id":id,"conversation_id":"c","content":content}).to_string()
        };
        assert!(!message(&line("e1", "hello")).at_all);
        assert!(message(&line("e2", "@所有人 今晚发版")).at_all);
        let explicit = r#"{"type":"user_im_message_receive_at","event_id":"e3","conversation_id":"c","content":"发版","isAtAll":true}"#;
        assert!(message(explicit).at_all);
        let list = r#"{"type":"user_im_message_receive_at","event_id":"e4","conversation_id":"c","content":"发版","atUsers":[{"dingtalkId":"u1"}]}"#;
        assert!(!message(list).at_all);
    }

    #[test]
    fn incoming_video_and_audio_markers_normalize_to_attachments_for_download() {
        assert_eq!(clean_text("看这个 [视频消息](mediaId=@vid123) 怎么卡住了"), "看这个 [附件] 怎么卡住了");
        assert_eq!(clean_text("听下 [语音消息](mediaId=@aud456)"), "听下 [附件]");
        assert_eq!(clean_text("附带 [录屏.webm](fileid:$file789)"), "附带 [附件]");
        assert_eq!(clean_text("[小视频] 帮忙复现一下"), "[附件] 帮忙复现一下");

        let quoted_video = serde_json::json!({
            "type": "user_im_message_receive_at",
            "message_id": "m-quote-vid",
            "conversation_id": "cid1",
            "content": "@我 看下我引用的这段录屏",
            "quoted_message": {
                "message_id": "m-vid-0",
                "sender": "王五",
                "msg_type": "video",
                "content": ""
            }
        }).to_string();
        let parsed = message(&quoted_video);
        assert_eq!(parsed.quoted, "王五：[附件]");
        assert_eq!(parsed.quoted_message_id, "m-vid-0");
    }
}
