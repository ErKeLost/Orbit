//! `dws`（钉钉官方 CLI）的接口：怎么找到它、怎么运行它、命令行怎么拼、输出怎么读。
//!
//! 命令形状来自对 `dws v1.0.71` 的 `--help` 核对：
//! * 监听：`dws event consume user_im_message_receive_at --flatten -f ndjson`，stderr 打
//!   `[event] ready` 之后才有事件；停机要用 SIGTERM 或关 stdin，不能 kill -9
//!   （会跳过退订、在服务端泄漏订阅）。
//! * 发送：`dws chat +messages-send --as user --group <cid> --markdown … --idempotency-key …`，
//!   或 `+messages-reply` 引用回复；非交互环境必须带 `--yes`。
//! * 历史：`dws chat +chat-messages --group <cid> --limit N -f json`。

use serde_json::Value;
use std::path::{Path, PathBuf};

use crate::channels::cli_process::{describe_failure, loose_object, Output};

use super::event::{self, EVENT_KEY};

pub(crate) const DWS_PACKAGE: &str = "dingtalk-workspace-cli";

/// 钉钉拒了一个用过的幂等键：多半是上一次其实已经发成功了。
pub(crate) fn is_duplicate_send(message: &str) -> bool {
    let lower = message.to_lowercase();
    lower.contains("repeated with uuid") || lower.contains("idempotency key") && lower.contains("repea") || message.contains("幂等键已使用")
}

/// `dws event status` 说一个订阅都没有了：监听还连着也收不到消息，得重建。
pub(crate) fn subscriptions_cleared(output: &str) -> bool {
    let compact = output.to_lowercase().replace([' ', '\n', '\t'], "");
    compact.contains("subscriptions:none") || compact.contains("subscriptions:0") || compact.contains("\"subscriptions\":[]") || compact.contains("\"subscriptions\":null")
}

/* ------------------------------------------------------------ 找到 dws */

#[derive(Debug)]
pub(crate) struct Resolved {
    pub path: PathBuf,
    /// Orbit 自己装的那份（在应用数据目录里）。
    pub managed: bool,
}

/// Orbit 自己装的 dws 放在哪：`<数据目录>/dingtalk/node_modules/dingtalk-workspace-cli/vendor/dws`。
/// 用 vendor 里的原生二进制，而不是 `.bin/dws` 那个 node 启动脚本——运行时不需要 node。
pub(crate) fn managed_prefix(data_dir: &Path) -> PathBuf {
    data_dir.join("dingtalk")
}

pub(crate) fn managed_package_dir(data_dir: &Path) -> PathBuf {
    managed_prefix(data_dir).join("node_modules").join(DWS_PACKAGE)
}

pub(crate) fn managed_binary(data_dir: &Path) -> PathBuf {
    let name = if cfg!(windows) { "dws.exe" } else { "dws" };
    managed_package_dir(data_dir).join("vendor").join(name)
}

/// Windows 上 `npm install -g` 会生成 `dws.cmd` / `dws.bat` 包装脚本。直接经 `cmd.exe` 启动会因
/// Rust CVE-2024-24576 拒绝带换行的参数，也会干扰工作目录，因此优先解包到 `vendor/dws.exe` 原生二进制。
#[cfg(any(windows, test))]
fn unwrap_windows_shim(path: PathBuf) -> PathBuf {
    let is_shim = path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"));
    if !is_shim {
        return path;
    }
    let Some(shim_dir) = path.parent() else {
        return path;
    };
    let mut candidates = vec![
        shim_dir.join("node_modules").join(DWS_PACKAGE).join("vendor").join("dws.exe"),
    ];
    if let Some(parent) = shim_dir.parent() {
        candidates.push(parent.join("node_modules").join(DWS_PACKAGE).join("vendor").join("dws.exe"));
        candidates.push(parent.join(DWS_PACKAGE).join("vendor").join("dws.exe"));
    }
    candidates.into_iter().find(|candidate| candidate.is_file()).unwrap_or(path)
}

pub(crate) fn resolve(configured: &str, data_dir: &Path) -> Result<Resolved, String> {
    let configured = configured.trim();
    if !configured.is_empty() {
        let path = PathBuf::from(configured);
        return if path.is_file() {
            #[cfg(windows)]
            let path = unwrap_windows_shim(path);
            Ok(Resolved { path, managed: false })
        } else {
            Err(format!("指定的 dws 路径不存在：{configured}"))
        };
    }
    let managed = managed_binary(data_dir);
    if managed.is_file() {
        return Ok(Resolved { path: managed, managed: true });
    }
    crate::github_inbox::resolve_gui_binary("dws")
        .map(|path| {
            #[cfg(windows)]
            let path = unwrap_windows_shim(path);
            Resolved { path, managed: false }
        })
        .ok_or_else(|| "没有找到 dws。可以在设置里一键安装，或自己安装：npm install -g dingtalk-workspace-cli".to_string())
}

