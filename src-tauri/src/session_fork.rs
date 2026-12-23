//! Native conversation forking (`same_cwd`, `worktree`, and `/btw` side questions).
//!
//! Forks operate directly on Pi's v3 JSONL tree without replacing or interrupting
//! the active Pi RPC connection, so users can fork from any completed turn (or
//! mid-turn) into a new tab, an isolated Git worktree, or a read-only `/btw`
//! side-question drawer.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use uuid::Uuid;

pub const FORK_META_TYPE: &str = "pi-gui-fork-meta";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForkResult {
    pub session_path: String,
    pub session_id: String,
    pub cwd: String,
    /// Canonical owning project path (resolved for managed worktrees so the frontend
    /// immediately registers `cwd -> project` without waiting for a restart).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    pub parent_session: String,
    pub mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worktree_branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub forked_from_entry_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForkLineage {
    pub parent_session: String,
    pub parent_exists: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worktree_branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub forked_from_entry_id: Option<String>,
}

struct RawEntry {
    id: Option<String>,
    parent_id: Option<String>,
    kind: String,
    raw_line: String,
    value: Value,
}

fn now_iso() -> Result<String, String> {
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis() as i64;
    Ok(crate::sessions::ms_to_iso(ms))
}

fn validate_session_jsonl(path: &Path) -> Result<PathBuf, String> {
    let root = crate::sessions::sessions_root()?
        .canonicalize()
        .map_err(|_| "Pi 会话目录不可用".to_string())?;
    let target = path
        .canonicalize()
        .map_err(|_| "源会话文件不存在".to_string())?;
    if target.extension().and_then(|v| v.to_str()) != Some("jsonl") || !target.starts_with(&root) {
        return Err("只能操作 Pi 会话目录中的 JSONL 文件".into());
    }
    Ok(target)
}

fn read_jsonl_entries(path: &Path) -> Result<(Option<Value>, Vec<RawEntry>), String> {
    let file = File::open(path).map_err(|e| format!("无法读取会话文件：{e}"))?;
    let reader = BufReader::new(file);
    let mut header: Option<Value> = None;
    let mut entries = Vec::new();
    for line in reader.lines() {
        let line = line.map_err(|e| format!("读取会话行失败：{e}"))?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(value) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let kind = value
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        if kind == "session" {
            header = Some(value);
            continue;
        }
        let id = value.get("id").and_then(Value::as_str).map(str::to_owned);
        let parent_id = value
            .get("parentId")
            .and_then(Value::as_str)
            .map(str::to_owned);
        entries.push(RawEntry {
            id,
            parent_id,
            kind,
            raw_line: trimmed.to_string(),
            value,
        });
    }
    Ok((header, entries))
}

fn entry_is_dangling_tool_call(entry: &RawEntry) -> bool {
    if entry.kind != "message" {
        return false;
    }
    let Some(msg) = entry.value.get("message") else {
        return false;
    };
    if msg.get("role").and_then(Value::as_str) != Some("assistant") {
        return false;
    }
    if msg.get("stopReason").and_then(Value::as_str) == Some("toolUse") {
        return true;
    }
    msg.get("content")
        .and_then(Value::as_array)
        .is_some_and(|blocks| {
            blocks
                .iter()
                .any(|b| b.get("type").and_then(Value::as_str) == Some("toolCall"))
        })
}

fn message_timestamp(entry: &RawEntry) -> Option<i64> {
    if entry.kind != "message" {
        return None;
    }
    entry
        .value
        .get("message")
        .and_then(|m| m.get("timestamp"))
        .and_then(Value::as_i64)
}

fn message_role(entry: &RawEntry) -> Option<&str> {
    if entry.kind != "message" {
        return None;
    }
    entry
        .value
        .get("message")
        .and_then(|m| m.get("role"))
        .and_then(Value::as_str)
}

/// Walk the active `parentId` chain up to the requested cut point (entry id, message timestamp,
/// or file tail) and drop any dangling assistant tool-call tail so mid-turn forks stay valid.
fn select_branch_prefix<'a>(
    entries: &'a [RawEntry],
    upto_entry_id: Option<&str>,
    upto_timestamp: Option<i64>,
    upto_role: Option<&str>,
) -> (Vec<&'a RawEntry>, Option<String>) {
    if entries.is_empty() {
        return (Vec::new(), None);
    }

    let mut by_id: HashMap<&str, usize> = HashMap::new();
    for (idx, entry) in entries.iter().enumerate() {
        if let Some(id) = entry.id.as_deref() {
            by_id.insert(id, idx);
        }
    }

    // Start from the latest entry with an id, walking back along `parentId`.
    let latest_idx = entries
        .iter()
        .rposition(|e| e.id.is_some())
        .unwrap_or(entries.len() - 1);

    let target_idx = if let Some(target_id) = upto_entry_id.filter(|s| !s.trim().is_empty()) {
        by_id.get(target_id).copied().unwrap_or(latest_idx)
    } else if let Some(ts) = upto_timestamp {
        // Walk the active branch first so we prefer entries on the current leaf path.
        let mut active_indices = Vec::new();
        let mut cursor = Some(latest_idx);
        let mut guard = 0usize;
        while let Some(idx) = cursor {
            if guard > entries.len() {
                break;
            }
            guard += 1;
            active_indices.push(idx);
            cursor = entries[idx]
                .parent_id
                .as_deref()
                .and_then(|pid| by_id.get(pid).copied());
        }
        active_indices
            .into_iter()
            .find(|&idx| {
                message_timestamp(&entries[idx]) == Some(ts)
                    && upto_role
                        .map(|r| message_role(&entries[idx]) == Some(r))
                        .unwrap_or(true)
            })
            .or_else(|| {
                entries.iter().rposition(|e| {
                    message_timestamp(e) == Some(ts)
                        && upto_role
                            .map(|r| message_role(e) == Some(r))
                            .unwrap_or(true)
                })
            })
            .unwrap_or(latest_idx)
    } else {
        latest_idx
    };

    // Reconstruct the ancestor chain ending at `target_idx`.
    let mut chain: Vec<&RawEntry> = Vec::new();
    let mut cursor = Some(target_idx);
    let mut guard = 0usize;
    while let Some(idx) = cursor {
        if guard > entries.len() {
            break;
        }
        guard += 1;
        let entry = &entries[idx];
        chain.push(entry);
        cursor = entry
            .parent_id
            .as_deref()
            .and_then(|pid| by_id.get(pid).copied());
    }
    chain.reverse();

    // Trim any dangling assistant `toolCall` at the very end (happens when forking mid-turn).
    while chain.last().is_some_and(|e| entry_is_dangling_tool_call(e)) {
        chain.pop();
    }

    let cut_id = chain.last().and_then(|e| e.id.clone());
    (chain, cut_id)
}

