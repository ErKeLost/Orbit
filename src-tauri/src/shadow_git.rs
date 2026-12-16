//! Shadow Git checkpoint storage, capture and background finalization.
//!
//! V2 splits checkpoints into two phases:
//!
//! * **Capture (synchronous, under the workspace lock):** `git add -A` +
//!   `git write-tree` for every root, protect the captured trees with temporary
//!   refs (`refs/orbit/pending/<checkpoint>/<root>`), and persist a durable
//!   checkpoint journal entry (`checkpoints.json`) before the lock is released.
//! * **Finalization (asynchronous):** the worker only consumes the immutable
//!   tree hashes from the journal: `commit-tree` → `update-ref` (CAS) → update
//!   `state.json` → remove temporary refs → mark the checkpoint finalized. It
//!   never reads the live workspace.
//!
//! The storage layout and state file from the first version are reused. Git is
//! still the system `git` binary; missing git degrades checkpointing gracefully
//! while workspace coordination keeps working.

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

const CAPTURE_GIT_TIMEOUT: Duration = Duration::from_secs(5);

const SHADOW_REF: &str = "refs/heads/shadow";
const SHADOW_VERSION: u32 = 2;
const GIT_IDENTITY_NAME: &str = "Orbit Shadow";
const GIT_IDENTITY_EMAIL: &str = "orbit-shadow@local";
const ZERO_OID: &str = "0000000000000000000000000000000000000000";

