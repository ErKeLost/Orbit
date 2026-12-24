//! 群里的附件：把原消息里的非图片资源（文件、视频、语音）下载到本机，交给起草
//! 或开发会话去读。
//!
//! 图片走 `images.rs`（读成 base64 塞进模型输入）；其它资源读不动，所以这里只落盘，
//! 把**绝对路径**交给 Pi 自己去读——和用户在输入框里挂一个文件卡片是同一件事
//! （`[文件] <path>`）。落盘目录按收件箱记录分开：同一条记录再起草一次不用重下。
use super::tasks::scoped_record;
use super::*;

/// 一条 @ 最多带几份附件（含视频录屏、音频、文档）。单文件放宽至 50MB 以便接收实机录屏。
const MAX_FILES: usize = 5;
const MAX_FILE_BYTES: u64 = 50 * 1024 * 1024;
const MAX_TOTAL_BYTES: u64 = 80 * 1024 * 1024;
/// 本地文件名上限：够长到认得出来，又不会撞到文件系统上限。
const MAX_NAME_CHARS: usize = 80;
/// 消息正文里表示「这是一份文件」的占位（`event::clean_text` 把文件标记换成它）。
const FILE_MARKER: &str = "[附件]";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Link {
    pub name: String,
    /// 本机绝对路径，交给 Pi 当作文件卡片。
    pub path: String,
    pub mime_type: String,
    pub size: u64,
}

#[derive(Default, Serialize)]
pub struct Files {
    pub files: Vec<Link>,
    pub notes: Vec<String>,
}

/// 消息里的一份可下载资源。
#[derive(Debug, Clone, PartialEq)]
struct Reference {
    id: String,
    /// `mediaId` / `fileId`：下载时用哪一种，由消息元数据说了算。
    id_type: String,
    name: String,
    mime_type: String,
    size: Option<u64>,
}

fn source_ids(record: &Record) -> Vec<&str> {
    let mut ids = Vec::new();
    if !record.message_id.is_empty() && record.text.contains(FILE_MARKER) {
        ids.push(record.message_id.as_str());
    }
    if !record.quoted_message_id.is_empty()
        && record.quoted.contains(FILE_MARKER)
        && !ids.contains(&record.quoted_message_id.as_str())
    {
        ids.push(record.quoted_message_id.as_str());
    }
    ids
}

fn string_at(object: &Value, keys: &[&str]) -> String {
    for key in keys {
        if let Some(text) = object.get(*key).and_then(Value::as_str).filter(|text| !text.is_empty()) {
            return text.to_string();
        }
    }
    String::new()
}

fn number_at(object: &Value, keys: &[&str]) -> Option<u64> {
    for key in keys {
        if let Some(value) = object.get(*key).and_then(Value::as_u64) {
            return Some(value);
        }
    }
    None
}

/// 从 `+messages-mget` 的响应里挑出这条消息自己的非图片资源。
///
/// 和图片同一套核对：只认这条消息、这个群里的引用，下载参数里的 ID 必须一致，
/// 图片（`contentType` 以 `image/` 开头）不在这里处理。别的会话、没就绪的引用一律
/// 跳过——宁可不下载，也不要把别人消息里的文件读进这个群。
fn lookup_refs(document: &Value, group: &str, message: &str) -> Option<Vec<Reference>> {
    let mut matching = document["messages"]
        .as_array()?
        .iter()
        .filter(|row| row["messageId"].as_str() == Some(message));
    let row = matching.next()?;
    if matching.next().is_some() || row["conversationId"].as_str() != Some(group) {
        return None;
    }
    let mut seen = HashSet::new();
    Some(
        row["resourceRefs"]
            .as_array()?
            .iter()
            .filter_map(|item| {
                let id = item["resourceId"]
                    .as_str()
                    .filter(|id| !id.is_empty() && id.len() <= 2048)?;
                let id_type = item["resourceIdType"].as_str().unwrap_or_default();
                if !matches!(id_type, "mediaId" | "fileId") || item["download"]["ready"] != true {
                    return None;
                }
                let arguments = &item["download"]["arguments"];
                if arguments["resource-id"].as_str() != Some(id) {
                    return None;
                }
                // 资源属于别的会话（消息转发的原文、日志行）时参数里带着那个会话。
                if let Some(declared) = arguments["open-conversation-id"].as_str() {
                    if declared != group {
                        return None;
                    }
                }
                let mime_type = item["contentType"].as_str().unwrap_or_default();
                if mime_type.starts_with("image/") || !seen.insert(id) {
                    return None;
                }
                Some(Reference {
                    id: id.to_string(),
                    id_type: id_type.to_string(),
                    name: string_at(item, &["fileName", "name", "title"]),
                    mime_type: mime_type.to_string(),
                    size: number_at(item, &["sizeBytes", "size", "fileSize"]),
                })
            })
            .collect(),
    )
}

