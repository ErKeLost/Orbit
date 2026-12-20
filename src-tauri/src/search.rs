//! Search backend for the Search view: file names, file contents (through
//! `git grep` when the folder is a repository, otherwise a bounded walk), and
//! past Pi sessions (titles plus message text).

use serde::Serialize;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::Command;

const MAX_CONTENT_HITS: usize = 60;
const MAX_NAME_HITS: usize = 60;
const MAX_SESSION_HITS: usize = 40;
const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_SESSIONS_SCANNED: usize = 400;

fn expand_home(path: &str) -> PathBuf {
    let home = || std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"));
    if path == "~" {
        if let Some(home) = home() {
            return PathBuf::from(home);
        }
    } else if let Some(rest) = path
        .strip_prefix("~/")
        .or_else(|| path.strip_prefix("~\\"))
    {
        if let Some(home) = home() {
            return PathBuf::from(home).join(rest);
        }
    }
    PathBuf::from(path)
}

fn sessions_dir() -> Option<PathBuf> {
    if let Ok(current) = crate::sessions::sessions_root() {
        if current.is_dir() {
            return Some(current);
        }
    }
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))?;
    let legacy = PathBuf::from(home).join(".pi/sessions");
    legacy.is_dir().then_some(legacy)
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct FileHit {
    pub path: String,
    pub relative: String,
    pub line: Option<u32>,
    pub snippet: Option<String>,
    /** "name" when the query matched the path, "content" when it matched text. */
    pub kind: String,
}

fn path_to_js(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

fn relative_to(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .to_string_lossy()
        .replace('\\', "/")
}

fn git(root: &Path, args: &[&str]) -> Option<String> {
    let mut cmd = Command::new("git");
    crate::hide_window_console(&mut cmd);
    let output = cmd
        .arg("--no-pager")
        .args(["-c", "core.quotePath=false"])
        .arg("-C")
        .arg(root)
        .args(args)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .ok()?;
    if !output.status.success() && output.status.code() != Some(1) {
        return None;
    }
    Some(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn name_hits(root: &Path, query: &str) -> Vec<FileHit> {
    let needle = query.to_lowercase();
    let listed = git(root, &["ls-files", "--cached", "--others", "--exclude-standard"])
        .unwrap_or_default();
    let mut hits = Vec::new();
    for line in listed.lines().filter(|line| !line.trim().is_empty()) {
        let relative = line.trim().replace('\\', "/");
        if !relative.to_lowercase().contains(&needle) {
            continue;
        }
        hits.push(FileHit {
            path: path_to_js(&root.join(&relative)),
            relative,
            line: None,
            snippet: None,
            kind: "name".into(),
        });
        if hits.len() >= MAX_NAME_HITS {
            break;
        }
    }
    hits
}

fn content_hits(root: &Path, query: &str, skip: &[String]) -> Vec<FileHit> {
    // `-F` means a literal query. Escaping a BRE by hand is not equivalent:
    // sequences such as `\+` and `\?` become operators in GNU basic regex.
    let Some(text) = git(
        root,
        &["grep", "-n", "-I", "--no-color", "-m", "2", "-F", "-e", query],
    ) else {
        return Vec::new();
    };
    let mut hits = Vec::new();
    for line in text.lines() {
        let Some((relative, rest)) = line.split_once(':') else { continue };
        let relative = relative.replace('\\', "/");
        if skip.iter().any(|item| item == &relative) {
            continue;
        }
        let (line_number, snippet) = rest.split_once(':').unwrap_or(("0", rest));
        hits.push(FileHit {
            path: path_to_js(&root.join(&relative)),
            relative,
            line: line_number.parse().ok(),
            snippet: Some(snippet.trim().chars().take(240).collect()),
            kind: "content".into(),
        });
        if hits.len() >= MAX_CONTENT_HITS {
            break;
        }
    }
    hits
}

fn walk_names(root: &Path, query: &str, hits: &mut Vec<FileHit>) {
    let needle = query.to_lowercase();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        if hits.len() >= MAX_NAME_HITS {
            return;
        }
        let Ok(read) = std::fs::read_dir(&dir) else { continue };
        for entry in read.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') || name == "node_modules" || name == "target" || name == "dist" {
                continue;
            }
            let path = entry.path();
            let is_dir = entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false);
            if name.to_lowercase().contains(&needle) {
                hits.push(FileHit {
                    path: path_to_js(&path),
                    relative: relative_to(root, &path),
                    line: None,
                    snippet: None,
                    kind: "name".into(),
                });
            }
            if is_dir {
                stack.push(path);
            }
        }
    }
}