/// `dws version` 输出里的 `Version:   v1.0.71`。
pub(crate) fn parse_version(stdout: &str) -> Option<String> {
    stdout.lines().find_map(|line| {
        let value = line.trim().strip_prefix("Version:")?.trim();
        (!value.is_empty()).then(|| value.to_string())
    })
}

pub(crate) fn npm_install_args(prefix: &Path) -> Vec<String> {
    vec![
        "install".into(),
        "--prefix".into(),
        prefix.to_string_lossy().into_owned(),
        DWS_PACKAGE.into(),
        "--no-fund".into(),
        "--no-audit".into(),
        "--loglevel=error".into(),
    ]
}

/* ------------------------------------------------------------ 命令行 */

fn with_profile(profile: &str, mut args: Vec<String>) -> Vec<String> {
    if !profile.is_empty() {
        args.splice(0..0, ["--profile".to_string(), profile.to_string()]);
    }
    args
}

pub(crate) fn listener_args(profile: &str) -> Vec<String> {
    with_profile(
        profile,
        ["event", "consume", EVENT_KEY, "--flatten", "-f", "ndjson"].map(String::from).to_vec(),
    )
}

pub(crate) fn status_args(profile: &str) -> Vec<String> {
    with_profile(profile, ["event", "status"].map(String::from).to_vec())
}

pub(crate) fn auth_status_args(profile: &str) -> Vec<String> {
    with_profile(profile, ["auth", "status", "-f", "json"].map(String::from).to_vec())
}

pub(crate) fn login_args(profile: &str) -> Vec<String> {
    with_profile(profile, ["auth", "login"].map(String::from).to_vec())
}

/// With no selector dws logs out *all* accounts. The caller supplies the verified owner.
pub(crate) fn logout_args(owner: &str) -> Vec<String> {
    with_profile(owner, ["auth", "logout", "--yes"].map(String::from).to_vec())
}

pub(crate) struct SendRequest<'a> {
    pub conversation_id: &'a str,
    pub message_id: &'a str,
    pub sender_id: &'a str,
    pub text: &'a str,
    /// 引用原消息回复；没有消息 id 时退回普通发送。
    pub quote: bool,
    pub at_sender: bool,
    pub ai_tag: bool,
    pub idempotency_key: &'a str,
    pub profile: &'a str,
}

/// 正文用 `--markdown=…` 或 `--content=…` 连写，前导 `-` 和换行属于正文。
///
/// 群里 @ 人：正文里要有 `<@openDingTalkId>` 占位符，同时用 `--at-open-dingtalk-ids`
/// 声明，钉钉才会渲染成真正的 @ 提及，两者缺一不可（dws 文档与实测一致）。
pub(crate) fn send_args(request: &SendRequest) -> Vec<String> {
    let mention = request.at_sender && !request.sender_id.is_empty();
    let quote = request.quote && !request.message_id.is_empty();
    let body = if mention {
        let separator = if quote { " " } else { "\n\n" };
        format!("<@{}>{separator}{}", request.sender_id, request.text)
    } else {
        request.text.to_string()
    };
    let mut args: Vec<String> = if quote {
        vec![
            "chat".into(),
            "+messages-reply".into(),
            "--group".into(),
            request.conversation_id.into(),
            "--message-id".into(),
            request.message_id.into(),
            format!("--content={body}"),
        ]
    } else {
        vec![
            "chat".into(),
            "+messages-send".into(),
            "--as".into(),
            "user".into(),
            "--group".into(),
            request.conversation_id.into(),
            format!("--markdown={body}"),
        ]
    };
    if mention {
        args.push("--at-open-dingtalk-ids".into());
        args.push(request.sender_id.into());
    }
    args.push("--idempotency-key".into());
    args.push(request.idempotency_key.into());
    if !request.ai_tag {
        args.push("--ai-tag=false".into());
    }
    args.extend(["--wait-delivery".into(), "-f".into(), "json".into()]);
    // dws resolves an openTaskId by polling the original task, without submitting again.
    args.push("--yes".into());
    with_profile(request.profile, args)
}