/// 把 DingTalk 给的名字收成一个安全的本地文件名：去路径、去控制字符、限长，保留扩展名。
fn safe_name(raw: &str, mime_type: &str, index: usize) -> String {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or_default();
    let cleaned: String = base
        .chars()
        .filter(|c| !c.is_control() && !matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        .take(MAX_NAME_CHARS)
        .collect();
    let trimmed = cleaned.trim().trim_start_matches('.').trim();
    if !trimmed.is_empty() {
        return trimmed.to_string();
    }
    format!("附件-{index}.{}", extension_for(mime_type))
}

fn extension_for(mime_type: &str) -> &'static str {
    match mime_type {
        "application/pdf" => "pdf",
        "application/zip" => "zip",
        "application/json" => "json",
        "text/plain" => "txt",
        "text/markdown" => "md",
        "text/csv" => "csv",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document" => "docx",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" => "xlsx",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation" => "pptx",
        "video/quicktime" => "mov",
        "video/webm" => "webm",
        mime if mime.starts_with("video/") => "mp4",
        "audio/mpeg" => "mp3",
        "audio/wav" | "audio/x-wav" => "wav",
        "audio/ogg" => "ogg",
        mime if mime.starts_with("audio/") => "m4a",
        _ => "bin",
    }
}

/// 同一个名字已经落过盘（同一条记录再起草一次）：加序号，别让 dws 拒绝覆盖。
fn unique_name(directory: &Path, name: &str) -> String {
    if !directory.join(name).exists() {
        return name.to_string();
    }
    let (stem, extension) = match name.rsplit_once('.') {
        Some((stem, extension)) if !stem.is_empty() => (stem, format!(".{extension}")),
        _ => (name, String::new()),
    };
    for index in 2..=99 {
        let candidate = format!("{stem}-{index}{extension}");
        if !directory.join(&candidate).exists() {
            return candidate;
        }
    }
    name.to_string()
}

fn read_download(
    directory: &Path,
    receipt: &Value,
    message: &str,
    reference: &Reference,
    name: &str,
) -> Result<Link, String> {
    if receipt["messageVerified"] != true
        || receipt["messageId"].as_str() != Some(message)
        || receipt["resourceId"].as_str() != Some(reference.id.as_str())
        || receipt["resourceType"].as_str().is_some_and(|kind| kind != reference.id_type)
    {
        return Err("附件下载回执与原消息不一致".into());
    }
    let reported = receipt["localPath"].as_str().ok_or("钉钉未返回附件文件")?;
    let mut components = Path::new(reported).components();
    if !matches!(components.next(), Some(std::path::Component::Normal(_))) || components.next().is_some() {
        return Err("附件下载路径无效".into());
    }
    let path = directory.join(name);
    let size = std::fs::symlink_metadata(&path)
        .ok()
        .filter(|meta| meta.is_file())
        .map(|meta| meta.len())
        .ok_or("附件文件不可读")?;
    if size == 0
        || size > MAX_FILE_BYTES
        || receipt["sizeBytes"].as_u64().is_some_and(|bytes| bytes != size)
    {
        let _ = std::fs::remove_file(&path);
        return Err("附件超过大小限制或下载不完整".into());
    }
    Ok(Link {
        name: name.to_string(),
        path: path.to_string_lossy().to_string(),
        mime_type: reference.mime_type.clone(),
        size,
    })
}