/// File names first, then content matches; bounded so a broad query stays fast.
#[tauri::command]
pub async fn search_files(cwd: String, query: String, limit: Option<usize>) -> Result<Vec<FileHit>, String> {
    let query = query.trim().to_string();
    if query.is_empty() {
        return Ok(Vec::new());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let root = expand_home(&cwd);
        let limit = limit.unwrap_or(MAX_NAME_HITS + MAX_CONTENT_HITS);
        let mut hits = if git(&root, &["rev-parse", "--is-inside-work-tree"]).is_some() {
            name_hits(&root, &query)
        } else {
            let mut found = Vec::new();
            walk_names(&root, &query, &mut found);
            found
        };
        let names: Vec<String> = hits.iter().map(|hit| hit.relative.clone()).collect();
        hits.extend(content_hits(&root, &query, &names));
        hits.truncate(limit.max(1));
        Ok(hits)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SessionHit {
    pub cwd: Option<String>,
    pub path: String,
    pub title: String,
    pub snippet: Option<String>,
    pub modified: String,
}

/// Map a byte offset in `text.to_lowercase()` back to a UTF-8 boundary in the
/// original. Lowercasing can expand a character, so this must not treat the
/// offset as a character count (or blindly slice at the same byte).
fn original_offset(text: &str, folded_offset: usize) -> usize {
    let mut current = 0usize;
    for (index, character) in text.char_indices() {
        if current >= folded_offset {
            return index;
        }
        current += character
            .to_lowercase()
            .map(|part| part.len_utf8())
            .sum::<usize>();
        if current > folded_offset {
            return index;
        }
    }
    text.len()
}

fn matching_snippet(text: &str, query: &str) -> Option<String> {
    let folded_at = text.to_lowercase().find(query)?;
    let matched_at = original_offset(text, folded_at);
    let prefix = &text[..matched_at];
    let start = prefix
        .char_indices()
        .rev()
        .nth(59)
        .map(|(index, _)| index)
        .unwrap_or(0);
    let mut end = text.len();
    for (count, (offset, _)) in text[start..].char_indices().enumerate() {
        if count == 200 {
            end = start + offset;
            break;
        }
    }
    Some(text[start..end].replace('\n', " "))
}

#[derive(serde::Deserialize)]
struct SearchTextPart {
    text: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(untagged)]
enum SearchContent {
    Text(String),
    Parts(Vec<SearchTextPart>),
    Other(serde::de::IgnoredAny),
}

#[derive(serde::Deserialize, Default)]
struct SearchMessageBody {
    role: Option<String>,
    content: Option<SearchContent>,
}

/// 零 Base64 分配的搜索行视图：`serde` 在解析 `Parts` 时直接跳过 `image.data`，
/// 使 169 MB 截图会话也可在数毫秒内完成全文检索而不爆内存。
#[derive(serde::Deserialize, Default)]
struct SearchLine {
    #[serde(rename = "type")]
    kind: Option<String>,
    cwd: Option<String>,
    role: Option<String>,
    content: Option<SearchContent>,
    message: Option<SearchMessageBody>,
}

fn extract_search_text(content: Option<SearchContent>) -> String {
    match content {
        Some(SearchContent::Text(text)) => text,
        Some(SearchContent::Parts(parts)) => {
            let mut out = String::new();
            for part in parts {
                if let Some(text) = part.text {
                    if !out.is_empty() {
                        out.push(' ');
                    }
                    out.push_str(&text);
                }
            }
            out
        }
        _ => String::new(),
    }
}

fn ascii_contains_ignore_case(haystack: &[u8], lower_needle: &[u8]) -> bool {
    if lower_needle.is_empty() {
        return true;
    }
    haystack.windows(lower_needle.len()).any(|window| {
        window
            .iter()
            .zip(lower_needle.iter())
            .all(|(&h, &n)| h.to_ascii_lowercase() == n)
    })
}

/// Search one JSONL file incrementally. Real Pi records nest role/content under
/// `message`; accepting the root as a fallback also keeps older fixtures valid.
/// A hit returns as soon as its title and snippet are known, instead of building
/// a second lowercase copy of the entire conversation first.
fn session_hit(path: &Path, query: &str) -> Option<SessionHit> {
    let meta = std::fs::metadata(path).ok()?;
    // 跳过图片 Base64 分配后可安全检索 256 MB 级长会话，不再静默漏掉 16 MB 以上的重度多模态会话。
    if meta.len() > MAX_FILE_BYTES * 128 {
        return None;
    }
    let file = std::fs::File::open(path).ok()?;
    let mut reader = BufReader::with_capacity(256 * 1024, file);
    let mut raw = Vec::with_capacity(8192);
    let mut title = String::new();
    let mut cwd = None;
    let mut title_match = false;
    let mut snippet = None;
    let ascii_query = query.is_ascii().then_some(query.as_bytes());
    let mut saw_header = false;
    loop {
        raw.clear();
        match reader.read_until(b'\n', &mut raw) {
            Ok(0) => break,
            Ok(_) => {}
            Err(_) => return None,
        }
        // 一旦拿到 cwd 与首条用户标题，对纯 ASCII 查询先做裸字节不区分大小写预筛，
        // 命不中直接跳过整行 JSON 解析。
        if saw_header && !title.is_empty() {
            if let Some(needle) = ascii_query {
                if !ascii_contains_ignore_case(&raw, needle) {
                    continue;
                }
            }
        }
        let Ok(value) = serde_json::from_slice::<SearchLine>(&raw) else { continue };
        if value.kind.as_deref() == Some("session") {
            cwd = value.cwd;
            saw_header = true;
            continue;
        }
        saw_header = true;
        let (role, content) = match value.message {
            Some(msg) => (msg.role.unwrap_or_default(), msg.content),
            None => (value.role.unwrap_or_default(), value.content),
        };
        let text = extract_search_text(content);
        if text.trim().is_empty() {
            continue;
        }
        if title.is_empty() && role == "user" {
            title = text.trim().replace('\n', " ").chars().take(90).collect();
            title_match = title.to_lowercase().contains(query);
            if title_match {
                break;
            }
        }
        if snippet.is_none() {
            snippet = matching_snippet(&text, query);
        }
        if snippet.is_some() && !title.is_empty() {
            break;
        }
    }
    if !title_match && snippet.is_none() {
        return None;
    }
    let modified = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|since| since.as_secs().to_string())
        .unwrap_or_default();
    Some(SessionHit {
        cwd,
        path: path.to_string_lossy().into_owned(),
        title: if title.is_empty() {
            path.file_stem().map(|v| v.to_string_lossy().into_owned()).unwrap_or_default()
        } else {
            title
        },
        snippet,
        modified,
    })
}

fn session_bucket_dir(sessions_root: &Path, session_path: &Path) -> Option<PathBuf> {
    let rel = session_path.strip_prefix(sessions_root).ok()?;
    let first = rel.components().next()?;
    match first {
        std::path::Component::Normal(name) => Some(sessions_root.join(name)),
        _ => None,
    }
}

fn sanitize_hit_cwd(
    sessions_root: &Path,
    session_path: &Path,
    raw_cwd: Option<String>,
    bucket_cache: &mut std::collections::HashMap<PathBuf, Option<String>>,
) -> Option<String> {
    let cleaned = raw_cwd
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    if let Some(ref cwd) = cleaned {
        let candidate = Path::new(cwd);
        if !crate::sessions::is_legacy_shadow_worktree_path(cwd)
            && (candidate.is_dir() || crate::sessions::is_managed_worktree_cwd(candidate))
        {
            return cleaned;
        }
    }
    let bucket = session_bucket_dir(sessions_root, session_path)?;
    bucket_cache
        .entry(bucket.clone())
        .or_insert_with(|| crate::sessions::infer_bucket_project_cwd(&bucket))
        .clone()
}

/// Past conversations whose title or message text matches.
#[tauri::command]
pub async fn search_sessions(query: String) -> Result<Vec<SessionHit>, String> {
    let query = query.trim().to_lowercase();
    if query.is_empty() {
        return Ok(Vec::new());
    }
    tauri::async_runtime::spawn_blocking(move || -> Result<Vec<SessionHit>, String> {
        let Some(dir) = sessions_dir() else { return Ok(Vec::new()) };
        let mut files: Vec<(PathBuf, std::time::SystemTime)> = Vec::new();
        let mut stack = vec![dir.clone()];
        while let Some(current) = stack.pop() {
            let Ok(read) = std::fs::read_dir(&current) else { continue };
            for entry in read.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    stack.push(path);
                } else if path.extension().and_then(|value| value.to_str()) == Some("jsonl") {
                    let modified = entry
                        .metadata()
                        .and_then(|meta| meta.modified())
                        .unwrap_or(std::time::UNIX_EPOCH);
                    files.push((path, modified));
                }
            }
        }
        files.sort_by_key(|a| std::cmp::Reverse(a.1));
        let candidates: Vec<PathBuf> = files
            .into_iter()
            .take(MAX_SESSIONS_SCANNED)
            .map(|(path, _)| path)
            .collect();
        let threads = std::thread::available_parallelism()
            .map_or(1, std::num::NonZero::get)
            .clamp(1, 8);
        let mut hits = Vec::new();
        let mut bucket_cache = std::collections::HashMap::new();
        // 按最近修改顺序分批并行扫描，凑满 MAX_SESSION_HITS 立刻早停并严格保留时间倒序。
        let wave_size = (threads * 4).max(16);
        for wave in candidates.chunks(wave_size) {
            let chunk = wave.len().div_ceil(threads);
            let found = std::sync::Mutex::new(Vec::<(usize, SessionHit)>::new());
            std::thread::scope(|scope| {
                for (block_idx, slice) in wave.chunks(chunk.max(1)).enumerate() {
                    let base = block_idx * chunk.max(1);
                    let query = &query;
                    let found = &found;
                    scope.spawn(move || {
                        let mut local = Vec::new();
                        for (offset, path) in slice.iter().enumerate() {
                            if let Some(hit) = session_hit(path, query) {
                                local.push((base + offset, hit));
                            }
                        }
                        if !local.is_empty() {
                            if let Ok(mut guard) = found.lock() {
                                guard.extend(local);
                            }
                        }
                    });
                }
            });
            let mut batch = found.into_inner().unwrap_or_default();
            batch.sort_by_key(|(idx, _)| *idx);
            for (_, mut hit) in batch {
                hit.cwd = sanitize_hit_cwd(&dir, Path::new(&hit.path), hit.cwd, &mut bucket_cache);
                hits.push(hit);
                if hits.len() >= MAX_SESSION_HITS {
                    return Ok(hits);
                }
            }
        }
        Ok(hits)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(name: &str, body: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "orbit-search-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(name);
        std::fs::write(&path, body).unwrap();
        path
    }

    #[test]
    fn session_search_reads_nested_pi_messages() {
        let path = fixture(
            "nested.jsonl",
            concat!(
                "{\"type\":\"session\",\"id\":\"s1\"}\n",
                "{\"type\":\"message\",\"message\":{\"role\":\"user\",\"content\":\"第一句\"}}\n",
                "{\"type\":\"message\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"需要优化 Rust 搜索\"}]}}\n"
            ),
        );
        let hit = session_hit(&path, "rust").expect("nested assistant text is searchable");
        assert_eq!(hit.title, "第一句");
        assert_eq!(hit.snippet.as_deref(), Some("需要优化 Rust 搜索"));
        assert!(session_hit(&path, "not-present").is_none());
        let title = session_hit(&path, "第一").expect("the first user message is the title");
        assert_eq!(title.snippet, None);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn snippets_keep_utf8_and_original_case() {
        let snippet = matching_snippet("这是中文前缀，需要检索 Rust 性能", "性能").unwrap();
        assert_eq!(snippet, "这是中文前缀，需要检索 Rust 性能");
        let expanded = matching_snippet("xİy", "y").unwrap();
        assert_eq!(expanded, "xİy");
    }

    #[test]
    fn git_search_preserves_unicode_filenames_and_forward_slashes() {
        let dir = std::env::temp_dir().join(format!("orbit-search-utf8-{}", uuid::Uuid::new_v4()));
        let docs = dir.join("文档");
        std::fs::create_dir_all(&docs).unwrap();
        let file = docs.join("说明.md");
        std::fs::write(&file, "Orbit 中文全文检索\n").unwrap();

        let mut init = Command::new("git");
        crate::hide_window_console(&mut init);
        assert!(init.arg("-C").arg(&dir).arg("init").status().unwrap().success());
        let mut add = Command::new("git");
        crate::hide_window_console(&mut add);
        assert!(add.arg("-C").arg(&dir).args(["add", "."]).status().unwrap().success());

        let names = name_hits(&dir, "说明");
        assert_eq!(names.len(), 1);
        assert_eq!(names[0].relative, "文档/说明.md");
        assert!(!names[0].path.contains('\\'), "{}", names[0].path);

        let contents = content_hits(&dir, "全文检索", &[]);
        assert_eq!(contents.len(), 1);
        assert_eq!(contents[0].relative, "文档/说明.md");
        assert!(!contents[0].path.contains('\\'), "{}", contents[0].path);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn sanitize_hit_cwd_recovers_project_for_legacy_shadow_session_and_clears_orphan() {
        let base = std::env::temp_dir().join(format!("orbit-search-shadow-{}", uuid::Uuid::new_v4()));
        let project = base.join("real-project");
        let sessions_root = base.join("sessions");
        let bucket_name = crate::sessions::encoded_sessions_dir(&project)
            .file_name()
            .unwrap()
            .to_os_string();
        let bucket = sessions_root.join(&bucket_name);
        let subagent_dir = bucket.join("subagents").join("sub-1");
        let orphan_bucket = sessions_root.join("--shadow-orphan--");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::create_dir_all(&subagent_dir).unwrap();
        std::fs::create_dir_all(&orphan_bucket).unwrap();

        let project_str = project.to_string_lossy().into_owned();
        let legacy_cwd = "/Users/me/Library/Application Support/ai.pi.gui/shadow-git/v3/worktrees/s1/90fc2570f2241936";
        std::fs::write(
            bucket.join("normal.jsonl"),
            format!("{{\"type\":\"session\",\"id\":\"n1\",\"cwd\":{}}}\n", serde_json::to_string(&project_str).unwrap()),
        )
        .unwrap();
        let legacy_file = bucket.join("legacy.jsonl");
        let subagent_file = subagent_dir.join("child.jsonl");
        let orphan_file = orphan_bucket.join("orphan.jsonl");

        let mut cache = std::collections::HashMap::new();
        assert_eq!(
            sanitize_hit_cwd(&sessions_root, &legacy_file, Some(legacy_cwd.into()), &mut cache),
            Some(project_str.clone())
        );
        assert_eq!(
            sanitize_hit_cwd(&sessions_root, &subagent_file, Some(legacy_cwd.into()), &mut cache),
            Some(project_str)
        );
        assert_eq!(
            sanitize_hit_cwd(&sessions_root, &orphan_file, Some(legacy_cwd.into()), &mut cache),
            None
        );

        let _ = std::fs::remove_dir_all(base);
    }
}