// ---------------------------------------------------------------------------
// Public checkpoint data model
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CheckpointStatus {
    Captured,
    Finalized,
    CaptureFailed,
    FinalizationFailed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointRoot {
    pub root_path: String,
    pub tree_hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit_hash: Option<String>,
    #[serde(default)]
    pub reused: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Checkpoint {
    pub id: String,
    pub workspace_id: String,
    pub session_id: String,
    pub run_id: String,
    pub iteration_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_checkpoint_id: Option<String>,
    pub roots: Vec<CheckpointRoot>,
    pub status: CheckpointStatus,
    pub created_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tool_result_entry_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_index: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct CaptureMeta {
    pub message_id: Option<String>,
    pub tool_result_entry_ids: Vec<String>,
    pub turn_index: Option<i64>,
    pub outcome: Option<String>,
    pub timestamp_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Journal {
    #[serde(default = "journal_version")]
    version: u32,
    #[serde(default)]
    checkpoints: Vec<Checkpoint>,
}

fn journal_version() -> u32 {
    1
}

impl Default for Journal {
    fn default() -> Self {
        Self {
            version: journal_version(),
            checkpoints: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ShadowState {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    root: String,
    #[serde(default)]
    last_commit: String,
    #[serde(default)]
    last_tree: String,
    #[serde(default)]
    created_at: String,
    #[serde(default)]
    updated_at: String,
    #[serde(default)]
    snapshots: u64,
}

static JOURNAL_LOCK: Mutex<()> = Mutex::new(());
static CAPTURE_LOCK: Mutex<()> = Mutex::new(());
static GIT_VERSION: OnceLock<Option<String>> = OnceLock::new();
static APP_BASE: OnceLock<Option<PathBuf>> = OnceLock::new();
static FINALIZER: OnceLock<Option<Sender<PathBuf>>> = OnceLock::new();

// ---------------------------------------------------------------------------
// Capture and finalization
// ---------------------------------------------------------------------------

/// Ensure a baseline checkpoint exists for this run. Must be called while the
/// caller holds the workspace lock. Idempotent for an existing (session, run),
/// but a new run captures a fresh baseline: the workspace may have changed
/// outside any session (git rebase/commit, another tool) since the last run,
/// and the turn-diff card must not attribute that drift to the new turn.
pub(crate) fn baseline_ensure_at(
    base: &Path,
    workspace_id: &str,
    session_id: &str,
    run_id: &str,
    roots: &[PathBuf],
) -> Result<Checkpoint, String> {
    if git_version().is_none() {
        return Err("GIT_UNAVAILABLE".into());
    }
    let canonical_roots = canonical_roots(roots)?;
    if canonical_roots.iter().any(|root| is_unsafe_shadow_root(base, root)) {
        return Err("UNSUPPORTED_ROOT: 跳过主目录或系统目录的影子快照".into());
    }
    let capture_guard = CAPTURE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let _journal_guard = JOURNAL_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut journal = load_journal(base);
    if let Some(existing) = journal
        .checkpoints
        .iter()
        .rev()
        .find(|checkpoint| {
            checkpoint.workspace_id == workspace_id
                && checkpoint.session_id == session_id
                && checkpoint.run_id == run_id
                && checkpoint.iteration_id == "baseline"
                && checkpoint.status != CheckpointStatus::CaptureFailed
                && !checkpoint.roots.is_empty()
        })
        .cloned()
    {
        return Ok(existing);
    }
    let meta = CaptureMeta::default();
    let checkpoint = match capture_in_journal(
        base,
        &mut journal,
        workspace_id,
        session_id,
        run_id,
        "baseline",
        &meta,
        &canonical_roots,
    ) {
        Ok(checkpoint) => checkpoint,
        Err(error) => {
            save_journal(base, &journal);
            return Err(error);
        }
    };
    save_journal(base, &journal);
    let checkpoint_id = checkpoint.id.clone();
    let finalized = finalize_one_in_journal(base, &mut journal, &checkpoint_id);
    save_journal(base, &journal);
    drop(_journal_guard);
    drop(capture_guard);
    drop(finalized);
    let latest = journal
        .checkpoints
        .iter()
        .find(|item| item.id == checkpoint_id)
        .cloned()
        .ok_or_else(|| "baseline checkpoint 丢失".to_string())?;
    if latest.status == CheckpointStatus::CaptureFailed {
        return Err(latest.error.unwrap_or_else(|| "baseline capture 失败".into()));
    }
    Ok(latest)
}

/// Phase A: synchronously capture all roots while the workspace lock is held,
/// persist a durable journal entry, and return it. Commit creation happens in
/// the background finalizer.
pub(crate) fn capture_at(
    base: &Path,
    workspace_id: &str,
    session_id: &str,
    run_id: &str,
    iteration_id: &str,
    meta: &CaptureMeta,
    roots: &[PathBuf],
) -> Result<Checkpoint, String> {
    if git_version().is_none() {
        return Err("GIT_UNAVAILABLE".into());
    }
    let preflight = canonical_roots(roots);
    if let Ok(resolved) = &preflight {
        if resolved.iter().any(|root| is_unsafe_shadow_root(base, root)) {
            return Err("UNSUPPORTED_ROOT: 跳过主目录或系统目录的影子快照".into());
        }
    }
    let _capture_guard = CAPTURE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let _journal_guard = JOURNAL_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut journal = load_journal(base);
    let canonical_roots = match preflight {
        Ok(roots) => roots,
        Err(error) => {
            record_capture_failed(
                &mut journal,
                workspace_id,
                session_id,
                run_id,
                iteration_id,
                meta,
                Vec::new(),
                error.clone(),
            );
            save_journal(base, &journal);
            return Err(error);
        }
    };
    let checkpoint = capture_in_journal(
        base,
        &mut journal,
        workspace_id,
        session_id,
        run_id,
        iteration_id,
        meta,
        &canonical_roots,
    );
    save_journal(base, &journal);
    drop(_journal_guard);
    drop(_capture_guard);
    match checkpoint {
        Ok(checkpoint) => {
            wake_finalizer(base);
            Ok(checkpoint)
        }
        Err(error) => Err(error),
    }
}

#[allow(clippy::too_many_arguments)]
fn record_capture_failed(
    journal: &mut Journal,
    workspace_id: &str,
    session_id: &str,
    run_id: &str,
    iteration_id: &str,
    meta: &CaptureMeta,
    roots: Vec<CheckpointRoot>,
    error: String,
) -> Checkpoint {
    let parent_checkpoint_id = journal
        .checkpoints
        .iter()
        .rev()
        .find(|checkpoint| {
            checkpoint.workspace_id == workspace_id
                && checkpoint.status != CheckpointStatus::CaptureFailed
                && !checkpoint.roots.is_empty()
        })
        .map(|checkpoint| checkpoint.id.clone());
    let checkpoint = Checkpoint {
        id: uuid::Uuid::new_v4().to_string(),
        workspace_id: workspace_id.to_string(),
        session_id: session_id.to_string(),
        run_id: run_id.to_string(),
        iteration_id: iteration_id.to_string(),
        message_id: meta.message_id.clone(),
        parent_checkpoint_id,
        roots,
        status: CheckpointStatus::CaptureFailed,
        created_at: meta.timestamp_ms.unwrap_or_else(now_ms),
        error: Some(error),
        tool_result_entry_ids: meta.tool_result_entry_ids.clone(),
        turn_index: meta.turn_index,
        outcome: meta.outcome.clone(),
    };
    journal.checkpoints.push(checkpoint.clone());
    checkpoint
}

#[allow(clippy::too_many_arguments)]
fn capture_in_journal(
    base: &Path,
    journal: &mut Journal,
    workspace_id: &str,
    session_id: &str,
    run_id: &str,
    iteration_id: &str,
    meta: &CaptureMeta,
    canonical_roots: &[PathBuf],
) -> Result<Checkpoint, String> {
    let id = uuid::Uuid::new_v4().to_string();
    let parent_checkpoint_id = journal
        .checkpoints
        .iter()
        .rev()
        .find(|checkpoint| {
            checkpoint.workspace_id == workspace_id
                && checkpoint.status != CheckpointStatus::CaptureFailed
                && !checkpoint.roots.is_empty()
        })
        .map(|checkpoint| checkpoint.id.clone());
    let created_at = meta.timestamp_ms.unwrap_or_else(now_ms);

    let mut previous_trees: HashMap<String, (String, Option<String>)> = HashMap::new();
    for checkpoint in journal.checkpoints.iter().rev() {
        if checkpoint.workspace_id != workspace_id
            || checkpoint.status == CheckpointStatus::CaptureFailed
        {
            continue;
        }
        for root in &checkpoint.roots {
            previous_trees
                .entry(root_key(Path::new(&root.root_path)))
                .or_insert((root.tree_hash.clone(), root.commit_hash.clone()));
        }
    }

    let mut captured: Vec<(CheckpointRoot, ShadowLayout, String)> = Vec::new();
    let mut failure: Option<String> = None;
    for root in canonical_roots {
        let layout = ShadowLayout::for_root(base, root);
        if let Err(error) = fs::create_dir_all(&layout.key_dir) {
            failure = Some(format!("无法创建快照目录：{error}"));
            break;
        }
        if let Err(error) = ensure_repo(&layout.repo) {
            failure = Some(error);
            break;
        }
        let tree = match capture_tree(&layout.repo, root) {
            Ok(tree) => tree,
            Err(error) => {
                failure = Some(error);
                break;
            }
        };
        let key = root_key(root);
        let previous = previous_trees.get(&key).cloned().or_else(|| {
            // First checkpoint after reusing an existing shadow repository:
            // a matching recorded tree means the state/commit already exists.
            let state = load_state(&layout, root);
            (!state.last_tree.is_empty() && state.last_tree == tree).then_some((
                state.last_tree,
                (!state.last_commit.is_empty()).then_some(state.last_commit),
            ))
        });
        let reused = previous.as_ref().is_some_and(|(old_tree, _)| old_tree == &tree);
        let commit_hint = if reused {
            previous.and_then(|(_, commit)| commit)
        } else {
            None
        };
        let pending_ref = pending_ref_name(&id, root);
        if let Err(error) = git_at_ok(&layout.repo, None, &[], &["update-ref", &pending_ref, &tree]) {
            failure = Some(format!("保护快照 tree 失败：{error}"));
            break;
        }
        captured.push((
            CheckpointRoot {
                root_path: root.to_string_lossy().into_owned(),
                tree_hash: tree,
                commit_hash: commit_hint,
                reused,
            },
            layout,
            pending_ref,
        ));
    }

    if let Some(error) = failure {
        for (_, layout, pending_ref) in &captured {
            let _ = git_at_ok(&layout.repo, None, &[], &["update-ref", "-d", pending_ref]);
        }
        let roots: Vec<CheckpointRoot> = captured
            .iter()
            .map(|(root, _, _)| CheckpointRoot {
                commit_hash: None,
                reused: false,
                ..root.clone()
            })
            .collect();
        record_capture_failed(
            journal,
            workspace_id,
            session_id,
            run_id,
            iteration_id,
            meta,
            roots,
            error.clone(),
        );
        return Err(error);
    }

    let checkpoint = Checkpoint {
        id,
        workspace_id: workspace_id.to_string(),
        session_id: session_id.to_string(),
        run_id: run_id.to_string(),
        iteration_id: iteration_id.to_string(),
        message_id: meta.message_id.clone(),
        parent_checkpoint_id,
        roots: captured.iter().map(|(root, _, _)| root.clone()).collect(),
        status: CheckpointStatus::Captured,
        created_at,
        error: None,
        tool_result_entry_ids: meta.tool_result_entry_ids.clone(),
        turn_index: meta.turn_index,
        outcome: meta.outcome.clone(),
    };
    journal.checkpoints.push(checkpoint.clone());
    Ok(checkpoint)
}

/// Phase B: finalize every captured checkpoint in order using only immutable
/// tree hashes from the journal. Never touches the live workspace.
pub(crate) fn finalize_pending_at(base: &Path, retry_failed: bool) -> Vec<(String, Result<(), String>)> {
    if git_version().is_none() {
        return Vec::new();
    }
    let _journal_guard = JOURNAL_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut journal = load_journal(base);
    let mut results = Vec::new();
    let mut blocked_workspaces: HashSet<String> = HashSet::new();
    let ids: Vec<(String, String, CheckpointStatus)> = journal
        .checkpoints
        .iter()
        .map(|checkpoint| (checkpoint.id.clone(), checkpoint.workspace_id.clone(), checkpoint.status))
        .collect();
    for (id, workspace_id, status) in ids {
        if !matches!(status, CheckpointStatus::Captured)
            && !(retry_failed && status == CheckpointStatus::FinalizationFailed)
        {
            continue;
        }
        if blocked_workspaces.contains(&workspace_id) {
            continue;
        }
        let outcome = finalize_one_in_journal(base, &mut journal, &id);
        save_journal(base, &journal);
        if outcome.is_err() {
            blocked_workspaces.insert(workspace_id);
        }
        results.push((id, outcome));
    }
    results
}

fn finalize_one_in_journal(base: &Path, journal: &mut Journal, checkpoint_id: &str) -> Result<(), String> {
    let index = journal
        .checkpoints
        .iter()
        .position(|checkpoint| checkpoint.id == checkpoint_id)
        .ok_or_else(|| format!("checkpoint 不存在：{checkpoint_id}"))?;
    let mut checkpoint = journal.checkpoints[index].clone();
    if checkpoint.status == CheckpointStatus::Finalized {
        return Ok(());
    }
    let created_at = if checkpoint.created_at <= 0 {
        now_ms()
    } else {
        checkpoint.created_at
    };
    let time_iso = crate::sessions::ms_to_iso(created_at);
    let date = format!("@{} +0000", created_at.div_euclid(1000));

    for root_pos in 0..checkpoint.roots.len() {
        let mut root = checkpoint.roots[root_pos].clone();
        let root_path = PathBuf::from(&root.root_path);
        let layout = ShadowLayout::for_root(base, &root_path);
        let pending_ref = pending_ref_name(&checkpoint.id, &root_path);
        let reused_commit = if root.reused {
            journal
                .checkpoints
                .iter()
                .filter(|item| item.id != checkpoint.id && item.workspace_id == checkpoint.workspace_id)
                .flat_map(|item| item.roots.iter())
                .find(|item| {
                    same_path_text(&item.root_path, &root.root_path)
                        && item.tree_hash == root.tree_hash
                        && item.commit_hash.is_some()
                })
                .and_then(|item| item.commit_hash.clone())
                .or_else(|| commit_for_tree(&layout.repo, &root.tree_hash))
        } else {
            None
        };

        if let Some(commit) = reused_commit {
            root.commit_hash = Some(commit);
            let _ = git_at_ok(&layout.repo, None, &[], &["update-ref", "-d", &pending_ref]);
            checkpoint.roots[root_pos] = root;
            continue;
        }

        let result = (|| -> Result<String, String> {
            if !repo_object_is_tree(&layout.repo, &root.tree_hash)? {
                return Err(format!("快照 tree 对象不存在：{}", root.tree_hash));
            }
            let mut state = load_state(&layout, &root_path);
            if let Some(existing) = commit_for_checkpoint(&layout.repo, &checkpoint.id, &root.root_path)? {
                // Crash after update-ref before journal/state update: reuse the
                // already created commit for this checkpoint.
                if state.last_commit != existing {
                    state.last_commit = existing.clone();
                    state.last_tree = root.tree_hash.clone();
                    state.updated_at = time_iso.clone();
                    state.created_at = if state.created_at.is_empty() { time_iso.clone() } else { state.created_at.clone() };
                    write_state(&layout, &state);
                }
                let _ = git_at_ok(&layout.repo, None, &[], &["update-ref", "-d", &pending_ref]);
                return Ok(existing);
            }
            let message = commit_message(&checkpoint, &root, &time_iso);
            let envs: Vec<(&str, String)> = vec![
                ("GIT_AUTHOR_NAME", GIT_IDENTITY_NAME.into()),
                ("GIT_AUTHOR_EMAIL", GIT_IDENTITY_EMAIL.into()),
                ("GIT_COMMITTER_NAME", GIT_IDENTITY_NAME.into()),
                ("GIT_COMMITTER_EMAIL", GIT_IDENTITY_EMAIL.into()),
                ("GIT_AUTHOR_DATE", date.clone()),
                ("GIT_COMMITTER_DATE", date.clone()),
            ];
            let mut args: Vec<&str> = vec!["commit-tree", &root.tree_hash];
            let parent = state.last_commit.clone();
            if !parent.is_empty() {
                args.push("-p");
                args.push(&parent);
            }
            args.push("-m");
            args.push(&message);
            let commit = git_at_ok_env(&layout.repo, None, &[], &args, &envs)?;
            let commit = commit.trim().to_string();
            if commit.is_empty() {
                return Err("git commit-tree 未返回 commit".into());
            }
            let expected_old = if parent.is_empty() { ZERO_OID } else { parent.as_str() };
            git_at_ok(
                &layout.repo,
                None,
                &[],
                &["update-ref", SHADOW_REF, &commit, expected_old],
            )?;
            state.version = SHADOW_VERSION;
            state.root = root.root_path.clone();
            state.last_commit = commit.clone();
            state.last_tree = root.tree_hash.clone();
            state.updated_at = time_iso.clone();
            if state.created_at.is_empty() {
                state.created_at = time_iso.clone();
            }
            state.snapshots = state.snapshots.saturating_add(1);
            write_state(&layout, &state);
            let _ = git_at_ok(&layout.repo, None, &[], &["update-ref", "-d", &pending_ref]);
            Ok(commit)
        })();

        match result {
            Ok(commit) => {
                root.commit_hash = Some(commit);
                checkpoint.roots[root_pos] = root;
            }
            Err(error) => {
                checkpoint.status = CheckpointStatus::FinalizationFailed;
                checkpoint.error = Some(error.clone());
                journal.checkpoints[index] = checkpoint;
                return Err(error);
            }
        }
    }

    checkpoint.status = CheckpointStatus::Finalized;
    checkpoint.error = None;
    journal.checkpoints[index] = checkpoint;
    Ok(())
}

/// Startup/journal recovery: retry captured and previously failed checkpoints.
#[cfg(test)]
pub(crate) fn recover_at(base: &Path) {
    let results = finalize_pending_at(base, true);
    for (id, result) in results {
        if let Err(error) = result {
            log::warn!("[shadow-git] checkpoint {id} finalize failed: {error}");
        }
    }
}

static REPO_LOCKS: OnceLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> = OnceLock::new();

/// Per-repository mutex shared between V2 (`shadow_git`) and V3 (`shadow_v3`),
/// which store checkpoints inside the same `shadow-git/<hash>/repo.git`.
pub(crate) fn repo_mutex(repo: &Path) -> Arc<Mutex<()>> {
    let key = normalize_key(repo);
    let table = REPO_LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = table.lock().unwrap_or_else(|e| e.into_inner());
    guard
        .entry(key)
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone()
}

pub(crate) fn is_index_lock_error(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    lower.contains("index.lock") && (lower.contains("file exists") || lower.contains("unable to create"))
}

/// Remove a leftover `index.lock` inside an Orbit-private shadow repo.
/// Pass `None` during startup recovery (before any Orbit git process runs) or
/// `Some(max_age)` while holding `repo_mutex` to recover from a previously
/// crashed/timed-out git process.
pub(crate) fn cleanup_stale_index_lock(repo: &Path, max_age: Option<Duration>) -> bool {
    let lock = repo.join("index.lock");
    let Ok(meta) = fs::symlink_metadata(&lock) else {
        return false;
    };
    if !meta.is_file() || meta.file_type().is_symlink() {
        return false;
    }
    if let Some(limit) = max_age {
        let stale = meta
            .modified()
            .ok()
            .and_then(|modified| SystemTime::now().duration_since(modified).ok())
            .is_some_and(|age| age >= limit);
        if !stale {
            return false;
        }
    }
    fs::remove_file(&lock).is_ok()
}

/// Startup cleanup for stale `index.lock` files left behind when an earlier
/// Orbit process was force-closed or timed out a `git add`.
fn cleanup_startup_index_locks(base: &Path) {
    let Ok(entries) = fs::read_dir(base) else {
        return;
    };
    for entry in entries.flatten() {
        let repo = entry.path().join("repo.git");
        if repo.is_dir() {
            let lock = repo_mutex(&repo);
            let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            if cleanup_stale_index_lock(&repo, None) {
                log::info!("[shadow-git] removed stale index.lock in {}", repo.display());
            }
        }
    }
}

pub(crate) fn start_recovery(base: PathBuf) {
    start_recovery_with_after(base, None);
}

pub(crate) fn start_recovery_with_after(
    base: PathBuf,
    after_cleanup: Option<Box<dyn FnOnce() + Send + 'static>>,
) {
    let cleanup_base = base.clone();
    let _ = std::thread::Builder::new()
        .name("orbit-shadow-lock-cleanup".into())
        .spawn(move || {
            cleanup_startup_index_locks(&cleanup_base);
            crate::shadow_v3::prune_orphaned_standbys(&cleanup_base);
            if let Some(after) = after_cleanup {
                after();
            }
        });
    wake_finalizer(&base);
}

#[cfg(test)]
pub(crate) fn checkpoints_at(base: &Path) -> Vec<Checkpoint> {
    load_journal(base).checkpoints
}

fn wake_finalizer(base: &Path) {
    let sender = FINALIZER
        .get_or_init(|| {
            let (sender, receiver) = mpsc::channel::<PathBuf>();
            match std::thread::Builder::new()
                .name("orbit-shadow-finalizer".into())
                .spawn(move || {
                    while let Ok(base) = receiver.recv() {
                        let results = finalize_pending_at(&base, true);
                        for (id, result) in results {
                            if let Err(error) = result {
                                log::warn!("[shadow-git] checkpoint {id} finalize failed: {error}");
                            }
                        }
                    }
                }) {
                Ok(_) => Some(sender),
                Err(error) => {
                    log::warn!("[shadow-git] 无法启动 finalizer 线程：{error}");
                    None
                }
            }
        })
        .as_ref();
    if let Some(sender) = sender {
        let _ = sender.send(base.to_path_buf());
    }
}

// ---------------------------------------------------------------------------
// Storage helpers (reused from the first version)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct ShadowLayout {
    key_dir: PathBuf,
    repo: PathBuf,
    state_file: PathBuf,
}

impl ShadowLayout {
    fn for_root(base: &Path, root: &Path) -> Self {
        let key = format!("{:016x}", fnv1a64(normalize_key(root).as_bytes()));
        let key_dir = base.join(key);
        Self {
            repo: key_dir.join("repo.git"),
            state_file: key_dir.join("state.json"),
            key_dir,
        }
    }
}

fn normalize_key(root: &Path) -> String {
    let text = root.to_string_lossy().replace('\\', "/");
    if cfg!(windows) {
        text.to_ascii_lowercase()
    } else {
        text
    }
}

fn root_key(root: &Path) -> String {
    normalize_key(root)
}

fn same_path_text(left: &str, right: &str) -> bool {
    let clean = |value: &str| {
        let value = value.replace('\\', "/");
        if cfg!(windows) { value.to_ascii_lowercase() } else { value }
    };
    clean(left) == clean(right)
}

fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut hash = 0xcbf29ce484222325u64;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

fn pending_ref_name(checkpoint_id: &str, root: &Path) -> String {
    format!(
        "refs/orbit/pending/{checkpoint_id}/{:016x}",
        fnv1a64(normalize_key(root).as_bytes())
    )
}

fn canonical_roots(roots: &[PathBuf]) -> Result<Vec<PathBuf>, String> {
    if roots.is_empty() {
        return Err("checkpoint 至少需要一个 root".into());
    }
    let mut seen = HashSet::new();
    let mut resolved = Vec::new();
    for raw in roots {
        let expanded = crate::git::expand_home(&raw.to_string_lossy());
        let absolute = if expanded.is_relative() {
            std::env::current_dir()
                .map_err(|error| format!("无法解析相对路径：{error}"))?
                .join(expanded)
        } else {
            expanded
        };
        let canonical = dunce::canonicalize(&absolute)
            .map_err(|error| format!("项目目录不可用 {}：{error}", absolute.display()))?;
        if !canonical.is_dir() {
            return Err(format!("项目路径不是目录：{}", canonical.display()));
        }
        let key = root_key(&canonical);
        if seen.insert(key) {
            resolved.push(canonical);
        }
    }
    Ok(resolved)
}

fn git_version() -> Option<&'static str> {
    GIT_VERSION
        .get_or_init(|| {
            let output = crate::git::git_cmd().arg("--version").output().ok()?;
            if !output.status.success() {
                return None;
            }
            let version = String::from_utf8_lossy(&output.stdout).trim().to_string();
            (!version.is_empty()).then_some(version)
        })
        .as_deref()
}

fn git_at_output(
    repo: &Path,
    work_tree: Option<&Path>,
    args: &[&str],
    envs: &[(&str, String)],
) -> Result<std::process::Output, String> {
    let mut command = crate::git::git_cmd();
    for config in [
        "core.autocrlf=false",
        "core.safecrlf=false",
        "core.fileMode=false",
        "core.quotepath=false",
    ] {
        command.arg("-c").arg(config);
    }
    command.env("GIT_OPTIONAL_LOCKS", "0");
    command.env("GIT_TERMINAL_PROMPT", "0");
    command.arg("--git-dir").arg(repo);
    if let Some(tree) = work_tree {
        command.arg("--work-tree").arg(tree);
        command.current_dir(tree);
    }
    for (key, value) in envs {
        command.env(key, value);
    }
    command.args(args);
    command.output().map_err(|error| format!("无法运行 git：{error}"))
}

fn git_at_ok_env(
    repo: &Path,
    work_tree: Option<&Path>,
    config_args: &[&str],
    args: &[&str],
    envs: &[(&str, String)],
) -> Result<String, String> {
    let _ = config_args;
    let output = git_at_output(repo, work_tree, args, envs)?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "git {} 失败：{}",
            args.first().copied().unwrap_or(""),
            stderr.trim()
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn git_at_ok(repo: &Path, work_tree: Option<&Path>, config_args: &[&str], args: &[&str]) -> Result<String, String> {
    git_at_ok_env(repo, work_tree, config_args, args, &[])
}

fn canonical_existing_ancestor(path: &Path) -> PathBuf {
    let mut current = path.to_path_buf();
    loop {
        if let Ok(canonical) = dunce::canonicalize(&current) {
            return canonical;
        }
        if !current.pop() {
            return path.to_path_buf();
        }
    }
}

/// Never run `git add -A` against the user's home directory, filesystem root,
/// broad OS user folders (`Desktop`, `Downloads`, `Documents`, `Library`), or
/// any directory that contains the shadow-git storage directory itself. Doing
/// so recursively copies gigabytes into `shadow-git/` and stalls tool calls and
/// steering delivery for minutes.
pub(crate) fn is_unsafe_shadow_root(base: &Path, root: &Path) -> bool {
    let root = dunce::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    if root.parent().is_none() {
        return true;
    }
    let base_anchor = canonical_existing_ancestor(base);
    if base_anchor.starts_with(&root) {
        return true;
    }
    if let Ok(home) = crate::bridge::home_dir() {
        let home = dunce::canonicalize(&home).unwrap_or(home);
        if home == root || home.starts_with(&root) {
            return true;
        }
        for broad in ["Desktop", "Documents", "Downloads", "Library", "Pictures", "Movies", "Music"] {
            let candidate = home.join(broad);
            if candidate == root {
                return true;
            }
            if let Ok(canonical) = dunce::canonicalize(&candidate) {
                if canonical == root {
                    return true;
                }
            }
        }
    }
    #[cfg(unix)]
    {
        for system in ["/tmp", "/private/tmp", "/var", "/private/var", "/etc", "/private/etc", "/Applications", "/Users", "/home"] {
            if Path::new(system) == root {
                return true;
            }
        }
    }
    false
}

fn git_at_output_timed(
    repo: &Path,
    work_tree: Option<&Path>,
    args: &[&str],
    envs: &[(&str, String)],
    timeout: Duration,
) -> Result<std::process::Output, String> {
    let mut command = crate::git::git_cmd();
    for config in [
        "core.autocrlf=false",
        "core.safecrlf=false",
        "core.fileMode=false",
        "core.quotepath=false",
    ] {
        command.arg("-c").arg(config);
    }
    command.env("GIT_OPTIONAL_LOCKS", "0");
    command.env("GIT_TERMINAL_PROMPT", "0");
    command.arg("--git-dir").arg(repo);
    if let Some(tree) = work_tree {
        command.arg("--work-tree").arg(tree);
        command.current_dir(tree);
    }
    for (key, value) in envs {
        command.env(key, value);
    }
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command.spawn().map_err(|error| format!("无法运行 git：{error}"))?;
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let stdout_thread = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut pipe) = stdout_pipe {
            let _ = pipe.read_to_end(&mut buf);
        }
        buf
    });
    let stderr_thread = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut pipe) = stderr_pipe {
            let _ = pipe.read_to_end(&mut buf);
        }
        buf
    });
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() >= deadline {
                    #[cfg(windows)]
                    crate::windows::kill_tree(child.id());
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = stdout_thread.join();
                    let _ = stderr_thread.join();
                    // Killing `git add` / `read-tree` mid-flight leaves `index.lock` behind;
                    // remove it immediately so the next snapshot does not fail permanently.
                    if matches!(args.first().copied(), Some("add" | "read-tree")) {
                        let _ = cleanup_stale_index_lock(repo, None);
                    }
                    return Err(format!(
                        "CAPTURE_TIMEOUT: git {} 超过 {}s 未完成，已中止快照",
                        args.first().copied().unwrap_or(""),
                        timeout.as_secs()
                    ));
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(error) => {
                #[cfg(windows)]
                crate::windows::kill_tree(child.id());
                let _ = child.kill();
                let _ = child.wait();
                let _ = stdout_thread.join();
                let _ = stderr_thread.join();
                if matches!(args.first().copied(), Some("add" | "read-tree")) {
                    let _ = cleanup_stale_index_lock(repo, None);
                }
                return Err(format!("等待 git 进程失败：{error}"));
            }
        }
    };
    let stdout = stdout_thread.join().unwrap_or_default();
    let stderr = stderr_thread.join().unwrap_or_default();
    Ok(std::process::Output {
        status,
        stdout,
        stderr,
    })
}

