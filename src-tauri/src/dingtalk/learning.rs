//! Source-backed lessons from a single DingTalk draft. The desktop supplies a line it
//! actually observed in a successful read. Durable evidence contains no tool output.
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::Read;
use std::path::{Component, Path, PathBuf};

use super::{hindsight, memory::{self, Entry, Scope}};

const MAX_BYTES: u64 = 2 * 1024 * 1024;
const MAX_LINE: usize = 800;
const HITS: usize = 3;

#[derive(Deserialize)]
pub(crate) struct Witness {
    pub root: String,
    pub path: String,
    pub line: usize,
    pub text: String,
}

#[derive(Deserialize)]
pub(crate) struct Candidate {
    pub method: String,
    pub sources: Vec<Witness>,
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
pub(crate) struct Anchor {
    /// Basename of an authorized project root, used to disambiguate multi-root projects.
    repo: String,
    path: String,
    line: usize,
    digest: String,
    /// 目标行及紧邻上下各 1 行非空代码的归一化指纹：仅当整块代码（≥3 行完整上下文）在文件他处改动后
    /// 原样平移时才触发抗演进重定位；若紧邻行本身被改写，视为规则变化并安全失效。
    #[serde(default, skip_serializing_if = "String::is_empty")]
    line_hash: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    prev_hash: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    next_hash: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    symbol_hint: String,
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
pub(crate) struct Lesson {
    pub(crate) method: String,
    anchors: Vec<Anchor>,
    /// Associates this extraction with the exact reply that may eventually be sent.
    draft_hash: String,
}

#[derive(Debug, Serialize)]
pub(crate) struct Hit {
    /// Local ledger ID only when the method itself is in the current group scope.
    #[serde(skip)]
    pub(crate) source_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) method: Option<String>,
    pub(crate) sources: Vec<String>,
}

pub(super) fn hash(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

fn safe_relative(path: &str) -> bool {
    if path.is_empty()
        || path.len() > 512
        || path.contains(':')
        || path.starts_with(['/', '\\'])
        || path.chars().any(char::is_control)
    {
        return false;
    }
    let normalized = path.replace('\\', "/");
    let name = Path::new(&normalized);
    if !name.components().all(|part| matches!(part, Component::Normal(_))) {
        return false;
    }
    if normalized.split('/').any(|part| {
        let lower = part.to_ascii_lowercase();
        part.is_empty() || part.starts_with('.') || matches!(lower.as_str(), "node_modules" | "target" | "credentials" | "secrets")
            || lower.starts_with("credentials.") || lower.starts_with("secrets.")
            || ["id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"].iter().any(|prefix| lower.starts_with(prefix))
    }) { return false; }
    const PRIVATE_EXTENSIONS: &[&str] = &["pem", "key", "p12", "pfx", "keystore", "jks", "kdbx", "gpg"];
    let extension = name.extension().and_then(|s| s.to_str()).unwrap_or_default().to_ascii_lowercase();
    !PRIVATE_EXTENSIONS.contains(&extension.as_str())
}

/// A recall checks at most 8 MiB, reading each canonical file once even if several
/// lessons cite different lines. The cache lives for this call, never across revisions.
struct Sources {
    remaining: u64,
    files: HashMap<PathBuf, Option<(String, String)>>,
}

fn normalize_snippet(line: &str) -> String {
    line.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn nearest_symbol(lines: &[&str], zero_based: usize) -> String {
    let start = zero_based.saturating_sub(40);
    for idx in (start..=zero_based).rev() {
        let trimmed = lines[idx].trim();
        let is_decl = ["pub fn ", "fn ", "pub(crate) fn ", "pub(super) fn ", "async fn ", "export function ", "export async function ", "function ", "class ", "export class ", "struct ", "impl ", "def "]
            .iter()
            .any(|prefix| trimmed.starts_with(prefix));
        if is_decl {
            return trimmed.chars().take(80).collect();
        }
    }
    String::new()
}

fn neighbor_hashes(lines: &[&str], zero_based: usize) -> (String, String, String, String) {
    let line_hash = hash(&normalize_snippet(lines[zero_based]));
    let prev_hash = (0..zero_based)
        .rev()
        .find_map(|i| {
            let norm = normalize_snippet(lines[i]);
            (!norm.is_empty()).then(|| hash(&norm))
        })
        .unwrap_or_default();
    let next_hash = ((zero_based + 1)..lines.len())
        .find_map(|i| {
            let norm = normalize_snippet(lines[i]);
            (!norm.is_empty()).then(|| hash(&norm))
        })
        .unwrap_or_default();
    let symbol_hint = nearest_symbol(lines, zero_based);
    (line_hash, prev_hash, next_hash, symbol_hint)
}

impl Sources {
    fn new() -> Self { Self { remaining: 4 * MAX_BYTES, files: HashMap::new() } }

    fn load(&mut self, root: &Path, path: &str) -> Option<&(String, String)> {
        if !safe_relative(path) { return None; }
        let normalized_path = path.replace('\\', "/");
        let target = root.join(&normalized_path).canonicalize().ok()?;
        let relative = target.strip_prefix(root).ok()?.to_str()?.replace(std::path::MAIN_SEPARATOR, "/");
        if !safe_relative(&relative) { return None; }
        self.files.entry(target.clone()).or_insert_with(|| {
            let meta = target.metadata().ok()?;
            let limit = self.remaining.min(MAX_BYTES);
            if !meta.is_file() || meta.len() > limit { return None; }
            let mut bytes = Vec::new();
            File::open(target).ok()?.take(limit + 1).read_to_end(&mut bytes).ok()?;
            self.remaining = self.remaining.saturating_sub(bytes.len() as u64);
            if bytes.len() as u64 > limit || bytes.contains(&0) { return None; }
            let contents = String::from_utf8(bytes).ok()?;
            Some((hash(&contents), contents))
        }).as_ref()
    }

    fn line_with_context(&mut self, root: &Path, path: &str, line: usize) -> Option<(String, String, String, String, String, String)> {
        if line == 0 { return None; }
        let (digest, contents) = self.load(root, path)?;
        let lines: Vec<&str> = contents.lines().collect();
        let raw = *lines.get(line - 1)?;
        let excerpt = raw.trim();
        if excerpt.len() > MAX_LINE || excerpt.chars().filter(|c| c.is_alphanumeric()).count() < 4 { return None; }
        let (line_hash, prev_hash, next_hash, symbol_hint) = neighbor_hashes(&lines, line - 1);
        Some((digest.clone(), excerpt.to_owned(), line_hash, prev_hash, next_hash, symbol_hint))
    }

    /// 精确匹配文件 SHA-256；若文件其他位置改动导致 SHA-256 变化，但目标行及紧邻上下两行完整代码块原样平移，
    /// 则返回重定位后的 `(new_line, excerpt, relocated)`。
    fn resolve_anchor(&mut self, root: &Path, anchor: &Anchor) -> Option<(usize, String, bool)> {
        if anchor.line == 0 { return None; }
        let (digest, contents) = self.load(root, &anchor.path)?;
        let lines: Vec<&str> = contents.lines().collect();
        if digest == &anchor.digest {
            let excerpt = lines.get(anchor.line - 1)?.trim();
            if excerpt.len() > MAX_LINE || excerpt.chars().filter(|c| c.is_alphanumeric()).count() < 4 { return None; }
            return Some((anchor.line, excerpt.to_owned(), false));
        }
        // 抗演进重定位要求目标行与紧邻上下两行完整块指纹都存在（避免 2 行小文件邻行被改写时误放行）。
        if anchor.line_hash.is_empty() || anchor.prev_hash.is_empty() || anchor.next_hash.is_empty() {
            return None;
        }
        let mut matches = Vec::new();
        for idx in 0..lines.len() {
            let excerpt = lines[idx].trim();
            if excerpt.len() > MAX_LINE || excerpt.chars().filter(|c| c.is_alphanumeric()).count() < 4 {
                continue;
            }
            if hash(&normalize_snippet(excerpt)) != anchor.line_hash {
                continue;
            }
            let (_, prev_hash, next_hash, symbol_hint) = neighbor_hashes(&lines, idx);
            if prev_hash == anchor.prev_hash && next_hash == anchor.next_hash {
                let symbol_match = anchor.symbol_hint.is_empty() || symbol_hint == anchor.symbol_hint;
                if symbol_match {
                    matches.push((idx + 1, excerpt.to_owned()));
                }
            }
        }
        if matches.len() == 1 {
            let (new_line, excerpt) = matches.pop()?;
            return Some((new_line, excerpt, true));
        }
        None
    }
}

fn roots(cwd: &str, extras: &[String]) -> Vec<PathBuf> {
    let mut seen = HashSet::new();
    std::iter::once(cwd).chain(extras.iter().map(String::as_str)).take(32)
        .map(Path::new).filter(|p| p.is_absolute()).filter_map(|p| p.canonicalize().ok())
        .filter(|p| p.is_dir() && seen.insert(p.clone())).collect()
}

impl Lesson {
    pub(super) fn capture(candidate: Candidate, draft: &str, cwd: &str, extras: &[String]) -> Option<Self> {
        let method = candidate.method.trim();
        if draft.trim().is_empty() || method.chars().count() > 320 || method.contains(['\r', '\n'])
            || memory::searchable(method).is_none() || memory::tokens(method).is_empty() || hindsight::clean(method, cwd, 320) != method
            || candidate.sources.is_empty() || candidate.sources.len() > 2 { return None; }
        let allowed = roots(cwd, extras);
        let mut reader = Sources::new();
        let mut anchors = Vec::new();
        for source in candidate.sources {
            if source.text.len() > MAX_LINE { return None; }
            let root = Path::new(&source.root).canonicalize().ok()?;
            if !allowed.contains(&root) { return None; }
            let (digest, line, line_hash, prev_hash, next_hash, symbol_hint) = reader.line_with_context(&root, &source.path, source.line)?;
            if line != source.text.trim() || hindsight::clean(&line, cwd, MAX_LINE) != line { return None; }
            let anchor = Anchor {
                repo: root.file_name()?.to_str()?.to_owned(),
                path: source.path.replace('\\', "/"),
                line: source.line,
                digest,
                line_hash,
                prev_hash,
                next_hash,
                symbol_hint,
            };
            if !anchors.contains(&anchor) { anchors.push(anchor); }
        }
        Some(Self { method: method.into(), anchors, draft_hash: hash(draft.trim()) })
    }

    pub(super) fn matches_reply(&self, text: &str) -> bool { self.draft_hash == hash(text.trim()) }

    pub(super) fn references(&self) -> Vec<String> {
        self.anchors.iter().map(|a| format!("{}/{}:{}", a.repo, a.path, a.line)).collect()
    }

    /// A cross-group draft receives only lines independently resolved in its own workspace.
    /// Group-supplied prose, past answers, chat identifiers and local paths never leave scope.
    fn resolve(&self, cwd: &str, allowed: &[PathBuf], same_scope: bool, reader: &mut Sources) -> Option<Hit> {
        if self.anchors.is_empty() || self.anchors.len() > 2 { return None; }
        if self.anchors.iter().any(|a| !safe_relative(&a.path)) { return None; }
        let mut resolved = HashMap::new();
        for anchor in &self.anchors {
            if resolved.contains_key(&anchor.repo) { continue; }
            let named = |root: &Path| root.file_name().is_some_and(|name| name == anchor.repo.as_str());
            let has_named = allowed.iter().any(|root| named(root));
            // A renamed checkout must have all paths cited for this repository. Multiple
            // plausible roots are ambiguous, even when one fits within the read budget.
            let mut candidates = allowed.iter().filter(|root| !has_named || named(root)).filter(|root| {
                self.anchors.iter().filter(|a| a.repo == anchor.repo).all(|a| root.join(a.path.replace('\\', "/")).is_file())
            });
            let root = candidates.next()?;
            if candidates.next().is_some() { return None; }
            resolved.insert(&anchor.repo, root);
        }
        let sources = self.anchors.iter().map(|anchor| {
            let root = resolved[&anchor.repo];
            let (actual_line, line, relocated) = reader.resolve_anchor(root, anchor)?;
            if hindsight::clean(&line, cwd, MAX_LINE) != line { return None; }
            let repo = root.file_name()?.to_str()?;
            let suffix = if relocated { "（行号已重定位）" } else { "" };
            Some(format!("{repo}/{}:{actual_line}{suffix} · {}", anchor.path, line.chars().take(220).collect::<String>()))
        }).collect::<Option<Vec<_>>>()?;
        Some(Hit { source_id: None, method: same_scope.then(|| self.method.clone()), sources })
    }
}

pub(super) struct Match {
    pub id: String,
    pub lesson: Lesson,
    pub semantic_only: bool,
    same_scope: bool,
}

/// Rank in memory, then perform bounded file I/O without holding the inbox lock.
pub(super) fn candidates(query: &str, scope: Scope<'_>, omit_root: &str, entries: &[Entry], semantic: &HashSet<&str>) -> Vec<Match> {
    let mut ranked = Vec::new();
    let relevance = memory::relevance_to(query);
    for entry in entries.iter().filter(|e| e.owner_profile == scope.owner && e.thread_root() != omit_root) {
        let Some(lesson) = &entry.lesson else { continue; };
        let same_scope = scope.contains(entry);
        if !same_scope && entry.conversation_id == scope.group { continue; } // Rebinding starts fresh.
        let mut score = relevance(&lesson.method).max(relevance(&lesson.references().join(" ")));
        if same_scope {
            score = score.max(relevance(&entry.question)).max(relevance(&entry.thread_subject));
        }
        let semantic_only = score < memory::MIN_SCORE;
        if same_scope && semantic.contains(entry.id.as_str()) { score = score.max(1.0); }
        if score >= memory::MIN_SCORE { ranked.push((score, entry, lesson, same_scope, semantic_only)); }
    }
    ranked.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| b.3.cmp(&a.3)).then_with(|| b.1.sent_at.cmp(&a.1.sent_at)));
    ranked.into_iter().take(12).map(|(_, e, l, same_scope, semantic_only)| Match { id: e.id.clone(), lesson: l.clone(), same_scope, semantic_only }).collect()
}

pub(super) fn resolve(candidates: Vec<Match>, cwd: &str, extras: &[String]) -> Vec<(Match, Hit)> {
    if candidates.is_empty() { return Vec::new(); }
    let allowed = roots(cwd, extras);
    let mut seen = HashSet::new();
    let mut reader = Sources::new();
    candidates.into_iter().filter_map(|candidate| {
        let hit = candidate.lesson.resolve(cwd, &allowed, candidate.same_scope, &mut reader)?;
        seen.insert(hit.sources.clone()).then_some((candidate, hit))
    }).take(HITS).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_project(tag: &str) -> PathBuf {
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("orbit-learning-{tag}-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn anchor_relocates_when_unrelated_lines_shift_but_invalidates_on_neighbor_edit() {
        let dir = temp_project("relocate");
        let file = dir.join("auth.ts");
        fs::write(&file, "import a from './a';\n\nexport function verifyToken(raw: string) {\n  const normalized = raw.trim();\n  return normalized.startsWith('Bearer ');\n}\n").unwrap();
        let cwd = dir.to_string_lossy().into_owned();
        let candidate = Candidate {
            method: "核对 verifyToken 前缀校验逻辑".into(),
            sources: vec![Witness {
                root: cwd.clone(),
                path: "auth.ts".into(),
                line: 4,
                text: "const normalized = raw.trim();".into(),
            }],
        };
        let lesson = Lesson::capture(candidate, "核对完毕", &cwd, &[]).expect("valid lesson");
        assert_eq!(lesson.anchors[0].line, 4);
        assert!(lesson.anchors[0].symbol_hint.contains("verifyToken"));

        // Shift unrelated imports above line 3 -> 3-line block intact -> relocates to line 6.
        fs::write(&file, "import a from './a';\nimport b from './b';\nimport c from './c';\n\nexport function verifyToken(raw: string) {\n  const normalized = raw.trim();\n  return normalized.startsWith('Bearer ');\n}\n").unwrap();
        let allowed = roots(&cwd, &[]);
        let mut reader = Sources::new();
        let relocated = lesson.resolve(&cwd, &allowed, true, &mut reader).expect("relocated hit");
        assert!(relocated.sources[0].contains("auth.ts:6（行号已重定位）"), "got {:?}", relocated.sources);

        // Edit the immediately following line -> 3-line neighborhood broken -> invalidated.
        fs::write(&file, "import a from './a';\nimport b from './b';\nimport c from './c';\n\nexport function verifyToken(raw: string) {\n  const normalized = raw.trim();\n  return normalized.startsWith('Token ');\n}\n").unwrap();
        let mut reader2 = Sources::new();
        assert!(lesson.resolve(&cwd, &allowed, true, &mut reader2).is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn safe_relative_accepts_windows_and_posix_relative_paths_while_rejecting_escapes() {
        assert!(safe_relative("src/dingtalk/engine.rs"));
        assert!(safe_relative(r"src\dingtalk\engine.rs"));
        assert!(!safe_relative(""));
        assert!(!safe_relative("/src/lib.rs"));
        assert!(!safe_relative(r"\src\lib.rs"));
        assert!(!safe_relative(r"\\server\share\lib.rs"));
        assert!(!safe_relative(r"C:\src\lib.rs"));
        assert!(!safe_relative("C:lib.rs"));
        assert!(!safe_relative(r"src\..\Cargo.toml"));
        assert!(!safe_relative("src/../Cargo.toml"));
        assert!(!safe_relative(r"src\\lib.rs"));
        assert!(!safe_relative(r"src\.env"));
        assert!(!safe_relative(r"certs\private.pem"));
        assert!(!safe_relative(r"keys\id_rsa"));

        let dir = temp_project("win-path");
        let sub = dir.join("src");
        fs::create_dir_all(&sub).unwrap();
        fs::write(sub.join("check.ts"), "export function ok() {\n  return 42;\n}\n").unwrap();
        let cwd = dir.to_string_lossy().into_owned();
        let lesson = Lesson::capture(
            Candidate {
                method: "检查 src/check.ts 返回值".into(),
                sources: vec![Witness {
                    root: cwd.clone(),
                    path: r"src\check.ts".into(),
                    line: 2,
                    text: "return 42;".into(),
                }],
            },
            "已确认返回 42",
            &cwd,
            &[],
        )
        .expect("windows relative witness captured");
        assert_eq!(lesson.anchors[0].path, "src/check.ts");
        let _ = fs::remove_dir_all(&dir);
    }
}