/// 出站媒体类型：按扩展名区分图片（走 `--markdown` 原生内联图文）、视频、音频与普通文件。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum MediaKind {
    Image,
    Video,
    Audio,
    File,
}

pub(crate) fn media_kind_for_name(name: &str) -> MediaKind {
    let ext = name
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp" => MediaKind::Image,
        "mp4" | "mov" | "webm" | "m4v" | "mkv" | "avi" => MediaKind::Video,
        "mp3" | "m4a" | "wav" | "ogg" | "aac" | "flac" | "amr" | "opus" => MediaKind::Audio,
        _ => MediaKind::File,
    }
}

/// 发一份附件（图片走 `--markdown` 原生内联图片预览；视频/音频/普通文件走 `--msg-type video|audio|file --file=`）。
///
/// dws 只收**工作目录内的相对路径**，所以调用方把 dws 的 cwd 设成文件所在目录，这里
/// 只传文件名。附件与正文互斥（一份附件一条消息），@ 也挂不上去：要说话就先发正文，再发附件。
pub(crate) struct SendFileRequest<'a> {
    pub conversation_id: &'a str,
    /// 工作目录内的文件名。
    pub name: &'a str,
    pub kind: MediaKind,
    pub ai_tag: bool,
    pub idempotency_key: &'a str,
    pub profile: &'a str,
}

pub(crate) fn send_file_args(request: &SendFileRequest) -> Vec<String> {
    let mut args: Vec<String> = match request.kind {
        MediaKind::Image => {
            // dws `--file` 仅支持 file/audio/video；个人身份原生图片需通过 `--markdown=![alt](<name>)` 自动上传内联渲染。
            let stem = request.name.rsplit_once('.').map_or(request.name, |(s, _)| s);
            let alt: String = stem
                .chars()
                .filter(|c| !matches!(c, '[' | ']' | '\r' | '\n'))
                .take(40)
                .collect();
            let alt = if alt.trim().is_empty() { "图片".to_string() } else { alt };
            vec![
                "chat".into(),
                "+messages-send".into(),
                "--as".into(),
                "user".into(),
                "--group".into(),
                request.conversation_id.into(),
                format!("--markdown=![{alt}](<{}>)", request.name),
                "--idempotency-key".into(),
                request.idempotency_key.into(),
                "--wait-delivery".into(),
                "-f".into(),
                "json".into(),
                "--yes".into(),
            ]
        }
        MediaKind::Video | MediaKind::Audio | MediaKind::File => {
            let msg_type = match request.kind {
                MediaKind::Video => "video",
                MediaKind::Audio => "audio",
                MediaKind::File | MediaKind::Image => "file",
            };
            vec![
                "chat".into(),
                "+messages-send".into(),
                "--as".into(),
                "user".into(),
                "--group".into(),
                request.conversation_id.into(),
                "--msg-type".into(),
                msg_type.into(),
                format!("--file={}", request.name),
                "--idempotency-key".into(),
                request.idempotency_key.into(),
                "-f".into(),
                "json".into(),
                // dws 只对文本与引用回复给投递回执，文件/视频/音频消息用返回的 messageId 作依据。
                "--yes".into(),
            ]
        }
    };
    if !request.ai_tag {
        args.push("--ai-tag=false".into());
    }
    with_profile(request.profile, args)
}

/// 文件消息的 messageId：`{"messageId":"…"}`，或在 `data` / `result` 里。
///
/// 拿不到就返回 None——调用方要把它当成「已提交但回执待核对」，不能当失败重发。
pub(crate) fn sent_file_id(stdout: &str, conversation: &str) -> Option<String> {
    let value = loose_object(stdout)?;
    if value.get("success") == Some(&Value::Bool(false)) || value.get("ok") == Some(&Value::Bool(false)) {
        return None;
    }
    let envelopes = [Some(&value), value.get("data"), value.get("result")];
    for receipt in envelopes.into_iter().flatten() {
        if receipt
            .get("conversationId")
            .and_then(Value::as_str)
            .is_some_and(|id| id != conversation)
        {
            return None;
        }
        let Some(object) = receipt.as_object() else { continue };
        let id = string_of(object, &["messageId", "openMessageId", "msgId"]);
        if !id.is_empty() {
            return Some(id);
        }
    }
    None
}

pub(crate) fn context_args(conversation_id: &str, limit: u32, profile: &str) -> Vec<String> {
    with_profile(
        profile,
        vec![
            "chat".into(),
            "+chat-messages".into(),
            "--group".into(),
            conversation_id.into(),
            "--limit".into(),
            limit.to_string(),
            "-f".into(),
            "json".into(),
        ],
    )
}

