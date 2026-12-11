//! `douyin-open-cli`（抖音开放 CLI）的接口：怎么找到它、命令行怎么拼、输出怎么读。
//!
//! 命令形状来自对 `douyin-open-cli 1.0.3` 的 `--help` 核对：
//! * 输出统一是 JSON 信封 `{"ok":bool,"data":…,"error":{"code","message","retryable"},"meta":…}`；
//!   业务数据在 `data` 里原样透传服务端 JSON——**响应字段文档没写**，所以下面的解析器
//!   对 PascalCase / snake_case 都认，首次轮询会把结构记进日志。
//! * 登录是非阻塞的：`auth login --begin` 返回二维码 PNG 路径，再按 `retry_after_seconds`
//!   轮询 `auth login --complete`；`auth status` 只看本地票据。
//! * 评论：`comment list --video-id ID --page-size 20`、`comment reply --video-id ID
//!   --comment-id ID --text … --yes`。ID 都是正整数（64 位）。写入没有幂等键：超时或
//!   `WRITE_OUTCOME_UNKNOWN` 不能自动重发。

use serde::Serialize;
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::channels::cli_process::{self, Output};

pub(crate) const CLI_NAME: &str = "douyin-open-cli";
const VERSION_URL: &str = "https://open.douyin.com/api/douyin/v1/cli/version/";
const RELEASE_BASE: &str = "https://lf-aihub.douyinpic.com/obj/developer/douyin-open-cli";

/* ------------------------------------------------------------ 找到 CLI */

#[derive(Debug)]
pub(crate) struct Resolved {
    pub path: PathBuf,
    /// Orbit 自己装的那份（在应用数据目录里）。
    pub managed: bool,
}

pub(crate) fn cli_binary_name() -> &'static str {
    if cfg!(windows) {
        "douyin-open-cli.exe"
    } else {
        CLI_NAME
    }
}

pub(crate) fn managed_bin(data_dir: &Path) -> PathBuf {
    data_dir.join("douyin").join("bin").join(cli_binary_name())
}

pub(crate) fn default_user_bin() -> PathBuf {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map_or_else(
            || PathBuf::from(".local").join("bin").join(cli_binary_name()),
            |home| PathBuf::from(home).join(".local").join("bin").join(cli_binary_name()),
        )
}

#[cfg(any(windows, test))]
fn prefer_windows_exe(path: PathBuf) -> PathBuf {
    let is_wrapper = path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"));
    if is_wrapper {
        let exe = path.with_extension("exe");
        if exe.is_file() {
            return exe;
        }
    }
    path
}

/// 配置里写的路径 → Orbit 自己装的 → 官方安装脚本的默认位置 → PATH。
pub(crate) fn resolve(configured: &str, data_dir: &Path) -> Result<Resolved, String> {
    let configured = configured.trim();
    if !configured.is_empty() {
        let path = PathBuf::from(configured);
        return if path.is_file() {
            #[cfg(windows)]
            let path = prefer_windows_exe(path);
            Ok(Resolved { path, managed: false })
        } else {
            Err(format!("配置的 douyin-open-cli 路径不存在：{configured}"))
        };
    }
    let managed = managed_bin(data_dir);
    if managed.is_file() {
        return Ok(Resolved { path: managed, managed: true });
    }
    let user = default_user_bin();
    if user.is_file() {
        return Ok(Resolved { path: user, managed: false });
    }
    let resolved = if cfg!(windows) {
        crate::github_inbox::resolve_gui_binary("douyin-open-cli.exe")
            .or_else(|| crate::github_inbox::resolve_gui_binary(CLI_NAME))
            .map(|path| {
                #[cfg(windows)]
                let path = prefer_windows_exe(path);
                path
            })
    } else {
        crate::github_inbox::resolve_gui_binary(CLI_NAME)
    };
    match resolved {
        Some(path) => Ok(Resolved { path, managed: false }),
        None => Err("没有找到 douyin-open-cli。可以在这里安装一份到 Orbit，或自己运行官方安装脚本".into()),
    }
}

/* ------------------------------------------------------------ 参数 */

pub(crate) fn version_args() -> Vec<String> {
    vec!["--version".into()]
}
pub(crate) fn auth_status_args() -> Vec<String> {
    vec!["auth".into(), "status".into(), "--output".into(), "json".into()]
}
pub(crate) fn login_begin_args() -> Vec<String> {
    vec!["auth".into(), "login".into(), "--begin".into()]
}
pub(crate) fn login_complete_args() -> Vec<String> {
    vec!["auth".into(), "login".into(), "--complete".into()]
}
pub(crate) fn logout_args() -> Vec<String> {
    vec!["auth".into(), "logout".into()]
}
pub(crate) fn comments_args(video_id: &str, page_size: u32, page_token: &str) -> Vec<String> {
    vec!["comment".into(), "list".into(), "--video-id".into(), video_id.into(), "--page-size".into(), page_size.to_string(), "--page-token".into(), page_token.into()]
}
pub(crate) fn replies_args(video_id: &str, comment_id: &str, page_size: u32) -> Vec<String> {
    vec!["comment".into(), "reply-list".into(), "--video-id".into(), video_id.into(), "--comment-id".into(), comment_id.into(), "--page-size".into(), page_size.to_string()]
}
/// 回复一条一级评论。正文走 `--text-file -`（stdin）不安全：`run` 把 stdin 接空；所以走参数，
/// 参数里的换行和引号由 `Command` 原样传递，不会变成另一个 flag（正文不以 `-` 开头即可）。
pub(crate) fn reply_args(video_id: &str, comment_id: &str, text: &str) -> Vec<String> {
    vec!["comment".into(), "reply".into(), "--video-id".into(), video_id.into(), "--comment-id".into(), comment_id.into(), "--text".into(), text.into(), "--yes".into()]
}
pub(crate) fn videos_args(count: u32) -> Vec<String> {
    vec!["video".into(), "list".into(), "--count".into(), count.to_string()]
}
pub(crate) fn video_text_args(video_id: &str) -> Vec<String> {
    vec!["video".into(), "text".into(), "--video-id".into(), video_id.into()]
}