fn capture_tree(repo: &Path, root: &Path) -> Result<String, String> {
    let mutex = repo_mutex(repo);
    let _guard = mutex.lock().unwrap_or_else(|e| e.into_inner());
    let mut add = git_at_output_timed(repo, Some(root), &["add", "-A"], &[], CAPTURE_GIT_TIMEOUT)?;
    if !add.status.success() {
        let stderr = String::from_utf8_lossy(&add.stderr);
        // Under the repo mutex no other Orbit operation owns this shadow repo's index.
        // If a leftover lock file remains from an aborted run, clear it and retry once.
        if is_index_lock_error(&stderr) && cleanup_stale_index_lock(repo, None) {
            add = git_at_output_timed(repo, Some(root), &["add", "-A"], &[], CAPTURE_GIT_TIMEOUT)?;
        }
    }
    if !add.status.success() {
        return Err(format!(
            "git add 失败：{}",
            String::from_utf8_lossy(&add.stderr).trim()
        ));
    }
    let write = git_at_output_timed(repo, Some(root), &["write-tree"], &[], CAPTURE_GIT_TIMEOUT)?;
    if !write.status.success() {
        return Err(format!(
            "git write-tree 失败：{}",
            String::from_utf8_lossy(&write.stderr).trim()
        ));
    }
    let tree = String::from_utf8_lossy(&write.stdout).trim().to_string();
    if tree.is_empty() {
        return Err("git write-tree 未返回 tree".into());
    }
    Ok(tree)
}