/// 我加入的群（`chat +my-groups`）：设置页绑定群时不用手抄 openConversationId。
pub(crate) fn groups_args(profile: &str) -> Vec<String> {
    with_profile(profile, vec!["chat".into(), "+my-groups".into(), "--page-all".into(), "-f".into(), "json".into()])
}

/* ------------------------------------------------------------ 输出 */

#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Group {
    pub conversation_id: String,
    pub title: String,
}

/// `+my-groups` 的输出：`{"count":n,"groups":[{conversationId,name,…}]}`；也认 `items` / `data`。
pub(crate) fn parse_groups(stdout: &str) -> Vec<Group> {
    let Some(value) = loose_object(stdout) else { return Vec::new(); };
    let items: &[Value] = ["groups", "items", "data", "result"]
        .iter()
        .find_map(|key| value.get(key)?.as_array())
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    items
        .iter()
        .filter_map(|item| {
            let object = item.as_object()?;
            let id = string_of(object, &["conversationId", "openConversationId", "conversation_id", "id"]);
            let title = string_of(object, &["name", "title", "conversationName", "conversationTitle", "group_name"]);
            (!id.is_empty()).then_some(Group { conversation_id: id, title })
        })
        .collect()
}

pub(crate) use crate::channels::ContextMessage;

fn string_of(object: &serde_json::Map<String, Value>, keys: &[&str]) -> String {
    keys.iter()
        .find_map(|key| object.get(*key).and_then(Value::as_str).map(str::trim).filter(|text| !text.is_empty()))
        .unwrap_or_default()
        .to_string()
}

fn message_array(value: &Value) -> Option<&Vec<Value>> {
    if let Some(array) = value.as_array() {
        return Some(array);
    }
    for pointer in ["/messages", "/data/messages", "/result/messages", "/items", "/data/items", "/data", "/result"] {
        if let Some(array) = value.pointer(pointer).and_then(Value::as_array) {
            return Some(array);
        }
    }
    None
}

/// 读 `+chat-messages` 的 JSON。字段名不是我们定的，所以尽量宽松；认不出来就返回空——
/// 上下文只是锦上添花，不该因此让回答失败。
pub(crate) fn parse_context(stdout: &str, exclude_message_id: &str, limit: usize) -> Vec<ContextMessage> {
    let Some(start) = stdout.find(['{', '[']) else {
        return Vec::new();
    };
    let tail = &stdout[start..];
    let Ok(value) = serde_json::from_str::<Value>(tail.trim()).or_else(|_| {
        let end = tail.rfind(['}', ']']).ok_or(())?;
        serde_json::from_str::<Value>(&tail[..=end]).map_err(|_| ())
    }) else {
        return Vec::new();
    };
    let Some(items) = message_array(&value) else {
        return Vec::new();
    };
    let message_ids = ["messageId", "message_id", "openMessageId", "open_message_id", "openMsgId", "msgId", "msg_id"];
    let mut messages: Vec<ContextMessage> = items
        .iter()
        .filter_map(Value::as_object)
        .filter(|object| {
            let id = string_of(object, &message_ids);
            exclude_message_id.is_empty() || id != exclude_message_id
        })
        .filter_map(|object| {
            let text = ["text", "content", "markdown", "message"]
                .iter()
                .find_map(|key| object.get(*key).map(event::extract_text).filter(|text| !text.is_empty()))?;
            let sender = string_of(object, &["senderName", "sender_name", "senderNick", "sender_nick", "sender", "name"]);
            let at = ["createTime", "create_time", "time", "gmtCreate", "timestamp"]
                .iter()
                .find_map(|key| object.get(*key).and_then(event::time_millis));
            let message_id = string_of(object, &message_ids);
            Some(ContextMessage { sender, text, at, highlight: false, message_id })
        })
        .collect();
    // 接口默认由新到旧；统一成由旧到新，读起来才是一段对话。
    if let (Some(first), Some(last)) = (messages.first().and_then(|m| m.at), messages.last().and_then(|m| m.at)) {
        if first > last {
            messages.reverse();
        }
    }
    let skip = messages.len().saturating_sub(limit);
    messages.drain(..skip);
    messages
}

