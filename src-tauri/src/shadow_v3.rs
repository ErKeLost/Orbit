#![allow(dead_code)]
//! Orbit V3 Shadow Git runtime (Phase 1 foundation).
//!
//! One shadow repository per root (so a single-root project is 1 repo / 1
//! branch / 1 persistent worktree; multi-root sessions group one worktree per
//! root). Session branches and worktrees live inside the external shadow repos
//! and never touch the project's real `.git`.

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

const MAIN_REF: &str = "refs/heads/main";
static V3_API_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionRoot {
    pub root_path: String,
    pub repo_dir: String,
    pub branch: String,
    pub worktree_path: String,
    pub base_commit: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_merged_commit: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionWorkspace {
    pub session_id: String,
    pub roots: Vec<SessionRoot>,
    pub created_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_synced_commit: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunRoot {
    pub root_path: String,
    pub repo_dir: String,
    pub base_commit: String,
    #[serde(default)]
    pub end_commit: Option<String>,
    #[serde(default)]
    pub merged_main_commit: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunState {
    pub run_id: String,
    pub session_id: String,
    /// running | merging | conflict | merged | syncing | completed | failed | cancelled
    pub status: String,
    pub roots: Vec<RunRoot>,
    #[serde(default)]
    pub conflict_attempts: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointRootV3 {
    pub root_path: String,
    pub commit: String,
    pub tree: String,
    pub reused: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogicalCheckpoint {
    pub checkpoint_id: String,
    pub session_id: String,
    pub run_id: String,
    pub iteration_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_checkpoint_id: Option<String>,
    pub roots: Vec<CheckpointRootV3>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncState {
    #[serde(default)]
    roots: std::collections::HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeOutcome {
    pub merged: bool,
    pub status: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub conflict_files: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncOutcome {
    pub synced: bool,
    pub status: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub external_files: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoveOutcome {
    pub removed: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unmerged: Vec<String>,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut hash = 0xcbf29ce484222325u64;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn canonical_root(root: &Path) -> Result<PathBuf, String> {
    let absolute = crate::git::expand_home(&root.to_string_lossy());
    dunce::canonicalize(&absolute).map_err(|e| format!("root 不可用 {}：{e}", absolute.display()))
}

fn repo_for(base: &Path, root: &Path) -> PathBuf {
    let key = format!("{:016x}", fnv1a64(root.to_string_lossy().replace('\\', "/").to_lowercase().as_bytes()));
    base.join(key).join("repo.git")
}

fn safe_session_id(session_id: &str) -> String {
    let stem: String = session_id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .take(72)
        .collect();
    format!("{stem}-{:016x}", fnv1a64(session_id.as_bytes()))
}

fn v3_dir(base: &Path) -> PathBuf {
    base.join("v3")
}

fn session_file(base: &Path, session_id: &str) -> PathBuf {
    v3_dir(base).join("sessions").join(format!("{}.json", safe_session_id(session_id)))
}

fn run_file(base: &Path, run_id: &str) -> PathBuf {
    v3_dir(base).join("runs").join(format!("{}.json", safe_session_id(run_id)))
}

fn checkpoint_file(base: &Path, session_id: &str) -> PathBuf {
    v3_dir(base).join("checkpoints").join(format!("{}.json", safe_session_id(session_id)))
}

fn sync_file(base: &Path) -> PathBuf {
    v3_dir(base).join("sync.json")
}

fn worktree_root(base: &Path, session_id: &str, root: &Path) -> PathBuf {
    v3_dir(base)
        .join("worktrees")
        .join(safe_session_id(session_id))
        .join(format!("{:016x}", fnv1a64(root.to_string_lossy().replace('\\', "/").to_lowercase().as_bytes())))
}

fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> Option<T> {
    fs::read_to_string(path).ok().and_then(|raw| serde_json::from_str(&raw).ok())
}

fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let raw = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    let tmp = path.with_extension(format!("{}.tmp", std::process::id()));
    fs::write(&tmp, raw).map_err(|e| e.to_string())?;
    if fs::rename(&tmp, path).is_err() {
        let _ = fs::remove_file(path);
        fs::rename(&tmp, path).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn git_command(current_dir: Option<&Path>, args: &[&str], envs: &[(&str, String)]) -> Result<Output, String> {
    let mut command = Command::new("git");
    command.env("GIT_OPTIONAL_LOCKS", "0").env("GIT_TERMINAL_PROMPT", "0");
    for config in ["core.autocrlf=false", "core.safecrlf=false", "core.fileMode=false", "core.quotepath=false"] {
        command.arg("-c").arg(config);
    }
    if let Some(dir) = current_dir {
        command.current_dir(dir);
    }
    for (key, value) in envs {
        command.env(key, value);
    }
    command.args(args);
    command.output().map_err(|e| format!("无法运行 git：{e}"))
}

fn git_ok(current_dir: Option<&Path>, args: &[&str]) -> Result<String, String> {
    let output = git_command(current_dir, args, &[])?;
    if !output.status.success() {
        return Err(format!(
            "git {} 失败：{}",
            args.first().copied().unwrap_or(""),
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn identity_envs() -> Vec<(&'static str, String)> {
    vec![
        ("GIT_AUTHOR_NAME", "Orbit Shadow".into()),
        ("GIT_AUTHOR_EMAIL", "orbit-shadow@local".into()),
        ("GIT_COMMITTER_NAME", "Orbit Shadow".into()),
        ("GIT_COMMITTER_EMAIL", "orbit-shadow@local".into()),
    ]
}

fn git_repo(repo: &Path, args: &[&str]) -> Result<Output, String> {
    let mut full: Vec<&str> = vec!["--git-dir"];
    let repo_str = repo.to_string_lossy().into_owned();
    full.push(&repo_str);
    full.extend_from_slice(args);
    git_command(None, &full, &[])
}

fn git_repo_ok(repo: &Path, args: &[&str]) -> Result<String, String> {
    let output = git_repo(repo, args)?;
    if !output.status.success() {
        return Err(format!(
            "git {} 失败：{}",
            args.first().copied().unwrap_or(""),
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn ensure_repo(base: &Path, root: &Path) -> Result<PathBuf, String> {
    let repo = repo_for(base, root);
    if repo.join("HEAD").is_file() {
        if git_repo_ok(&repo, &["rev-parse", "--verify", "--quiet", MAIN_REF]).is_err() {
            if let Ok(old) = git_repo_ok(&repo, &["rev-parse", "--verify", "--quiet", "refs/heads/shadow"]) {
                let old = old.trim();
                if !old.is_empty() {
                    let _ = git_repo_ok(&repo, &["update-ref", MAIN_REF, old]);
                }
            }
        }
        ensure_environment_excludes(&repo)?;
        return Ok(repo);
    }
    fs::create_dir_all(repo.parent().unwrap_or(&repo)).map_err(|e| e.to_string())?;
    let output = git_command(None, &["init", "--bare", "--quiet", &repo.to_string_lossy()], &[])?;
    if !output.status.success() {
        return Err(format!("git init 失败：{}", String::from_utf8_lossy(&output.stderr).trim()));
    }
    git_repo_ok(&repo, &["config", "core.bare", "false"])?;
    git_repo_ok(&repo, &["config", "gc.auto", "0"])?;
    git_repo_ok(&repo, &["symbolic-ref", "HEAD", MAIN_REF])?;
    ensure_environment_excludes(&repo)?;
    Ok(repo)
}

/// These are private Shadow Git rules, never the user's index or excludes.
/// Local secrets/dependencies are runtime material, not Run changes. Existing
/// tracked entries remain tracked (Git exclude semantics).
fn ensure_environment_excludes(repo: &Path) -> Result<(), String> {
    use std::io::Write;
    let info = repo.join("info");
    fs::create_dir_all(&info).map_err(|e| e.to_string())?;
    let file = info.join("exclude");
    let current = fs::read_to_string(&file).unwrap_or_default();
    if !current.contains("# Orbit V3 runtime environment") {
        let mut out = fs::OpenOptions::new().create(true).append(true).open(file).map_err(|e| e.to_string())?;
        out.write_all(b"\n# Orbit V3 runtime environment\n.env\n.env.*\nnode_modules/\n").map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn commit_tree(repo: &Path, tree: &str, parent: Option<&str>, message: &str) -> Result<String, String> {
    let mut args: Vec<&str> = vec!["commit-tree", tree];
    if let Some(parent) = parent {
        args.push("-p");
        args.push(parent);
    }
    args.push("-m");
    args.push(message);
    let repo_str = repo.to_string_lossy().into_owned();
    let mut full: Vec<&str> = vec!["--git-dir", &repo_str];
    full.extend_from_slice(&args);
    let output = git_command(None, &full, &identity_envs())?;
    if !output.status.success() {
        return Err(format!("commit-tree 失败：{}", String::from_utf8_lossy(&output.stderr).trim()));
    }
    let commit = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if commit.is_empty() {
        return Err("commit-tree 未返回 commit".into());
    }
    Ok(commit)
}

fn capture_tree_in_worktree(work_tree: &Path) -> Result<String, String> {
    let add = git_command(Some(work_tree), &["add", "-A"], &[])?;
    if !add.status.success() {
        return Err(format!("git add 失败：{}", String::from_utf8_lossy(&add.stderr).trim()));
    }
    let tree = git_ok(Some(work_tree), &["write-tree"])?;
    Ok(tree.trim().to_string())
}

fn capture_tree_for_workspace(repo: &Path, work_tree: &Path) -> Result<String, String> {
    let repo_str = repo.to_string_lossy().into_owned();
    let wt_str = work_tree.to_string_lossy().into_owned();
    let add = git_command(
        None,
        &["--git-dir", &repo_str, "--work-tree", &wt_str, "add", "-A"],
        &[],
    )?;
    if !add.status.success() {
        return Err(format!("git add 失败：{}", String::from_utf8_lossy(&add.stderr).trim()));
    }
    let tree = git_repo_ok(repo, &["write-tree"])?;
    Ok(tree.trim().to_string())
}

#[allow(dead_code)]
pub(crate) fn ensure_project(base: &Path, root: &Path) -> Result<String, String> {
    let _guard = V3_API_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let root = canonical_root(root)?;
    ensure_project_locked(base, &root)
}

fn ensure_project_locked(base: &Path, root: &Path) -> Result<String, String> {
    let repo = ensure_repo(base, root)?;
    crate::shadow_v3_environment::configure_excludes(root, &repo)?;
    if let Ok(existing) = git_repo_ok(&repo, &["rev-parse", "--verify", "--quiet", MAIN_REF]) {
        let commit = existing.trim().to_string();
        if !commit.is_empty() {
            let tree = git_repo_ok(&repo, &["rev-parse", &format!("{commit}^{{tree}}")]).unwrap_or_default().trim().to_string();
            let mut sync = read_json::<SyncState>(&sync_file(base)).unwrap_or(SyncState { roots: Default::default() });
            sync.roots.entry(root.to_string_lossy().into_owned()).or_insert(tree);
            let _ = write_json(&sync_file(base), &sync);
            return Ok(commit);
        }
    }
    let tree = capture_tree_for_workspace(&repo, root)?;
    let commit = commit_tree(&repo, &tree, None, "orbit main baseline")?;
    git_repo_ok(&repo, &["update-ref", MAIN_REF, &commit])?;
    let mut sync = read_json::<SyncState>(&sync_file(base)).unwrap_or(SyncState { roots: Default::default() });
    sync.roots.insert(root.to_string_lossy().into_owned(), tree);
    write_json(&sync_file(base), &sync)?;
    Ok(commit)
}

fn main_commit(repo: &Path) -> Result<String, String> {
    Ok(git_repo_ok(repo, &["rev-parse", "--verify", MAIN_REF])?.trim().to_string())
}

pub(crate) fn create_session(base: &Path, session_id: &str, roots: &[PathBuf]) -> Result<SessionWorkspace, String> {
    let _guard = V3_API_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let path = session_file(base, session_id);
    if let Some(existing) = read_json::<SessionWorkspace>(&path) {
        return restore_session(base, existing);
    }
    let mut session_roots = Vec::new();
    for raw in roots {
        let root = canonical_root(raw)?;
        let repo = ensure_repo(base, &root)?;
        let main = ensure_project_locked(base, &root)?;
        let branch = format!("session/{}", safe_session_id(session_id));
        let worktree = worktree_root(base, session_id, &root);
        if let Some(parent) = worktree.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        if !worktree.exists() {
            if git_repo_ok(&repo, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{branch}")]).is_err() {
                git_repo_ok(&repo, &["branch", &branch, &main])?;
            }
            let wt_str = worktree.to_string_lossy().into_owned();
            git_repo_ok(&repo, &["worktree", "add", "--force", &wt_str, &branch])?;
        }
        session_roots.push(SessionRoot {
            root_path: root.to_string_lossy().into_owned(),
            repo_dir: repo.to_string_lossy().into_owned(),
            branch,
            worktree_path: worktree.to_string_lossy().into_owned(),
            base_commit: main,
            last_merged_commit: None,
        });
    }
    let session = SessionWorkspace {
        session_id: session_id.to_string(),
        roots: session_roots,
        created_at: now_ms(),
        last_synced_commit: None,
    };
    write_json(&path, &session)?;
    Ok(session)
}

fn restore_session(base: &Path, session: SessionWorkspace) -> Result<SessionWorkspace, String> {
    for entry in &session.roots {
        let repo = PathBuf::from(&entry.repo_dir);
        let worktree = PathBuf::from(&entry.worktree_path);
        if worktree.join(".git").is_file() {
            continue;
        }
        if worktree.exists() {
            return Err(format!("worktree 路径被占用：{}", worktree.display()));
        }
        if let Some(parent) = worktree.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        git_repo_ok(&repo, &["worktree", "prune"]).ok();
        let wt_str = worktree.to_string_lossy().into_owned();
        git_repo_ok(&repo, &["worktree", "add", "--force", &wt_str, &entry.branch])?;
    }
    let _ = base;
    Ok(session)
}

#[allow(dead_code)]
pub(crate) fn restore_session_by_id(base: &Path, session_id: &str) -> Result<Option<SessionWorkspace>, String> {
    let _guard = V3_API_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    match read_json::<SessionWorkspace>(&session_file(base, session_id)) {
        Some(session) => Ok(Some(restore_session(base, session)?)),
        None => Ok(None),
    }
}

pub(crate) fn get_session(base: &Path, session_id: &str) -> Option<SessionWorkspace> {
    read_json(&session_file(base, session_id))
}

pub(crate) fn remove_session(base: &Path, session_id: &str, force: bool) -> Result<RemoveOutcome, String> {
    let _guard = V3_API_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let Some(session) = read_json::<SessionWorkspace>(&session_file(base, session_id)) else {
        return Ok(RemoveOutcome { removed: true, unmerged: Vec::new() });
    };
    let mut unmerged = Vec::new();
    for entry in &session.roots {
        let repo = PathBuf::from(&entry.repo_dir);
        let main = main_commit(&repo).unwrap_or_default();
        let branch_ref = format!("refs/heads/{}", entry.branch);
        let branch = git_repo_ok(&repo, &["rev-parse", "--verify", &branch_ref]).unwrap_or_default().trim().to_string();
        let already_merged = entry.last_merged_commit.as_deref() == Some(branch.as_str())
            || (!branch.is_empty()
                && !main.is_empty()
                && git_repo(&repo, &["merge-base", "--is-ancestor", &branch_ref, MAIN_REF]).map(|o| o.status.success()).unwrap_or(false));
        if !branch.is_empty() && !main.is_empty() && branch != main && !already_merged {
            unmerged.push(entry.root_path.clone());
        }
    }
    if !unmerged.is_empty() && !force {
        return Ok(RemoveOutcome { removed: false, unmerged });
    }
    for entry in &session.roots {
        let repo = PathBuf::from(&entry.repo_dir);
        let worktree = PathBuf::from(&entry.worktree_path);
        let wt_str = worktree.to_string_lossy().into_owned();
        let _ = git_repo_ok(&repo, &["worktree", "remove", "--force", &wt_str]);
        let _ = fs::remove_dir_all(&worktree);
        let _ = git_repo_ok(&repo, &["worktree", "prune"]);
        let _ = git_repo_ok(&repo, &["branch", "-D", &entry.branch]);
    }
    let _ = fs::remove_file(session_file(base, session_id));
    Ok(RemoveOutcome { removed: true, unmerged: Vec::new() })
}

pub(crate) fn begin_run(base: &Path, session_id: &str, run_id: &str) -> Result<RunState, String> {
    let _guard = V3_API_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let session = get_session(base, session_id).ok_or_else(|| "session 尚未创建 shadow worktree".to_string())?;
    if let Some(existing) = read_json::<RunState>(&run_file(base, run_id)) {
        return Ok(existing);
    }
    let mut roots = Vec::new();
    for entry in &session.roots {
        let repo = PathBuf::from(&entry.repo_dir);
        let head = git_repo_ok(&repo, &["rev-parse", "--verify", &format!("refs/heads/{}", entry.branch)])?
            .trim()
            .to_string();
        roots.push(RunRoot {
            root_path: entry.root_path.clone(),
            repo_dir: entry.repo_dir.clone(),
            base_commit: head,
            end_commit: None,
            merged_main_commit: None,
        });
    }
    let run = RunState { run_id: run_id.to_string(), session_id: session_id.to_string(), status: "running".into(), roots, conflict_attempts: 0, error: None };
    write_json(&run_file(base, run_id), &run)?;
    Ok(run)
}

pub(crate) fn checkpoint_iteration(
    base: &Path,
    session_id: &str,
    run_id: &str,
    iteration_id: &str,
    message_id: Option<&str>,
) -> Result<LogicalCheckpoint, String> {
    let _guard = V3_API_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let session = get_session(base, session_id).ok_or_else(|| "session 尚未创建 shadow worktree".to_string())?;
    let mut roots = Vec::new();
    for entry in &session.roots {
        let repo = PathBuf::from(&entry.repo_dir);
        let worktree = PathBuf::from(&entry.worktree_path);
        let tree = capture_tree_in_worktree(&worktree)?;
        let branch_ref = format!("refs/heads/{}", entry.branch);
        let head = git_repo_ok(&repo, &["rev-parse", "--verify", &branch_ref]).unwrap_or_default().trim().to_string();
        let head_tree = if head.is_empty() {
            String::new()
        } else {
            git_repo_ok(&repo, &["rev-parse", &format!("{head}^{{tree}}")]).unwrap_or_default().trim().to_string()
        };
        if !head.is_empty() && head_tree == tree {
            roots.push(CheckpointRootV3 { root_path: entry.root_path.clone(), commit: head.clone(), tree, reused: true });
            continue;
        }
        let commit = commit_tree(&repo, &tree, (!head.is_empty()).then_some(head.as_str()), &format!("checkpoint {iteration_id}"))?;
        git_repo_ok(&repo, &["update-ref", &branch_ref, &commit, &head])?;
        roots.push(CheckpointRootV3 { root_path: entry.root_path.clone(), commit, tree, reused: false });
    }
    let path = checkpoint_file(base, session_id);
    let mut checkpoints = read_json::<Vec<LogicalCheckpoint>>(&path).unwrap_or_default();
    let parent_checkpoint_id = checkpoints.last().map(|c| c.checkpoint_id.clone());
    let checkpoint = LogicalCheckpoint {
        checkpoint_id: uuid::Uuid::new_v4().to_string(),
        session_id: session_id.to_string(),
        run_id: run_id.to_string(),
        iteration_id: iteration_id.to_string(),
        message_id: message_id.map(str::to_owned),
        parent_checkpoint_id,
        roots,
        created_at: now_ms(),
    };
    checkpoints.push(checkpoint.clone());
    write_json(&path, &checkpoints)?;
    if let Some(mut run) = read_json::<RunState>(&run_file(base, run_id)) {
        for entry in &checkpoint.roots {
            if let Some(root) = run.roots.iter_mut().find(|r| r.root_path == entry.root_path) {
                root.end_commit = Some(entry.commit.clone());
            }
        }
        write_json(&run_file(base, run_id), &run)?;
    }
    Ok(checkpoint)
}

pub(crate) fn list_checkpoints(base: &Path, session_id: &str) -> Vec<LogicalCheckpoint> {
    read_json(&checkpoint_file(base, session_id)).unwrap_or_default()
}

/// Squash-merge the run's delta from `runBaseCommit` onto the latest Shadow Main.
/// All roots are checked before any Main is updated; conflicts update the run
/// state to `conflict` and leave Main untouched.
pub(crate) fn merge_run(base: &Path, session_id: &str, run_id: &str) -> Result<MergeOutcome, String> {
    let _guard = V3_API_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut run = read_json::<RunState>(&run_file(base, run_id)).ok_or_else(|| "run 不存在".to_string())?;
    if run.status == "completed" || run.status == "merged" || run.status == "syncing" {
        return Ok(MergeOutcome { merged: true, status: run.status, conflict_files: Vec::new() });
    }
    let session = get_session(base, session_id).ok_or_else(|| "session 不存在".to_string())?;
    let mut plans = Vec::new();
    let mut conflict_files = Vec::new();
    for entry in &session.roots {
        let repo = PathBuf::from(&entry.repo_dir);
        let run_root = run.roots.iter().find(|r| r.root_path == entry.root_path).ok_or_else(|| "run root 缺失".to_string())?;
        let main = main_commit(&repo)?;
        let branch_ref = format!("refs/heads/{}", entry.branch);
        let branch = git_repo_ok(&repo, &["rev-parse", "--verify", &branch_ref])?.trim().to_string();
        let base_commit = &run_root.base_commit;
        // Detached worktree changes are already checkpointed; use branch head.
        let output = git_repo(
            &repo,
            &["merge-tree", "--write-tree", "--merge-base", base_commit, &main, &branch],
        )?;
        let stdout = String::from_utf8_lossy(&output.stdout);
        let tree = stdout.lines().next().unwrap_or("").trim().to_string();
        if !output.status.success() || tree.is_empty() {
            for line in stdout.lines().skip(1) {
                if let Some(rest) = line.strip_prefix("CONFLICT (") {
                    if let Some((_, file)) = rest.split_once("): ") {
                        let path = file.rsplit(" in ").next().unwrap_or(file).trim().to_string();
                        if !path.is_empty() {
                            conflict_files.push(path);
                        }
                    }
                }
            }
            continue;
        }
        plans.push((root_path_key(&entry.root_path), repo.clone(), main, branch.clone(), tree, run_root.base_commit.clone()));
    }
    if !conflict_files.is_empty() || plans.len() != session.roots.len() {
        conflict_files.sort();
        conflict_files.dedup();
        run.status = "conflict".into();
        run.error = Some(if conflict_files.is_empty() { "merge conflict".into() } else { conflict_files.join(", ") });
        write_json(&run_file(base, run_id), &run)?;
        return Ok(MergeOutcome { merged: false, status: "conflict".into(), conflict_files });
    }
    let mut updates = Vec::new();
    for (root_key, repo, main, branch, tree, _base) in plans {
        let main_tree = git_repo_ok(&repo, &["rev-parse", &format!("{main}^{{tree}}")]).unwrap_or_default().trim().to_string();
        let commit = if tree == main_tree {
            main.clone()
        } else {
            commit_tree(&repo, &tree, Some(&main), &format!("squash merge {run_id}"))?
        };
        updates.push((root_key, repo, main, commit, branch, tree));
    }
    // Durable transaction journal before updating any Main ref.
    let journal = serde_json::json!({
        "runId": run_id,
        "sessionId": session_id,
        "updates": updates.iter().map(|(root, _repo, main, commit, _branch, _tree)| serde_json::json!({
            "root": root, "main": main, "commit": commit
        })).collect::<Vec<_>>(),
    });
    write_json(&v3_dir(base).join("transactions").join(format!("{}.json", safe_session_id(run_id))), &journal)?;
    for (root_key, repo, main, commit, branch, _tree) in &updates {
        if commit != main {
            git_repo_ok(repo, &["update-ref", MAIN_REF, commit, main])?;
        }
        if let Some(root) = run.roots.iter_mut().find(|r| r.root_path == *root_key) {
            root.merged_main_commit = Some(commit.clone());
            root.end_commit = Some(branch.clone());
        }
    }
    if let Some(mut session_record) = get_session(base, session_id) {
        for (root_key, _repo, _main, _commit, branch, _tree) in &updates {
            if let Some(root) = session_record.roots.iter_mut().find(|r| r.root_path == *root_key) {
                root.last_merged_commit = Some(branch.clone());
            }
        }
        write_json(&session_file(base, session_id), &session_record)?;
    }
    run.status = "merged".into();
    run.error = None;
    write_json(&run_file(base, run_id), &run)?;
    Ok(MergeOutcome { merged: true, status: "merged".into(), conflict_files: Vec::new() })
}

fn root_path_key(path: &str) -> String {
    path.to_string()
}

/// Safely sync a merged run's Main trees into Original Workspace. Refuses to
/// overwrite any external edit detected relative to the last synced tree.
pub(crate) fn sync_run(base: &Path, session_id: &str, run_id: &str) -> Result<SyncOutcome, String> {
    let _guard = V3_API_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut run = read_json::<RunState>(&run_file(base, run_id)).ok_or_else(|| "run 不存在".to_string())?;
    if run.status == "completed" {
        return Ok(SyncOutcome { synced: true, status: "completed".into(), external_files: Vec::new() });
    }
    let session = get_session(base, session_id).ok_or_else(|| "session 不存在".to_string())?;
    let mut sync_state = read_json::<SyncState>(&sync_file(base)).unwrap_or(SyncState { roots: Default::default() });
    let mut prepared = Vec::new();
    let mut external_files = Vec::new();
    for entry in &session.roots {
        let repo = PathBuf::from(&entry.repo_dir);
        let root = PathBuf::from(&entry.root_path);
        let main = main_commit(&repo)?;
        let main_tree = git_repo_ok(&repo, &["rev-parse", &format!("{main}^{{tree}}")])?.trim().to_string();
        let current_tree = capture_tree_for_workspace(&repo, &root)?;
        let last_synced = sync_state.roots.get(&entry.root_path).cloned().unwrap_or_else(|| {
            // Missing baseline state: use main's parent/baseline tree, never the
            // current tree (which could hide external edits).
            git_repo_ok(&repo, &["rev-parse", &format!("{main}~1^{{tree}}")]).unwrap_or_default().trim().to_string()
        });
        if current_tree != last_synced && current_tree != main_tree {
            let old = last_synced;
            let diff = git_repo_ok(&repo, &["diff-tree", "-r", "--name-only", &old, &current_tree]).unwrap_or_default();
            external_files.extend(diff.lines().filter(|line| !line.trim().is_empty()).map(|line| root.join(line).to_string_lossy().into_owned()));
            continue;
        }
        prepared.push((entry.root_path.clone(), repo, root, main, main_tree, current_tree));
    }
    if !external_files.is_empty() {
        run.status = "syncing".into();
        run.error = Some(format!("external modifications detected: {}", external_files.join(", ")));
        write_json(&run_file(base, run_id), &run)?;
        return Ok(SyncOutcome { synced: false, status: "sync_failed".into(), external_files });
    }
    for (root_key, repo, root, main, main_tree, old_tree) in prepared {
        if old_tree != main_tree {
            sync_workspace_tree(&repo, &root, &old_tree, &main_tree)?;
        }
        sync_state.roots.insert(root_key.clone(), main_tree);
        if let Some(root) = run.roots.iter_mut().find(|r| r.root_path == root_key) {
            root.merged_main_commit = Some(main);
        }
    }
    write_json(&sync_file(base), &sync_state)?;
    run.status = "completed".into();
    run.error = None;
    write_json(&run_file(base, run_id), &run)?;
    let _ = fs::remove_file(v3_dir(base).join("transactions").join(format!("{}.json", safe_session_id(run_id))));
    Ok(SyncOutcome { synced: true, status: "completed".into(), external_files: Vec::new() })
}

fn sync_workspace_tree(repo: &Path, root: &Path, old_tree: &str, new_tree: &str) -> Result<(), String> {
    let repo_str = repo.to_string_lossy().into_owned();
    let root_str = root.to_string_lossy().into_owned();
    let deleted = git_repo_ok(repo, &["diff-tree", "-r", "--name-only", "--diff-filter=D", old_tree, new_tree]).unwrap_or_default();
    git_repo_ok(repo, &["read-tree", new_tree])?;
    let check = git_command(
        None,
        &["--git-dir", &repo_str, "--work-tree", &root_str, "checkout-index", "-a", "-f"],
        &[],
    )?;
    if !check.status.success() {
        return Err(format!("同步 Original Workspace 失败：{}", String::from_utf8_lossy(&check.stderr).trim()));
    }
    for rel in deleted.lines().filter(|line| !line.trim().is_empty()) {
        let target = root.join(rel);
        let _ = fs::remove_file(&target);
        if let Some(parent) = target.parent() {
            if fs::read_dir(parent).map(|mut it| it.next().is_none()).unwrap_or(false) {
                let _ = fs::remove_dir(parent);
            }
        }
    }
    Ok(())
}


fn checkpoint_at(base: &Path, checkpoint_id: &str) -> Option<LogicalCheckpoint> {
    let dir = v3_dir(base).join("checkpoints");
    let entries = fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let list = read_json::<Vec<LogicalCheckpoint>>(&entry.path()).unwrap_or_default();
        if let Some(found) = list.into_iter().find(|c| c.checkpoint_id == checkpoint_id) {
            return Some(found);
        }
    }
    None
}

fn worktree_git(worktree: &Path, args: &[&str]) -> Result<Output, String> {
    let mut full: Vec<&str> = vec!["-C"];
    let wt = worktree.to_string_lossy().into_owned();
    full.push(&wt);
    full.extend_from_slice(args);
    // Worktree has its own .git pointer; use plain git so its own index is used.
    let output = git_command(None, &full[..], &[])?;
    Ok(output)
}

fn worktree_ok(worktree: &Path, args: &[&str]) -> Result<String, String> {
    let output = worktree_git(worktree, args)?;
    if !output.status.success() {
        return Err(format!("git {} 失败：{}", args.first().copied().unwrap_or(""), String::from_utf8_lossy(&output.stderr).trim()));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn append_checkpoint(base: &Path, session_id: &str, run_id: &str, iteration_id: &str, roots: Vec<CheckpointRootV3>) -> Result<LogicalCheckpoint, String> {
    let path = checkpoint_file(base, session_id);
    let mut list = read_json::<Vec<LogicalCheckpoint>>(&path).unwrap_or_default();
    let cp = LogicalCheckpoint {
        checkpoint_id: uuid::Uuid::new_v4().to_string(),
        session_id: session_id.to_string(),
        run_id: run_id.to_string(),
        iteration_id: iteration_id.to_string(),
        message_id: None,
        parent_checkpoint_id: list.last().map(|c| c.checkpoint_id.clone()),
        roots,
        created_at: now_ms(),
    };
    list.push(cp.clone());
    write_json(&path, &list)?;
    Ok(cp)
}

/// Restore the session's persistent worktrees to a historical checkpoint.
/// Creates a safety commit of the current state first, then a new commit on
/// each session branch whose tree matches the checkpoint (history is preserved).
pub(crate) fn restore_checkpoint(base: &Path, session_id: &str, checkpoint_id: &str) -> Result<LogicalCheckpoint, String> {
    let _guard = V3_API_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let session = get_session(base, session_id).ok_or_else(|| "session 不存在".to_string())?;
    let target = checkpoint_at(base, checkpoint_id).ok_or_else(|| "checkpoint 不存在".to_string())?;
    // Safety checkpoint of the current state before overwriting worktrees.
    let mut current_roots = Vec::new();
    for entry in &session.roots {
        let wt = PathBuf::from(&entry.worktree_path);
        let tree = capture_tree_in_worktree(&wt)?;
        let head = worktree_ok(&wt, &["rev-parse", "HEAD"])?.trim().to_string();
        let head_tree = worktree_ok(&wt, &["rev-parse", "HEAD^{tree}"])?.trim().to_string();
        let commit = if head_tree == tree {
            head
        } else {
            let commit = worktree_ok(&wt, &["commit-tree", &tree, "-p", &head, "-m", &format!("pre-restore safety {checkpoint_id}")])?;
            commit.trim().to_string()
        };
        current_roots.push(CheckpointRootV3 { root_path: entry.root_path.clone(), commit, tree, reused: false });
    }
    append_checkpoint(base, session_id, "restore-safety", "pre-restore", current_roots)?;

    let mut restored = Vec::new();
    for entry in &session.roots {
        let Some(root_target) = target.roots.iter().find(|r| r.root_path == entry.root_path) else { continue };
        let wt = PathBuf::from(&entry.worktree_path);
        let head = worktree_ok(&wt, &["rev-parse", "HEAD"])?.trim().to_string();
        let head_tree = worktree_ok(&wt, &["rev-parse", "HEAD^{tree}"])?.trim().to_string();
        let (commit, tree) = if head_tree == root_target.tree {
            (head, root_target.tree.clone())
        } else {
            let commit = worktree_ok(&wt, &["commit-tree", &root_target.tree, "-p", &head, "-m", &format!("restore checkpoint {checkpoint_id}")])?;
            let commit = commit.trim().to_string();
            worktree_ok(&wt, &["reset", "--hard", &commit])?;
            (commit, root_target.tree.clone())
        };
        restored.push(CheckpointRootV3 { root_path: entry.root_path.clone(), commit, tree, reused: false });
    }
    append_checkpoint(base, session_id, "restore", &format!("restore:{checkpoint_id}"), restored)
}

/// Revert a previously merged run on Shadow Main using a new Git commit.
/// Uses a 3-way merge with the run's merge commit as base so later,
/// non-conflicting changes on Main are preserved.
pub(crate) fn revert_run(base: &Path, run_id: &str) -> Result<MergeOutcome, String> {
    let _guard = V3_API_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let run = read_json::<RunState>(&run_file(base, run_id)).ok_or_else(|| "run 不存在".to_string())?;
    if !matches!(run.status.as_str(), "merged" | "completed" | "syncing" | "reverted") {
        return Err("run 尚未合并，无法 revert".into());
    }
    if run.status == "reverted" {
        return Ok(MergeOutcome { merged: true, status: "reverted".into(), conflict_files: Vec::new() });
    }
    let mut plans = Vec::new();
    let mut conflicts = Vec::new();
    for root in &run.roots {
        let repo = PathBuf::from(&root.repo_dir);
        let Some(merge_commit) = root.merged_main_commit.clone() else { continue };
        let before = git_repo_ok(&repo, &["rev-parse", &format!("{merge_commit}~1")])?.trim().to_string();
        let main = main_commit(&repo)?;
        let output = git_repo(&repo, &["merge-tree", "--write-tree", "--merge-base", &merge_commit, &before, &main])?;
        let stdout = String::from_utf8_lossy(&output.stdout);
        let tree = stdout.lines().next().unwrap_or("").trim().to_string();
        if !output.status.success() || tree.is_empty() {
            for line in stdout.lines().skip(1) {
                if let Some(rest) = line.strip_prefix("CONFLICT (") {
                    if let Some((_, file)) = rest.split_once("): ") {
                        conflicts.push(file.rsplit(" in ").next().unwrap_or(file).trim().to_string());
                    }
                }
            }
            continue;
        }
        let main_tree = git_repo_ok(&repo, &["rev-parse", &format!("{main}^{{tree}}")])?.trim().to_string();
        let commit = if tree == main_tree {
            main.clone()
        } else {
            commit_tree(&repo, &tree, Some(&main), &format!("revert {run_id}"))?
        };
        plans.push((root.path_key(), repo, main, commit));
    }
    if !conflicts.is_empty() || plans.len() != run.roots.iter().filter(|r| r.merged_main_commit.is_some()).count() {
        conflicts.sort();
        conflicts.dedup();
        return Ok(MergeOutcome { merged: false, status: "conflict".into(), conflict_files: conflicts });
    }
    for (_key, repo, main, commit) in &plans {
        if commit != main {
            git_repo_ok(repo, &["update-ref", MAIN_REF, commit, main])?;
        }
    }
    let mut updated = run.clone();
    updated.status = "reverted".into();
    updated.error = None;
    write_json(&run_file(base, run_id), &updated)?;
    Ok(MergeOutcome { merged: true, status: "reverted".into(), conflict_files: Vec::new() })
}

impl RunRoot {
    fn path_key(&self) -> String {
        self.root_path.clone()
    }
}

/// Fork a new session branch/worktree from a historical checkpoint without
/// touching Shadow Main. The caller forks the JSONL session context separately.
pub(crate) fn fork_from_checkpoint(base: &Path, source_session_id: &str, checkpoint_id: &str, new_session_id: &str) -> Result<SessionWorkspace, String> {
    let _guard = V3_API_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let source = get_session(base, source_session_id).ok_or_else(|| "source session 不存在".to_string())?;
    let checkpoint = checkpoint_at(base, checkpoint_id).ok_or_else(|| "checkpoint 不存在".to_string())?;
    let mut roots = Vec::new();
    for entry in &source.roots {
        let Some(target) = checkpoint.roots.iter().find(|r| r.root_path == entry.root_path) else { continue };
        let repo = PathBuf::from(&entry.repo_dir);
        let branch = format!("session/{}", safe_session_id(new_session_id));
        let worktree = worktree_root(base, new_session_id, Path::new(&entry.root_path));
        if let Some(parent) = worktree.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        if git_repo_ok(&repo, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{branch}")]).is_err() {
            git_repo_ok(&repo, &["branch", &branch, &target.commit])?;
        }
        if !worktree.exists() {
            git_repo_ok(&repo, &["worktree", "add", "--force", &worktree.to_string_lossy(), &branch])?;
        }
        roots.push(SessionRoot {
            root_path: entry.root_path.clone(),
            repo_dir: entry.repo_dir.clone(),
            branch,
            worktree_path: worktree.to_string_lossy().into_owned(),
            base_commit: target.commit.clone(),
            last_merged_commit: None,
        });
    }
    let session = SessionWorkspace {
        session_id: new_session_id.to_string(),
        roots,
        created_at: now_ms(),
        last_synced_commit: None,
    };
    // Fork stays isolated (not promoted). Do not update Shadow Main.
    write_json(&session_file(base, new_session_id), &session)?;
    Ok(session)
}

/// Recover interrupted merge transactions. Idempotently finishes ref updates
/// that were durably journaled before a crash.
pub(crate) fn recover_transactions(base: &Path) -> Result<usize, String> {
    let _guard = V3_API_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let dir = v3_dir(base).join("transactions");
    let Ok(entries) = fs::read_dir(&dir) else { return Ok(0) };
    let mut recovered = 0;
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(value) = read_json::<serde_json::Value>(&path) else { continue };
        let Some(updates) = value.get("updates").and_then(|u| u.as_array()) else { continue };
        let mut complete = true;
        for update in updates {
            let root = update.get("root").and_then(|v| v.as_str()).unwrap_or("");
            let repo = repo_for(base, Path::new(root));
            let main = update.get("main").and_then(|v| v.as_str()).unwrap_or("");
            let commit = update.get("commit").and_then(|v| v.as_str()).unwrap_or("");
            if repo.join("HEAD").is_file() {
                let current = main_commit(&repo).unwrap_or_default();
                if current == main && current != commit {
                    git_repo_ok(&repo, &["update-ref", MAIN_REF, commit, main])?;
                    recovered += 1;
                } else if current != commit {
                    complete = false;
                }
            }
        }
        if complete {
            let _ = fs::remove_file(&path);
        }
    }
    Ok(recovered)
}



#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FinishRunOutcome {
    pub status: String,
    pub merged: bool,
    pub synced: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub conflict_files: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    pub attempts: u8,
}

pub(crate) fn conflict_message(run: &RunState, incoming_main: &str, files: &[String]) -> String {
    let base = run.roots.first().map(|r| r.base_commit.as_str()).unwrap_or("");
    let end = run.roots.first().and_then(|r| r.end_commit.as_deref()).unwrap_or("");
    format!(
        "MERGE_CONFLICT\n\nYour changes conflict with the latest Shadow Main.\n\nRun ID: {}\nBase Commit: {}\nIncoming Main Commit: {}\nRun End Commit: {}\n\nConflicting files:\n{}\n\nResolve the conflicts in your current worktree.\nPreserve the valid changes from both sides.\nRun relevant tests before finishing.\n\nThe runtime will retry the merge automatically.",
        run.run_id,
        base,
        incoming_main,
        end,
        files.iter().map(|f| format!("- {f}")).collect::<Vec<_>>().join("\n")
    )
}

/// Host-owned run completion: merge -> sync; on conflict record attempts and
/// return a structured message for the original session agent to resolve.
pub(crate) fn cancel_run(base: &Path, run_id: &str) -> Result<RunState, String> {
    let _guard = V3_API_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut run = read_json::<RunState>(&run_file(base, run_id)).ok_or_else(|| "run 不存在".to_string())?;
    if matches!(run.status.as_str(), "running" | "conflict" | "merging") {
        run.status = "cancelled".into();
        write_json(&run_file(base, run_id), &run)?;
    }
    Ok(run)
}

pub(crate) fn finish_run(base: &Path, session_id: &str, run_id: &str, max_attempts: u8) -> Result<FinishRunOutcome, String> {
    let merge = merge_run(base, session_id, run_id)?;
    let mut run = read_json::<RunState>(&run_file(base, run_id)).ok_or_else(|| "run 不存在".to_string())?;
    if merge.status == "conflict" {
        run.conflict_attempts = run.conflict_attempts.saturating_add(1);
        if run.conflict_attempts > max_attempts {
            run.status = "merge_failed".into();
            run.error = Some(format!("merge conflict retries exceeded ({max_attempts})"));
            write_json(&run_file(base, run_id), &run)?;
            return Ok(FinishRunOutcome {
                status: "merge_failed".into(),
                merged: false,
                synced: false,
                conflict_files: merge.conflict_files,
                message: None,
                attempts: run.conflict_attempts,
            });
        }
        write_json(&run_file(base, run_id), &run)?;
        let incoming = run.roots.first().and_then(|r| r.merged_main_commit.clone()).unwrap_or_default();
        let message = conflict_message(&run, &incoming, &merge.conflict_files);
        return Ok(FinishRunOutcome {
            status: "conflict".into(),
            merged: false,
            synced: false,
            conflict_files: merge.conflict_files,
            message: Some(message),
            attempts: run.conflict_attempts,
        });
    }
    if !merge.merged {
        return Ok(FinishRunOutcome { status: merge.status, merged: false, synced: false, conflict_files: merge.conflict_files, message: None, attempts: run.conflict_attempts });
    }
    let sync = sync_run(base, session_id, run_id)?;
    let status = if sync.synced { "completed".to_string() } else { "sync_failed".to_string() };
    Ok(FinishRunOutcome {
        status,
        merged: true,
        synced: sync.synced,
        conflict_files: Vec::new(),
        message: None,
        attempts: run.conflict_attempts,
    })
}

#[tauri::command]
pub fn shadow_v3_finish_run(app: tauri::AppHandle, session_id: String, run_id: String, max_attempts: Option<u8>) -> Result<FinishRunOutcome, String> {
    finish_run(&app_base(&app)?, &session_id, &run_id, max_attempts.unwrap_or(3))
}

// ---------------------------------------------------------------------------
// Tauri command surface (UI wiring can follow; backend APIs are ready)
// ---------------------------------------------------------------------------

#[allow(dead_code)]
pub(crate) fn session_for_app(app: &tauri::AppHandle, session_id: &str, roots: &[PathBuf]) -> Result<SessionWorkspace, String> {
    let base = app_base(app)?;
    let session = create_session(&base, session_id, roots)?;
    crate::shadow_v3_environment::prepare(&base, &session)?;
    Ok(session)
}

fn app_base(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    app.path().app_data_dir().map(|dir| dir.join("shadow-git")).map_err(|e| e.to_string())
}

fn string_roots(roots: Vec<String>) -> Vec<PathBuf> {
    roots.into_iter().map(PathBuf::from).collect()
}

#[tauri::command]
pub fn shadow_v3_ensure_project(app: tauri::AppHandle, root: String) -> Result<String, String> {
    ensure_project(&app_base(&app)?, Path::new(&root))
}

#[tauri::command]
pub fn shadow_v3_create_session(app: tauri::AppHandle, session_id: String, roots: Vec<String>) -> Result<SessionWorkspace, String> {
    create_session(&app_base(&app)?, &session_id, &string_roots(roots))
}

#[tauri::command]
pub fn shadow_v3_get_session(app: tauri::AppHandle, session_id: String) -> Option<SessionWorkspace> {
    app_base(&app).ok().and_then(|base| get_session(&base, &session_id))
}

#[tauri::command]
pub fn shadow_v3_restore_session(app: tauri::AppHandle, session_id: String) -> Result<Option<SessionWorkspace>, String> {
    restore_session_by_id(&app_base(&app)?, &session_id)
}

#[tauri::command]
pub fn shadow_v3_remove_session(app: tauri::AppHandle, session_id: String, force: bool) -> Result<RemoveOutcome, String> {
    remove_session(&app_base(&app)?, &session_id, force)
}

#[tauri::command]
pub fn shadow_v3_begin_run(app: tauri::AppHandle, session_id: String, run_id: String) -> Result<RunState, String> {
    begin_run(&app_base(&app)?, &session_id, &run_id)
}

#[tauri::command]
pub fn shadow_v3_checkpoint_iteration(app: tauri::AppHandle, session_id: String, run_id: String, iteration_id: String, message_id: Option<String>) -> Result<LogicalCheckpoint, String> {
    checkpoint_iteration(&app_base(&app)?, &session_id, &run_id, &iteration_id, message_id.as_deref())
}

#[tauri::command]
pub fn shadow_v3_list_checkpoints(app: tauri::AppHandle, session_id: String) -> Result<Vec<LogicalCheckpoint>, String> {
    Ok(list_checkpoints(&app_base(&app)?, &session_id))
}

#[tauri::command]
pub fn shadow_v3_merge_run(app: tauri::AppHandle, session_id: String, run_id: String) -> Result<MergeOutcome, String> {
    merge_run(&app_base(&app)?, &session_id, &run_id)
}

#[tauri::command]
pub fn shadow_v3_sync_run(app: tauri::AppHandle, session_id: String, run_id: String) -> Result<SyncOutcome, String> {
    sync_run(&app_base(&app)?, &session_id, &run_id)
}

#[tauri::command]
pub fn shadow_v3_restore_checkpoint(app: tauri::AppHandle, session_id: String, checkpoint_id: String) -> Result<LogicalCheckpoint, String> {
    restore_checkpoint(&app_base(&app)?, &session_id, &checkpoint_id)
}

#[tauri::command]
pub fn shadow_v3_fork_from_checkpoint(app: tauri::AppHandle, source_session_id: String, checkpoint_id: String, new_session_id: String) -> Result<SessionWorkspace, String> {
    fork_from_checkpoint(&app_base(&app)?, &source_session_id, &checkpoint_id, &new_session_id)
}

#[tauri::command]
pub fn shadow_v3_revert_run(app: tauri::AppHandle, run_id: String) -> Result<MergeOutcome, String> {
    revert_run(&app_base(&app)?, &run_id)
}

#[tauri::command]
pub fn shadow_v3_recover_transactions(app: tauri::AppHandle) -> Result<usize, String> {
    recover_transactions(&app_base(&app)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn workspace(tmp: &Path, name: &str) -> PathBuf {
        let root = tmp.join(name);
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("a.txt"), "one\n").unwrap();
        fs::write(root.join("b.txt"), "two\n").unwrap();
        root
    }

    fn count_commits(repo: &Path, reference: &str) -> usize {
        git_repo_ok(repo, &["rev-list", "--count", reference]).unwrap().trim().parse().unwrap_or(0)
    }

    #[test]
    fn persistent_worktree_and_parallel_sessions_merge_without_polluting_real_git() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("shadow-base");
        let root = workspace(tmp.path(), "project");
        // Real repo should never be touched.
        git_ok(Some(&root), &["init", "-q"]).unwrap();
        git_ok(Some(&root), &["add", "-A"]).unwrap();
        git_ok(Some(&root), &["commit", "-qm", "real base"]).unwrap();
        let real_head_before = git_ok(Some(&root), &["rev-parse", "HEAD"]).unwrap();

        let session_a = create_session(&base, "session-a", std::slice::from_ref(&root)).unwrap();
        let session_b = create_session(&base, "session-b", std::slice::from_ref(&root)).unwrap();
        assert_ne!(session_a.roots[0].worktree_path, session_b.roots[0].worktree_path);
        assert!(Path::new(&session_a.roots[0].worktree_path).join("a.txt").is_file());

        // Persistent resume reuses the same worktree.
        let resumed = create_session(&base, "session-a", std::slice::from_ref(&root)).unwrap();
        assert_eq!(resumed.roots[0].worktree_path, session_a.roots[0].worktree_path);

        // Session A and B edit different files in parallel.
        let wt_a = PathBuf::from(&session_a.roots[0].worktree_path);
        let wt_b = PathBuf::from(&session_b.roots[0].worktree_path);
        fs::write(wt_a.join("a.txt"), "A\n").unwrap();
        fs::write(wt_b.join("b.txt"), "B\n").unwrap();
        begin_run(&base, "session-a", "run-a").unwrap();
        begin_run(&base, "session-b", "run-b").unwrap();
        let cp_a = checkpoint_iteration(&base, "session-a", "run-a", "it-1", Some("msg-a")).unwrap();
        let cp_b = checkpoint_iteration(&base, "session-b", "run-b", "it-1", Some("msg-b")).unwrap();
        assert_eq!(cp_a.roots[0].reused, false);
        assert_eq!(cp_b.roots[0].reused, false);
        let merged_a = merge_run(&base, "session-a", "run-a").unwrap();
        assert!(merged_a.merged);
        let merged_b = merge_run(&base, "session-b", "run-b").unwrap();
        assert!(merged_b.merged);

        let repo = PathBuf::from(&session_a.roots[0].repo_dir);
        let main_tree = git_repo_ok(&repo, &["rev-parse", &format!("{MAIN_REF}^{{tree}}")]).unwrap();
        let a = git_repo_ok(&repo, &["show", &format!("{}:a.txt", main_tree.trim())]).unwrap();
        let b = git_repo_ok(&repo, &["show", &format!("{}:b.txt", main_tree.trim())]).unwrap();
        assert_eq!(a.trim(), "A");
        assert_eq!(b.trim(), "B");
        // Original workspace untouched until sync.
        assert_eq!(fs::read_to_string(root.join("a.txt")).unwrap().trim(), "one");
        let synced = sync_run(&base, "session-a", "run-a").unwrap();
        assert!(synced.synced);
        let synced_b = sync_run(&base, "session-b", "run-b").unwrap();
        assert!(synced_b.synced);
        assert_eq!(fs::read_to_string(root.join("a.txt")).unwrap().trim(), "A");
        assert_eq!(fs::read_to_string(root.join("b.txt")).unwrap().trim(), "B");
        // Real Git refs/index were never touched (synced files appear as normal
        // working-tree edits in the user's repository).
        assert_eq!(git_ok(Some(&root), &["rev-parse", "HEAD"]).unwrap(), real_head_before);
        assert_eq!(git_ok(Some(&root), &["diff", "--cached", "--name-only"]).unwrap_or_default().trim(), "");
    }

    #[test]
    fn conflict_keeps_main_untouched_and_worktrees_alive() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("shadow-base");
        let root = workspace(tmp.path(), "project");
        let session_a = create_session(&base, "session-a", std::slice::from_ref(&root)).unwrap();
        let session_b = create_session(&base, "session-b", std::slice::from_ref(&root)).unwrap();
        let wt_a = PathBuf::from(&session_a.roots[0].worktree_path);
        let wt_b = PathBuf::from(&session_b.roots[0].worktree_path);
        fs::write(wt_a.join("a.txt"), "A\n").unwrap();
        fs::write(wt_b.join("a.txt"), "B\n").unwrap();
        begin_run(&base, "session-a", "run-a").unwrap();
        begin_run(&base, "session-b", "run-b").unwrap();
        checkpoint_iteration(&base, "session-a", "run-a", "it-1", None).unwrap();
        checkpoint_iteration(&base, "session-b", "run-b", "it-1", None).unwrap();
        assert!(merge_run(&base, "session-a", "run-a").unwrap().merged);
        let repo = PathBuf::from(&session_a.roots[0].repo_dir);
        let main_before = main_commit(&repo).unwrap();
        let conflict = merge_run(&base, "session-b", "run-b").unwrap();
        assert!(!conflict.merged);
        assert_eq!(conflict.status, "conflict");
        assert!(conflict.conflict_files.iter().any(|file| file.ends_with("a.txt")));
        assert_eq!(main_commit(&repo).unwrap(), main_before);
        assert!(wt_a.exists() && wt_b.exists());
        let run = read_json::<RunState>(&run_file(&base, "run-b")).unwrap();
        assert_eq!(run.status, "conflict");
    }

    #[test]
    fn external_modification_blocks_sync_and_retry_does_not_duplicate_merge() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("shadow-base");
        let root = workspace(tmp.path(), "project");
        let session = create_session(&base, "session-a", std::slice::from_ref(&root)).unwrap();
        let wt = PathBuf::from(&session.roots[0].worktree_path);
        fs::write(wt.join("a.txt"), "changed\n").unwrap();
        begin_run(&base, "session-a", "run-a").unwrap();
        checkpoint_iteration(&base, "session-a", "run-a", "it-1", None).unwrap();
        assert!(merge_run(&base, "session-a", "run-a").unwrap().merged);
        let repo = PathBuf::from(&session.roots[0].repo_dir);
        let main_after_merge = main_commit(&repo).unwrap();
        let commits_before = count_commits(&repo, MAIN_REF);

        // User edits the original workspace externally.
        fs::write(root.join("b.txt"), "external\n").unwrap();
        let blocked = sync_run(&base, "session-a", "run-a").unwrap();
        assert!(!blocked.synced);
        assert_eq!(blocked.status, "sync_failed");
        assert!(blocked.external_files.iter().any(|file| file.ends_with("b.txt")));
        assert_eq!(fs::read_to_string(root.join("a.txt")).unwrap().trim(), "one");
        // Retrying merge is idempotent and adds no new Main commit.
        assert!(merge_run(&base, "session-a", "run-a").unwrap().merged);
        assert_eq!(count_commits(&repo, MAIN_REF), commits_before);

        // User reverts external edit -> retry sync succeeds without another merge.
        fs::write(root.join("b.txt"), "two\n").unwrap();
        let synced = sync_run(&base, "session-a", "run-a").unwrap();
        assert!(synced.synced);
        assert_eq!(fs::read_to_string(root.join("a.txt")).unwrap().trim(), "changed");
        assert_eq!(main_commit(&repo).unwrap(), main_after_merge);
        assert_eq!(count_commits(&repo, MAIN_REF), commits_before);
    }

    #[test]
    fn consecutive_runs_squash_only_their_own_delta_and_unchanged_checkpoint_reuses_commit() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("shadow-base");
        let root = workspace(tmp.path(), "project");
        let session = create_session(&base, "session-a", std::slice::from_ref(&root)).unwrap();
        let wt = PathBuf::from(&session.roots[0].worktree_path);
        let repo = PathBuf::from(&session.roots[0].repo_dir);

        fs::write(wt.join("a.txt"), "one-run1\n").unwrap();
        begin_run(&base, "session-a", "run-1").unwrap();
        checkpoint_iteration(&base, "session-a", "run-1", "it-1", None).unwrap();
        // Unchanged iteration reuses the branch commit.
        let reused = checkpoint_iteration(&base, "session-a", "run-1", "it-2", None).unwrap();
        assert!(reused.roots[0].reused);
        assert_eq!(reused.roots[0].commit, list_checkpoints(&base, "session-a")[0].roots[0].commit);
        let commits_branch_before = count_commits(&repo, &format!("refs/heads/{}", session.roots[0].branch));
        assert!(merge_run(&base, "session-a", "run-1").unwrap().merged);
        sync_run(&base, "session-a", "run-1").unwrap();

        fs::write(wt.join("a.txt"), "one-run2\n").unwrap();
        fs::write(wt.join("b.txt"), "two-run2\n").unwrap();
        begin_run(&base, "session-a", "run-2").unwrap();
        checkpoint_iteration(&base, "session-a", "run-2", "it-1", None).unwrap();
        assert!(merge_run(&base, "session-a", "run-2").unwrap().merged);
        sync_run(&base, "session-a", "run-2").unwrap();
        let main_tree = git_repo_ok(&repo, &["rev-parse", &format!("{MAIN_REF}^{{tree}}")]).unwrap();
        assert_eq!(git_repo_ok(&repo, &["show", &format!("{}:b.txt", main_tree.trim())]).unwrap().trim(), "two-run2");
        // Branch gained one checkpoint commit for run 2.
        let commits_branch_after = count_commits(&repo, &format!("refs/heads/{}", session.roots[0].branch));
        assert_eq!(commits_branch_after, commits_branch_before + 1);
    }

    #[test]
    fn session_removal_requires_force_when_unmerged_and_cleans_worktree_branch() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("shadow-base");
        let root = workspace(tmp.path(), "project");
        let session = create_session(&base, "session-a", std::slice::from_ref(&root)).unwrap();
        let wt = PathBuf::from(&session.roots[0].worktree_path);
        fs::write(wt.join("a.txt"), "unmerged\n").unwrap();
        begin_run(&base, "session-a", "run-a").unwrap();
        checkpoint_iteration(&base, "session-a", "run-a", "it-1", None).unwrap();
        let blocked = remove_session(&base, "session-a", false).unwrap();
        assert!(!blocked.removed);
        assert_eq!(blocked.unmerged.len(), 1);
        assert!(wt.exists());
        let removed = remove_session(&base, "session-a", true).unwrap();
        assert!(removed.removed);
        assert!(!wt.exists());
        assert!(get_session(&base, "session-a").is_none());
        let repo = PathBuf::from(&session.roots[0].repo_dir);
        assert!(git_repo_ok(&repo, &["rev-parse", "--verify", &format!("refs/heads/{}", session.roots[0].branch)]).is_err());
    }

    #[test]
    fn restore_and_fork_from_checkpoint_and_revert_run() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("shadow-base");
        let root = workspace(tmp.path(), "project");
        let session = create_session(&base, "session-a", std::slice::from_ref(&root)).unwrap();
        let wt = PathBuf::from(&session.roots[0].worktree_path);
        let repo = PathBuf::from(&session.roots[0].repo_dir);

        fs::write(wt.join("a.txt"), "run-one\n").unwrap();
        begin_run(&base, "session-a", "run-1").unwrap();
        let cp1 = checkpoint_iteration(&base, "session-a", "run-1", "it-1", None).unwrap();
        assert!(merge_run(&base, "session-a", "run-1").unwrap().merged);
        sync_run(&base, "session-a", "run-1").unwrap();

        fs::write(wt.join("a.txt"), "run-two\n").unwrap();
        begin_run(&base, "session-a", "run-2").unwrap();
        let cp2 = checkpoint_iteration(&base, "session-a", "run-2", "it-1", None).unwrap();
        assert!(merge_run(&base, "session-a", "run-2").unwrap().merged);
        sync_run(&base, "session-a", "run-2").unwrap();

        // Fork from cp1: new branch/worktree has old file state, Main untouched.
        let main_before = main_commit(&repo).unwrap();
        let fork = fork_from_checkpoint(&base, "session-a", &cp1.checkpoint_id, "session-fork").unwrap();
        assert!(PathBuf::from(&fork.roots[0].worktree_path).join("a.txt").is_file());
        assert_eq!(fs::read_to_string(PathBuf::from(&fork.roots[0].worktree_path).join("a.txt")).unwrap().trim(), "run-one");
        assert_eq!(main_commit(&repo).unwrap(), main_before);

        // Restore checkpoint cp1 inside session-a (preserves safety checkpoint + new commit).
        let restored = restore_checkpoint(&base, "session-a", &cp1.checkpoint_id).unwrap();
        assert_eq!(restored.roots[0].tree, cp1.roots[0].tree);
        assert_eq!(fs::read_to_string(wt.join("a.txt")).unwrap().trim(), "run-one");
        assert!(list_checkpoints(&base, "session-a").iter().any(|cp| cp.iteration_id == "pre-restore"));

        // Revert run-2 on Main; later changes preserved.
        let revert = revert_run(&base, "run-2").unwrap();
        assert!(revert.merged);
        let main_tree = git_repo_ok(&repo, &["rev-parse", &format!("{MAIN_REF}^{{tree}}")]).unwrap();
        assert_eq!(git_repo_ok(&repo, &["show", &format!("{}:a.txt", main_tree.trim())]).unwrap().trim(), "run-one");
        let main_after_revert = main_commit(&repo).unwrap();
        assert_eq!(revert_run(&base, "run-2").unwrap().status, "reverted");
        assert_eq!(main_commit(&repo).unwrap(), main_after_revert);
        let _ = cp2;
    }
}