fn repo_object_is_tree(repo: &Path, tree: &str) -> Result<bool, String> {
    let output = git_at_output(repo, None, &["cat-file", "-t", tree], &[])?;
    if !output.status.success() {
        return Ok(false);
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim() == "tree")
}

fn commit_for_checkpoint(repo: &Path, checkpoint_id: &str, root_path: &str) -> Result<Option<String>, String> {
    let output = git_at_output(repo, None, &["rev-parse", "--verify", "--quiet", SHADOW_REF], &[])?;
    if !output.status.success() {
        return Ok(None);
    }
    let commit = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if commit.is_empty() {
        return Ok(None);
    }
    let body = git_at_ok(repo, None, &[], &["log", "-1", "--pretty=%B", SHADOW_REF]).unwrap_or_default();
    let has_checkpoint = body.lines().any(|line| line.trim() == format!("Orbit-Checkpoint: {checkpoint_id}"));
    let has_root = body
        .lines()
        .any(|line| line.trim() == format!("Orbit-Root: {root_path}"));
    Ok((has_checkpoint && has_root).then_some(commit))
}

fn commit_for_tree(repo: &Path, tree: &str) -> Option<String> {
    let commit = git_at_ok(repo, None, &[], &["rev-parse", "--verify", "--quiet", SHADOW_REF]).ok()?;
    let commit = commit.trim().to_string();
    if commit.is_empty() {
        return None;
    }
    let current_tree = git_at_ok(
        repo,
        None,
        &[],
        &["rev-parse", "--verify", "--quiet", &format!("{SHADOW_REF}^{{tree}}")],
    )
    .ok()?;
    (current_tree.trim() == tree).then_some(commit)
}