pub(crate) struct AuthStatus {
    pub authenticated: bool,
    /// 稳定账号在所属组织中的 profile，来自鉴权回执。
    pub owner_profile: String,
    pub message: String,
    /// 「张三 · 某公司」；dws 没给就空。
    pub who: String,
    /// 登录人自己的名字；用来识别「这条是用户自己发的」。
    pub user_name: String,
}

pub(crate) fn parse_auth_status(output: &Output) -> AuthStatus {
    let value = loose_object(&output.stdout).or_else(|| loose_object(&output.stderr));
    let Some(value) = value else {
        return AuthStatus { authenticated: false, owner_profile: String::new(), message: describe_failure(output), who: String::new(), user_name: String::new() };
    };
    let authenticated = value.get("authenticated").and_then(Value::as_bool).unwrap_or(false);
    let message = value.get("message").and_then(Value::as_str).unwrap_or_default().trim().to_string();
    let pick = |keys: &[&str]| {
        keys.iter()
            .find_map(|key| value.get(*key).or_else(|| value.pointer(&format!("/profile/{key}"))).and_then(Value::as_str))
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(String::from)
    };
    let user_name = pick(&["userName", "user_name", "nick", "name"]).unwrap_or_default();
    let who = [Some(user_name.clone()), pick(&["corpName", "corp_name", "orgName", "org"])].into_iter().flatten().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" · ");
    let single_id = |id: &str| !id.contains([':', ',']) && !id.chars().any(char::is_control);
    let owner_profile = match (authenticated, pick(&["corp_id", "corpId"]), pick(&["user_id", "userId"])) {
        (true, Some(corp), Some(user)) if single_id(&corp) && single_id(&user) => format!("{corp}:{user}"),
        _ => String::new(),
    };
    AuthStatus { authenticated, owner_profile, message, who, user_name }
}

/* ------------------------------------------------------------ 停机 */

#[cfg(test)]
mod tests {
    use super::*;
    fn request<'a>() -> SendRequest<'a> {
        SendRequest {
            conversation_id: "cidABC",
            message_id: "msg1",
            sender_id: "u123",
            text: "已经修复了",
            quote: false,
            at_sender: true,
            ai_tag: true,
            idempotency_key: "orbit-dingtalk-r1",
            profile: "",
        }
    }
    #[test]
    fn the_listener_subscribes_to_at_me_only_with_flattened_ndjson() {
        assert_eq!(
            listener_args(""),
            ["event", "consume", "user_im_message_receive_at", "--flatten", "-f", "ndjson"]
        );
        assert_eq!(
            listener_args("corp1:user1")[..2],
            ["--profile".to_string(), "corp1:user1".to_string()]
        );
        assert_eq!(status_args("p"), ["--profile", "p", "event", "status"]);
    }
    #[test]
    fn a_markdown_send_names_the_group_the_identity_and_an_idempotency_key() {
        let args = send_args(&request());
        assert_eq!(args[..2], ["chat", "+messages-send"]);
        assert!(args.windows(2).any(|w| w == ["--as", "user"]));
        assert!(args.windows(2).any(|w| w == ["--group", "cidABC"]));
        assert!(args.contains(&"--markdown=<@u123>\n\n已经修复了".to_string()), "mention is on its own paragraph: {args:?}");
        assert!(args.windows(2).any(|w| w == ["--at-open-dingtalk-ids", "u123"]));
        assert!(args.windows(2).any(|w| w == ["--idempotency-key", "orbit-dingtalk-r1"]));
        assert_eq!(args.last().map(String::as_str), Some("--yes"));
        assert!(!args.iter().any(|a| a == "--ai-tag=false"), "an automatic reply keeps the AI badge");
    }
    #[test]
    fn only_a_delivered_receipt_for_the_current_send_counts() {
        let mut receipt = serde_json::json!({"deliveryStatus":"delivered", "openMessageId":"out-1", "conversationId":"group", "idempotencyKey":"key"});
        let check = |value: &Value| delivery_id(&value.to_string(), "group", "key");
        assert_eq!(check(&serde_json::json!({"ok":true,"data":receipt})).as_deref(), Some("out-1"));
        assert!(delivery_id(&receipt.to_string(), "other", "key").is_none());
        assert!(delivery_id(&receipt.to_string(), "group", "prior").is_none());
        receipt["deliveryStatus"] = serde_json::json!("unknown");
        assert!(check(&receipt).is_none());
        assert!(check(&serde_json::json!({"openTaskId":"task", "referencedMessage":{"messageId":"quoted"}})).is_none());
    }

