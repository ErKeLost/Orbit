//! Resolve images from the original DingTalk message, including old inbox rows
//! which retained a display placeholder but no resource IDs.
use super::tasks::scoped_record;
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine as _};
use std::io::Read;

const MAX_IMAGES: usize = 4;
const MAX_IMAGE_BYTES: u64 = 5 * 1024 * 1024;
const MAX_TOTAL_BYTES: u64 = 12 * 1024 * 1024;
const IMAGE_MARKER: &str = "[图片]";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Image {
    #[serde(rename = "type")]
    kind: &'static str,
    mime_type: &'static str,
    data: String,
}

#[derive(Default, Serialize)]
pub struct Images {
    images: Vec<Image>,
    notes: Vec<String>,
}

fn source_ids(record: &Record) -> Vec<&str> {
    let mut ids = Vec::new();
    if !record.message_id.is_empty() && record.text.contains(IMAGE_MARKER) {
        ids.push(record.message_id.as_str());
    }
    if !record.quoted_message_id.is_empty()
        && record.quoted.contains(IMAGE_MARKER)
        && !ids.contains(&record.quoted_message_id.as_str())
    {
        ids.push(record.quoted_message_id.as_str());
    }
    ids
}

fn lookup_refs<'a>(document: &'a Value, group: &str, message: &str) -> Option<Vec<&'a str>> {
    let mut matching = document["messages"]
        .as_array()?
        .iter()
        .filter(|row| row["messageId"].as_str() == Some(message));
    let row = matching.next()?;
    if matching.next().is_some() || row["conversationId"].as_str() != Some(group) {
        return None;
    }
    let mut ids = HashSet::new();
    let mut refs: Vec<_> = row["resourceRefs"]
        .as_array()?
        .iter()
        .filter_map(|item| {
            let args = &item["download"]["arguments"];
            let id = item["resourceId"]
                .as_str()
                .filter(|id| !id.is_empty() && id.len() <= 2048)?;
            if item["resourceIdType"] != "mediaId"
                || item["download"]["ready"] != true
                || args["resource-id"].as_str() != Some(id)
                || args["open-conversation-id"].as_str() != Some(group)
                || args["message-id"].as_str() != Some(message)
                || item["contentType"]
                    .as_str()
                    .is_some_and(|mime| !mime.starts_with("image/"))
            {
                return None;
            }
            ids.insert(id).then_some(id)
        })
        .collect();
    // DWS sorts resourceRefs by ID. Use the original message segments for the
    // order users see in chat.
    let text = row["text"].as_str().unwrap_or_default();
    let positions: HashMap<_, _> = event::image_media_ids(text)
        .enumerate()
        .map(|(index, id)| (id, index))
        .collect();
    refs.sort_by_key(|id| positions.get(id).copied().unwrap_or(usize::MAX));
    Some(refs)
}

fn image_type(bytes: &[u8]) -> Option<&'static str> {
    match bytes {
        [137, 80, 78, 71, 13, 10, 26, 10, ..] => Some("image/png"),
        [255, 216, 255, ..] => Some("image/jpeg"),
        _ if bytes.starts_with(b"GIF89a") || bytes.starts_with(b"GIF87a") => Some("image/gif"),
        _ if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") => Some("image/webp"),
        _ => None,
    }
}

fn read_download(
    directory: &Path,
    receipt: &Value,
    message: &str,
    id: &str,
    budget: u64,
) -> Result<(Image, u64), String> {
    if receipt["messageVerified"] != true
        || receipt["messageId"].as_str() != Some(message)
        || receipt["resourceType"] != "mediaId"
        || receipt["resourceId"].as_str() != Some(id)
    {
        return Err("图片下载回执与原消息不一致".into());
    }
    let name = receipt["localPath"].as_str().ok_or("钉钉未返回图片文件")?;
    let mut components = Path::new(name).components();
    if !matches!(components.next(), Some(std::path::Component::Normal(_)))
        || components.next().is_some()
    {
        return Err("图片下载路径无效".into());
    }
    let path = directory.join(name);
    let size = std::fs::symlink_metadata(&path)
        .ok()
        .filter(|meta| meta.is_file())
        .map(|meta| meta.len())
        .ok_or("图片文件不可读")?;
    if size == 0
        || size > MAX_IMAGE_BYTES.min(budget)
        || receipt["sizeBytes"].as_u64() != Some(size)
    {
        return Err("图片超过大小限制或下载不完整".into());
    }
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .and_then(|file| file.take(size + 1).read_to_end(&mut bytes))
        .map_err(|_| "图片文件不可读")?;
    let mime_type = image_type(&bytes)
        .filter(|_| bytes.len() as u64 == size)
        .ok_or("图片格式不受支持或下载不完整")?;
    Ok((
        Image {
            kind: "image",
            mime_type,
            data: STANDARD.encode(bytes),
        },
        size,
    ))
}

