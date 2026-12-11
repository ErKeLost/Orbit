use serde::Serialize;
use std::path::{Component, Path, PathBuf};
use std::process::Command;

/// The local half of a review: what the reviewer should read *around* a diff.
///
/// A review of the patch alone can only catch what is visible inside it. The
/// expensive part of a good review — and the part CodeRabbit sells — is the
/// context: the full body of each changed file, its tests, the conventions the
/// project wrote down, and what recently touched those files.
///
/// Everything here is read-only and budgeted: a review must never upload an
/// entire repository, and it must never fail because one file is huge.
const DEFAULT_BUDGET: usize = 60_000;
const MIN_BUDGET: usize = 8_000;
const MAX_BUDGET: usize = 200_000;
const MAX_FILE_CHARS: usize = 12_000;
const MAX_CONVENTION_CHARS: usize = 4_000;
const MAX_COMMITS: usize = 8;
const MAX_TEST_CANDIDATES: usize = 24;
const MAX_INCLUDES: usize = 8;
const MAX_INCLUDE_BYTES: u64 = 30_000;
const MAX_INCLUDE_TOTAL: usize = 150_000;

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReviewPackFile {
    /// Repository-relative path, the way the diff names it.
    pub path: String,
    /// Why this file was included: `changed`, `test`, `sibling`, `convention`.
    pub reason: String,
    pub content: String,
    pub truncated: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReviewContextPack {
    pub files: Vec<ReviewPackFile>,
    pub commits: Vec<String>,
    /// Changed paths that are not present in this checkout (different branch).
    pub missing: Vec<String>,
    pub bytes: usize,
    pub budget: usize,
}

#[tauri::command]
pub async fn inbox_review_context(
    root: String,
    paths: Vec<String>,
    budget: Option<usize>,
) -> Result<ReviewContextPack, String> {
    tauri::async_runtime::spawn_blocking(move || build_pack(&root, &paths, budget))
        .await
        .map_err(|error| error.to_string())?
}

fn build_pack(root: &str, paths: &[String], budget: Option<usize>) -> Result<ReviewContextPack, String> {
    let root = expand_home(root);
    let root = std::fs::canonicalize(&root).map_err(|error| format!("无法读取项目目录：{error}"))?;
    let budget = budget.unwrap_or(DEFAULT_BUDGET).clamp(MIN_BUDGET, MAX_BUDGET);
    let mut used = 0usize;

    let mut files: Vec<ReviewPackFile> = Vec::new();
    let mut missing: Vec<String> = Vec::new();
    let mut seen: Vec<PathBuf> = Vec::new();
    let mut test_candidates = 0usize;

    let push = |file: ReviewPackFile, files: &mut Vec<ReviewPackFile>, used: &mut usize| {
        let size = file.content.chars().count();
        *used += size;
        files.push(file);
    };

    for raw in paths.iter().take(200) {
        let Some(relative) = safe_relative(raw) else {
            continue;
        };
        let absolute = root.join(&relative);
        let Ok(canonical) = std::fs::canonicalize(&absolute) else {
            missing.push(relative.to_string_lossy().replace('\\', "/"));
            continue;
        };
        if !canonical.starts_with(&root) || seen.contains(&canonical) {
            continue;
        }
        seen.push(canonical.clone());
        let Some(content) = read_text(&canonical, MAX_FILE_CHARS) else {
            continue;
        };
        if used + content.text.chars().count() > budget {
            continue;
        }
        push(
            ReviewPackFile {
                path: relative.to_string_lossy().replace('\\', "/"),
                reason: "changed".into(),
                content: content.text,
                truncated: content.truncated,
            },
            &mut files,
            &mut used,
        );

        // Tests and a directory index are what a reviewer needs to judge
        // behaviour and imports without guessing.
        for candidate in test_candidates_for(&relative) {
            if test_candidates >= MAX_TEST_CANDIDATES {
                break;
            }
            let candidate_abs = root.join(&candidate);
            let Ok(candidate_canonical) = std::fs::canonicalize(&candidate_abs) else {
                continue;
            };
            if !candidate_canonical.starts_with(&root) || seen.contains(&candidate_canonical) {
                continue;
            }
            test_candidates += 1;
            seen.push(candidate_canonical.clone());
            let Some(content) = read_text(&candidate_canonical, MAX_FILE_CHARS / 2) else {
                continue;
            };
            if used + content.text.chars().count() > budget {
                continue;
            }
            push(
                ReviewPackFile {
                    path: candidate.to_string_lossy().replace('\\', "/"),
                    reason: "test".into(),
                    content: content.text,
                    truncated: content.truncated,
                },
                &mut files,
                &mut used,
            );
        }
    }

    // Review instructions, in the order that matters: REVIEW.md (review-only
    // rules), then the project memory files, then REVIEW.md files above each
    // changed path — the same layering Claude Code documents.
    let mut convention_paths: Vec<PathBuf> = vec![
        PathBuf::from("REVIEW.md"),
        PathBuf::from("CLAUDE.md"),
        PathBuf::from("AGENTS.md"),
        PathBuf::from("CONTRIBUTING.md"),
    ];
    let mut subdirectory_seen: Vec<String> = Vec::new();
    for raw in paths.iter().take(200) {
        let Some(relative) = safe_relative(raw) else { continue };
        let mut parent = relative.parent();
        while let Some(dir) = parent {
            if dir.as_os_str().is_empty() {
                break;
            }
            let candidate = dir.join("REVIEW.md");
            let name = candidate.to_string_lossy().replace('\\', "/");
            if !subdirectory_seen.contains(&name) {
                subdirectory_seen.push(name);
                convention_paths.push(candidate);
            }
            parent = dir.parent();
            if subdirectory_seen.len() >= 3 {
                break;
            }
        }
    }

    for relative in convention_paths {
        let candidate = root.join(&relative);
        let Ok(canonical) = std::fs::canonicalize(&candidate) else {
            continue;
        };
        if !canonical.starts_with(&root) || seen.contains(&canonical) {
            continue;
        }
        seen.push(canonical.clone());
        let Some(mut content) = read_text(&canonical, MAX_CONVENTION_CHARS) else {
            continue;
        };
        if relative.file_name().map(|name| name == "REVIEW.md").unwrap_or(false) {
            content.text = expand_includes(&root, &content.text);
        }
        if used + content.text.chars().count() > budget {
            continue;
        }
        push(
            ReviewPackFile {
                path: relative.to_string_lossy().replace('\\', "/"),
                reason: "convention".into(),
                content: content.text,
                truncated: content.truncated,
            },
            &mut files,
            &mut used,
        );
    }

    let commits = recent_commits(&root, paths);
    Ok(ReviewContextPack {
        files,
        commits,
        missing,
        bytes: used,
        budget,
    })
}

struct Text {
    text: String,
    truncated: bool,
}

fn read_text(path: &Path, max_chars: usize) -> Option<Text> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > 2 * 1024 * 1024 {
        return None;
    }
    let bytes = std::fs::read(path).ok()?;
    if bytes.iter().take(8_000).any(|byte| *byte == 0) {
        return None;
    }
    let text = String::from_utf8_lossy(&bytes).into_owned();
    if text.chars().count() <= max_chars {
        return Some(Text { text, truncated: false });
    }
    let clipped: String = text.chars().take(max_chars).collect();
    Some(Text { text: clipped, truncated: true })
}

