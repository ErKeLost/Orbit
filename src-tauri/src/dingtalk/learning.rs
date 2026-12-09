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
    let name = Path::new(path);
    if path.is_empty() || path.len() > 512 || path.contains(['\\', ':']) || path.chars().any(char::is_control)
        || !name.components().all(|part| matches!(part, Component::Normal(_))) {
        return false;
    }
    if path.split('/').any(|part| {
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

impl Sources {
    fn new() -> Self { Self { remaining: 4 * MAX_BYTES, files: HashMap::new() } }

    fn line(&mut self, root: &Path, path: &str, line: usize) -> Option<(&str, &str)> {
        if !safe_relative(path) || line == 0 { return None; }
        let target = root.join(path).canonicalize().ok()?;
        let relative = target.strip_prefix(root).ok()?.to_str()?.replace(std::path::MAIN_SEPARATOR, "/");
        if !safe_relative(&relative) { return None; }
        let (digest, contents) = self.files.entry(target.clone()).or_insert_with(|| {
            let meta = target.metadata().ok()?;
            let limit = self.remaining.min(MAX_BYTES);
            if !meta.is_file() || meta.len() > limit { return None; }
            let mut bytes = Vec::new();
            File::open(target).ok()?.take(limit + 1).read_to_end(&mut bytes).ok()?;
            self.remaining = self.remaining.saturating_sub(bytes.len() as u64);
            if bytes.len() as u64 > limit || bytes.contains(&0) { return None; }
            let contents = String::from_utf8(bytes).ok()?;
            Some((hash(&contents), contents))
        }).as_ref()?;
        let excerpt = contents.lines().nth(line - 1)?.trim();
        if excerpt.len() > MAX_LINE || excerpt.chars().filter(|c| c.is_alphanumeric()).count() < 4 { return None; }
        Some((digest, excerpt))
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
            let (digest, line) = reader.line(&root, &source.path, source.line)?;
            if line != source.text.trim() || hindsight::clean(line, cwd, MAX_LINE) != line { return None; }
            let anchor = Anchor { repo: root.file_name()?.to_str()?.to_owned(), path: source.path, line: source.line, digest: digest.to_owned() };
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
                self.anchors.iter().filter(|a| a.repo == anchor.repo).all(|a| root.join(&a.path).is_file())
            });
            let root = candidates.next()?;
            if candidates.next().is_some() { return None; }
            resolved.insert(&anchor.repo, root);
        }
        let sources = self.anchors.iter().map(|anchor| {
            let root = resolved[&anchor.repo];
            let (digest, line) = reader.line(root, &anchor.path, anchor.line)?;
            if digest != anchor.digest || hindsight::clean(line, cwd, MAX_LINE) != line { return None; }
            let repo = root.file_name()?.to_str()?;
            Some(format!("{repo}/{}:{} · {}", anchor.path, anchor.line, line.chars().take(220).collect::<String>()))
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