fn load_images(program: &Path, owner: &str, record: &Record) -> Result<Images, String> {
    let sources = source_ids(record);
    if sources.is_empty() {
        return Err("原消息缺少可查询的钉钉消息 ID".into());
    }
    let prefix = ["--profile", owner, "chat"];
    let args = prefix
        .into_iter()
        .chain([
            "+messages-mget",
            "--no-threads",
            "--no-reactions",
            "--format",
            "json",
        ])
        .map(String::from)
        .chain(sources.iter().map(|id| format!("--msg-ids={id}")))
        .collect::<Vec<_>>();
    let output = run(program, &args, None, Duration::from_secs(15))?;
    let response = crate::channels::cli_process::loose_object(&output.stdout)
        .filter(|body| output.success() || body["messages"].is_array())
        .ok_or("钉钉原消息查询失败")?;
    let mut result = Images::default();
    let mut budget = MAX_TOTAL_BYTES;
    let mut count = 0;
    for message in sources {
        let Some(ids) =
            lookup_refs(&response, &record.conversation_id, message).filter(|ids| !ids.is_empty())
        else {
            result.notes.push("钉钉未返回该消息的图片资源".into());
            continue;
        };
        for id in ids {
            if count >= MAX_IMAGES || budget == 0 {
                result.notes.push("已达到本轮钉钉图片加载上限".into());
                return Ok(result);
            }
            count += 1;
            let temp = tempfile::tempdir().map_err(|_| "无法准备图片下载目录")?;
            let args = prefix
                .into_iter()
                .chain([
                    "+messages-resource-download",
                    "--type=mediaId",
                    "--output=image",
                    "--format=json",
                ])
                .map(String::from)
                .chain([
                    format!("--resource-id={id}"),
                    format!("--message-id={message}"),
                    format!("--open-conversation-id={}", record.conversation_id),
                ])
                .collect::<Vec<_>>();
            let downloaded = run(program, &args, Some(temp.path()), Duration::from_secs(15))
                .ok()
                .filter(|out| out.success())
                .and_then(|out| crate::channels::cli_process::loose_object(&out.stdout))
                .ok_or_else(|| "钉钉图片下载失败或已过期".into())
                .and_then(|receipt| read_download(temp.path(), &receipt, message, id, budget));
            match downloaded {
                Ok((image, size)) => {
                    budget -= size;
                    result.images.push(image);
                }
                Err(error) => {
                    if !result.notes.contains(&error) {
                        result.notes.push(error);
                    }
                }
            }
        }
    }
    Ok(result)
}

impl Core {
    pub(crate) fn message_images(&self, id: &str, run: Option<&str>) -> Result<Images, String> {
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
        let images = load_images(&resolved.path, &owner, &record)?;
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
            return Err("图片下载期间钉钉账号、群绑定或任务已变更".into());
        }
        Ok(images)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_download_references_owned_by_the_original_message_and_group() {
        let source = |id: &str, group: &str| {
            json!({
                "resourceId": id, "resourceIdType": "mediaId",
                "download": {"ready": true, "arguments": {
                    "resource-id": id, "message-id": "original", "open-conversation-id": group
                }}
            })
        };
        let reply = json!({"messages": [{
            "messageId": "original", "conversationId": "source",
            "text": "[图片消息](mediaId=@second) 对比 ![图](mediaid:@first)",
            "resourceRefs": [source("@first", "source"), source("foreign", "other"), source("@second", "source")]
        }]});
        assert_eq!(
            lookup_refs(&reply, "source", "original"),
            Some(vec!["@second", "@first"])
        );
        assert!(lookup_refs(&reply, "other", "original").is_none());
    }

    #[test]
    fn image_receipt_requires_the_original_message_and_a_local_image() {
        let dir = tempfile::tempdir().unwrap();
        let data = b"\x89PNG\r\n\x1a\nfixture";
        std::fs::write(dir.path().join("image.png"), data).unwrap();
        let mut receipt = json!({
            "messageVerified": true, "messageId": "message", "resourceId": "picture",
            "resourceType": "mediaId", "localPath": "image.png", "sizeBytes": data.len()
        });
        let (image, size) =
            read_download(dir.path(), &receipt, "message", "picture", MAX_IMAGE_BYTES).unwrap();
        assert_eq!(image.mime_type, "image/png");
        assert_eq!(STANDARD.decode(image.data).unwrap(), data);
        assert_eq!(size, data.len() as u64);
        assert!(read_download(dir.path(), &receipt, "other", "picture", MAX_IMAGE_BYTES).is_err());
        receipt["localPath"] = json!("../image.png");
        assert!(
            read_download(dir.path(), &receipt, "message", "picture", MAX_IMAGE_BYTES).is_err()
        );
    }
}