fn ensure_repo(repo: &Path) -> Result<(), String> {
    if repo.join("HEAD").is_file() {
        return Ok(());
    }
    if let Some(parent) = repo.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("无法创建 shadow 仓库目录：{error}"))?;
    }
    let output = crate::git::git_cmd()
        .arg("init")
        .arg("--bare")
        .arg("--quiet")
        .arg(repo)
        .output()
        .map_err(|error| format!("无法运行 git init：{error}"))?;
    if !output.status.success() {
        return Err(format!(
            "git init 失败：{}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    git_at_ok(repo, None, &[], &["config", "core.bare", "false"])?;
    git_at_ok(repo, None, &[], &["config", "gc.auto", "0"])?;
    git_at_ok(repo, None, &[], &["symbolic-ref", "HEAD", SHADOW_REF])?;
    Ok(())
}

fn load_state(layout: &ShadowLayout, root: &Path) -> ShadowState {
    if let Ok(raw) = fs::read_to_string(&layout.state_file) {
        if let Ok(state) = serde_json::from_str::<ShadowState>(&raw) {
            return state;
        }
    }
    let mut state = ShadowState {
        version: SHADOW_VERSION,
        root: root.to_string_lossy().into_owned(),
        ..ShadowState::default()
    };
    // Recover from the repository itself if the state file was lost after the
    // ref was updated (crash between update-ref and the atomic state write).
    if let Ok(commit) = git_at_ok(&layout.repo, None, &[], &["rev-parse", "--verify", "--quiet", SHADOW_REF]) {
        let commit = commit.trim().to_string();
        if !commit.is_empty() {
            if let Ok(tree) = git_at_ok(
                &layout.repo,
                None,
                &[],
                &["rev-parse", "--verify", "--quiet", &format!("{SHADOW_REF}^{{tree}}")],
            ) {
                state.last_tree = tree.trim().to_string();
            }
            state.last_commit = commit;
            if let Ok(count) = git_at_ok(&layout.repo, None, &[], &["rev-list", "--count", SHADOW_REF]) {
                state.snapshots = count.trim().parse().unwrap_or(1);
            }
        }
    }
    state
}

fn write_state(layout: &ShadowLayout, state: &ShadowState) {
    let Ok(raw) = serde_json::to_string_pretty(state) else { return };
    let tmp = layout.key_dir.join(format!(".state.{}.tmp", std::process::id()));
    if fs::write(&tmp, raw).is_err() {
        return;
    }
    if fs::rename(&tmp, &layout.state_file).is_err() {
        let _ = fs::remove_file(&layout.state_file);
        let _ = fs::rename(&tmp, &layout.state_file);
    }
}

fn commit_message(checkpoint: &Checkpoint, root: &CheckpointRoot, time_iso: &str) -> String {
    let mut lines = vec![
        format!(
            "orbit checkpoint · {} · {}",
            checkpoint.iteration_id, root.tree_hash
        ),
        String::new(),
        format!("Orbit-Checkpoint: {}", checkpoint.id),
        format!("Orbit-Workspace: {}", checkpoint.workspace_id),
        format!("Orbit-Session: {}", checkpoint.session_id),
        format!("Orbit-Run: {}", checkpoint.run_id),
        format!("Orbit-Iteration: {}", checkpoint.iteration_id),
        format!("Orbit-Root: {}", root.root_path),
        format!("Orbit-Time: {time_iso}"),
    ];
    if let Some(message_id) = checkpoint.message_id.as_deref().filter(|value| !value.is_empty()) {
        lines.push(format!("Orbit-Message: {message_id}"));
    }
    if let Some(turn_index) = checkpoint.turn_index {
        lines.push(format!("Orbit-Turn: {turn_index}"));
    }
    if let Some(outcome) = checkpoint.outcome.as_deref().filter(|value| !value.is_empty()) {
        lines.push(format!("Orbit-Outcome: {outcome}"));
    }
    if checkpoint.status == CheckpointStatus::CaptureFailed {
        lines.push("Orbit-Failed: capture".into());
    }
    lines.join("\n") + "\n"
}

// ---------------------------------------------------------------------------
// Turn-level diff (for the "this turn changed" card)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnDiffFile {
    pub path: String,
    pub additions: u64,
    pub deletions: u64,
    pub patch: String,
}

/// Compute file-level changes for one user turn from the durable checkpoint
/// journal, using the same baseline/parent trees the checkpoint captured. This
/// is independent of which tool (edit/write/bash/script/MCP) wrote the files.
pub(crate) fn turn_changes_at(base: &Path, session_id: &str, since_ms: i64) -> Result<Vec<TurnDiffFile>, String> {
    if git_version().is_none() {
        return Ok(Vec::new());
    }
    let journal = load_journal(base);
    let valid = |checkpoint: &Checkpoint| {
        checkpoint.session_id == session_id
            && checkpoint.iteration_id != "baseline"
            && matches!(
                checkpoint.status,
                CheckpointStatus::Captured | CheckpointStatus::Finalized | CheckpointStatus::FinalizationFailed
            )
            && !checkpoint.roots.is_empty()
    };
    let mut window: Vec<&Checkpoint> = if since_ms > 0 {
        journal
            .checkpoints
            .iter()
            .filter(|checkpoint| valid(checkpoint) && checkpoint.created_at >= since_ms)
            .collect()
    } else {
        journal
            .checkpoints
            .iter()
            .rev()
            .find(|checkpoint| valid(checkpoint))
            .into_iter()
            .collect()
    };
    if window.is_empty() {
        return Ok(Vec::new());
    }
    window.sort_by_key(|checkpoint| checkpoint.created_at);
    let first = window[0];
    let last = window[window.len() - 1];
    // Only a parent captured for the same session and run is a valid turn
    // baseline. A checkpoint from an earlier session/run may be arbitrarily
    // stale (the repo can be rebased or committed while no agent is running),
    // and diffing against it paints those external changes as this turn's.
    let start_roots: HashMap<String, String> = first
        .parent_checkpoint_id
        .as_deref()
        .and_then(|parent_id| journal.checkpoints.iter().find(|checkpoint| checkpoint.id == parent_id))
        .filter(|parent| parent.session_id == first.session_id && parent.run_id == first.run_id)
        .map(|parent| {
            parent
                .roots
                .iter()
                .map(|root| (root_key(Path::new(&root.root_path)), root.tree_hash.clone()))
                .collect()
        })
        .unwrap_or_default();
    // Without a trusted baseline, start from this window's earliest captured
    // tree rather than an empty tree: an empty baseline would report the whole
    // repository as added. A missing root is skipped for the same reason.
    let first_roots: HashMap<String, String> = first
        .roots
        .iter()
        .map(|root| (root_key(Path::new(&root.root_path)), root.tree_hash.clone()))
        .collect();

    let mut files = Vec::new();
    for root in &last.roots {
        let end_tree = root.tree_hash.as_str();
        let key = root_key(Path::new(&root.root_path));
        let Some(start_tree) = start_roots.get(&key).or_else(|| first_roots.get(&key)).map(String::as_str) else {
            continue;
        };
        if start_tree == end_tree {
            continue;
        }
        let root_path = PathBuf::from(&root.root_path);
        let layout = ShadowLayout::for_root(base, &root_path);
        if !layout.repo.join("HEAD").is_file() {
            continue;
        }
        let stat = git_at_ok(
            &layout.repo,
            None,
            &[],
            &["diff-tree", "-r", "--no-commit-id", "--no-renames", "--numstat", start_tree, end_tree],
        )?;
        for line in stat.lines() {
            let mut parts = line.splitn(3, '\t');
            let adds = parts.next().unwrap_or("");
            let dels = parts.next().unwrap_or("");
            let rel = parts.next().unwrap_or("");
            if rel.trim().is_empty() {
                continue;
            }
            let additions = adds.trim().parse::<u64>().unwrap_or(0);
            let deletions = dels.trim().parse::<u64>().unwrap_or(0);
            let patch = git_at_ok(
                &layout.repo,
                None,
                &[],
                &["diff-tree", "-r", "-p", "--no-commit-id", "--no-renames", start_tree, end_tree, "--", rel],
            )
            .unwrap_or_default();
            files.push(TurnDiffFile {
                path: root_path.join(rel).to_string_lossy().into_owned(),
                additions,
                deletions,
                patch,
            });
        }
    }
    files.sort_by(|left, right| left.path.cmp(&right.path));
    Ok(files)
}

#[tauri::command]
pub async fn shadow_git_turn_changes(
    app: AppHandle,
    session_id: String,
    since_ms: i64,
) -> Result<Vec<TurnDiffFile>, String> {
    let Some(base) = app_base(&app) else {
        return Ok(Vec::new());
    };
    tauri::async_runtime::spawn_blocking(move || {
        if crate::shadow_v3::get_session(&base, &session_id).is_some() {
            let files = crate::shadow_v3::turn_changes_at(&base, &session_id, since_ms)?;
            if !files.is_empty() { return Ok(files); }
        }
        turn_changes_at(&base, &session_id, since_ms)
    })
        .await
        .map_err(|error| error.to_string())?
}

// ---------------------------------------------------------------------------
// Journal persistence
// ---------------------------------------------------------------------------

fn journal_path(base: &Path) -> PathBuf {
    base.join("checkpoints.json")
}

fn load_journal(base: &Path) -> Journal {
    fs::read_to_string(journal_path(base))
        .ok()
        .and_then(|raw| serde_json::from_str::<Journal>(&raw).ok())
        .unwrap_or_default()
}

fn save_journal(base: &Path, journal: &Journal) {
    if fs::create_dir_all(base).is_err() {
        return;
    }
    let Ok(raw) = serde_json::to_string_pretty(journal) else { return };
    let path = journal_path(base);
    let tmp = base.join(format!(".checkpoints.{}.tmp", std::process::id()));
    if fs::write(&tmp, raw).is_err() {
        return;
    }
    if fs::rename(&tmp, &path).is_err() {
        let _ = fs::remove_file(&path);
        let _ = fs::rename(&tmp, &path);
    }
}

// ---------------------------------------------------------------------------
// Status command
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShadowGitStatus {
    available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    git_version: Option<String>,
    root: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    shadow_dir: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_commit: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_tree: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_snapshot_at: Option<String>,
    snapshots: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

fn app_base(app: &AppHandle) -> Option<PathBuf> {
    APP_BASE
        .get_or_init(|| {
            app.path()
                .app_data_dir()
                .ok()
                .map(|dir| dir.join("shadow-git"))
        })
        .clone()
}

#[tauri::command]
pub fn shadow_git_status(app: AppHandle, root: String) -> ShadowGitStatus {
    let Some(base) = app_base(&app) else {
        return ShadowGitStatus {
            available: false,
            git_version: None,
            root,
            shadow_dir: None,
            last_commit: None,
            last_tree: None,
            last_snapshot_at: None,
            snapshots: 0,
            error: Some("无法解析 Orbit 应用数据目录".into()),
        };
    };
    let Some(version) = git_version() else {
        return ShadowGitStatus {
            available: false,
            git_version: None,
            root,
            shadow_dir: None,
            last_commit: None,
            last_tree: None,
            last_snapshot_at: None,
            snapshots: 0,
            error: Some("未检测到系统 git".into()),
        };
    };
    let canonical_root = match dunce::canonicalize(PathBuf::from(&root)) {
        Ok(path) => path,
        Err(error) => {
            return ShadowGitStatus {
                available: true,
                git_version: Some(version.to_string()),
                root,
                shadow_dir: None,
                last_commit: None,
                last_tree: None,
                last_snapshot_at: None,
                snapshots: 0,
                error: Some(format!("项目目录不可用：{error}")),
            };
        }
    };
    let workspace_id = crate::workspace_coordinator::WorkspaceCoordinator::new()
        .status_for_roots(std::slice::from_ref(&canonical_root))
        .map(|status| status.workspace_id)
        .unwrap_or_default();
    let layout = ShadowLayout::for_root(&base, &canonical_root);
    let checkpoints = load_journal(&base).checkpoints;
    let relevant: Vec<&Checkpoint> = checkpoints
        .iter()
        .filter(|checkpoint| {
            checkpoint.workspace_id == workspace_id
                && matches!(checkpoint.status, CheckpointStatus::Captured | CheckpointStatus::Finalized)
        })
        .collect();
    let latest = relevant.last().copied();
    let root_entry = latest.and_then(|checkpoint| {
        checkpoint
            .roots
            .iter()
            .find(|entry| same_path_text(&entry.root_path, &canonical_root.to_string_lossy()))
    });
    ShadowGitStatus {
        available: true,
        git_version: Some(version.to_string()),
        root: canonical_root.to_string_lossy().into_owned(),
        shadow_dir: Some(layout.repo.to_string_lossy().into_owned()),
        last_commit: root_entry.and_then(|entry| entry.commit_hash.clone()),
        last_tree: root_entry.map(|entry| entry.tree_hash.clone()),
        last_snapshot_at: latest.map(|checkpoint| crate::sessions::ms_to_iso(checkpoint.created_at)),
        snapshots: relevant.len() as u64,
        error: None,
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn project(tmp: &Path, name: &str) -> PathBuf {
        let root = tmp.join(name);
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join(".gitignore"), "*.log\nnode_modules/\n").unwrap();
        fs::write(root.join("a.txt"), "one\n").unwrap();
        root
    }

    fn temp_root() -> (tempfile::TempDir, PathBuf, PathBuf) {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("shadow-base");
        let root = project(tmp.path(), "project");
        (tmp, base, root)
    }

    fn meta(message: &str) -> CaptureMeta {
        CaptureMeta {
            message_id: Some(message.into()),
            tool_result_entry_ids: vec!["entry-1".into()],
            turn_index: Some(0),
            outcome: Some("completed".into()),
            timestamp_ms: Some(1_700_000_000_000),
        }
    }

    fn commits(base: &Path, root: &Path) -> Vec<String> {
        let layout = ShadowLayout::for_root(base, &dunce::canonicalize(root).unwrap());
        let output = git_at_output(&layout.repo, None, &["rev-list", SHADOW_REF], &[]).unwrap();
        if !output.status.success() {
            return Vec::new();
        }
        String::from_utf8_lossy(&output.stdout)
            .lines()
            .map(str::to_string)
            .collect()
    }

    fn tree_file(base: &Path, root: &Path, tree: &str, path: &str) -> String {
        let layout = ShadowLayout::for_root(base, &dunce::canonicalize(root).unwrap());
        let spec = format!("{tree}:{path}");
        git_at_ok(&layout.repo, None, &[], &["show", &spec]).unwrap()
    }

    fn workspace_id(roots: &[PathBuf]) -> String {
        crate::workspace_coordinator::WorkspaceCoordinator::new()
            .status_for_roots(roots)
            .unwrap()
            .workspace_id
    }

    #[test]
    fn baseline_changes_deletions_and_ignored_files() {
        if git_version().is_none() {
            return;
        }
        let (_tmp, base, root) = temp_root();
        let ws = workspace_id(&[root.clone()]);
        let baseline = baseline_ensure_at(&base, &ws, "s1", "r1", &[root.clone()]).unwrap();
        assert_eq!(baseline.status, CheckpointStatus::Finalized);
        assert_eq!(baseline.iteration_id, "baseline");
        assert_eq!(commits(&base, &root).len(), 1);

        // Idempotent baseline.
        let again = baseline_ensure_at(&base, &ws, "s1", "r1", &[root.clone()]).unwrap();
        assert_eq!(again.id, baseline.id);
        assert_eq!(commits(&base, &root).len(), 1);

        // Ignored files produce no commit but still a checkpoint mapping.
        fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        fs::write(root.join("node_modules/pkg/index.js"), "ignored\n").unwrap();
        fs::write(root.join("debug.log"), "ignored\n").unwrap();
        let unchanged = capture_at(&base, &ws, "s1", "r1", "r1:1", &meta("msg-1"), &[root.clone()]).unwrap();
        assert!(unchanged.roots.iter().all(|entry| entry.reused));
        finalize_pending_at(&base, false);
        let all = checkpoints_at(&base);
        assert_eq!(all.len(), 2);
        let unchanged_done = all.iter().find(|item| item.id == unchanged.id).unwrap();
        assert_eq!(unchanged_done.status, CheckpointStatus::Finalized);
        assert_eq!(unchanged_done.roots[0].commit_hash, baseline.roots[0].commit_hash);
        assert_eq!(commits(&base, &root).len(), 1);

        fs::write(root.join("a.txt"), "two\n").unwrap();
        let changed = capture_at(&base, &ws, "s1", "r1", "r1:2", &meta("msg-2"), &[root.clone()]).unwrap();
        assert!(!changed.roots[0].reused);
        finalize_pending_at(&base, false);
        let all = checkpoints_at(&base);
        let changed_done = all.iter().find(|item| item.id == changed.id).unwrap();
        assert_eq!(changed_done.status, CheckpointStatus::Finalized);
        assert_eq!(commits(&base, &root).len(), 2);
        assert_eq!(tree_file(&base, &root, &changed.roots[0].tree_hash, "a.txt"), "two\n");
        let layout = ShadowLayout::for_root(&base, &dunce::canonicalize(&root).unwrap());
        let log = git_at_ok(&layout.repo, None, &[], &["log", "-1", "--pretty=%B", SHADOW_REF]).unwrap();
        assert!(log.contains("Orbit-Checkpoint:"));
        assert!(log.contains("Orbit-Message: msg-2"));

        // Deletions and new files are captured; ignored files never enter the tree.
        fs::remove_file(root.join("a.txt")).unwrap();
        fs::write(root.join("b.txt"), "new\n").unwrap();
        let third = capture_at(&base, &ws, "s1", "r1", "r1:3", &meta("msg-3"), &[root.clone()]).unwrap();
        finalize_pending_at(&base, false);
        let all = checkpoints_at(&base);
        let third_done = all.iter().find(|item| item.id == third.id).unwrap();
        assert_eq!(third_done.status, CheckpointStatus::Finalized);
        let files = git_at_ok(&layout.repo, None, &[], &["ls-tree", "-r", "--name-only", SHADOW_REF]).unwrap();
        assert!(files.contains("b.txt"));
        assert!(!files.contains("a.txt"));
        assert!(!files.contains("debug.log"));
        assert!(!files.contains("node_modules"));
    }

    #[test]
    fn captured_tree_is_immutable_before_and_after_finalization_and_gc_does_not_prune_it() {
        if git_version().is_none() {
            return;
        }
        let (_tmp, base, root) = temp_root();
        let ws = workspace_id(&[root.clone()]);
        baseline_ensure_at(&base, &ws, "s1", "r1", &[root.clone()]).unwrap();

        fs::write(root.join("a.txt"), "captured-A\n").unwrap();
        let checkpoint = capture_at(&base, &ws, "s1", "r1", "r1:1", &meta("msg-A"), &[root.clone()]).unwrap();
        let captured_tree = checkpoint.roots[0].tree_hash.clone();
        assert_eq!(tree_file(&base, &root, &captured_tree, "a.txt"), "captured-A\n");

        // A later iteration mutates the live workspace before finalization runs.
        fs::write(root.join("a.txt"), "later-B\n").unwrap();
        let layout = ShadowLayout::for_root(&base, &dunce::canonicalize(&root).unwrap());
        git_at_ok(&layout.repo, None, &[], &["gc", "--prune=now"]).unwrap();
        let next = capture_at(&base, &ws, "s1", "r1", "r1:2", &meta("msg-B"), &[root.clone()]).unwrap();
        let next_tree = next.roots[0].tree_hash.clone();
        assert_ne!(captured_tree, next_tree);

        finalize_pending_at(&base, false);
        assert_eq!(tree_file(&base, &root, &captured_tree, "a.txt"), "captured-A\n");
        assert_eq!(tree_file(&base, &root, &next_tree, "a.txt"), "later-B\n");
        let all = checkpoints_at(&base);
        let first = all.iter().find(|item| item.id == checkpoint.id).unwrap();
        let second = all.iter().find(|item| item.id == next.id).unwrap();
        assert_eq!(first.status, CheckpointStatus::Finalized);
        assert_eq!(second.status, CheckpointStatus::Finalized);
        assert_ne!(first.roots[0].commit_hash, second.roots[0].commit_hash);
        assert_eq!(commits(&base, &root).len(), 3);
    }

    #[test]
    fn unchanged_iterations_reuse_commit_and_keep_mapping() {
        if git_version().is_none() {
            return;
        }
        let (_tmp, base, root) = temp_root();
        let ws = workspace_id(&[root.clone()]);
        baseline_ensure_at(&base, &ws, "s1", "r1", &[root.clone()]).unwrap();
        fs::write(root.join("a.txt"), "two\n").unwrap();
        let first = capture_at(&base, &ws, "s1", "r1", "r1:1", &meta("msg-1"), &[root.clone()]).unwrap();
        finalize_pending_at(&base, false);
        let first = checkpoints_at(&base)
            .into_iter()
            .find(|item| item.id == first.id)
            .unwrap();
        let first_commit = first.roots[0].commit_hash.clone().unwrap();
        let count_before = commits(&base, &root).len();

        let second = capture_at(&base, &ws, "s1", "r1", "r1:2", &meta("msg-2"), &[root.clone()]).unwrap();
        assert!(second.roots[0].reused);
        finalize_pending_at(&base, false);
        let second = checkpoints_at(&base)
            .into_iter()
            .find(|item| item.id == second.id)
            .unwrap();
        assert_eq!(second.status, CheckpointStatus::Finalized);
        assert_eq!(second.roots[0].commit_hash.as_deref(), Some(first_commit.as_str()));
        assert_eq!(second.message_id.as_deref(), Some("msg-2"));
        assert_eq!(commits(&base, &root).len(), count_before);
    }

    #[test]
    fn multi_root_capture_failure_publishes_no_valid_partial_checkpoint() {
        if git_version().is_none() {
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("shadow-base");
        let root_a = project(tmp.path(), "a");
        let missing = tmp.path().join("does-not-exist");
        let ws = workspace_id(&[root_a.clone()]);
        baseline_ensure_at(&base, &ws, "s1", "r1", &[root_a.clone()]).unwrap();
        let before = checkpoints_at(&base).len();
        let result = capture_at(
            &base,
            &ws,
            "s1",
            "r1",
            "r1:1",
            &meta("msg-1"),
            &[root_a.clone(), missing],
        );
        assert!(result.is_err());
        let all = checkpoints_at(&base);
        assert_eq!(all.len(), before + 1);
        let failed = all.last().unwrap();
        assert_eq!(failed.status, CheckpointStatus::CaptureFailed);
        assert!(failed.roots.is_empty());
        assert!(failed.error.is_some());
    }

    #[test]
    fn capture_failure_after_one_root_records_failed_checkpoint_and_cleans_refs() {
        if git_version().is_none() {
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("shadow-base");
        let root_a = project(tmp.path(), "a");
        let root_b = project(tmp.path(), "b");
        let ws = workspace_id(&[root_a.clone(), root_b.clone()]);
        baseline_ensure_at(&base, &ws, "s1", "r1", &[root_a.clone(), root_b.clone()]).unwrap();
        // Make the second repository unusable so capture fails after root A was captured.
        let layout_b = ShadowLayout::for_root(&base, &dunce::canonicalize(&root_b).unwrap());
        let moved = layout_b.repo.with_extension("repo-disabled");
        fs::rename(&layout_b.repo, &moved).unwrap();
        fs::write(&layout_b.repo, "not a repository").unwrap();
        let result = capture_at(
            &base,
            &ws,
            "s1",
            "r1",
            "r1:1",
            &meta("msg-1"),
            &[root_a.clone(), root_b.clone()],
        );
        assert!(result.is_err());
        fs::remove_file(&layout_b.repo).unwrap();
        fs::rename(&moved, &layout_b.repo).unwrap();
        let all = checkpoints_at(&base);
        let failed = all
            .iter()
            .find(|item| item.status == CheckpointStatus::CaptureFailed)
            .expect("capture_failed checkpoint record");
        assert!(failed.error.is_some());
        // No pending refs from the failed attempt survive.
        let layout_a = ShadowLayout::for_root(&base, &dunce::canonicalize(&root_a).unwrap());
        let refs = git_at_ok(&layout_a.repo, None, &[], &["show-ref"]).unwrap_or_default();
        assert!(!refs.contains("refs/orbit/pending/"));
    }

    #[test]
    fn finalization_failure_is_recoverable_after_restart() {
        if git_version().is_none() {
            return;
        }
        let (_tmp, base, root) = temp_root();
        let ws = workspace_id(&[root.clone()]);
        baseline_ensure_at(&base, &ws, "s1", "r1", &[root.clone()]).unwrap();
        fs::write(root.join("a.txt"), "two\n").unwrap();
        let checkpoint = capture_at(&base, &ws, "s1", "r1", "r1:1", &meta("msg-1"), &[root.clone()]).unwrap();
        // Simulate finalization failure by breaking the shadow ref's expected parent
        // state: point state.json at a bogus parent so update-ref CAS fails.
        let layout = ShadowLayout::for_root(&base, &dunce::canonicalize(&root).unwrap());
        let mut state = load_state(&layout, &root);
        state.last_commit = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef".into();
        write_state(&layout, &state);
        finalize_pending_at(&base, false);
        let failed = checkpoints_at(&base)
            .into_iter()
            .find(|item| item.id == checkpoint.id)
            .unwrap();
        assert_eq!(failed.status, CheckpointStatus::FinalizationFailed);
        assert!(failed.error.is_some());
        // Pending tree is protected even while finalization failed.
        git_at_ok(&layout.repo, None, &[], &["gc", "--prune=now"]).unwrap();
        assert_eq!(tree_file(&base, &root, &failed.roots[0].tree_hash, "a.txt"), "two\n");
        // Repair state by restoring the real ref parent and recover on restart.
        let actual_parent = commits(&base, &root)[0].clone();
        state.last_commit = actual_parent;
        write_state(&layout, &state);
        recover_at(&base);
        let recovered = checkpoints_at(&base)
            .into_iter()
            .find(|item| item.id == checkpoint.id)
            .unwrap();
        assert_eq!(recovered.status, CheckpointStatus::Finalized);
        assert!(recovered.roots[0].commit_hash.is_some());
    }

    #[test]
    fn state_file_loss_recovers_from_repo_without_duplicate_commit() {
        if git_version().is_none() {
            return;
        }
        let (_tmp, base, root) = temp_root();
        let ws = workspace_id(&[root.clone()]);
        baseline_ensure_at(&base, &ws, "s1", "r1", &[root.clone()]).unwrap();
        let layout = ShadowLayout::for_root(&base, &dunce::canonicalize(&root).unwrap());
        fs::remove_file(&layout.state_file).unwrap();
        let unchanged = capture_at(&base, &ws, "s1", "r1", "r1:1", &meta("msg-1"), &[root.clone()]).unwrap();
        assert!(unchanged.roots[0].reused);
        finalize_pending_at(&base, false);
        assert_eq!(commits(&base, &root).len(), 1);
    }

    #[test]
    fn concurrent_iterations_respect_workspace_lock_and_keep_ordered_checkpoints() {
        if git_version().is_none() {
            return;
        }
        use crate::workspace_coordinator::{LockOwnerInput, WorkspaceCoordinator};
        use std::sync::{Arc, Barrier};

        let (_tmp, base, root) = temp_root();
        let ws = workspace_id(&[root.clone()]);
        baseline_ensure_at(&base, &ws, "s0", "r0", &[root.clone()]).unwrap();
        let coordinator = Arc::new(WorkspaceCoordinator::new());
        let root_a = root.clone();
        let base_a = base.clone();
        let coordinator_a = coordinator.clone();
        let root_b = root.clone();
        let base_b = base.clone();
        let coordinator_b = coordinator.clone();
        let barrier = Arc::new(Barrier::new(2));
        let barrier_a = barrier.clone();
        let barrier_b = barrier;
        let ws_a = ws.clone();
        let ws_b = ws.clone();

        let first = std::thread::spawn(move || {
            let owner = LockOwnerInput {
                session_id: "s1".into(),
                run_id: "r1".into(),
                iteration_id: "i1".into(),
            };
            let acquired = coordinator_a.try_acquire(&[root_a.clone()], &owner, None);
            assert!(acquired.ok);
            barrier_a.wait();
            fs::write(root_a.join("a.txt"), "iteration-A\n").unwrap();
            let checkpoint = capture_at(
                &base_a,
                &ws_a,
                "s1",
                "r1",
                "i1",
                &meta("msg-A"),
                &[root_a.clone()],
            )
            .unwrap();
            coordinator_a.release(&acquired.owner.unwrap());
            checkpoint
        });
        let second = std::thread::spawn(move || {
            let owner = LockOwnerInput {
                session_id: "s2".into(),
                run_id: "r2".into(),
                iteration_id: "i2".into(),
            };
            barrier_b.wait();
            let busy = coordinator_b.try_acquire(&[root_b.clone()], &owner, None);
            assert!(!busy.ok);
            assert_eq!(busy.code.as_deref(), Some("WORKSPACE_BUSY"));
            // Wait deterministically until the first iteration releases.
            loop {
                let acquired = coordinator_b.try_acquire(&[root_b.clone()], &owner, None);
                if acquired.ok {
                    fs::write(root_b.join("a.txt"), "iteration-A+2\n").unwrap();
                    let checkpoint = capture_at(
                        &base_b,
                        &ws_b,
                        "s2",
                        "r2",
                        "i2",
                        &meta("msg-2"),
                        &[root_b.clone()],
                    )
                    .unwrap();
                    coordinator_b.release(&acquired.owner.unwrap());
                    break checkpoint;
                }
                std::thread::yield_now();
            }
        });
        let checkpoint_a = first.join().unwrap();
        let checkpoint_b = second.join().unwrap();
        finalize_pending_at(&base, false);
        let all = checkpoints_at(&base);
        let done_a = all.iter().find(|item| item.id == checkpoint_a.id).unwrap();
        let done_b = all.iter().find(|item| item.id == checkpoint_b.id).unwrap();
        assert_eq!(done_a.status, CheckpointStatus::Finalized);
        assert_eq!(done_b.status, CheckpointStatus::Finalized);
        assert_eq!(tree_file(&base, &root, &done_a.roots[0].tree_hash, "a.txt"), "iteration-A\n");
        assert_eq!(tree_file(&base, &root, &done_b.roots[0].tree_hash, "a.txt"), "iteration-A+2\n");
        // Finalized commits preserve checkpoint ordering as parent/child.
        let layout = ShadowLayout::for_root(&base, &dunce::canonicalize(&root).unwrap());
        let log = git_at_ok(&layout.repo, None, &[], &["log", "--pretty=%s", SHADOW_REF]).unwrap();
        let lines: Vec<&str> = log.lines().collect();
        assert!(lines.first().unwrap().contains("i2"));
        assert!(lines.iter().any(|line| line.contains("i1")));
    }

    #[test]
    fn turn_changes_use_checkpoint_trees_and_respect_user_turn_boundary() {
        if git_version().is_none() {
            return;
        }
        let (_tmp, base, root) = temp_root();
        let ws = workspace_id(&[root.clone()]);
        baseline_ensure_at(&base, &ws, "s-turn", "r-turn", &[root.clone()]).unwrap();

        // Turn 1: edit a.txt through a tool-independent change (bash/script style).
        fs::write(root.join("a.txt"), "turn-one\n").unwrap();
        let mut first_meta = meta("msg-1");
        first_meta.timestamp_ms = Some(1_000_000);
        let first = capture_at(&base, &ws, "s-turn", "r-turn", "r-turn:1", &first_meta, &[root.clone()]).unwrap();
        finalize_pending_at(&base, false);
        assert!(first.roots[0].reused == false);

        // Turn 2: modify a.txt and add a new file.
        fs::write(root.join("a.txt"), "turn-two\n").unwrap();
        fs::write(root.join("new.txt"), "created\n").unwrap();
        let mut second_meta = meta("msg-2");
        second_meta.timestamp_ms = Some(2_000_000);
        let second = capture_at(&base, &ws, "s-turn", "r-turn", "r-turn:2", &second_meta, &[root.clone()]).unwrap();
        finalize_pending_at(&base, false);
        assert!(!second.roots[0].reused);

        // Since 1.5s, only turn 2 changes appear (diff is from turn 1's tree).
        let files = turn_changes_at(&base, "s-turn", 1_500_000).unwrap();
        let names: Vec<String> = files
            .iter()
            .map(|file| file.path.replace('\\', "/"))
            .collect();
        let root_slash = dunce::canonicalize(&root).unwrap().to_string_lossy().replace('\\', "/");
        assert!(names.contains(&format!("{root_slash}/a.txt")));
        assert!(names.contains(&format!("{root_slash}/new.txt")));
        let a = files.iter().find(|file| file.path.ends_with("a.txt")).unwrap();
        assert_eq!(a.additions, 1);
        assert_eq!(a.deletions, 1);
        assert!(a.patch.contains("-turn-one"));
        assert!(a.patch.contains("+turn-two"));

        // Since before turn 1, both turns are included.
        let all = turn_changes_at(&base, "s-turn", 500_000).unwrap();
        assert!(all.iter().any(|file| file.path.ends_with("new.txt")));
        // An unknown session or a later `since` yields no files, never errors.
        assert!(turn_changes_at(&base, "other-session", 500_000).unwrap().is_empty());
        assert!(turn_changes_at(&base, "s-turn", 9_000_000).unwrap().is_empty());
    }

    #[test]
    fn new_session_turn_ignores_changes_made_before_the_turn() {
        if git_version().is_none() {
            return;
        }
        let (_tmp, base, root) = temp_root();
        let ws = workspace_id(&[root.clone()]);

        // Session A ends with a checkpoint.
        let old_baseline = baseline_ensure_at(&base, &ws, "s-a", "r-a", &[root.clone()]).unwrap();
        fs::write(root.join("a.txt"), "session-a\n").unwrap();
        let mut a_meta = meta("a-1");
        a_meta.timestamp_ms = Some(1_000_000);
        capture_at(&base, &ws, "s-a", "r-a", "r-a:1", &a_meta, &[root.clone()]).unwrap();
        finalize_pending_at(&base, false);

        // The repo changes outside any session (git rebase/commit, another tool).
        fs::write(root.join("a.txt"), "outside\n").unwrap();
        fs::write(root.join("external.txt"), "added outside\n").unwrap();

        // New session gets its own baseline instead of inheriting session A's tree.
        let baseline = baseline_ensure_at(&base, &ws, "s-b", "r-b", &[root.clone()]).unwrap();
        assert_eq!(baseline.iteration_id, "baseline");
        assert_ne!(baseline.roots[0].tree_hash, old_baseline.roots[0].tree_hash);
        let again = baseline_ensure_at(&base, &ws, "s-b", "r-b", &[root.clone()]).unwrap();
        assert_eq!(again.id, baseline.id);

        // Read-only iteration still records a checkpoint, using the fresh baseline.
        let mut b_meta = meta("b-1");
        b_meta.timestamp_ms = Some(2_000_000);
        capture_at(&base, &ws, "s-b", "r-b", "r-b:1", &b_meta, &[root.clone()]).unwrap();
        finalize_pending_at(&base, false);
        let files = turn_changes_at(&base, "s-b", 1_500_000).unwrap();
        assert!(
            files.is_empty(),
            "external changes leaked into the new turn: {:?}",
            files.iter().map(|file| &file.path).collect::<Vec<_>>()
        );

        // A real change during session B's turn is still reported.
        fs::write(root.join("a.txt"), "agent-b\n").unwrap();
        let mut b2_meta = meta("b-2");
        b2_meta.timestamp_ms = Some(2_500_000);
        capture_at(&base, &ws, "s-b", "r-b", "r-b:2", &b2_meta, &[root.clone()]).unwrap();
        finalize_pending_at(&base, false);
        let files = turn_changes_at(&base, "s-b", 1_500_000).unwrap();
        assert_eq!(files.len(), 1);
        assert!(files[0].path.ends_with("a.txt"));
        assert_eq!(files[0].additions, 1);
        assert_eq!(files[0].deletions, 1);

        // Old journals without a per-run baseline must not diff a new session's
        // first checkpoint against another session's tree.
        fs::write(root.join("a.txt"), "detached\n").unwrap();
        let mut c_meta = meta("c-1");
        c_meta.timestamp_ms = Some(3_000_000);
        capture_at(&base, &ws, "s-c", "r-c", "r-c:1", &c_meta, &[root.clone()]).unwrap();
        finalize_pending_at(&base, false);
        assert!(turn_changes_at(&base, "s-c", 2_900_000).unwrap().is_empty());
    }

    #[test]
    fn unsafe_roots_like_home_and_base_ancestors_are_rejected() {
        let tmp = tempfile::tempdir().unwrap();
        let nested_base = tmp.path().join("app-data/shadow-git");
        let project = project(tmp.path(), "real-project");

        // An ancestor containing the shadow-git storage directory must be rejected.
        assert!(is_unsafe_shadow_root(&nested_base, tmp.path()));
        // A normal project sibling directory is eligible.
        assert!(!is_unsafe_shadow_root(&nested_base, &project));
        // The user's home directory and filesystem root must always be rejected.
        if let Ok(home) = crate::bridge::home_dir() {
            let home = dunce::canonicalize(&home).unwrap_or(home);
            assert!(is_unsafe_shadow_root(&nested_base, &home));
            if let Some(parent) = home.parent() {
                assert!(is_unsafe_shadow_root(&nested_base, parent));
            }
            let err = baseline_ensure_at(&nested_base, "ws-home", "s1", "r1", &[home]).unwrap_err();
            assert!(err.starts_with("UNSUPPORTED_ROOT"));
        }
    }

    #[test]
    fn stale_index_lock_is_recovered_during_capture() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("shadow-git");
        let root = project(tmp.path(), "locked-repo");
        let layout = ShadowLayout::for_root(&base, &root);
        ensure_repo(&layout.repo).unwrap();
        fs::write(layout.repo.join("index.lock"), b"stale").unwrap();

        let tree = capture_tree(&layout.repo, &root).unwrap();
        assert!(!tree.is_empty());
        assert!(!layout.repo.join("index.lock").exists());
    }
}