/// Only repository-relative paths: no absolute paths, no `..`, no drive roots.
fn safe_relative(raw: &str) -> Option<PathBuf> {
    let path = PathBuf::from(raw.trim());
    if path.as_os_str().is_empty() || path.is_absolute() {
        return None;
    }
    let mut depth = 0i32;
    for component in path.components() {
        match component {
            Component::Normal(_) => depth += 1,
            Component::CurDir => {}
            _ => return None,
        }
    }
    if depth == 0 {
        return None;
    }
    Some(path)
}

/// `src/a/b.ts` → `src/a/b.test.ts`, `src/a/b.spec.ts`, `src/a/__tests__/b.ts`,
/// plus `src/a/index.ts` for the directory. Only paths that exist survive later.
fn test_candidates_for(relative: &Path) -> Vec<PathBuf> {
    let dir = relative.parent().unwrap_or(Path::new(""));
    let stem = relative.file_stem().map(|value| value.to_string_lossy().into_owned()).unwrap_or_default();
    let ext = relative.extension().map(|value| value.to_string_lossy().into_owned()).unwrap_or_default();
    if stem.is_empty() {
        return Vec::new();
    }
    let mut candidates = Vec::new();
    if !ext.is_empty() {
        candidates.push(dir.join(format!("{stem}.test.{ext}")));
        candidates.push(dir.join(format!("{stem}.spec.{ext}")));
        candidates.push(dir.join(format!("{stem}_test.{ext}")));
        if ext == "ts" {
            candidates.push(dir.join(format!("{stem}.test.tsx")));
        }
    }
    candidates.push(dir.join("__tests__").join(format!("{stem}.{ext}")));
    candidates.push(dir.join("index.ts"));
    candidates
}