impl Core {
    /// 这条记录某个起草轮次里的附件（非图片资源），落盘后返回绝对路径。
    pub(crate) fn message_files(&self, id: &str, run: Option<&str>) -> Result<Files, String> {
        let (inner, owner) = self.verified_owner()?;
        let record = scoped_record(&inner, id, &owner)?;
        let active = |row: &Record| {
            !row.owner_command
                && run.is_none_or(|run| {
                    !run.is_empty() && row.draft_run == run && row.status == status::RUNNING
                })
        };
        if !active(record) {
            return Err("钉钉任务已结束或已变更".into());
        }
        let record = record.clone();
        let profile = inner.config.profile.clone();
        let dws_path = inner.config.dws_path.clone();
        drop(inner);
        let resolved = dws::resolve(&dws_path, &self.dir)?;
        let files = load_files(&resolved.path, &owner, &record, &self.dir)?;
        let (inner, current_owner) = self.verified_owner()?;
        let current = scoped_record(&inner, id, &current_owner)?;
        if current_owner != owner
            || inner.config.profile != profile
            || inner.config.dws_path != dws_path
            || !active(current)
            || current.binding_id != record.binding_id
            || current.cwd != record.cwd
            || current.conversation_id != record.conversation_id
            || source_ids(current) != source_ids(&record)
        {
            return Err("附件下载期间钉钉账号、群绑定或任务已变更".into());
        }
        Ok(files)
    }
}