/// 评论正文不能以 `-` 开头，否则会被当成 flag；前面补个空格就够了。
pub(crate) fn safe_text(text: &str) -> String {
    if text.trim_start().starts_with('-') {
        format!(" {}", text)
    } else {
        text.to_string()
    }
}

/* ------------------------------------------------------------ 信封 */

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CliError {
    pub code: String,
    pub message: String,
    pub retryable: bool,
    pub log_id: String,
    /// 写入结果不确定：可能已经发出去了。不能自动重发。
    pub outcome_unknown: bool,
}

pub(crate) type Envelope = Result<Value, CliError>;

/// 读 `{"ok","data","error"}` 信封；没有 `ok` 字段的 JSON 当成裸的 `data`。
pub(crate) fn parse_envelope(output: &Output) -> Envelope {
    if output.timed_out {
        return Err(CliError { code: "TIMEOUT".into(), message: "douyin-open-cli 命令执行超时".into(), retryable: true, log_id: String::new(), outcome_unknown: true });
    }
    let Some(value) = cli_process::loose_object(&output.stdout).or_else(|| cli_process::loose_object(&output.stderr)) else {
        let message = cli_process::describe_failure(output);
        return Err(CliError { code: "NON_JSON".into(), message, retryable: false, log_id: String::new(), outcome_unknown: !output.success() });
    };
    let ok = value.get("ok").and_then(Value::as_bool);
    match ok {
        Some(true) => Ok(value.get("data").cloned().unwrap_or(Value::Null)),
        Some(false) => {
            let error = value.get("error").cloned().unwrap_or(Value::Null);
            let data = value.get("data").cloned().unwrap_or(Value::Null);
            let write_outcome = string_at(&data, &["write_outcome", "writeOutcome"]).map(|text| text.to_lowercase()).unwrap_or_default();
            Err(CliError {
                code: string_at(&error, &["code"]).unwrap_or_default(),
                message: string_at(&error, &["message", "msg"]).unwrap_or_else(|| "douyin-open-cli 返回了失败".into()),
                retryable: error.get("retryable").and_then(Value::as_bool).unwrap_or(false),
                log_id: string_at(&error, &["log_id", "logid"]).or_else(|| string_at(&data, &["log_id", "logid"])).unwrap_or_default(),
                outcome_unknown: write_outcome.contains("unknown"),
            })
        }
        None => Ok(value),
    }
}

fn string_at(value: &Value, keys: &[&str]) -> Option<String> {
    let object = value.as_object()?;
    keys.iter().find_map(|key| object.get(*key).and_then(Value::as_str).map(str::trim).filter(|text| !text.is_empty()).map(String::from))
}

fn pick_string(object: &Map<String, Value>, keys: &[&str]) -> String {
    keys.iter().find_map(|key| object.get(*key).and_then(Value::as_str).map(str::trim).filter(|text| !text.is_empty()).map(String::from)).unwrap_or_default()
}

/// 64 位整数 ID 以数字形式回来时 serde_json 会丢精度（它按 f64 读大数），所以数字一律从原文取。
fn pick_id(object: &Map<String, Value>, keys: &[&str]) -> String {
    for key in keys {
        match object.get(*key) {
            Some(Value::String(text)) if !text.trim().is_empty() => return text.trim().to_string(),
            Some(Value::Number(number)) => return number.to_string(),
            _ => {}
        }
    }
    String::new()
}

fn pick_time_ms(object: &Map<String, Value>, keys: &[&str]) -> Option<i64> {
    for key in keys {
        match object.get(*key) {
            Some(Value::Number(number)) => {
                let raw = number.to_string();
                let parsed = raw.parse::<i64>().unwrap_or(0);
                // 10 位是秒，13 位是毫秒。
                return Some(if parsed < 100_000_000_000 { parsed * 1000 } else { parsed });
            }
            Some(Value::String(text)) => {
                if let Ok(parsed) = text.trim().parse::<i64>() {
                    return Some(if parsed < 100_000_000_000 { parsed * 1000 } else { parsed });
                }
            }
            _ => {}
        }
    }
    None
}

/// 在 `data` 和它的一层子对象里找名为 `keys` 之一的数组，把里面的对象都拿出来。
fn items_of(data: &Value, keys: &[&str]) -> Vec<Map<String, Value>> {
    fn arrays_in<'a>(object: &'a Map<String, Value>, keys: &[&str]) -> Vec<&'a Vec<Value>> {
        keys.iter().filter_map(|key| object.get(*key).and_then(Value::as_array)).collect()
    }
    let mut found: Vec<&Vec<Value>> = Vec::new();
    if let Some(object) = data.as_object() {
        found.extend(arrays_in(object, keys));
        for nested in object.values().filter_map(Value::as_object) {
            found.extend(arrays_in(nested, keys));
        }
    }
    found.into_iter().flatten().filter_map(|item| item.as_object().cloned()).collect()
}