#[allow(clippy::too_many_arguments)]
fn write_forked_jsonl(
    dest_path: &Path,
    new_id: &str,
    target_cwd: &Path,
    parent_session: &Path,
    parent_cwd: &Path,
    kept: &[&RawEntry],
    mode: &str,
    worktree_branch: Option<&str>,
    worktree_path: Option<&Path>,
    forked_from_entry_id: Option<&str>,
    title: Option<&str>,
) -> Result<(), String> {
    if let Some(parent_dir) = dest_path.parent() {
        fs::create_dir_all(parent_dir).map_err(|e| format!("创建目标会话目录失败：{e}"))?;
    }
    let timestamp = now_iso()?;
    let header = json!({
        "type": "session",
        "version": 3,
        "id": new_id,
        "timestamp": timestamp,
        "cwd": target_cwd,
        "parentSession": parent_session,
    });

    let mut tmp = tempfile::NamedTempFile::new_in(
        dest_path.parent().ok_or("无效的目标会话路径")?,
    )
    .map_err(|e| e.to_string())?;

    writeln!(tmp, "{}", serde_json::to_string(&header).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;

    let mut last_id: Option<String> = None;
    for entry in kept {
        writeln!(tmp, "{}", entry.raw_line).map_err(|e| e.to_string())?;
        if let Some(id) = entry.id.as_ref() {
            last_id = Some(id.clone());
        }
    }

    // Record durable fork lineage metadata for the `Forked from` banner.
    let meta_id = Uuid::new_v4().to_string();
    let meta_entry = json!({
        "type": "custom",
        "id": meta_id,
        "parentId": last_id,
        "timestamp": timestamp,
        "customType": FORK_META_TYPE,
        "data": {
            "parentSession": parent_session,
            "parentCwd": parent_cwd,
            "mode": mode,
            "worktreeBranch": worktree_branch,
            "worktreePath": worktree_path,
            "forkedFromEntryId": forked_from_entry_id,
        }
    });
    writeln!(
        tmp,
        "{}",
        serde_json::to_string(&meta_entry).map_err(|e| e.to_string())?
    )
    .map_err(|e| e.to_string())?;
    last_id = Some(meta_id);

    if let Some(name) = title.map(str::trim).filter(|s| !s.is_empty()) {
        let info_id = Uuid::new_v4().to_string();
        let info_entry = json!({
            "type": "session_info",
            "id": info_id,
            "parentId": last_id,
            "timestamp": timestamp,
            "name": name,
        });
        writeln!(
            tmp,
            "{}",
            serde_json::to_string(&info_entry).map_err(|e| e.to_string())?
        )
        .map_err(|e| e.to_string())?;
    }

    tmp.as_file().sync_all().map_err(|e| e.to_string())?;
    tmp.persist(dest_path).map_err(|e| e.error.to_string())?;
    Ok(())
}

fn quick_session_title(path: &Path) -> Option<String> {
    let file = File::open(path).ok()?;
    let reader = BufReader::new(file);
    let mut name: Option<String> = None;
    let mut first_user: Option<String> = None;
    for line in reader.lines().take(400).flatten() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        match val.get("type").and_then(Value::as_str) {
            Some("session_info") => {
                if let Some(n) = val.get("name").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
                    name = Some(n.to_string());
                }
            }
            Some("message")
                if first_user.is_none()
                    && val.pointer("/message/role").and_then(Value::as_str) == Some("user") =>
            {
                if let Some(text) = val.pointer("/message/content").and_then(|c| {
                    c.as_str().map(str::to_owned).or_else(|| {
                        c.as_array().and_then(|arr| {
                            arr.iter().find_map(|p| {
                                (p.get("type").and_then(Value::as_str) == Some("text"))
                                    .then(|| p.get("text").and_then(Value::as_str))
                                    .flatten()
                                    .map(str::to_owned)
                            })
                        })
                    })
                }) {
                    let compact: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
                    if !compact.is_empty() {
                        first_user = Some(compact.chars().take(48).collect());
                    }
                }
            }
            _ => {}
        }
    }
    name.or(first_user)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn fork_session_impl(
    source_path: &Path,
    cwd: &Path,
    upto_entry_id: Option<&str>,
    upto_timestamp: Option<i64>,
    upto_role: Option<&str>,
    mode: &str,
    copy_uncommitted: bool,
    title: Option<&str>,
) -> Result<ForkResult, String> {
    if !matches!(mode, "same_cwd" | "worktree" | "btw") {
        return Err(format!("不支持的分叉模式：{mode}"));
    }

    let (header, entries, canonical_source) = if source_path.as_os_str().is_empty() {
        (None, Vec::new(), PathBuf::new())
    } else {
        let canonical = validate_session_jsonl(source_path)?;
        let (hdr, list) = read_jsonl_entries(&canonical)?;
        (hdr, list, canonical)
    };

    let source_cwd = header
        .as_ref()
        .and_then(|h| h.get("cwd"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| cwd.to_path_buf());

    let (kept, cut_id) = select_branch_prefix(&entries, upto_entry_id, upto_timestamp, upto_role);

    let default_title = title.map(str::to_owned).or_else(|| {
        if mode == "btw" {
            None
        } else {
            quick_session_title(&canonical_source).map(|t| format!("Fork · {t}"))
        }
    });

    match mode {
        "same_cwd" => {
            let new_id = Uuid::new_v4().to_string();
            let dir = crate::sessions::encoded_sessions_dir(&source_cwd);
            let dest = dir.join(format!("orbit-fork-{new_id}.jsonl"));
            write_forked_jsonl(
                &dest,
                &new_id,
                &source_cwd,
                &canonical_source,
                &source_cwd,
                &kept,
                mode,
                None,
                None,
                cut_id.as_deref(),
                default_title.as_deref(),
            )?;
            Ok(ForkResult {
                session_path: dest.to_string_lossy().into_owned(),
                session_id: new_id,
                cwd: source_cwd.to_string_lossy().into_owned(),
                project: None,
                parent_session: canonical_source.to_string_lossy().into_owned(),
                mode: mode.to_string(),
                worktree_branch: None,
                worktree_path: None,
                forked_from_entry_id: cut_id,
            })
        }
        "btw" => {
            let new_id = Uuid::new_v4().to_string();
            let dir = crate::sessions::sessions_root()?.join("_btw");
            let dest = dir.join(format!("btw-{new_id}.jsonl"));
            write_forked_jsonl(
                &dest,
                &new_id,
                &source_cwd,
                &canonical_source,
                &source_cwd,
                &kept,
                mode,
                None,
                None,
                cut_id.as_deref(),
                title,
            )?;
            Ok(ForkResult {
                session_path: dest.to_string_lossy().into_owned(),
                session_id: new_id,
                cwd: source_cwd.to_string_lossy().into_owned(),
                project: None,
                parent_session: canonical_source.to_string_lossy().into_owned(),
                mode: mode.to_string(),
                worktree_branch: None,
                worktree_path: None,
                forked_from_entry_id: cut_id,
            })
        }
        "worktree" => {
            #[cfg(not(desktop))]
            {
                let _ = copy_uncommitted;
                return Err("独立工作树分叉仅支持桌面端".into());
            }
            #[cfg(desktop)]
            {
                // If promoting from an internal `_btw` drawer JSONL, point `parentSession`
                // back to the original conversation instead of the hidden `_btw` file.
                let effective_parent = if canonical_source
                    .parent()
                    .and_then(|p| p.file_name())
                    .and_then(|n| n.to_str())
                    == Some("_btw")
                {
                    header
                        .as_ref()
                        .and_then(|h| h.get("parentSession"))
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(PathBuf::from)
                        .unwrap_or_else(|| canonical_source.clone())
                } else {
                    canonical_source.clone()
                };
                let gate = crate::session_worktree_remove::checkout_lock(&source_cwd);
                let _checkout = gate.read().map_err(|e| e.to_string())?;
                let storage = crate::session_worktrees::storage()?;
                let record = crate::session_worktrees::create(
                    &storage,
                    &source_cwd,
                    &source_cwd,
                    "HEAD",
                    crate::session_worktrees::SetupOptions {
                        include_changes: copy_uncommitted,
                        fetch_latest: false,
                        branch_slug: None,
                        prefetched_base: None,
                        attached: false,
                    },
                    crate::sessions::encoded_sessions_dir,
                )?;
                if let Err(err) = write_forked_jsonl(
                    &record.session_path,
                    &record.id,
                    &record.cwd,
                    &effective_parent,
                    &source_cwd,
                    &kept,
                    mode,
                    Some(&record.branch),
                    Some(&record.tree),
                    cut_id.as_deref(),
                    default_title.as_deref(),
                ) {
                    crate::session_worktrees::rollback_created(&record);
                    return Err(err);
                }
                Ok(ForkResult {
                    session_path: record.session_path.to_string_lossy().into_owned(),
                    session_id: record.id,
                    cwd: record.cwd.to_string_lossy().into_owned(),
                    project: Some(record.project.to_string_lossy().into_owned()),
                    parent_session: effective_parent.to_string_lossy().into_owned(),
                    mode: mode.to_string(),
                    worktree_branch: Some(record.branch),
                    worktree_path: Some(record.tree.to_string_lossy().into_owned()),
                    forked_from_entry_id: cut_id,
                })
            }
        }
        _ => unreachable!(),
    }
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn fork_session(
    source_path: String,
    cwd: String,
    mode: String,
    upto_entry_id: Option<String>,
    upto_timestamp: Option<i64>,
    upto_role: Option<String>,
    copy_uncommitted: Option<bool>,
    title: Option<String>,
) -> Result<ForkResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        fork_session_impl(
            Path::new(&source_path),
            Path::new(&cwd),
            upto_entry_id.as_deref(),
            upto_timestamp,
            upto_role.as_deref(),
            &mode,
            copy_uncommitted.unwrap_or(true),
            title.as_deref(),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn session_fork_lineage(session_path: String) -> Result<Option<ForkLineage>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if session_path.trim().is_empty() {
            return Ok(None);
        }
        let Ok(target) = validate_session_jsonl(Path::new(&session_path)) else {
            return Ok(None);
        };
        let (header, entries) = read_jsonl_entries(&target)?;
        let header_parent = header
            .as_ref()
            .and_then(|h| h.get("parentSession"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);

        let meta = entries.iter().rev().find(|e| {
            e.kind == "custom"
                && e.value.get("customType").and_then(Value::as_str) == Some(FORK_META_TYPE)
        });
        let data = meta.and_then(|e| e.value.get("data"));
        let parent_session = data
            .and_then(|d| d.get("parentSession"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or(header_parent);

        let Some(parent_session) = parent_session else {
            return Ok(None);
        };
        let parent_path = PathBuf::from(&parent_session);
        let parent_exists = parent_path.is_file();
        let parent_title = if parent_exists {
            quick_session_title(&parent_path)
        } else {
            None
        };
        let parent_cwd = data
            .and_then(|d| d.get("parentCwd"))
            .and_then(Value::as_str)
            .map(str::to_owned);

        Ok(Some(ForkLineage {
            parent_session,
            parent_exists,
            parent_title,
            parent_cwd,
            mode: data.and_then(|d| d.get("mode")).and_then(Value::as_str).map(str::to_owned),
            worktree_branch: data
                .and_then(|d| d.get("worktreeBranch"))
                .and_then(Value::as_str)
                .map(str::to_owned),
            worktree_path: data
                .and_then(|d| d.get("worktreePath"))
                .and_then(Value::as_str)
                .map(str::to_owned),
            forked_from_entry_id: data
                .and_then(|d| d.get("forkedFromEntryId"))
                .and_then(Value::as_str)
                .map(str::to_owned),
        }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn promote_btw_session(
    btw_session_path: String,
    target_cwd: String,
    mode: String,
    title: Option<String>,
) -> Result<ForkResult, String> {
    let promote_mode = if mode == "worktree" { "worktree" } else { "same_cwd" }.to_string();
    tauri::async_runtime::spawn_blocking(move || {
        fork_session_impl(
            Path::new(&btw_session_path),
            Path::new(&target_cwd),
            None,
            None,
            None,
            &promote_mode,
            true,
            title.as_deref(),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_entry(id: &str, parent_id: Option<&str>, role: &str, ts: i64, tool_call: bool) -> RawEntry {
        let value = if tool_call {
            json!({
                "type": "message",
                "id": id,
                "parentId": parent_id,
                "message": {
                    "role": role,
                    "timestamp": ts,
                    "stopReason": "toolUse",
                    "content": [{ "type": "toolCall", "id": "tc1", "name": "read", "arguments": {} }]
                }
            })
        } else {
            json!({
                "type": "message",
                "id": id,
                "parentId": parent_id,
                "message": {
                    "role": role,
                    "timestamp": ts,
                    "stopReason": "stop",
                    "content": [{ "type": "text", "text": id }]
                }
            })
        };
        RawEntry {
            id: Some(id.to_string()),
            parent_id: parent_id.map(str::to_owned),
            kind: "message".to_string(),
            raw_line: serde_json::to_string(&value).unwrap(),
            value,
        }
    }

    #[test]
    fn trims_dangling_tool_call_on_mid_turn_fork() {
        let entries = vec![
            mk_entry("e1", None, "user", 100, false),
            mk_entry("e2", Some("e1"), "assistant", 200, false),
            mk_entry("e3", Some("e2"), "user", 300, false),
            mk_entry("e4", Some("e3"), "assistant", 400, true),
        ];
        let (kept, cut) = select_branch_prefix(&entries, None, None, None);
        assert_eq!(kept.len(), 3);
        assert_eq!(cut.as_deref(), Some("e3"));
    }

    #[test]
    fn truncates_to_requested_turn_timestamp() {
        let entries = vec![
            mk_entry("e1", None, "user", 100, false),
            mk_entry("e2", Some("e1"), "assistant", 200, false),
            mk_entry("e3", Some("e2"), "user", 300, false),
            mk_entry("e4", Some("e3"), "assistant", 400, false),
        ];
        let (kept, cut) = select_branch_prefix(&entries, None, Some(200), Some("assistant"));
        assert_eq!(kept.len(), 2);
        assert_eq!(cut.as_deref(), Some("e2"));
    }
}