fn load_files(program: &Path, owner: &str, record: &Record, data_dir: &Path) -> Result<Files, String> {
    let sources = source_ids(record);
    if sources.is_empty() {
        return Err("原消息没有可下载的附件".into());
    }
    let prefix = ["--profile", owner, "chat"];
    let args = prefix
        .into_iter()
        .chain(["+messages-mget", "--no-threads", "--no-reactions", "--format", "json"])
        .map(String::from)
        .chain(sources.iter().map(|id| format!("--msg-ids={id}")))
        .collect::<Vec<_>>();
    let output = run(program, &args, None, Duration::from_secs(15))?;
    let response = crate::channels::cli_process::loose_object(&output.stdout)
        .filter(|body| output.success() || body["messages"].is_array())
        .ok_or("钉钉原消息查询失败")?;
    let directory = data_dir.join("dingtalk").join("attachments").join(&record.id);
    std::fs::create_dir_all(&directory).map_err(|_| "无法准备附件目录")?;
    let mut result = Files::default();
    let mut budget = MAX_TOTAL_BYTES;
    for message in sources {
        let Some(references) = lookup_refs(&response, &record.conversation_id, message)
            .filter(|items| !items.is_empty())
        else {
            result.notes.push("钉钉未返回该消息的附件".into());
            continue;
        };
        for (index, reference) in references.into_iter().enumerate() {
            if result.files.len() >= MAX_FILES || budget == 0 {
                result.notes.push("已达到本轮钉钉附件加载上限".into());
                return Ok(result);
            }
            if reference.size.is_some_and(|size| size > MAX_FILE_BYTES.min(budget)) {
                result.notes.push(format!(
                    "附件「{}」超过 {}MB，未下载",
                    if reference.name.is_empty() { "未命名" } else { &reference.name },
                    MAX_FILE_BYTES / 1024 / 1024
                ));
                continue;
            }
            let name = unique_name(&directory, &safe_name(&reference.name, &reference.mime_type, index + 1));
            let args = prefix
                .into_iter()
                .map(String::from)
                .chain([
                    "+messages-resource-download".to_string(),
                    format!("--type={}", reference.id_type),
                    format!("--output={name}"),
                    format!("--resource-id={}", reference.id),
                    format!("--message-id={message}"),
                    format!("--open-conversation-id={}", record.conversation_id),
                    "--format=json".to_string(),
                    "--yes".to_string(),
                ])
                .collect::<Vec<_>>();
            let downloaded = run(program, &args, Some(&directory), Duration::from_secs(60))
                .ok()
                .filter(|out| out.success())
                .and_then(|out| crate::channels::cli_process::loose_object(&out.stdout))
                .ok_or_else(|| "钉钉附件下载失败或已过期".to_string())
                .and_then(|receipt| read_download(&directory, &receipt, message, &reference, &name));
            match downloaded {
                Ok(link) => {
                    budget = budget.saturating_sub(link.size);
                    result.files.push(link);
                }
                Err(error) => {
                    let _ = std::fs::remove_file(directory.join(&name));
                    if !result.notes.contains(&error) {
                        result.notes.push(error);
                    }
                }
            }
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reference_json(id: &str, group: &str, kind: &str, mime: &str) -> Value {
        json!({
            "resourceId": id, "resourceIdType": kind, "contentType": mime, "fileName": format!("{id}.pdf"),
            "download": {"ready": true, "arguments": {
                "resource-id": id, "open-conversation-id": group
            }}
        })
    }

    fn receipt(patch: &[(&str, Value)]) -> Value {
        let mut value = json!({
            "messageVerified": true, "messageId": "message", "resourceId": "resource",
            "resourceType": "mediaId", "localPath": "报告.pdf", "sizeBytes": 16
        });
        for (key, replacement) in patch {
            value[*key] = replacement.clone();
        }
        value
    }

    fn reference() -> Reference {
        Reference {
            id: "resource".into(),
            id_type: "mediaId".into(),
            name: "报告.pdf".into(),
            mime_type: "application/pdf".into(),
            size: None,
        }
    }

    #[test]
    fn picks_only_ready_non_image_resources_of_this_message_and_group() {
        let reply = json!({"messages": [{
            "messageId": "original", "conversationId": "source",
            "resourceRefs": [
                reference_json("附件1", "source", "mediaId", "application/pdf"),
                reference_json("图片1", "source", "mediaId", "image/png"),
                reference_json("附件1", "source", "mediaId", "application/pdf"),
                reference_json("别的群", "other", "mediaId", "application/pdf"),
            ]
        }]});
        let refs = lookup_refs(&reply, "source", "original").unwrap();
        assert_eq!(refs.len(), 1);
        assert_eq!(refs[0].id, "附件1");
        assert_eq!(refs[0].id_type, "mediaId");
        assert_eq!(refs[0].name, "附件1.pdf");
        assert!(lookup_refs(&reply, "other", "original").is_none());
    }

    #[test]
    fn a_file_id_reference_is_downloaded_by_its_own_kind() {
        let reply = json!({"messages": [{
            "messageId": "original", "conversationId": "source",
            "resourceRefs": [reference_json("file-1", "source", "fileId", "application/zip")]
        }]});
        let refs = lookup_refs(&reply, "source", "original").unwrap();
        assert_eq!(refs[0].id_type, "fileId");
    }

    #[test]
    fn unsafe_names_stay_inside_the_directory_and_keep_their_readable_part() {
        assert_eq!(safe_name("../../etc/passwd", "", 1), "passwd");
        assert_eq!(safe_name("合同 v2.pdf", "", 1), "合同 v2.pdf");
        assert_eq!(safe_name("...", "application/pdf", 2), "附件-2.pdf");
        assert_eq!(safe_name("a/b/报告.docx", "", 1), "报告.docx");
        assert_eq!(safe_name("x".repeat(200).as_str(), "", 1).chars().count(), MAX_NAME_CHARS);
        assert_eq!(safe_name("", "video/mp4", 3), "附件-3.mp4");
    }

    #[test]
    fn a_receipt_must_match_the_message_resource_and_a_local_file() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("报告.pdf"), b"%PDF-1.7 fixture").unwrap();
        let link = read_download(dir.path(), &receipt(&[]), "message", &reference(), "报告.pdf").unwrap();
        assert_eq!(link.name, "报告.pdf");
        assert_eq!(link.size, 16);
        assert!(link.path.ends_with("报告.pdf"));
        // 别的消息、别的资源、跨目录的 localPath、对不上的大小都不收。
        for patch in [
            vec![("messageId", json!("other"))],
            vec![("resourceId", json!("other"))],
            vec![("localPath", json!("../报告.pdf"))],
            vec![("sizeBytes", json!(99))],
            vec![("messageVerified", json!(false))],
        ] {
            assert!(
                read_download(dir.path(), &receipt(&patch), "message", &reference(), "报告.pdf").is_err(),
                "{patch:?} should be rejected"
            );
        }
    }

    #[test]
    fn a_second_load_of_the_same_task_does_not_overwrite_the_first() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("报告.pdf"), b"one").unwrap();
        assert_eq!(unique_name(dir.path(), "报告.pdf"), "报告-2.pdf");
        assert!(!dir.path().join("报告-2.pdf").exists());
    }
}