    #[test]
    fn a_confirmed_reply_drops_the_ai_badge() {
        let args = send_args(&SendRequest { ai_tag: false, ..request() });
        assert!(args.contains(&"--ai-tag=false".to_string()));
    }
    #[test]
    fn mentioning_the_sender_is_optional_and_needs_an_id() {
        let off = send_args(&SendRequest { at_sender: false, ..request() });
        assert!(off.contains(&"--markdown=已经修复了".to_string()));
        assert!(!off.contains(&"--at-open-dingtalk-ids".to_string()));
        let anonymous = send_args(&SendRequest { sender_id: "", ..request() });
        assert!(!anonymous.contains(&"--at-open-dingtalk-ids".to_string()));
        assert!(anonymous.contains(&"--markdown=已经修复了".to_string()));
    }
    #[test]
    fn a_quote_reply_cites_the_message_and_falls_back_without_one() {
        let args = send_args(&SendRequest { quote: true, ..request() });
        assert_eq!(args[..2], ["chat", "+messages-reply"]);
        assert!(args.windows(2).any(|w| w == ["--message-id", "msg1"]));
        assert!(args.contains(&"--content=<@u123> 已经修复了".to_string()));
        let fallback = send_args(&SendRequest { quote: true, message_id: "", ..request() });
        assert_eq!(fallback[..2], ["chat", "+messages-send"]);
        assert!(fallback.iter().any(|arg| arg.starts_with("--markdown=")));
    }
    #[test]
    fn hostile_text_cannot_become_another_flag() {
        let args = send_args(&SendRequest { text: "--yes\n--as bot --group evil", at_sender: false, ..request() });
        let text_args: Vec<&String> = args.iter().filter(|a| a.starts_with("--markdown=")).collect();
        assert_eq!(text_args.len(), 1);
        assert!(text_args[0].contains("--as bot --group evil"));
        assert_eq!(args.iter().filter(|a| a.as_str() == "--as").count(), 1, "only our own --as");
    }
    #[test]
    fn a_profile_goes_in_front_of_every_command() {
        let args = send_args(&SendRequest { profile: "corp:me", ..request() });
        assert_eq!(args[..2], ["--profile", "corp:me"]);
        assert_eq!(context_args("cid", 5, "corp:me")[..2], ["--profile", "corp:me"]);
    }