fn recent_commits(root: &Path, paths: &[String]) -> Vec<String> {
    let mut commits: Vec<String> = Vec::new();
    for raw in paths.iter().take(MAX_TEST_CANDIDATES) {
        let Some(relative) = safe_relative(raw) else {
            continue;
        };
        let mut cmd = Command::new("git");
        cmd.arg("-C").arg(root).args(["log", "-n", "1", "--format=%h %s", "--"]).arg(&relative);
        crate::hide_window_console(&mut cmd);
        let Ok(output) = cmd.output() else { continue };
        if !output.status.success() {
            continue;
        }
        let line = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if line.is_empty() || commits.iter().any(|existing| existing == &line) {
            continue;
        }
        commits.push(line);
        if commits.len() >= MAX_COMMITS {
            break;
        }
    }
    commits
}

/// Claude Code lets a root `REVIEW.md` pull other rule files in with a line that
/// is only `@name` (and a skill's `SKILL.md` via `@.claude/skills/<dir>/SKILL.md`).
/// The same one-level rule is applied here: root-relative files only, at most
/// eight, so a review never silently grows to the size of a repository.
fn expand_includes(root: &Path, text: &str) -> String {
    let mut included = 0usize;
    let mut bytes = text.len();
    let mut out: Vec<String> = Vec::new();
    for line in text.lines() {
        let trimmed = line.trim();
        let Some(name) = trimmed.strip_prefix('@') else {
            out.push(line.to_string());
            continue;
        };
        if name.is_empty() || name.contains(' ') || included >= MAX_INCLUDES {
            out.push(line.to_string());
            continue;
        }
        let candidate = root.join(name);
        let Ok(canonical) = std::fs::canonicalize(&candidate) else {
            out.push(line.to_string());
            continue;
        };
        if !canonical.starts_with(root) || !canonical.is_file() {
            out.push(line.to_string());
            continue;
        }
        let Ok(meta) = std::fs::metadata(&canonical) else {
            out.push(line.to_string());
            continue;
        };
        if meta.len() > MAX_INCLUDE_BYTES || bytes + meta.len() as usize > MAX_INCLUDE_TOTAL {
            out.push(format!("<!-- {name}: 未包含（超出大小限制） -->"));
            continue;
        }
        let Ok(contents) = std::fs::read_to_string(&canonical) else {
            out.push(line.to_string());
            continue;
        };
        bytes += contents.len();
        included += 1;
        out.push(format!("<!-- included from {name} -->\n{}", contents.trim_end()));
    }
    out.join("\n")
}

fn expand_home(input: &str) -> PathBuf {
    if input == "~" {
        return dirs_home()
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(input));
    }
    if let Some(rest) = input
        .strip_prefix("~/")
        .or_else(|| input.strip_prefix("~\\"))
    {
        return dirs_home()
            .map(|home| PathBuf::from(home).join(rest))
            .unwrap_or_else(|| PathBuf::from("~").join(rest));
    }
    PathBuf::from(input)
}

fn dirs_home() -> Option<String> {
    std::env::var("HOME")
        .ok()
        .filter(|value| !value.is_empty())
        .or_else(|| {
            std::env::var("USERPROFILE")
                .ok()
                .filter(|value| !value.is_empty())
        })
}