/* ------------------------------------------------------------ 解析 */

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AuthStatus {
    pub logged_in: bool,
    pub credential_status: String,
    pub open_id: String,
    pub missing_scopes: Vec<String>,
    /// 有没有回评论的权限（`douyin_comment_write`）。
    pub can_reply: bool,
    /// 有没有投稿权限（`video.create`）。
    pub can_publish: bool,
    pub message: String,
    /// 没拿到登录态（CLI 出错 / 超时）：和「没登录」区分开。
    pub failed: bool,
}

pub(crate) fn parse_auth_status(envelope: Envelope) -> AuthStatus {
    match envelope {
        Ok(data) => {
            let object = data.as_object().cloned().unwrap_or_default();
            let missing_scopes: Vec<String> = ["missing_scopes", "missingScopes"]
                .iter()
                .find_map(|key| object.get(*key).and_then(Value::as_array))
                .map(|items| items.iter().filter_map(Value::as_str).map(String::from).collect())
                .unwrap_or_default();
            AuthStatus {
                logged_in: object.get("logged_in").and_then(Value::as_bool).unwrap_or(false),
                credential_status: pick_string(&object, &["credential_status", "credentialStatus"]),
                open_id: pick_string(&object, &["open_id", "openId"]),
                can_reply: !missing_scopes.iter().any(|scope| scope == "douyin_comment_write"),
                can_publish: !missing_scopes.iter().any(|scope| scope == "video.create"),
                missing_scopes,
                message: String::new(),
                failed: false,
            }
        }
        Err(error) => AuthStatus {
            logged_in: false,
            credential_status: String::new(),
            open_id: String::new(),
            missing_scopes: Vec::new(),
            can_reply: false,
            can_publish: false,
            message: error.message,
            failed: true,
        },
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LoginBegin {
    pub qr_path: String,
    pub verification_url: String,
    pub retry_after_secs: u64,
    /// 二维码过期时间（毫秒）；拿不到就按 5 分钟算。
    pub expires_at: i64,
}

pub(crate) fn parse_login_begin(envelope: Envelope) -> Result<LoginBegin, CliError> {
    let data = envelope?;
    let object = data.as_object().cloned().unwrap_or_default();
    let retry_after_secs = ["retry_after_seconds", "retryAfterSeconds", "interval", "seconds"].iter().find_map(|key| object.get(*key).and_then(Value::as_u64)).unwrap_or(5).clamp(1, 60);
    let expires_at = pick_time_ms(&object, &["login_expires_at", "expires_at", "deadline"]).unwrap_or_else(|| crate::channels::now_ms() + 5 * 60_000);
    Ok(LoginBegin {
        qr_path: pick_string(&object, &["qr_image_path", "qr_path", "qrImagePath"]),
        verification_url: pick_string(&object, &["verification_url", "verification_uri", "verificationUri"]),
        retry_after_secs,
        expires_at,
    })
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Comment {
    pub id: String,
    pub text: String,
    pub created_at: i64,
    pub author: String,
    pub author_id: String,
    /// 是我自己发的。
    pub is_author: bool,
    /// 被回复的一级评论：非空说明这是回复的回复，不走快捷回复。
    pub parent_id: String,
}

/// 评论区列表。字段名只能猜：PascalCase（请求体是 `ItemId`/`Count` 这种）和 snake_case 都认。
pub(crate) fn parse_comments(data: &Value) -> Vec<Comment> {
    items_of(data, &["Comments", "comments", "CommentList", "comment_list", "list", "items", "ItemList", "item_list"])
        .into_iter()
        .filter_map(|item| {
            let id = pick_id(&item, &["CommentId", "comment_id", "cid", "id"]);
            if id.is_empty() {
                return None;
            }
            let user = item.get("User").or_else(|| item.get("user")).or_else(|| item.get("Author")).or_else(|| item.get("author")).and_then(Value::as_object);
            let text = pick_string(&item, &["Text", "text", "Content", "content"]);
            Some(Comment {
                id,
                text: truncate(text, 2000),
                created_at: pick_time_ms(&item, &["CreateTime", "create_time", "createTime", "Created_at"]).unwrap_or(0),
                author: user.map(|user| pick_string(user, &["Nickname", "nickname", "nick_name", "NickName", "Name", "name"])).unwrap_or_default(),
                author_id: user.map(|user| pick_id(user, &["OpenId", "open_id", "Open_id", "UserId", "user_id", "SecUid", "sec_uid"])).unwrap_or_default(),
                is_author: ["IsAuthor", "is_author", "is_author_comment", "IsAuthorComment"].iter().any(|key| item.get(*key).and_then(Value::as_bool).unwrap_or(false)),
                parent_id: {
                    let parent = pick_id(&item, &["ReplyId", "reply_id", "ReplyToReplyId", "reply_to_reply_id", "parent_id", "ParentId", "reply_comment_id"]);
                    if parent.is_empty() || parent == "0" { String::new() } else { parent }
                },
            })
        })
        .collect()
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Video {
    pub item_id: String,
    pub title: String,
    pub created_at: i64,
}

pub(crate) fn parse_videos(data: &Value) -> Vec<Video> {
    items_of(data, &["Videos", "videos", "ItemList", "item_list", "List", "list", "items", "Items", "AwemeList", "aweme_list"])
        .into_iter()
        .filter_map(|item| {
            let item_id = pick_id(&item, &["ItemId", "item_id", "AwemeId", "aweme_id", "VideoId", "video_id", "id"]);
            if item_id.is_empty() {
                return None;
            }
            Some(Video {
                item_id,
                title: pick_string(&item, &["Title", "title", "Desc", "desc", "Description", "description"]).chars().take(120).collect(),
                created_at: pick_time_ms(&item, &["CreateTime", "create_time", "createTime", "PublishTime", "publish_time"]).unwrap_or(0),
            })
        })
        .collect()
}

/// 作品文案（`video text` 返回 `high_quality_text`）。
pub(crate) fn parse_video_text(data: &Value) -> String {
    let Some(object) = data.as_object() else { return String::new() };
    pick_string(object, &["high_quality_text", "highQualityText", "text", "Text", "content", "Content"])
}

pub(crate) fn parse_version(stdout: &str) -> Option<String> {
    stdout.lines().find_map(|line| line.trim().strip_prefix("douyin-open-cli version ").map(str::trim).map(String::from)).or_else(|| stdout.trim().strip_prefix('v').map(str::to_string))
}

fn truncate(text: String, max: usize) -> String {
    if text.chars().count() <= max {
        return text;
    }
    text.chars().take(max).collect()
}

/* ------------------------------------------------------------ 安装 */

#[derive(Clone)]
pub(crate) struct Release {
    pub file_name: String,
    pub sha256: String,
}

fn platform() -> Result<(&'static str, &'static str), String> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "x86_64") => Ok(("darwin", "amd64")),
        ("macos", "aarch64") => Ok(("darwin", "arm64")),
        ("linux", "x86_64") => Ok(("linux", "amd64")),
        ("linux", "aarch64") => Ok(("linux", "arm64")),
        ("windows", "x86_64") => Ok(("windows", "amd64")),
        ("windows", "aarch64") => Ok(("windows", "arm64")),
        _ => Err("不支持的操作系统或 CPU 架构，请手动把 douyin-open-cli 放进 PATH".into()),
    }
}

/// 问版本接口要最新版本号。
pub(crate) fn fetch_latest_version() -> Result<String, String> {
    let body = http_get(VERSION_URL, Duration::from_secs(20))?;
    let value: Value = serde_json::from_str(&body).map_err(|e| format!("版本接口返回的不是 JSON：{e}"))?;
    value.pointer("/data/latest_version").and_then(Value::as_str).map(str::trim).map(String::from).ok_or_else(|| "版本接口里没有 latest_version".into())
}

/// 按平台挑发行包，并从校验文件里取出它的 SHA256。
pub(crate) fn pick_release(version: &str, sums: &str) -> Result<Release, String> {
    let (os, arch) = platform()?;
    let candidates = if os == "windows" {
        [
            format!("{CLI_NAME}-{version}-{os}-{arch}.zip"),
            format!("{CLI_NAME}-{version}-{os}-{arch}.tar.gz"),
        ]
    } else {
        [
            format!("{CLI_NAME}-{version}-{os}-{arch}.tar.gz"),
            format!("{CLI_NAME}-{version}-{os}-{arch}.zip"),
        ]
    };
    let (file_name, sha256) = candidates
        .iter()
        .find_map(|candidate| {
            let sha = sums
                .lines()
                .find(|line| {
                    line.trim().ends_with(candidate.as_str())
                        || line.split_whitespace().nth(1) == Some(candidate.as_str())
                })
                .and_then(|line| line.split_whitespace().next())
                .map(str::to_lowercase)?;
            Some((candidate.clone(), sha))
        })
        .ok_or_else(|| format!("校验文件里没有 {}", candidates[0]))?;
    if sha256.len() != 64 || !sha256.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(format!("{file_name} 的校验和格式不对"));
    }
    Ok(Release { file_name, sha256 })
}