    #[test]
    fn media_kind_and_send_file_args_route_images_videos_audio_and_files_correctly() {
        assert_eq!(media_kind_for_name("对比截图 (1).PNG"), MediaKind::Image);
        assert_eq!(media_kind_for_name("recording.mp4"), MediaKind::Video);
        assert_eq!(media_kind_for_name("demo.mov"), MediaKind::Video);
        assert_eq!(media_kind_for_name("voice.m4a"), MediaKind::Audio);
        assert_eq!(media_kind_for_name("report.pdf"), MediaKind::File);

        let img = send_file_args(&SendFileRequest {
            conversation_id: "cid1",
            name: "对比截图 (1).png",
            kind: MediaKind::Image,
            ai_tag: true,
            idempotency_key: "k-img",
            profile: "corp:me",
        });
        assert!(img.contains(&"--markdown=![对比截图 (1)](<对比截图 (1).png>)".to_string()), "{img:?}");
        assert!(img.contains(&"--wait-delivery".to_string()));
        assert!(!img.contains(&"--msg-type".to_string()));

        let vid = send_file_args(&SendFileRequest {
            conversation_id: "cid1",
            name: "demo.mp4",
            kind: MediaKind::Video,
            ai_tag: true,
            idempotency_key: "k-vid",
            profile: "corp:me",
        });
        assert!(vid.windows(2).any(|w| w == ["--msg-type", "video"]), "{vid:?}");
        assert!(vid.contains(&"--file=demo.mp4".to_string()));

        let aud = send_file_args(&SendFileRequest {
            conversation_id: "cid1",
            name: "note.mp3",
            kind: MediaKind::Audio,
            ai_tag: false,
            idempotency_key: "k-aud",
            profile: "",
        });
        assert!(aud.windows(2).any(|w| w == ["--msg-type", "audio"]), "{aud:?}");
        assert!(aud.contains(&"--ai-tag=false".to_string()));
    }
    #[test]
    fn history_is_read_from_the_group_as_json() {
        assert_eq!(
            context_args("cidABC", 8, ""),
            ["chat", "+chat-messages", "--group", "cidABC", "--limit", "8", "-f", "json"]
        );
    }
    #[test]
    fn duplicate_sends_and_cleared_subscriptions_are_recognised() {
        assert!(is_duplicate_send("sendPersonalMessageByServerPush error: Request is repeated with uuid 'x'"));
        assert!(is_duplicate_send("该幂等键已使用"));
        assert!(!is_duplicate_send("群不存在"));
        assert!(subscriptions_cleared("Subscriptions: none\n"));
        assert!(subscriptions_cleared("subscriptions:none"));
        assert!(!subscriptions_cleared("Subscriptions: 1 active"));
    }
    #[test]
    fn the_version_comes_from_dws_version_output() {
        let text = "Version:        v1.0.71\nEdition:        open\nBuild:          2026-12-03T02:51:35Z\n";
        assert_eq!(parse_version(text).as_deref(), Some("v1.0.71"));
        assert_eq!(parse_version("nothing here"), None);
    }
    #[test]
    fn auth_status_is_read_from_the_json_dws_prints() {
        let out = Output { code: Some(0), stdout: r#"{"success":true,"authenticated":false,"message":"未登录"}"#.into(), stderr: String::new(), timed_out: false };
        let status = parse_auth_status(&out);
        assert!(!status.authenticated);
        assert_eq!(status.message, "未登录");
        let logged = Output { code: Some(0), stdout: r#"{"authenticated":true,"userName":"张三","corpName":"某某公司"}"#.into(), stderr: String::new(), timed_out: false };
        let status = parse_auth_status(&logged);
        assert!(status.authenticated);
        assert_eq!(status.who, "张三 · 某某公司");
        let garbage = Output { code: Some(1), stdout: "boom".into(), stderr: String::new(), timed_out: false };
        assert!(!parse_auth_status(&garbage).authenticated);
    }
    #[test]
    fn history_parsing_is_tolerant_of_shape_and_orders_oldest_first() {
        let newest_first = r#"{"success":true,"messages":[
            {"messageId":"m3","senderName":"王五","text":"那就这样","createTime":"2027-01-15 08:03:00"},
            {"messageId":"m2","senderName":"李四","text":"在 src/a.ts","createTime":"2027-01-15 08:02:00"},
            {"messageId":"m1","senderName":"张三","text":"报错在哪","createTime":"2027-01-15 08:01:00"}]}"#;
        let messages = parse_context(newest_first, "", 10);
        assert_eq!(messages.iter().map(|m| m.sender.as_str()).collect::<Vec<_>>(), ["张三", "李四", "王五"]);
        assert!(messages[0].at.unwrap() < messages[2].at.unwrap());

        // 触发这次回答的那条消息不重复放进上下文。
        let without = parse_context(newest_first, "m3", 10);
        assert_eq!(without.len(), 2);
        assert!(without.iter().all(|m| m.text != "那就这样"));

        // 只留最近几条。
        assert_eq!(parse_context(newest_first, "", 2).len(), 2);
        assert_eq!(parse_context(newest_first, "", 2)[1].sender, "王五");

        // 别的包装形状、别的字段名。
        let wrapped = r#"{"data":{"messages":[{"message_id":"a","sender_nick":"甲","content":{"text":"你好"},"create_time":1799999990}]}}"#;
        let parsed = parse_context(wrapped, "", 5);
        assert_eq!(parsed, vec![ContextMessage { sender: "甲".into(), text: "你好".into(), at: Some(1_799_999_990_000), message_id: "a".into(), ..Default::default() }]);
        let bare = r#"[{"sender":"乙","text":"hi"}]"#;
        assert_eq!(parse_context(bare, "", 5)[0].sender, "乙");
    }
    #[test]
    fn history_that_cannot_be_read_is_simply_empty() {
        assert!(parse_context("", "", 5).is_empty());
        assert!(parse_context("not json", "", 5).is_empty());
        assert!(parse_context(r#"{"success":true}"#, "", 5).is_empty());
        assert!(parse_context(r#"{"messages":[{"messageId":"x"}]}"#, "", 5).is_empty(), "a message without text is dropped");
    }
    #[test]
    fn the_managed_install_lives_under_the_app_data_dir_and_uses_the_native_binary() {
        let data = Path::new("/data/orbit");
        let binary = managed_binary(data);
        assert!(binary.starts_with("/data/orbit/dingtalk/node_modules/dingtalk-workspace-cli/vendor"));
        assert!(!binary.to_string_lossy().contains(".bin"), "not the node launcher script");
        let prefix = managed_prefix(data);
        let args = npm_install_args(&prefix);
        assert!(args.windows(2).any(|w| w == ["--prefix", prefix.to_string_lossy().as_ref()]));
        assert!(args.contains(&DWS_PACKAGE.to_string()));
    }

    #[test]
    fn windows_cmd_shim_unwraps_to_vendor_native_binary() {
        let dir = std::env::temp_dir().join(format!("orbit-dws-shim-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let npm_dir = dir.join("npm");
        let shim = npm_dir.join("dws.cmd");
        let vendor = npm_dir.join("node_modules").join(DWS_PACKAGE).join("vendor").join("dws.exe");
        std::fs::create_dir_all(vendor.parent().unwrap()).unwrap();
        std::fs::write(&shim, "@ECHO off\r\n").unwrap();
        // Without vendor/dws.exe present, keep the shim as-is.
        assert_eq!(unwrap_windows_shim(shim.clone()), shim);
        std::fs::write(&vendor, b"MZ").unwrap();
        assert_eq!(unwrap_windows_shim(shim), vendor);

        // Also check <shim_dir>/../node_modules/dingtalk-workspace-cli/vendor/dws.exe
        let bin_dir = dir.join("prefix").join("bin");
        let bin_shim = bin_dir.join("dws.BAT");
        let parent_vendor = dir.join("prefix").join("node_modules").join(DWS_PACKAGE).join("vendor").join("dws.exe");
        std::fs::create_dir_all(&bin_dir).unwrap();
        std::fs::create_dir_all(parent_vendor.parent().unwrap()).unwrap();
        std::fs::write(&bin_shim, "@ECHO off\r\n").unwrap();
        std::fs::write(&parent_vendor, b"MZ").unwrap();
        assert_eq!(unwrap_windows_shim(bin_shim), parent_vendor);
        let _ = std::fs::remove_dir_all(&dir);
    }
    #[test]
    fn resolution_prefers_an_explicit_path_then_the_managed_copy() {
        let dir = std::env::temp_dir().join(format!("orbit-dws-resolve-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let explicit = dir.join("custom-dws");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(&explicit, "").unwrap();
        let resolved = resolve(explicit.to_str().unwrap(), &dir).unwrap();
        assert!(!resolved.managed);
        assert_eq!(resolved.path, explicit);
        // 手动指定了却不存在：明确报错，而不是悄悄换一个。
        assert!(resolve("/no/such/dws", &dir).unwrap_err().contains("不存在"));
        // 装在应用目录里的那份。
        let managed = managed_binary(&dir);
        std::fs::create_dir_all(managed.parent().unwrap()).unwrap();
        std::fs::write(&managed, "").unwrap();
        let resolved = resolve("", &dir).unwrap();
        assert!(resolved.managed);
        assert_eq!(resolved.path, managed);
        let _ = std::fs::remove_dir_all(&dir);
    }
    #[test]
    fn group_lists_are_read_from_whatever_shape_dws_prints() {
        let groups = parse_groups(r#"{"count":2,"groups":[{"conversationId":"cidA","name":"后端组","memberCount":12},{"conversationId":"cidB","title":"产品群"}],"pagesFetched":1}"#);
        assert_eq!(groups.len(), 2);
        assert_eq!((groups[0].conversation_id.as_str(), groups[0].title.as_str()), ("cidA", "后端组"));
        assert_eq!(groups[1].title, "产品群");
        assert_eq!(groups_args(""), ["chat", "+my-groups", "--page-all", "-f", "json"]);
        assert!(parse_groups("not json").is_empty());
        assert!(parse_groups("} broken {").is_empty());
        assert!(parse_context("] broken [", "", 4).is_empty());
    }
}

/// `--wait-delivery` emits this payload directly or in the unified result envelope.
/// A task ID, an unknown status or the ID of the quoted message is not a receipt.
pub(crate) fn delivery_id(stdout: &str, conversation: &str, key: &str) -> Option<String> {
    let value = loose_object(stdout)?;
    if value.get("success") == Some(&Value::Bool(false)) || value.get("ok") == Some(&Value::Bool(false)) { return None; }
    let envelopes = [Some(&value), value.get("data"), value.get("result")];
    for receipt in envelopes.into_iter().flatten() {
        if receipt.get("deliveryStatus").and_then(Value::as_str) == Some("delivered")
            && receipt.get("conversationId").and_then(Value::as_str) == Some(conversation)
            && receipt.get("idempotencyKey").and_then(Value::as_str) == Some(key) {
            return receipt.get("openMessageId")?.as_str().map(str::trim).filter(|id| !id.is_empty()).map(str::to_owned);
        }
    }
    None
}
