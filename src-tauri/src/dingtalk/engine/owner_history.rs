//! DWS may suppress outbound @ events. Read a bounded window of this binding's
//! history and verify the original, individual messages before they enter Orbit.
use super::owner_command::{is_open_project_command, sender_is_owner};
use super::{event, run, Duration, Incoming, Path};
use crate::channels::cli_process::run_command;
use serde::Deserialize;
use serde_json::Value;
use std::collections::{BTreeSet, HashMap};
use std::process::Command;
use std::time::Instant;
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

const READ_TIMEOUT: Duration = Duration::from_secs(15);
const RAW_DETAIL: &str = "DWSRAW\tim\tlist_messages_by_ids\t";
const INVALID_DETAIL: &str = "钉钉未返回可核验的消息原文";

fn boundary(ms: i64) -> Result<String, String> {
    OffsetDateTime::from_unix_timestamp_nanos(i128::from(ms) * 1_000_000)
        .map_err(|_| "钉钉读取时间无效")?
        .format(&Rfc3339)
        .map_err(|_| "钉钉读取时间无效".into())
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 512
        && !id.starts_with('-')
        && !id.contains(',')
        && !id.chars().any(|c| c.is_whitespace() || c.is_control())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HistoryPage {
    complete: bool,
    has_more: bool,
    failures: Vec<Value>,
    messages: Vec<Value>,
}

fn candidates(body: &str, group: &str) -> Result<BTreeSet<String>, String> {
    let page: HistoryPage = serde_json::from_str(body).map_err(|_| "无法解析钉钉群消息读取回执")?;
    if !page.complete || page.has_more || !page.failures.is_empty() {
        return Err("钉钉群的本次读取尚未完整".into());
    }
    Ok(page
        .messages
        .iter()
        .filter(|m| m["conversationId"].as_str() == Some(group))
        .filter(|m| m["text"].as_str().is_some_and(is_open_project_command))
        .filter_map(|m| m["messageId"].as_str())
        .filter(|id| valid_id(id))
        .map(str::to_owned)
        .collect())
}

fn plain_command(row: &Value) -> Option<&str> {
    let kind = row.get("messageType").or_else(|| row.get("msgType"))?.as_str()?;
    if !kind.eq_ignore_ascii_case("text") {
        return None;
    }
    for key in [
        "quotedMessage",
        "replyMessage",
        "quoted",
        "replyToMessage",
        "quotedMessageId",
        "srcMsgId",
        "forwardMessages",
        "forwarded",
        "openConvThreadId",
        "recalled",
        "isRecalled",
        "isRecall",
        "isDeleted",
        "recallTime",
        "atAll",
        "isAtAll",
        "messageAiSendFlag",
    ] {
        match row.get(key) {
            None | Some(Value::Null | Value::Bool(false)) => {}
            Some(Value::String(s)) if s.is_empty() => {}
            Some(Value::Array(list)) if list.is_empty() => {}
            _ => return None,
        }
    }
    let content = match row.get("content")? {
        Value::String(text) => text.as_str(),
        Value::Object(body) if body.len() == 1 => body.get("text")?.as_str()?,
        _ => return None,
    };
    // A history query doesn't prove a leading @ was addressed to the owner.
    (content.trim_start().starts_with("/电脑") && is_open_project_command(content)).then_some(content)
}

fn raw_commands(
    stderr: &str,
    ids: &BTreeSet<String>,
    owner: &str,
    group: &str,
    start: i64,
    end: i64,
) -> Result<Vec<Incoming>, String> {
    let mut details = stderr.lines().filter_map(|line| line.strip_prefix(RAW_DETAIL));
    let body: Value = serde_json::from_str(details.next().ok_or(INVALID_DETAIL)?).map_err(|_| INVALID_DETAIL)?;
    if details.next().is_some()
        || body.get("error").is_some()
        || body.get("_mock").is_some()
        || body.get("success").is_some_and(|s| s.as_bool() != Some(true))
    {
        return Err(INVALID_DETAIL.into());
    }
    let rows = body["result"]
        .as_array()
        .or_else(|| body.pointer("/result/messages").and_then(Value::as_array))
        .or_else(|| body["messages"].as_array())
        .ok_or(INVALID_DETAIL)?;
    let mut found = BTreeSet::new();
    let mut commands = Vec::new();
    for row in rows {
        let id = row["openMessageId"].as_str().ok_or(INVALID_DETAIL)?;
        if !ids.contains(id) || !found.insert(id.to_owned()) {
            return Err(INVALID_DETAIL.into());
        }
        if row["openConversationId"].as_str() != Some(group) {
            continue;
        }
        let Some(text) = plain_command(row) else { continue };
        let Some(sender) = row["senderOpenDingTalkId"].as_str().filter(|s| valid_id(s)) else {
            continue;
        };
        if row
            .get("senderUserId")
            .is_some_and(|u| u.as_str() != owner.split_once(':').map(|(_, id)| id))
        {
            continue;
        }
        let Some(at) = row
            .get("createTime")
            .and_then(event::time_millis)
            .filter(|time| (start..end).contains(time))
        else {
            continue;
        };
        commands.push(Incoming {
            event_id: String::new(),
            message_id: id.into(),
            conversation_id: group.into(),
            title: String::new(),
            sender: String::new(),
            sender_id: sender.into(),
            text: text.into(),
            owner_command: true,
            owner_command_sender: sender.into(),
            quoted: String::new(),
            quoted_message_id: String::new(),
            owner_profile: owner.into(),
            created_at: at,
            at_all: false,
        });
    }
    commands.sort_by_key(|row| row.created_at);
    Ok(commands)
}

pub(super) fn fetch(
    program: &Path,
    owner: &str,
    group: &str,
    start_ms: i64,
    end_ms: i64,
) -> Result<Vec<Incoming>, String> {
    if start_ms <= 0
        || end_ms <= start_ms
        || !valid_id(group)
        || !owner
            .split_once(':')
            .is_some_and(|(corp, user)| valid_id(corp) && valid_id(user) && !user.contains(':'))
    {
        return Err("钉钉群或读取范围无效".into());
    }
    let deadline = Instant::now() + Duration::from_secs(30);
    let budget = || {
        deadline
            .checked_duration_since(Instant::now())
            .map(|remaining| remaining.min(READ_TIMEOUT))
            .ok_or("核验钉钉群指令超时")
    };
    let history = [
        "--profile",
        owner,
        "chat",
        "+chat-messages",
        "--conversation-id",
        group,
        "--start",
        &boundary(start_ms)?,
        "--end",
        &boundary(end_ms)?,
        "--order",
        "asc",
        "--page-all",
        "--limit",
        "50",
        "--page-limit",
        "3",
        "--no-reactions",
        "-f",
        "json",
    ]
    .map(String::from);
    let page = run(program, &history, None, budget()?).map_err(|_| "钉钉群消息读取失败")?;
    if !page.success() {
        return Err("钉钉群消息读取失败".into());
    }
    let ids = candidates(&page.stdout, group)?;
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    if ids.len() > 20 {
        return Err("本时间段待核验的电脑指令过多".into());
    }
    let mut detail = Command::new(program);
    detail
        .args(["--profile", owner, "chat", "message", "list-by-ids", "--msg-ids"])
        .arg(ids.iter().map(String::as_str).collect::<Vec<_>>().join(","))
        .args(["-f", "json"]);
    // The native DWS projection can synthesize content from cleaned text. Its opt-in
    // lower-layer receipt is emitted only to this child's captured stderr, never logged.
    detail.env("DWS_DUMP_RAW", "1");
    let result = run_command(&mut detail, budget()?).map_err(|_| INVALID_DETAIL)?;
    if !result.success() {
        return Err(INVALID_DETAIL.into());
    }
    let raw = raw_commands(&result.stderr, &ids, owner, group, start_ms, end_ms)?;
    let mut checked = HashMap::new();
    let mut confirmed = Vec::new();
    for row in raw {
        let matches = checked.entry(row.sender_id.clone()).or_insert_with(|| {
            budget()
                .map_err(str::to_owned)
                .and_then(|timeout| sender_is_owner(program, owner, &row.sender_id, timeout))
        });
        if matches.as_ref() == Ok(&true) {
            confirmed.push(row);
        }
    }
    if confirmed.is_empty() && checked.values().any(Result::is_err) {
        return Err("通讯录未返回可核验的发送人身份".into());
    }
    Ok(confirmed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const START: i64 = 1_800_000_000_000;

    fn row() -> Value {
        json!({"openMessageId":"message","openConversationId":"group","senderOpenDingTalkId":"D-self",
            "createTime":START + 5,"messageType":"text","content":"/电脑 打开项目"})
    }

    fn rows(value: &Value) -> Vec<Incoming> {
        raw_commands(
            &format!("{RAW_DETAIL}{}", json!({"result":[value]})),
            &BTreeSet::from(["message".into()]),
            "corp:self",
            "group",
            START,
            START + 1000,
        )
        .unwrap()
    }

    #[test]
    fn only_complete_group_pages_supply_ids_to_the_detail_request() {
        let items = json!([
            {"messageId":"message","conversationId":"group","text":"/电脑 打开项目"},
            {"messageId":"foreign","conversationId":"other","text":"/电脑 打开项目"},
            {"messageId":"bad,id","conversationId":"group","text":"/电脑 打开项目"},
            {"messageId":"chat","conversationId":"group","text":"需要明天启动"},
        ]);
        let mut result = json!({"complete":true,"hasMore":false,"failures":[],"messages":items});
        assert_eq!(
            candidates(&result.to_string(), "group").unwrap(),
            BTreeSet::from(["message".into()])
        );
        result["hasMore"] = true.into();
        assert!(candidates(&result.to_string(), "group").is_err());
    }

    #[test]
    fn confirms_original_content_group_author_time_and_message_kind() {
        assert_eq!(rows(&row())[0].owner_command_sender, "D-self");
        for (key, value) in [
            ("senderOpenDingTalkId", json!(null)),
            ("openConversationId", json!("other")),
            ("senderUserId", json!("other")),
            ("createTime", json!(START - 1)),
            ("createTime", json!(START + 1000)),
            ("content", json!("/电脑 打开项目\n附注")),
            ("content", json!({"title":"/电脑 打开项目"})),
            ("content", json!("@其他人 /电脑 打开项目")),
            ("messageType", json!("card")),
            ("quotedMessage", json!({"content":"引用原文"})),
            ("forwardMessages", json!([{}])),
            ("isRecall", json!(true)),
            ("messageAiSendFlag", json!("DWS")),
        ] {
            let mut value_row = row();
            value_row[key] = value;
            assert!(rows(&value_row).is_empty(), "{key}");
        }
    }

    #[test]
    fn rendered_details_and_diagnostics_are_never_authority() {
        let direct = json!({"result":[row()]});
        let ids = BTreeSet::from(["message".into()]);
        for diagnostic in [
            direct.to_string(),
            format!("DWSRAW\tchat\tlist_messages\t{direct}"),
            format!("{RAW_DETAIL}{direct}\n{RAW_DETAIL}{direct}"),
        ] {
            assert!(raw_commands(&diagnostic, &ids, "corp:self", "group", START, START + 1000).is_err());
        }
    }
}