pub(crate) fn release_base() -> &'static str {
    RELEASE_BASE
}

pub(crate) fn fetch_text(url: &str) -> Result<String, String> {
    http_get(url, Duration::from_secs(30))
}

fn http_get(url: &str, timeout: Duration) -> Result<String, String> {
    ureq::get(url).timeout(timeout).call().map_err(|error| format!("请求 {url} 失败：{error}"))?.into_string().map_err(|e| e.to_string())
}

/// 下载发行包、校验 SHA256、只解出可执行文件放到 `dest`。
pub(crate) fn install(release: &Release, dest: &Path) -> Result<(), String> {
    let url = format!("{RELEASE_BASE}/{}", release.file_name);
    let mut reader = ureq::get(&url).timeout(Duration::from_secs(600)).call().map_err(|error| format!("下载 {url} 失败：{error}"))?.into_reader();
    let mut archive = Vec::new();
    std::io::Read::read_to_end(&mut reader, &mut archive).map_err(|e| format!("下载 {url} 失败：{e}"))?;
    unpack(release, &archive, dest)
}

/// 校验 SHA256，再从 `.tar.gz` 或 `.zip` 里只解出可执行文件放到 `dest`。
pub(crate) fn unpack(release: &Release, archive: &[u8], dest: &Path) -> Result<(), String> {
    use sha2::{Digest, Sha256};
    let digest: String = Sha256::digest(archive).iter().map(|byte| format!("{byte:02x}")).collect();
    if digest != release.sha256 {
        return Err(format!("{} 校验和不符：期望 {}，实际 {digest}", release.file_name, release.sha256));
    }
    extract_binary(&release.file_name, archive, dest)
}

fn write_extracted_binary(mut reader: impl std::io::Read, dest: &Path) -> Result<(), String> {
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let mut file = std::fs::File::create(dest).map_err(|e| e.to_string())?;
    std::io::copy(&mut reader, &mut file).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(dest, std::fs::Permissions::from_mode(0o755));
    }
    Ok(())
}

fn extract_binary(file_name: &str, archive: &[u8], dest: &Path) -> Result<(), String> {
    let wanted: &[&str] = if file_name.to_ascii_lowercase().ends_with(".zip") {
        &["douyin-open-cli.exe", CLI_NAME]
    } else {
        &[CLI_NAME, "douyin-open-cli.exe"]
    };
    if file_name.to_ascii_lowercase().ends_with(".zip") {
        let bytes = extract_zip_entry(archive, wanted)?;
        return write_extracted_binary(bytes.as_slice(), dest);
    }
    // 发行包是 .tar.gz：先过 gzip 再读 tar（tar 本身不会解压）。
    let gz = flate2::read::GzDecoder::new(archive);
    let mut tar = tar::Archive::new(gz);
    let entries = tar.entries().map_err(|e| format!("解压失败：{e}"))?;
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path().map_err(|e| e.to_string())?.to_path_buf();
        let matches_name = path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| wanted.iter().any(|candidate| name.eq_ignore_ascii_case(candidate)));
        if matches_name && entry.header().entry_type().is_file() {
            return write_extracted_binary(entry, dest);
        }
    }
    Err(format!("{file_name} 里没有 {}", wanted[0]))
}

/// 纯 Rust 解析 ZIP 中央目录并用 `DeflateDecoder` 解出匹配的单个可执行文件。
/// 走中央目录而非顺扫本地头：Go `archive/zip` 默认开启 bit 3 流式描述符，本地头里的压缩后大小为 0。
fn extract_zip_entry(archive: &[u8], wanted: &[&str]) -> Result<Vec<u8>, String> {
    const EOCD_SIG: [u8; 4] = [0x50, 0x4b, 0x05, 0x06];
    const CDFH_SIG: [u8; 4] = [0x50, 0x4b, 0x01, 0x02];
    const LFH_SIG: [u8; 4] = [0x50, 0x4b, 0x03, 0x04];

    if archive.len() < 22 {
        return Err("ZIP 归档过短".into());
    }
    let read_u16 = |offset: usize| -> Result<u16, String> {
        let bytes: [u8; 2] = archive
            .get(offset..offset + 2)
            .ok_or_else(|| "ZIP 头越界".to_string())?
            .try_into()
            .map_err(|_| "ZIP 头读取失败".to_string())?;
        Ok(u16::from_le_bytes(bytes))
    };
    let read_u32 = |offset: usize| -> Result<u32, String> {
        let bytes: [u8; 4] = archive
            .get(offset..offset + 4)
            .ok_or_else(|| "ZIP 头越界".to_string())?
            .try_into()
            .map_err(|_| "ZIP 头读取失败".to_string())?;
        Ok(u32::from_le_bytes(bytes))
    };

    let min_eocd = archive.len().saturating_sub(22 + 65_535);
    let max_eocd = archive.len() - 22;
    let eocd = (min_eocd..=max_eocd)
        .rev()
        .find(|&pos| {
            archive.get(pos..pos + 4) == Some(&EOCD_SIG)
                && read_u16(pos + 20)
                    .map(|comment_len| pos + 22 + usize::from(comment_len) == archive.len())
                    .unwrap_or(false)
        })
        .ok_or_else(|| "无效的 ZIP 归档（找不到 EOCD）".to_string())?;

    let total_entries = usize::from(read_u16(eocd + 10)?);
    let cd_size = read_u32(eocd + 12)? as usize;
    let cd_offset = read_u32(eocd + 16)? as usize;
    let cd_end = cd_offset.checked_add(cd_size).filter(|&end| end <= eocd).ok_or("ZIP 中央目录范围无效")?;

    let mut pos = cd_offset;
    for _ in 0..total_entries {
        if pos >= cd_end {
            break;
        }
        if archive.get(pos..pos + 4) != Some(&CDFH_SIG) {
            return Err("ZIP 中央目录项签名无效".into());
        }
        let method = read_u16(pos + 10)?;
        let comp_size = read_u32(pos + 20)? as usize;
        let uncomp_size = read_u32(pos + 24)? as usize;
        let name_len = usize::from(read_u16(pos + 28)?);
        let extra_len = usize::from(read_u16(pos + 30)?);
        let comment_len = usize::from(read_u16(pos + 32)?);
        let lfh_offset = read_u32(pos + 42)? as usize;

        let name_start = pos.checked_add(46).ok_or("ZIP 文件名偏移溢出")?;
        let name_end = name_start.checked_add(name_len).ok_or("ZIP 文件名长度溢出")?;
        let next_pos = name_end
            .checked_add(extra_len)
            .and_then(|v| v.checked_add(comment_len))
            .filter(|&end| end <= cd_end)
            .ok_or("ZIP 中央目录项越界")?;

        if let Ok(entry_name) = std::str::from_utf8(&archive[name_start..name_end]) {
            let is_dir = entry_name.ends_with('/') || entry_name.ends_with('\\');
            let base = entry_name.rsplit(['/', '\\']).next().unwrap_or(entry_name);
            if !is_dir && wanted.iter().any(|candidate| base.eq_ignore_ascii_case(candidate)) {
                if archive.get(lfh_offset..lfh_offset + 4) != Some(&LFH_SIG) {
                    return Err("ZIP 本地文件头签名无效".into());
                }
                let local_name_len = usize::from(read_u16(lfh_offset + 26)?);
                let local_extra_len = usize::from(read_u16(lfh_offset + 28)?);
                let data_start = lfh_offset
                    .checked_add(30)
                    .and_then(|v| v.checked_add(local_name_len))
                    .and_then(|v| v.checked_add(local_extra_len))
                    .ok_or("ZIP 数据偏移溢出")?;
                let data_end = data_start.checked_add(comp_size).ok_or("ZIP 数据长度溢出")?;
                let compressed = archive.get(data_start..data_end).ok_or("ZIP 压缩数据越界")?;
                let out = match method {
                    0 => compressed.to_vec(),
                    8 => {
                        let mut decoder = flate2::read::DeflateDecoder::new(compressed);
                        let mut decoded = Vec::with_capacity(uncomp_size.min(64 * 1024 * 1024));
                        std::io::Read::read_to_end(&mut decoder, &mut decoded)
                            .map_err(|e| format!("解压 ZIP Deflate 数据失败：{e}"))?;
                        decoded
                    }
                    other => return Err(format!("不支持的 ZIP 压缩算法：{other}")),
                };
                if out.len() != uncomp_size {
                    return Err(format!("ZIP 解压大小不符：期望 {uncomp_size}，实际 {}", out.len()));
                }
                return Ok(out);
            }
        }
        pos = next_pos;
    }
    Err(format!("ZIP 归档里没有 {}", wanted[0]))
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};

    fn output(stdout: &str) -> Output {
        Output { code: Some(0), stdout: stdout.into(), stderr: String::new(), timed_out: false }
    }

    #[test]
    fn envelopes_are_unwrapped_and_failures_keep_their_code() {
        assert_eq!(parse_envelope(&output(r#"{"ok":true,"data":{"x":1},"meta":{}}"#)).unwrap(), serde_json::json!({"x":1}));
        let error = parse_envelope(&output(r#"{"ok":false,"error":{"code":"AUTH_REQUIRED","message":"请先登录","retryable":false},"meta":{}}"#)).unwrap_err();
        assert_eq!((error.code.as_str(), error.message.as_str(), error.retryable), ("AUTH_REQUIRED", "请先登录", false));
        assert!(!error.outcome_unknown);
        let unknown = parse_envelope(&output(r#"{"ok":false,"data":{"write_outcome":"WRITE_OUTCOME_UNKNOWN"},"error":{"code":"TIMEOUT","message":"x"}}"#)).unwrap_err();
        assert!(unknown.outcome_unknown, "a write that timed out may have landed");
        let timed_out = parse_envelope(&Output { code: None, stdout: String::new(), stderr: String::new(), timed_out: true }).unwrap_err();
        assert!(timed_out.outcome_unknown && timed_out.retryable);
        assert_eq!(parse_envelope(&output(r#"{"dry_run":true}"#)).unwrap(), serde_json::json!({"dry_run":true}), "no envelope: the object itself is the data");
        assert!(parse_envelope(&Output { code: Some(7), stdout: "boom".into(), stderr: "bad luck".into(), timed_out: false }).unwrap_err().message.contains("bad luck"));
    }

    #[test]
    fn auth_status_tells_login_scopes_and_failure_apart() {
        let status = parse_auth_status(Ok(serde_json::json!({"logged_in":true,"credential_status":"valid","open_id":"ou1","missing_scopes":["video.create"]})));
        assert!(status.logged_in && status.can_reply && !status.can_publish);
        assert_eq!(status.open_id, "ou1");
        let missing = parse_auth_status(Ok(serde_json::json!({"logged_in":false,"credential_status":"credentials_missing","missing_scopes":["douyin_comment_write"]})));
        assert!(!missing.logged_in && !missing.can_reply && !missing.failed);
        let failed = parse_auth_status(Err(CliError { code: "TIMEOUT".into(), message: "超时".into(), retryable: true, log_id: String::new(), outcome_unknown: false }));
        assert!(failed.failed && !failed.logged_in);
    }

    #[test]
    fn login_begin_reads_the_qr_code_location() {
        let begin = parse_login_begin(Ok(serde_json::json!({"qr_image_path":"/tmp/qr.png","verification_url":"https://v","retry_after_seconds":3,"login_expires_at":1796400000000i64}))).unwrap();
        assert_eq!((begin.qr_path.as_str(), begin.retry_after_secs, begin.expires_at), ("/tmp/qr.png", 3, 1_796_400_000_000));
        let defaults = parse_login_begin(Ok(serde_json::json!({"qr_path":"q.png"}))).unwrap();
        assert_eq!((defaults.qr_path.as_str(), defaults.retry_after_secs), ("q.png", 5));
    }

    #[test]
    fn comments_are_read_in_either_naming_style() {
        let pascal = parse_comments(&serde_json::json!({"Comments":[{"CommentId":7300000000000000001u64,"Text":"求教程","CreateTime":1796400000,"User":{"Nickname":"小王","OpenId":"ou9"},"IsAuthor":false},{"CommentId":"7300000000000000002","Text":"我的评论","IsAuthor":true},{"CommentId":"7300000000000000003","Text":"回复的回复","ReplyId":"7300000000000000001"}],"HasMore":false}));
        assert_eq!(pascal.len(), 3);
        assert_eq!(pascal[0].id, "7300000000000000001");
        assert_eq!((pascal[0].author.as_str(), pascal[0].author_id.as_str()), ("小王", "ou9"));
        assert_eq!(pascal[0].created_at, 1_796_400_000_000, "seconds become milliseconds");
        assert!(pascal[1].is_author);
        assert_eq!(pascal[2].parent_id, "7300000000000000001");
        let snake = parse_comments(&serde_json::json!({"data":{"list":[{"comment_id":"11","text":"hi","create_time":1796400000123i64,"user":{"nickname":"A"},"is_author":false}],"has_more":true}}));
        assert_eq!((snake.len(), snake[0].created_at), (1, 1_796_400_000_123));
        assert!(parse_comments(&serde_json::json!({"Comments":[{"Text":"no id"}]})).is_empty());
    }

    #[test]
    fn videos_and_their_text_are_read() {
        let videos = parse_videos(&serde_json::json!({"ItemList":[{"ItemId":7300000000000000000u64,"Title":"第一个 vlog","CreateTime":1796400000},{"item_id":"42","desc":"第二个"}]}));
        assert_eq!(videos.len(), 2);
        assert_eq!((videos[0].item_id.as_str(), videos[0].title.as_str()), ("7300000000000000000", "第一个 vlog"));
        assert_eq!(videos[1].title, "第二个");
        assert_eq!(parse_video_text(&serde_json::json!({"high_quality_text":"大家好这是文案"})), "大家好这是文案");
        assert_eq!(parse_video_text(&serde_json::json!({"text":"t"})), "t");
    }

    #[test]
    fn release_files_are_picked_by_platform_and_checked() {
        let sums = "\
d8126ea9824d244d23362a97bf981e09f9548274f578a5f2e9ba4dc7d4de0d31  douyin-open-cli-1.0.3-darwin-amd64.tar.gz\n\
82fd06e02596cb48a0e889adba83164a64ae4ec264c136a415b9955f4ce8cc22  douyin-open-cli-1.0.3-darwin-arm64.tar.gz\n\
1111111111111111111111111111111111111111111111111111111111111111  douyin-open-cli-1.0.3-linux-amd64.tar.gz\n\
2222222222222222222222222222222222222222222222222222222222222222  douyin-open-cli-1.0.3-linux-arm64.tar.gz\n\
3333333333333333333333333333333333333333333333333333333333333333  douyin-open-cli-1.0.3-windows-amd64.zip\n\
4444444444444444444444444444444444444444444444444444444444444444  douyin-open-cli-1.0.3-windows-arm64.zip\n";
        let release = pick_release("1.0.3", sums).unwrap();
        let (os, arch) = platform().unwrap();
        let ext = if os == "windows" { "zip" } else { "tar.gz" };
        assert_eq!(release.file_name, format!("{CLI_NAME}-1.0.3-{os}-{arch}.{ext}"));
        assert_eq!(release.sha256.len(), 64);
        assert!(pick_release("9.9.9", sums).is_err());
    }

    #[test]
    fn unpacking_checks_the_checksum_and_extracts_only_the_binary_from_a_tar_gz() {
        use std::io::Write as _;
        let dir = std::env::temp_dir().join(format!("orbit-douyin-unpack-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("out")).unwrap();
        // 和官方包一样的形状：douyin-open-cli-9.9.9-darwin-arm64/douyin-open-cli + skills/…
        let mut builder = tar::Builder::new(Vec::new());
        let append = |builder: &mut tar::Builder<Vec<u8>>, path: &str, body: &[u8]| {
            let mut header = tar::Header::new_gnu();
            header.set_size(body.len() as u64);
            header.set_mode(0o755);
            header.set_cksum();
            builder.append_data(&mut header, path, body).unwrap();
        };
        append(&mut builder, "douyin-open-cli-9.9.9-darwin-arm64/douyin-open-cli", b"#!/bin/sh\necho 9.9.9\n");
        append(&mut builder, "douyin-open-cli-9.9.9-darwin-arm64/skills/douyin-open-cli/SKILL.md", b"---\nname: x\n");
        let plain = builder.into_inner().unwrap();
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        gz.write_all(&plain).unwrap();
        let archive = gz.finish().unwrap();
        let digest: String = Sha256::digest(&archive).iter().map(|byte| format!("{byte:02x}")).collect();
        let release = Release { file_name: "douyin-open-cli-9.9.9-darwin-arm64.tar.gz".into(), sha256: digest };

        let dest = dir.join("out").join(CLI_NAME);
        unpack(&release, &archive, &dest).unwrap();
        assert_eq!(std::fs::read_to_string(&dest).unwrap(), "#!/bin/sh\necho 9.9.9\n");
        assert!(!dir.join("out").join("skills").exists(), "skills are not unpacked into Orbit");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert!(std::fs::metadata(&dest).unwrap().permissions().mode() & 0o111 != 0, "the binary stays executable");
        }

        let mut wrong = release.clone();
        wrong.sha256 = "0".repeat(64);
        assert!(unpack(&wrong, &archive, &dest).unwrap_err().contains("校验和不符"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn unpacking_extracts_douyin_exe_from_a_streaming_zip_archive() {
        use std::io::Write as _;
        let dir = std::env::temp_dir().join(format!("orbit-douyin-zip-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("out")).unwrap();

        fn build_test_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
            let mut archive = Vec::new();
            let mut central = Vec::new();
            for &(name, body) in entries {
                let mut encoder = flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::default());
                encoder.write_all(body).unwrap();
                let compressed = encoder.finish().unwrap();
                let lfh_offset = archive.len() as u32;
                // Simulate Go archive/zip streaming mode (bit 3 set, LFH sizes = 0).
                archive.extend_from_slice(&[0x50, 0x4b, 0x03, 0x04]);
                archive.extend_from_slice(&20u16.to_le_bytes()); // version needed
                archive.extend_from_slice(&0x0008u16.to_le_bytes()); // bit 3 flag
                archive.extend_from_slice(&8u16.to_le_bytes()); // deflate
                archive.extend_from_slice(&0u32.to_le_bytes()); // time/date
                archive.extend_from_slice(&0u32.to_le_bytes()); // crc32 (in descriptor)
                archive.extend_from_slice(&0u32.to_le_bytes()); // comp_size (in CDFH)
                archive.extend_from_slice(&0u32.to_le_bytes()); // uncomp_size (in CDFH)
                archive.extend_from_slice(&(name.len() as u16).to_le_bytes());
                archive.extend_from_slice(&0u16.to_le_bytes()); // extra len
                archive.extend_from_slice(name.as_bytes());
                archive.extend_from_slice(&compressed);

                central.extend_from_slice(&[0x50, 0x4b, 0x01, 0x02]);
                central.extend_from_slice(&20u16.to_le_bytes()); // version made by
                central.extend_from_slice(&20u16.to_le_bytes()); // version needed
                central.extend_from_slice(&0x0008u16.to_le_bytes()); // flags
                central.extend_from_slice(&8u16.to_le_bytes()); // deflate
                central.extend_from_slice(&0u32.to_le_bytes()); // time/date
                central.extend_from_slice(&0u32.to_le_bytes()); // crc32
                central.extend_from_slice(&(compressed.len() as u32).to_le_bytes());
                central.extend_from_slice(&(body.len() as u32).to_le_bytes());
                central.extend_from_slice(&(name.len() as u16).to_le_bytes());
                central.extend_from_slice(&0u16.to_le_bytes()); // extra
                central.extend_from_slice(&0u16.to_le_bytes()); // comment
                central.extend_from_slice(&0u16.to_le_bytes()); // disk
                central.extend_from_slice(&0u16.to_le_bytes()); // internal attr
                central.extend_from_slice(&0u32.to_le_bytes()); // external attr
                central.extend_from_slice(&lfh_offset.to_le_bytes());
                central.extend_from_slice(name.as_bytes());
            }
            let cd_offset = archive.len() as u32;
            let cd_size = central.len() as u32;
            archive.extend_from_slice(&central);
            archive.extend_from_slice(&[0x50, 0x4b, 0x05, 0x06]);
            archive.extend_from_slice(&0u16.to_le_bytes());
            archive.extend_from_slice(&0u16.to_le_bytes());
            archive.extend_from_slice(&(entries.len() as u16).to_le_bytes());
            archive.extend_from_slice(&(entries.len() as u16).to_le_bytes());
            archive.extend_from_slice(&cd_size.to_le_bytes());
            archive.extend_from_slice(&cd_offset.to_le_bytes());
            archive.extend_from_slice(&0u16.to_le_bytes());
            archive
        }

        let exe_body = b"MZ-douyin-open-cli-windows-binary";
        let archive = build_test_zip(&[
            ("douyin-open-cli-9.9.9-windows-amd64/skills/SKILL.md", b"---\nname: douyin\n"),
            ("douyin-open-cli-9.9.9-windows-amd64/douyin-open-cli.exe", exe_body),
        ]);
        let digest: String = Sha256::digest(&archive).iter().map(|byte| format!("{byte:02x}")).collect();
        let release = Release {
            file_name: "douyin-open-cli-9.9.9-windows-amd64.zip".into(),
            sha256: digest,
        };
        let dest = dir.join("out").join("douyin-open-cli.exe");
        unpack(&release, &archive, &dest).unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), exe_body);

        // Also check prefer_windows_exe wrapper helper.
        let wrapper = dir.join("out").join("douyin-open-cli.cmd");
        std::fs::write(&wrapper, "@echo off\r\n").unwrap();
        assert_eq!(prefer_windows_exe(wrapper), dest);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn reply_arguments_name_the_video_the_comment_and_the_text() {
        assert_eq!(reply_args("730", "11", "谢谢支持"), ["comment", "reply", "--video-id", "730", "--comment-id", "11", "--text", "谢谢支持", "--yes"]);
        assert_eq!(comments_args("730", 20, "0"), ["comment", "list", "--video-id", "730", "--page-size", "20", "--page-token", "0"]);
        assert_eq!(safe_text("-x"), " -x");
        assert_eq!(safe_text("ok"), "ok");
        assert_eq!(parse_version("douyin-open-cli version 1.0.3\n").as_deref(), Some("1.0.3"));
    }

    #[test]
    fn resolution_prefers_the_configured_path_then_the_managed_copy() {
        let dir = std::env::temp_dir().join(format!("orbit-douyin-resolve-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        assert!(resolve("/no/such/cli", &dir).unwrap_err().contains("不存在"));
        let managed = managed_bin(&dir);
        std::fs::create_dir_all(managed.parent().unwrap()).unwrap();
        std::fs::write(&managed, "").unwrap();
        let found = resolve("", &dir).unwrap();
        assert!(found.managed && found.path == managed);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod live {
    //! 真的从官方 CDN 装一次。默认不跑：`cargo test --lib douyin::cli::live -- --ignored`。
    use super::*;
    use crate::channels::cli_process::run;

    #[test]
    #[ignore]
    fn installs_the_real_release_from_the_cdn() {
        let dir = std::env::temp_dir().join(format!("orbit-douyin-live-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        eprintln!("live: fetching version");
        let version = fetch_latest_version().unwrap();
        eprintln!("live: version {version}, fetching sums");
        let sums = fetch_text(&format!("{}/SHA256SUMS-{version}", release_base())).unwrap();
        let release = pick_release(&version, &sums).unwrap();
        let dest = dir.join(cli_binary_name());
        eprintln!("live: downloading {}", release.file_name);
        install(&release, &dest).unwrap();
        eprintln!("live: installed, running --version");
        let output = run(&dest, &version_args(), None, Duration::from_secs(20)).unwrap();
        eprintln!("live: ran --version: {}", output.stdout.trim());
        assert!(output.stdout.contains(&version), "{}", output.stdout);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
