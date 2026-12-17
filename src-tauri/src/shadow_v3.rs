#![allow(dead_code)]
//! Orbit V3 Shadow Git runtime (Phase 1 foundation).
//!
//! One shadow repository per root (so a single-root project is 1 repo / 1
//! branch / 1 persistent worktree; multi-root sessions group one worktree per
//! root). Session branches and worktrees live inside the external shadow repos
//! and never touch the project's real `.git`.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Output;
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
    /// Historical forks may checkpoint locally but cannot update Main until promoted.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub isolated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunRoot {
    pub root_path: String,
    pub repo_dir: String,
    pub base_commit: String,
    #[serde(default)]
    pub initial_commit: Option<String>,
    #[serde(default)]
    pub end_commit: Option<String>,
    #[serde(default)]
    pub merged_main_commit: Option<String>,
    #[serde(default)]
    pub repair_tree: Option<String>,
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

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct SyncState {
    #[serde(default)]
    roots: HashMap<String, String>,
    /// Last synced / reconciled Shadow Main commit for each root. The tree
    /// map is kept for backwards compatibility with existing V3 metadata.
    #[serde(default)]
    commits: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExternalRefUpdate {
    root: String,
    repo_dir: String,
    old_main: String,
    new_main: String,
    base_tree: String,
    original_tree: String,
    target_tree: String,
}

fn external_transaction_kind() -> String {
    "external".into()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExternalMergeTransaction {
    #[serde(default = "external_transaction_kind")]
    kind: String,
    transaction_id: String,
    updates: Vec<ExternalRefUpdate>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExternalConflictRecord {
    root: String,
    base_tree: String,
    main_tree: String,
    original_tree: String,
    files: Vec<String>,
    created_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReconcileRootOutcome {
    pub root: String,
    pub status: String,
    pub generation: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tree: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub conflict_files: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReconcileOutcome {
    pub status: String,
    pub roots: Vec<ReconcileRootOutcome>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub conflict_files: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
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

fn transaction_file(base: &Path, run_id: &str) -> PathBuf {
    v3_dir(base).join("transactions").join(format!("{}.json", safe_session_id(run_id)))
}

fn external_transactions_dir(base: &Path) -> PathBuf {
    v3_dir(base).join("transactions").join("external")
}

fn external_transaction_file(base: &Path, transaction_id: &str) -> PathBuf {
    external_transactions_dir(base).join(format!("{}.json", safe_session_id(transaction_id)))
}

fn external_transactions(base: &Path) -> Result<Vec<ExternalMergeTransaction>, String> {
    let dir = external_transactions_dir(base);
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.to_string()),
    };
    let mut pending = Vec::new();
    for entry in entries {
        let path = entry.map_err(|e| e.to_string())?.path();
        if path.extension().is_some_and(|ext| ext == "json") {
            pending.push(read_json(&path).ok_or_else(|| format!("损坏的 V3 外部事务：{}", path.display()))?);
        }
    }
    Ok(pending)
}

fn conflict_file(base: &Path, root: &Path) -> PathBuf {
    let key = format!("{:016x}", fnv1a64(root.to_string_lossy().replace('\\', "/").to_lowercase().as_bytes()));
    v3_dir(base).join("conflicts").join(format!("{key}.json"))
}

pub(crate) fn external_conflicts(base: &Path) -> Vec<ExternalConflictRecord> {
    let dir = v3_dir(base).join("conflicts");
    let Ok(entries) = fs::read_dir(dir) else { return Vec::new() };
    entries
        .flatten()
        .filter_map(|entry| read_json::<ExternalConflictRecord>(&entry.path()))
        .collect()
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RefUpdate {
    root: String,
    main: String,
    commit: String,
    #[serde(default)]
    end: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MergeTransaction {
    run_id: String,
    session_id: String,
    updates: Vec<RefUpdate>,
}

fn transactions(base: &Path) -> Result<Vec<MergeTransaction>, String> {
    let dir = v3_dir(base).join("transactions");
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.to_string()),
    };
    let mut pending = Vec::new();
    for entry in entries {
        let path = entry.map_err(|e| e.to_string())?.path();
        if path.extension().is_some_and(|ext| ext == "json") {
            pending.push(read_json(&path).ok_or_else(|| format!("损坏的 V3 事务：{}", path.display()))?);
        }
    }
    Ok(pending)
}

fn paths_overlap(left: &Path, right: &Path) -> bool {
    left.starts_with(right) || right.starts_with(left)
}

fn check_pending_paths(base: &Path, roots: &[PathBuf], allowed_run: &str, allowed_external: &str) -> Result<(), String> {
    for transaction in transactions(base)? {
        if transaction.run_id != allowed_run
            && transaction.updates.iter().any(|update| {
                let right = Path::new(&update.root);
                roots.iter().any(|root| paths_overlap(root, right))
            })
        {
            return Err(format!("V3 事务 {} 尚未同步；请先恢复该事务", transaction.run_id));
        }
    }
    for transaction in external_transactions(base)? {
        if transaction.transaction_id != allowed_external
            && transaction.updates.iter().any(|update| {
                let right = Path::new(&update.root);
                roots.iter().any(|root| paths_overlap(root, right))
            })
        {
            return Err(format!("V3 外部事务 {} 尚未完成；请先恢复该事务", transaction.transaction_id));
        }
    }
    Ok(())
}

fn check_pending(base: &Path, roots: &[SessionRoot], allowed_run: &str) -> Result<(), String> {
    let paths: Vec<PathBuf> = roots.iter().map(|root| PathBuf::from(&root.root_path)).collect();
    check_pending_paths(base, &paths, allowed_run, "")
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
    let parent = path.parent().ok_or("V3 metadata path has no parent")?;
    let mut tmp = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    serde_json::to_writer(&mut tmp, value).map_err(|e| e.to_string())?;
    tmp.as_file().sync_all().map_err(|e| e.to_string())?;
    tmp.persist(path).map_err(|e| e.error.to_string())?;
    #[cfg(unix)]
    fs::File::open(parent).and_then(|file| file.sync_all()).map_err(|e| e.to_string())?;
    Ok(())
}

fn git_command(current_dir: Option<&Path>, args: &[&str], envs: &[(&str, String)]) -> Result<Output, String> {
    let mut command = crate::git::git_cmd();
    for key in ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS"] {
        command.env_remove(key);
    }
    command.env("GIT_OPTIONAL_LOCKS", "0").env("GIT_TERMINAL_PROMPT", "0").env("LC_ALL", "C");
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

/// What the merge call sites read off a `merge-tree` run, so the git version
/// behind it stays their business.
struct MergeOutput {
    code: i32,
    success: bool,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
}

/// `git merge-tree --write-tree [--name-only -z] --merge-base <base> <ours> <theirs>`.
///
/// Git before 2.40 — Apple's Command Line Tools ship 2.39 — has no
/// `--merge-base`, and on such a machine every merge here failed as a usage
/// error. On that error the classic three-way `read-tree -m` into a scratch
/// index stands in: `write-tree` for a clean result; for a conflict, each
/// unmerged path is rewritten with conflict markers the way the merge engine
/// does (`merge-file` over its three stages), the tree is written, and the
/// unmerged paths follow it in `merge-tree`'s layout with exit 1.
fn merge_tree(repo: &Path, base: &str, ours: &str, theirs: &str, name_only_z: bool) -> Result<MergeOutput, String> {
    let mut args: Vec<&str> = vec!["merge-tree", "--write-tree"];
    if name_only_z {
        args.extend(["--name-only", "-z"]);
    }
    args.extend(["--merge-base", base, ours, theirs]);
    let output = git_repo(repo, &args)?;
    let stderr = String::from_utf8_lossy(&output.stderr);
    let usage_error = output.status.code() == Some(129) || stderr.contains("unknown option") || stderr.contains("usage: git merge-tree");
    if !usage_error {
        return Ok(MergeOutput { code: output.status.code().unwrap_or(-1), success: output.status.success(), stdout: output.stdout, stderr: output.stderr });
    }
    merge_tree_classic(repo, base, ours, theirs, name_only_z)
}

fn merge_tree_classic(repo: &Path, base: &str, ours: &str, theirs: &str, name_only_z: bool) -> Result<MergeOutput, String> {
    let scratch = tempfile::tempdir().map_err(|e| format!("无法创建临时目录：{e}"))?;
    let index = scratch.path().join("index").to_string_lossy().into_owned();
    let repo_str = repo.to_string_lossy().into_owned();
    let envs = [("GIT_INDEX_FILE", index.clone())];
    let git = |args: &[&str]| -> Result<Output, String> {
        let mut full: Vec<&str> = vec!["--git-dir", &repo_str];
        full.extend_from_slice(args);
        git_command(None, &full, &envs)
    };
    let read = git(&["read-tree", "-m", base, ours, theirs])?;
    if !read.status.success() {
        return Err(format!("git read-tree 失败：{}", String::from_utf8_lossy(&read.stderr).trim()));
    }
    let write = git(&["write-tree"])?;
    if write.status.success() {
        let tree = String::from_utf8_lossy(&write.stdout).trim().to_string();
        return Ok(MergeOutput { code: 0, success: true, stdout: format!("{tree}{}", if name_only_z { '\0' } else { '\n' }).into_bytes(), stderr: Vec::new() });
    }
    // Conflicts: one record per unmerged stage, `mode SP oid SP stage TAB path NUL`.
    let unmerged = git(&["ls-files", "-u", "-z"])?;
    let text = String::from_utf8_lossy(&unmerged.stdout).into_owned();
    let mut stages: std::collections::BTreeMap<String, [Option<(String, String)>; 4]> = std::collections::BTreeMap::new();
    for record in text.split('\0').filter(|record| !record.is_empty()) {
        let Some((meta, path)) = record.split_once('\t') else { continue };
        let fields: Vec<&str> = meta.split(' ').collect();
        if fields.len() != 3 {
            continue;
        }
        let stage: usize = fields[2].parse().unwrap_or(0);
        if (1..=3).contains(&stage) {
            stages.entry(path.to_string()).or_insert([None, None, None, None])[stage] = Some((fields[0].to_string(), fields[1].to_string()));
        }
    }
    let mut paths: Vec<String> = Vec::new();
    for (path, stage) in &stages {
        paths.push(path.clone());
        let ours_stage = stage[2].as_ref();
        let theirs_stage = stage[3].as_ref();
        let base_blob = stage[1].as_ref().map(|(_, oid)| oid.clone()).unwrap_or_default();
        let ours_blob = ours_stage.map(|(_, oid)| oid.clone()).unwrap_or_default();
        let theirs_blob = theirs_stage.map(|(_, oid)| oid.clone()).unwrap_or_default();
        let mode = ours_stage.or(theirs_stage).map(|(mode, _)| mode.clone()).unwrap_or_else(|| "100644".to_string());
        let blob = if mode == "120000" { ours_blob.clone() } else { merge_blobs_with_markers(repo, scratch.path(), &base_blob, &ours_blob, &theirs_blob)? };
        let updated = git(&["update-index", "--add", "--cacheinfo", &format!("{mode},{blob},{path}")])?;
        if !updated.status.success() {
            return Err(format!("git update-index 失败：{}", String::from_utf8_lossy(&updated.stderr).trim()));
        }
    }
    let write = git(&["write-tree"])?;
    if !write.status.success() {
        return Err(format!("git write-tree 失败：{}", String::from_utf8_lossy(&write.stderr).trim()));
    }
    let tree = String::from_utf8_lossy(&write.stdout).trim().to_string();
    let mut stdout = tree;
    if name_only_z {
        for path in &paths {
            stdout.push('\0');
            stdout.push_str(path);
        }
        stdout.push('\0');
    } else {
        stdout.push('\n');
        for path in &paths {
            stdout.push_str(&format!("CONFLICT (content): Merge conflict in {path}\n"));
        }
    }
    Ok(MergeOutput { code: 1, success: false, stdout: stdout.into_bytes(), stderr: Vec::new() })
}

/// `git merge-file` over the three blobs, as text with conflict markers. A
/// missing side reads as an empty file, which is what `merge-tree` assumes too.
fn merge_blobs_with_markers(repo: &Path, dir: &Path, base: &str, ours: &str, theirs: &str) -> Result<String, String> {
    let write_side = |name: &str, oid: &str| -> Result<PathBuf, String> {
        let path = dir.join(name);
        if oid.is_empty() {
            fs::write(&path, b"").map_err(|e| format!("无法写入临时文件：{e}"))?;
            return Ok(path);
        }
        let blob = git_repo(repo, &["cat-file", "blob", oid])?;
        if !blob.status.success() {
            return Err(format!("git cat-file 失败：{}", String::from_utf8_lossy(&blob.stderr).trim()));
        }
        fs::write(&path, &blob.stdout).map_err(|e| format!("无法写入临时文件：{e}"))?;
        Ok(path)
    };
    let base_path = write_side("base", base)?;
    let ours_path = write_side("ours", ours)?;
    let theirs_path = write_side("theirs", theirs)?;
    let merged = std::process::Command::new("git")
        .arg("merge-file")
        .arg("-p")
        .arg("-L")
        .arg("ours")
        .arg("-L")
        .arg("base")
        .arg("-L")
        .arg("theirs")
        .arg(&ours_path)
        .arg(&base_path)
        .arg(&theirs_path)
        .output()
        .map_err(|e| format!("无法运行 git：{e}"))?;
    // merge-file exits with the number of conflicts (negative on error); only
    // a negative code is an error, and then there is no content to keep.
    if merged.status.code().unwrap_or(0) < 0 {
        return Err(format!("git merge-file 失败：{}", String::from_utf8_lossy(&merged.stderr).trim()));
    }
    let merged_path = dir.join(format!("merged-{}", std::process::id()));
    fs::write(&merged_path, &merged.stdout).map_err(|e| format!("无法写入临时文件：{e}"))?;
    // Written into the merge's own repository, not whatever cwd resolves to.
    let hashed = git_repo(repo, &["hash-object", "-w", &merged_path.to_string_lossy()])?;
    fs::remove_file(&merged_path).ok();
    if !hashed.status.success() {
        return Err(format!("git hash-object 失败：{}", String::from_utf8_lossy(&hashed.stderr).trim()));
    }
    Ok(String::from_utf8_lossy(&hashed.stdout).trim().to_string())
}

fn ensure_repo(base: &Path, root: &Path) -> Result<PathBuf, String> {
    let repo = repo_for(base, root);
    if repo.join("HEAD").is_file() {
        if !repo.join("refs").join("heads").join("main").is_file()
            && git_repo_ok(&repo, &["rev-parse", "--verify", "--quiet", MAIN_REF]).is_err()
        {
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
    let mutex = crate::shadow_git::repo_mutex(repo);
    let _guard = mutex.lock().unwrap_or_else(|e| e.into_inner());
    let repo_str = repo.to_string_lossy().into_owned();
    let wt_str = work_tree.to_string_lossy().into_owned();
    let scratch = tempfile::tempdir().map_err(|e| e.to_string())?;
    let env = [("GIT_INDEX_FILE", scratch.path().join("index").to_string_lossy().into_owned())];
    // Seed tracked files without using the shared index (also used by legacy V2).
    if let Ok(main) = main_commit(repo) {
        git_checked_output(git_command(None, &["--git-dir", &repo_str, "read-tree", &main], &env)?, "read-tree")?;
    }
    let add = git_command(
        None,
        &["--git-dir", &repo_str, "--work-tree", &wt_str, "add", "-A"],
        &env,
    )?;
    if !add.status.success() {
        return Err(format!("git add 失败：{}", String::from_utf8_lossy(&add.stderr).trim()));
    }
    git_checked_output(git_command(None, &["--git-dir", &repo_str, "write-tree"], &env)?, "write-tree")
}

fn git_checked_output(output: Output, action: &str) -> Result<String, String> {
    if !output.status.success() {
        return Err(format!("git {action} 失败：{}", String::from_utf8_lossy(&output.stderr).trim()));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

fn tracked_ignored_paths(repo: &Path) -> Result<Vec<String>, String> {
    let output = git_repo(repo, &["ls-tree", "-r", "--name-only", "-z", MAIN_REF])?;
    if !output.status.success() {
        return Err(format!("git ls-tree 失败：{}", String::from_utf8_lossy(&output.stderr).trim()));
    }
    Ok(String::from_utf8_lossy(&output.stdout)
        .split('\0')
        .filter(|path| !path.is_empty())
        .map(str::to_owned)
        .collect())
}

fn ensure_workspace_watcher(root: &Path, repo: &Path) {
    if let Err(error) = crate::shadow_v3_watcher::ensure_watcher(root) {
        log::warn!("[shadow-v3] 文件监听不可用（{}）：{error}", root.display());
    }
    if let Ok(paths) = tracked_ignored_paths(repo) {
        crate::shadow_v3_watcher::set_tracked_ignored(root, paths);
    }
}

fn external_commit_message(transaction_id: &str, root: &str, base: &str) -> String {
    format!(
        "external workspace sync {transaction_id}\n\nOrigin: external\nRoot: {root}\nBase: {base}\nTransaction: {transaction_id}"
    )
}

fn remove_conflict_record(base: &Path, root: &Path) {
    let _ = fs::remove_file(conflict_file(base, root));
}

struct ReconcilePlan {
    root: PathBuf,
    repo: PathBuf,
    root_key: String,
    generation: u64,
    main: String,
    main_tree: String,
    base_tree: String,
    original_tree: String,
    target_tree: String,
    status: &'static str,
    conflict_files: Vec<String>,
}

/// Lazy Original Workspace reconciliation. Called at safe lifecycle boundaries
/// (session open / run start / merge / sync / startup). The watcher fast path
/// skips all Git captures when no relevant event occurred; merge/sync still
/// performs its own reliable state check separately.
pub(crate) fn reconcile_workspace(base: &Path, roots: &[PathBuf]) -> Result<ReconcileOutcome, String> {
    let _guard = V3_API_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    reconcile_roots_locked(base, roots)
}

pub(crate) fn reconcile_session(base: &Path, session_id: &str) -> Result<ReconcileOutcome, String> {
    let _guard = V3_API_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let session = get_session(base, session_id).ok_or("session 不存在")?;
    let roots: Vec<PathBuf> = session.roots.iter().map(|root| PathBuf::from(&root.root_path)).collect();
    reconcile_roots_locked(base, &roots)
}

fn reconcile_roots_locked(base: &Path, roots: &[PathBuf]) -> Result<ReconcileOutcome, String> {
    reconcile_roots_locked_with(base, roots, true)
}

fn reconcile_roots_locked_with(base: &Path, roots: &[PathBuf], recover_pending: bool) -> Result<ReconcileOutcome, String> {
    if roots.is_empty() {
        return Ok(ReconcileOutcome { status: "clean".into(), roots: Vec::new(), conflict_files: Vec::new(), message: None });
    }
    let mut canonical_roots = Vec::new();
    for raw in roots {
        let root = canonical_root(raw)?;
        if root.is_dir() && !crate::shadow_git::is_unsafe_shadow_root(base, &root) && !canonical_roots.contains(&root) {
            canonical_roots.push(root);
        }
    }
    if canonical_roots.is_empty() {
        return Ok(ReconcileOutcome { status: "clean".into(), roots: Vec::new(), conflict_files: Vec::new(), message: None });
    }
    if recover_pending && (!transactions(base)?.is_empty() || !external_transactions(base)?.is_empty()) {
        recover_transactions_locked(base)?;
    }
    let sync_state = read_json::<SyncState>(&sync_file(base)).unwrap_or_default();
    let mut outcomes = Vec::new();
    let mut plans = Vec::new();
    for root in canonical_roots {
        let (repo, _) = ensure_project_locked(base, &root)?;
        ensure_workspace_watcher(&root, &repo);
        let root_key = root.to_string_lossy().into_owned();
        let captured = crate::shadow_v3_watcher::snapshot(&root).unwrap_or(crate::shadow_v3_watcher::WorkspaceSnapshot {
            root_id: root_key.clone(),
            change_generation: 1,
            reconciled_generation: 0,
            watcher_healthy: false,
            requires_full_scan: true,
            pending_paths: Vec::new(),
        });
        if crate::shadow_v3_watcher::is_fresh(&root) && sync_state.roots.contains_key(&root_key) {
            outcomes.push(ReconcileRootOutcome {
                root: root_key,
                status: "skipped".into(),
                generation: captured.reconciled_generation,
                tree: sync_state.roots.get(&root.to_string_lossy().into_owned()).cloned(),
                commit: sync_state.commits.get(&root.to_string_lossy().into_owned()).cloned(),
                conflict_files: Vec::new(),
            });
            continue;
        }
        let generation = captured.change_generation;
        let main = main_commit(&repo)?;
        let main_tree = git_repo_ok(&repo, &["rev-parse", &format!("{main}^{{tree}}")])?.trim().to_string();
        let original_tree = capture_tree_for_workspace(&repo, &root)?;
        let base_tree = sync_state.roots.get(&root_key).cloned().unwrap_or_else(|| {
            git_repo_ok(&repo, &["rev-parse", &format!("{main}~1^{{tree}}")]).unwrap_or_else(|_| main_tree.clone()).trim().to_string()
        });
        if original_tree == base_tree {
            plans.push(ReconcilePlan {
                root, repo, root_key, generation, main, main_tree, base_tree, original_tree: original_tree.clone(),
                target_tree: original_tree, status: "no_change", conflict_files: Vec::new(),
            });
            continue;
        }
        if original_tree == main_tree {
            plans.push(ReconcilePlan {
                root, repo, root_key, generation, main, main_tree, base_tree, original_tree: original_tree.clone(),
                target_tree: original_tree, status: "already_main", conflict_files: Vec::new(),
            });
            continue;
        }
        let output = merge_tree(&repo, &base_tree, &main_tree, &original_tree, true)?;
        if !matches!(output.code, 0 | 1) {
            return Err(format!("Shadow Git external merge-tree failed: {}", String::from_utf8_lossy(&output.stderr).trim()));
        }
        let stdout = std::str::from_utf8(&output.stdout).map_err(|_| "Shadow Git external merge output is not UTF-8")?;
        let mut fields = stdout.split('\0');
        let merged_tree = fields.next().filter(|field| !field.is_empty()).ok_or("external merge-tree did not return a tree")?.to_owned();
        let conflicted = !output.success;
        let conflict_files: Vec<String> = if conflicted {
            fields.take_while(|field| !field.is_empty()).map(|file| root.join(file).to_string_lossy().into_owned()).collect()
        } else {
            Vec::new()
        };
        plans.push(ReconcilePlan {
            root, repo, root_key, generation, main, main_tree, base_tree, original_tree, target_tree: merged_tree,
            status: if conflicted { "conflict" } else { "external" }, conflict_files,
        });
    }
    let mut all_conflicts: Vec<String> = plans.iter().flat_map(|plan| plan.conflict_files.clone()).collect();
    all_conflicts.sort();
    all_conflicts.dedup();
    if !all_conflicts.is_empty() {
        for plan in &plans {
            if plan.status == "conflict" {
                let record = ExternalConflictRecord {
                    root: plan.root_key.clone(),
                    base_tree: plan.base_tree.clone(),
                    main_tree: plan.main_tree.clone(),
                    original_tree: plan.original_tree.clone(),
                    files: plan.conflict_files.clone(),
                    created_at: now_ms(),
                };
                let _ = write_json(&conflict_file(base, &plan.root), &record);
            } else {
                remove_conflict_record(base, &plan.root);
            }
        }
        for plan in &plans {
            outcomes.push(ReconcileRootOutcome {
                root: plan.root_key.clone(),
                status: plan.status.into(),
                generation: plan.generation,
                tree: Some(plan.original_tree.clone()),
                commit: Some(plan.main.clone()),
                conflict_files: plan.conflict_files.clone(),
            });
        }
        return Ok(ReconcileOutcome {
            status: "conflict".into(),
            roots: outcomes,
            conflict_files: all_conflicts.clone(),
            message: Some(format!("External changes conflict with Shadow Main; original workspace and Shadow Main were left unchanged. Resolve these files manually:\n{}", all_conflicts.iter().map(|file| format!("- {file}")).collect::<Vec<_>>().join("\n"))),
        });
    }
    let transaction_id = format!("external-{}", uuid::Uuid::new_v4());
    let mut updates = Vec::new();
    let mut planned_commits = HashMap::new();
    for plan in &plans {
        if plan.status == "no_change" {
            continue;
        }
        let new_main = if plan.status == "external" {
            let base_ref = sync_state.commits.get(&plan.root_key).cloned().unwrap_or_else(|| plan.base_tree.clone());
            let message = external_commit_message(&transaction_id, &plan.root_key, &base_ref);
            let commit = commit_tree(&plan.repo, &plan.target_tree, Some(&plan.main), &message)?;
            git_repo_ok(&plan.repo, &["update-ref", &transaction_ref(&transaction_id), &commit])?;
            commit
        } else {
            git_repo_ok(&plan.repo, &["update-ref", &transaction_ref(&transaction_id), &plan.main])?;
            plan.main.clone()
        };
        planned_commits.insert(plan.root_key.clone(), new_main.clone());
        updates.push(ExternalRefUpdate {
            root: plan.root_key.clone(),
            repo_dir: plan.repo.to_string_lossy().into_owned(),
            old_main: plan.main.clone(),
            new_main,
            base_tree: plan.base_tree.clone(),
            original_tree: plan.original_tree.clone(),
            target_tree: plan.target_tree.clone(),
        });
    }
    if !updates.is_empty() {
        let transaction = ExternalMergeTransaction { kind: external_transaction_kind(), transaction_id: transaction_id.clone(), updates };
        write_json(&external_transaction_file(base, &transaction_id), &transaction)?;
        recover_external_transaction_locked(base, &transaction_id)?;
    }
    let mut any_updated = false;
    for plan in &plans {
        remove_conflict_record(base, &plan.root);
        crate::shadow_v3_watcher::mark_reconciled(&plan.root, plan.generation);
        if let Ok(paths) = tracked_ignored_paths(&plan.repo) {
            crate::shadow_v3_watcher::set_tracked_ignored(&plan.root, paths);
        }
        let updated = plan.status != "no_change";
        any_updated |= updated;
        outcomes.push(ReconcileRootOutcome {
            root: plan.root_key.clone(),
            status: if updated { "updated".into() } else { "clean".into() },
            generation: plan.generation,
            tree: Some(plan.target_tree.clone()),
            commit: planned_commits.get(&plan.root_key).cloned().or_else(|| Some(plan.main.clone())),
            conflict_files: Vec::new(),
        });
    }
    Ok(ReconcileOutcome {
        status: if any_updated { "updated".into() } else if outcomes.iter().all(|outcome| outcome.status == "skipped") { "skipped".into() } else { "clean".into() },
        roots: outcomes,
        conflict_files: Vec::new(),
        message: None,
    })
}

fn recover_external_transaction_locked(base: &Path, transaction_id: &str) -> Result<(), String> {
    let path = external_transaction_file(base, transaction_id);
    let transaction: ExternalMergeTransaction = read_json(&path).ok_or("损坏的 V3 外部事务")?;
    // Check all roots before touching any Main ref, including crash replay.
    for update in &transaction.updates {
        let repo = Path::new(&update.repo_dir);
        let current = main_commit(repo)?;
        if current != update.old_main && current != update.new_main {
            return Err(format!("外部事务 {} 的 Main 已偏离，拒绝覆盖", transaction.transaction_id));
        }
        git_repo_ok(repo, &["cat-file", "-e", &format!("{}^{{commit}}", update.new_main)])?;
        let root = Path::new(&update.root);
        let current_tree = capture_tree_for_workspace(repo, root)?;
        if current_tree != update.original_tree && current_tree != update.target_tree {
            return Err(format!("外部工作区在协调过程中发生变化：{}", root.display()));
        }
    }
    for update in &transaction.updates {
        let repo = Path::new(&update.repo_dir);
        if main_commit(repo)? != update.new_main {
            git_repo_ok(repo, &["update-ref", MAIN_REF, &update.new_main, &update.old_main])?;
        }
    }
    let mut sync_state = read_json::<SyncState>(&sync_file(base)).unwrap_or_default();
    for update in &transaction.updates {
        let repo = Path::new(&update.repo_dir);
        let root = Path::new(&update.root);
        let current_tree = capture_tree_for_workspace(repo, root)?;
        if current_tree != update.target_tree {
            if current_tree != update.original_tree {
                return Err(format!("外部工作区在同步前发生变化：{}", root.display()));
            }
            sync_workspace_tree(repo, root, &update.original_tree, &update.target_tree, false)?;
            if capture_tree_for_workspace(repo, root)? != update.target_tree {
                return Err(format!("外部同步后目录验证失败：{}", root.display()));
            }
        }
        sync_state.roots.insert(update.root.clone(), update.target_tree.clone());
        sync_state.commits.insert(update.root.clone(), update.new_main.clone());
    }
    write_json(&sync_file(base), &sync_state)?;
    for update in &transaction.updates {
        git_repo_ok(Path::new(&update.repo_dir), &["update-ref", "-d", &transaction_ref(&transaction.transaction_id)])?;
    }
    fs::remove_file(&path).map_err(|e| e.to_string())?;
    Ok(())
}

#[allow(dead_code)]
pub(crate) fn ensure_project(base: &Path, root: &Path) -> Result<String, String> {
    let _guard = V3_API_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let root = canonical_root(root)?;
    let (repo, _) = ensure_project_locked(base, &root)?;
    ensure_workspace_watcher(&root, &repo);
    let reconciled = reconcile_roots_locked(base, std::slice::from_ref(&root))?;
    if reconciled.status == "conflict" {
        return Err(reconciled.message.unwrap_or_else(|| "外部修改与 Shadow Main 冲突".into()));
    }
    main_commit(&repo)
}

fn ensure_project_locked(base: &Path, root: &Path) -> Result<(PathBuf, String), String> {
    if crate::shadow_git::is_unsafe_shadow_root(base, root) {
        return Err(format!("不支持为系统或宽泛目录建立 V3 worktree：{}", root.display()));
    }
    let repo = ensure_repo(base, root)?;
    crate::shadow_v3_environment::configure_excludes(root, &repo)?;
    if let Ok(existing) = git_repo_ok(&repo, &["rev-parse", "--verify", "--quiet", MAIN_REF]) {
        let commit = existing.trim().to_string();
        if !commit.is_empty() {
            let root_key = root.to_string_lossy().into_owned();
            let mut sync = read_json::<SyncState>(&sync_file(base)).unwrap_or_default();
            if !sync.roots.contains_key(&root_key) {
                let tree = git_repo_ok(&repo, &["rev-parse", &format!("{commit}^{{tree}}")]).unwrap_or_default().trim().to_string();
                sync.roots.insert(root_key.clone(), tree);
                sync.commits.entry(root_key).or_insert_with(|| commit.clone());
                let _ = write_json(&sync_file(base), &sync);
            }
            return Ok((repo, commit));
        }
    }
    let tree = capture_tree_for_workspace(&repo, root)?;
    let commit = commit_tree(&repo, &tree, None, "orbit main baseline")?;
    git_repo_ok(&repo, &["update-ref", MAIN_REF, &commit])?;
    let mut sync = read_json::<SyncState>(&sync_file(base)).unwrap_or_default();
    let root_key = root.to_string_lossy().into_owned();
    sync.roots.insert(root_key.clone(), tree);
    sync.commits.insert(root_key, commit.clone());
    write_json(&sync_file(base), &sync)?;
    Ok((repo, commit))
}

fn main_commit(repo: &Path) -> Result<String, String> {
    Ok(git_repo_ok(repo, &["rev-parse", "--verify", MAIN_REF])?.trim().to_string())
}

pub(crate) fn create_session(base: &Path, session_id: &str, roots: &[PathBuf]) -> Result<SessionWorkspace, String> {
    let _guard = V3_API_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let path = session_file(base, session_id);
    let mut canonical = Vec::new();
    for raw in roots {
        let root = canonical_root(raw)?;
        if !root.is_dir() || crate::shadow_git::is_unsafe_shadow_root(base, &root) {
            return Err(format!("不支持的 V3 root：{}", root.display()));
        }
        if canonical.contains(&root) { continue; }
        if canonical.iter().any(|other: &PathBuf| root.starts_with(other) || other.starts_with(&root)) {
            return Err("V3 项目根目录不能互相包含".into());
        }
        canonical.push(root);
    }
    if canonical.is_empty() { return Err("V3 会话没有项目根目录".into()); }
    if path.exists() {
        let existing = read_json::<SessionWorkspace>(&path).ok_or("V3 会话记录损坏")?;
        if existing.roots.len() != canonical.len() || existing.roots.iter().any(|root| !canonical.contains(&PathBuf::from(&root.root_path))) {
            return Err("项目根目录与持久会话不匹配；不能重用其他目录的 worktree".into());
        }
        let mut restored = restore_session(base, existing)?;
        if !restored.isolated {
            let roots: Vec<PathBuf> = restored.roots.iter().map(|root| PathBuf::from(&root.root_path)).collect();
            let reconciled = reconcile_roots_locked(base, &roots)?;
            if reconciled.status == "conflict" {
                return Err(reconciled.message.unwrap_or_else(|| "外部修改与 Shadow Main 冲突".into()));
            }
            let mut changed = false;
            for root in &mut restored.roots {
                let (updated, entry_changed) = align_session_root_locked(root)?;
                *root = updated;
                changed |= entry_changed;
            }
            if changed {
                write_json(&path, &restored)?;
            }
        }
        return Ok(restored);
    }
    let reconciled = reconcile_roots_locked(base, &canonical)?;
    if reconciled.status == "conflict" {
        return Err(reconciled.message.unwrap_or_else(|| "外部修改与 Shadow Main 冲突".into()));
    }
    let mut session_roots = Vec::new();
    for root in canonical {
        let (repo, main) = ensure_project_locked(base, &root)?;
        let branch = format!("session/{}", safe_session_id(session_id));
        let worktree = worktree_root(base, session_id, &root);
        if let Some(parent) = worktree.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        if !worktree.exists() {
            let wt_str = worktree.to_string_lossy().into_owned();
            let branch_ref = format!("refs/heads/{branch}");
            // Single `git worktree add -b` avoids two extra `git` subprocess spawns on Windows.
            let created = if !repo.join("refs").join("heads").join(&branch).is_file() {
                git_repo_ok(&repo, &["worktree", "add", "--force", "-b", &branch, &wt_str, &main])
            } else {
                Err(String::new())
            };
            if created.is_err() {
                if git_repo_ok(&repo, &["rev-parse", "--verify", "--quiet", &branch_ref]).is_err() {
                    git_repo_ok(&repo, &["branch", &branch, &main])?;
                }
                git_repo_ok(&repo, &["worktree", "add", "--force", &wt_str, &branch])?;
            }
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
        isolated: false,
    };
    write_json(&path, &session)?;
    Ok(session)
}

/// Bring a clean Session Worktree up to latest Shadow Main when it has no
/// unmerged session changes. If it has unmerged changes, preserve them and
/// attempt a clean three-way Main merge; conflicts are left untouched for the
/// existing run merge conflict flow.
fn align_session_root_locked(entry: &SessionRoot) -> Result<(SessionRoot, bool), String> {
    let repo = PathBuf::from(&entry.repo_dir);
    let worktree = Path::new(&entry.worktree_path);
    if !worktree.exists() {
        return Ok((entry.clone(), false));
    }
    let main = main_commit(&repo)?;
    let branch_ref = format!("refs/heads/{}", entry.branch);
    let branch_head = git_repo_ok(&repo, &["rev-parse", "--verify", &branch_ref]).unwrap_or_default().trim().to_string();
    if branch_head.is_empty() {
        return Ok((entry.clone(), false));
    }
    let branch_tree = git_repo_ok(&repo, &["rev-parse", &format!("{branch_head}^{{tree}}")])?.trim().to_string();
    let main_tree = git_repo_ok(&repo, &["rev-parse", &format!("{main}^{{tree}}")])?.trim().to_string();
    let clean = git_ok(Some(worktree), &["status", "--porcelain", "--untracked-files=all"])?.trim().is_empty();
    if !clean {
        return Ok((entry.clone(), false));
    }
    let base_tree = git_repo_ok(&repo, &["rev-parse", &format!("{}^{{tree}}", entry.base_commit)]).ok().map(|tree| tree.trim().to_string());
    let no_unmerged_changes = entry.last_merged_commit.as_deref() == Some(branch_head.as_str())
        || branch_tree == main_tree
        || base_tree.as_deref() == Some(branch_tree.as_str());
    if no_unmerged_changes {
        let mut updated = entry.clone();
        let mut changed = false;
        if branch_head != main {
            git_ok(Some(worktree), &["reset", "--hard", &main])?;
            changed = true;
        }
        if updated.base_commit != main {
            updated.base_commit = main.clone();
            changed = true;
        }
        if updated.last_merged_commit.as_deref() != Some(main.as_str()) {
            updated.last_merged_commit = Some(main);
            changed = true;
        }
        return Ok((updated, changed));
    }
    // Unmerged session changes exist. Never reset them away: perform a clean
    // three-way merge of latest Main into this branch when possible.
    let base_out = git_repo(&repo, &["merge-base", &branch_head, &main])?;
    if base_out.status.success() {
        let merge_base = String::from_utf8_lossy(&base_out.stdout).trim().to_string();
        if !merge_base.is_empty() {
            let output = merge_tree(&repo, &merge_base, &branch_head, &main, true)?;
            if output.success {
                let merged_tree = String::from_utf8_lossy(&output.stdout).split('\0').next().unwrap_or("").trim().to_string();
                if !merged_tree.is_empty() && merged_tree != branch_tree {
                    let commit = commit_tree(&repo, &merged_tree, Some(&branch_head), &format!("sync shadow main {main} into session"))?;
                    git_repo_ok(&repo, &["update-ref", &branch_ref, &commit, &branch_head])?;
                    git_ok(Some(worktree), &["reset", "--hard", &commit])?;
                    let mut updated = entry.clone();
                    updated.base_commit = main;
                    return Ok((updated, true));
                }
            }
        }
    }
    Ok((entry.clone(), false))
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
        Some(session) => {
            let mut restored = restore_session(base, session)?;
            if !restored.isolated {
                let roots: Vec<PathBuf> = restored.roots.iter().map(|root| PathBuf::from(&root.root_path)).collect();
                let reconciled = reconcile_roots_locked(base, &roots)?;
                if reconciled.status == "conflict" {
                    return Err(reconciled.message.unwrap_or_else(|| "外部修改与 Shadow Main 冲突".into()));
                }
                let mut changed = false;
                for root in &mut restored.roots {
                    let (updated, entry_changed) = align_session_root_locked(root)?;
                    *root = updated;
                    changed |= entry_changed;
                }
                if changed {
                    write_json(&session_file(base, session_id), &restored)?;
                }
            }
            Ok(Some(restored))
        }
        None => Ok(None),
    }
}

pub(crate) fn get_session(base: &Path, session_id: &str) -> Option<SessionWorkspace> {
    read_json(&session_file(base, session_id))
}

/// Every persistent worktree → project root pair from the V3 session records.
/// Session headers and restored scopes point at the private worktree, so the UI
/// needs this map to keep listing and routing sessions under the original project.
pub(crate) fn project_owners(base: &Path) -> Vec<serde_json::Value> {
    let dir = v3_dir(base).join("sessions");
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut owners = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().is_none_or(|ext| ext != "json") {
            continue;
        }
        let Some(session) = read_json::<SessionWorkspace>(&path) else {
            continue;
        };
        for root in session.roots {
            owners.push(serde_json::json!({
                "cwd": root.worktree_path,
                "project": root.root_path,
                "shadow": true,
            }));
        }
    }
    owners
}

/// Resolve a V3 worktree path back to the root it was created for.
pub(crate) fn owning_root(base: &Path, path: &Path) -> Option<PathBuf> {
    let trees = v3_dir(base).join("worktrees");
    let mut current = path.to_path_buf();
    let mut visited = std::collections::HashSet::new();
    while let Ok(relative) = current.strip_prefix(&trees) {
        // A private checkout is worktrees/<session key>/<root key>. Follow
        // recorded parents for checkouts nested by previous releases.
        let group = relative.parent()?.file_name()?;
        if relative.components().count() != 2 || !visited.insert(current.clone()) { return None; }
        let file = v3_dir(base).join("sessions").join(group).with_extension("json");
        let record = read_json::<SessionWorkspace>(&file)?;
        let root = record.roots.into_iter().find(|r| crate::bridge::same_native_path(Path::new(&r.worktree_path), &current))?;
        current = PathBuf::from(root.root_path);
    }
    (!visited.is_empty()).then_some(current)
}

pub(crate) fn is_unclaimed(base: &Path, session_id: &str) -> bool {
    standby_marker_path(base, session_id).is_file()
}

pub(crate) fn remove_session(base: &Path, session_id: &str, force: bool) -> Result<RemoveOutcome, String> {
    let _guard = V3_API_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let path = session_file(base, session_id);
    if !path.exists() {
        return Ok(RemoveOutcome { removed: true, unmerged: Vec::new() });
    }
    let session = read_json::<SessionWorkspace>(&path).ok_or("V3 会话记录损坏")?;
    check_pending(base, &session.roots, "")?;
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
        let worktree = Path::new(&entry.worktree_path);
        let dirty = worktree.exists()
            && !git_ok(Some(worktree), &["status", "--porcelain", "--untracked-files=all"])?.is_empty();
        if dirty || (!branch.is_empty() && !main.is_empty() && branch != main && !already_merged) {
            unmerged.push(entry.root_path.clone());
        }
    }
    if !unmerged.is_empty() && !force {
        return Ok(RemoveOutcome { removed: false, unmerged });
    }
    crate::shadow_v3_environment::cancel_preparation(session_id);
    crate::shadow_ipc::clear_dynamic_binding(session_id);
    for entry in &session.roots {
        let repo = PathBuf::from(&entry.repo_dir);
        let worktree = PathBuf::from(&entry.worktree_path);
        let wt_str = worktree.to_string_lossy().into_owned();
        if worktree.exists() {
            git_repo_ok(&repo, &["worktree", "remove", "--force", &wt_str])?;
        } else {
            git_repo_ok(&repo, &["worktree", "prune", "--expire", "now"])?;
        }
        git_repo_ok(&repo, &["update-ref", "-d", &format!("refs/heads/{}", entry.branch)])?;
    }
    fs::remove_file(session_file(base, session_id)).map_err(|e| e.to_string())?;
    Ok(RemoveOutcome { removed: true, unmerged: Vec::new() })
}

pub(crate) fn begin_run(base: &Path, session_id: &str, run_id: &str) -> Result<RunState, String> {
    let _guard = V3_API_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut session = get_session(base, session_id).ok_or_else(|| "session 尚未创建 shadow worktree".to_string())?;
    if run_id.trim().is_empty() { return Err("run ID 不能为空".into()); }
    if let Some(existing) = read_json::<RunState>(&run_file(base, run_id)) {
        if existing.session_id != session_id || !matches!(existing.status.as_str(), "running" | "conflict") {
            return Err("不能重用已结束或其他会话的 run".into());
        }
        return Ok(existing);
    }
    if !session.isolated {
        let root_paths: Vec<PathBuf> = session.roots.iter().map(|root| PathBuf::from(&root.root_path)).collect();
        let reconciled = reconcile_roots_locked(base, &root_paths)?;
        if reconciled.status == "conflict" {
            return Err(reconciled.message.unwrap_or_else(|| "外部修改与 Shadow Main 冲突，请先处理".into()));
        }
        let mut changed = false;
        for root in &mut session.roots {
            let (updated, entry_changed) = align_session_root_locked(root)?;
            *root = updated;
            changed |= entry_changed;
        }
        if changed {
            write_json(&session_file(base, session_id), &session)?;
        }
    }
    let mut roots = Vec::new();
    for entry in &session.roots {
        let repo = PathBuf::from(&entry.repo_dir);
        let head = git_repo_ok(&repo, &["rev-parse", "--verify", &format!("refs/heads/{}", entry.branch)])?
            .trim()
            .to_string();
        // Exclude residue from cancelled or interrupted runs and idle shell
        // commands from the next Run's delta without discarding the files.
        let tree = capture_tree_in_worktree(Path::new(&entry.worktree_path))?;
        let head_tree = git_repo_ok(&repo, &["rev-parse", &format!("{head}^{{tree}}")])?;
        let head = if tree == head_tree.trim() { head } else {
            let baseline = commit_tree(&repo, &tree, Some(&head), &format!("pre-run baseline {run_id}"))?;
            git_repo_ok(&repo, &["update-ref", &format!("refs/heads/{}", entry.branch), &baseline, &head])?;
            baseline
        };
        roots.push(RunRoot {
            root_path: entry.root_path.clone(),
            repo_dir: entry.repo_dir.clone(),
            base_commit: head.clone(),
            initial_commit: Some(head.clone()),
            end_commit: Some(head),
            merged_main_commit: None,
            repair_tree: None,
        });
    }
    let run = RunState { run_id: run_id.to_string(), session_id: session_id.to_string(), status: "running".into(), roots, conflict_attempts: 0, error: None };
    write_json(&run_file(base, run_id), &run)?;
    crate::shadow_v3_environment::ensure_ready_background(base.to_path_buf(), session);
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
    let session = get_session(base, session_id).ok_or("session 尚未创建 shadow worktree")?;
    let mut run = load_run(base, session_id, run_id)?;
    if !matches!(run.status.as_str(), "running" | "conflict") {
        return Err("run 已结束，不能创建 checkpoint".into());
    }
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
    for entry in &checkpoint.roots {
        if let Some(root) = run.roots.iter_mut().find(|r| r.root_path == entry.root_path) {
            root.end_commit = Some(entry.commit.clone());
        }
    }
    write_json(&run_file(base, run_id), &run)?;
    Ok(checkpoint)
}

pub(crate) fn list_checkpoints(base: &Path, session_id: &str) -> Vec<LogicalCheckpoint> {
    read_json(&checkpoint_file(base, session_id)).unwrap_or_default()
}

pub(crate) fn turn_changes_at(base: &Path, session_id: &str, since_ms: i64) -> Result<Vec<crate::shadow_git::TurnDiffFile>, String> {
    let checkpoint_list = list_checkpoints(base, session_id);
    let Some(last) = checkpoint_list.iter().rev().find(|cp| cp.message_id.is_some() && cp.created_at >= since_ms) else {
        return Ok(Vec::new());
    };
    let last_run = load_run(base, session_id, &last.run_id)?;
    // A single user turn may span multiple Host Runs: delayed subagent result
    // notifications trigger new Runs after the first Run already merged the
    // file edits. Keep the turn's baseline from the first Run/checkpoint in
    // this user turn, while using the last checkpoint as the end state, so the
    // "本轮改动" card does not disappear when a later no-edit notification Run
    // arrives. (Within one Run this is identical to the previous behavior.)
    let first = if since_ms > 0 {
        checkpoint_list
            .iter()
            .find(|cp| cp.message_id.is_some() && cp.created_at >= since_ms)
            .unwrap_or(last)
    } else {
        last
    };
    let first_run = if first.run_id == last.run_id {
        last_run.clone()
    } else {
        load_run(base, session_id, &first.run_id)?
    };
    let previous = if since_ms > 0 {
        // Baseline before the run that started this user turn. Do not use a
        // checkpoint inside that run that predates a mid-run user message:
        // edits committed before the message belong to this turn and must stay
        // visible in the changes card once the run settles.
        checkpoint_list
            .iter()
            .position(|cp| cp.run_id == first_run.run_id)
            .and_then(|index| index.checked_sub(1))
            .and_then(|index| checkpoint_list.get(index))
    } else {
        checkpoint_list.iter().find(|cp| Some(cp.checkpoint_id.as_str()) == last.parent_checkpoint_id.as_deref() && cp.run_id == last.run_id)
    };
    let mut files = Vec::new();
    for end in &last.roots {
        let Some(root) = last_run.roots.iter().find(|r| r.root_path == end.root_path) else { continue };
        let first_root = first_run.roots.iter().find(|r| r.root_path == end.root_path);
        let start = previous
            .and_then(|cp| cp.roots.iter().find(|r| r.root_path == end.root_path))
            .map(|r| r.commit.as_str())
            .or_else(|| first_root.and_then(|r| r.initial_commit.as_deref()))
            .or_else(|| first_root.map(|r| r.base_commit.as_str()))
            .or(root.initial_commit.as_deref())
            .unwrap_or(&root.base_commit);
        let repo = Path::new(&root.repo_dir);
        let stat = git_repo_ok(repo, &["diff-tree", "-r", "--no-commit-id", "--no-renames", "--numstat", "-z", start, &end.commit])?;
        for entry in stat.split('\0').filter(|entry| !entry.is_empty()) {
            let mut fields = entry.splitn(3, '\t');
            let additions = fields.next().and_then(|n| n.parse().ok()).unwrap_or(0);
            let deletions = fields.next().and_then(|n| n.parse().ok()).unwrap_or(0);
            let Some(relative) = fields.next() else { continue };
            let patch = git_repo_ok(repo, &["--literal-pathspecs", "diff-tree", "-r", "-p", "--no-commit-id", "--no-renames", start, &end.commit, "--", relative])?;
            files.push(crate::shadow_git::TurnDiffFile { path: Path::new(&root.root_path).join(relative).to_string_lossy().into_owned(), additions, deletions, patch });
        }
    }
    files.sort_by(|left, right| left.path.cmp(&right.path));
    Ok(files)
}

/// Squash-merge the run's delta from `runBaseCommit` onto the latest Shadow Main.
/// All roots are checked before any Main is updated; conflicts update the run
/// state to `conflict` and leave Main untouched.
pub(crate) fn merge_run(base: &Path, session_id: &str, run_id: &str) -> Result<MergeOutcome, String> {
    let _guard = V3_API_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    merge_run_locked(base, session_id, run_id, None)
}

fn load_run(base: &Path, session_id: &str, run_id: &str) -> Result<RunState, String> {
    let run = read_json::<RunState>(&run_file(base, run_id)).ok_or("run 不存在")?;
    if run.session_id != session_id {
        return Err("run 不属于当前 session".into());
    }
    Ok(run)
}

fn merge_run_locked(base: &Path, session_id: &str, run_id: &str, repair_limit: Option<u8>) -> Result<MergeOutcome, String> {
    let mut run = load_run(base, session_id, run_id)?;
    if transaction_file(base, run_id).is_file() {
        recover_merge_locked(base, run_id)?;
        run = load_run(base, session_id, run_id)?;
    }
    if run.status == "completed" || run.status == "merged" || run.status == "syncing" {
        return Ok(MergeOutcome { merged: true, status: run.status, conflict_files: Vec::new() });
    }
    if run.status == "isolated" {
        return Ok(MergeOutcome { merged: false, status: run.status, conflict_files: Vec::new() });
    }
    if !matches!(run.status.as_str(), "running" | "conflict") {
        return Err(format!("不能合并状态为 {} 的 run", run.status));
    }
    let session = get_session(base, session_id).ok_or("session 不存在")?;
    if session.isolated {
        run.status = "isolated".into();
        write_json(&run_file(base, run_id), &run)?;
        return Ok(MergeOutcome { merged: false, status: run.status, conflict_files: Vec::new() });
    }
    check_pending(base, &session.roots, run_id)?;
    let root_paths: Vec<PathBuf> = session.roots.iter().map(|root| PathBuf::from(&root.root_path)).collect();
    let reconciled = reconcile_roots_locked(base, &root_paths)?;
    if reconciled.status == "conflict" {
        return Ok(MergeOutcome { merged: false, status: "external_conflict".into(), conflict_files: reconciled.conflict_files });
    }
    let mut plans = Vec::new();
    let mut conflict_files = Vec::new();
    let mut unresolved = false;
    for entry in &session.roots {
        let repo = PathBuf::from(&entry.repo_dir);
        let run_root = run.roots.iter().find(|r| r.root_path == entry.root_path).ok_or_else(|| "run root 缺失".to_string())?;
        let main = main_commit(&repo)?;
        let branch = run_root.end_commit.as_deref().ok_or("run 缺少已完成的 checkpoint")?;
        let worktree = Path::new(&entry.worktree_path);
        if let Some(prepared) = &run_root.repair_tree {
            let end_tree = git_repo_ok(&repo, &["rev-parse", &format!("{branch}^{{tree}}")])?;
            let check = git_repo(&repo, &["diff", "--check", &run_root.base_commit, branch])?;
            let markers = String::from_utf8_lossy(&check.stdout).contains("leftover conflict marker");
            if end_tree.trim() == prepared || markers {
                unresolved = true;
                continue;
            }
        }
        let output = merge_tree(&repo, &run_root.base_commit, &main, branch, true)?;
        if !matches!(output.code, 0 | 1) {
            return Err(format!("Shadow Git merge-tree failed: {}", String::from_utf8_lossy(&output.stderr).trim()));
        }
        let stdout = std::str::from_utf8(&output.stdout).map_err(|_| "Shadow Git merge output is not UTF-8")?;
        let mut fields = stdout.split('\0');
        let tree = fields.next().filter(|field| !field.is_empty()).ok_or("merge-tree did not return a tree")?.to_owned();
        let conflicted = !output.success;
        if conflicted {
            conflict_files.extend(fields.take_while(|field| !field.is_empty()).map(|file| worktree.join(file).to_string_lossy().into_owned()));
        }
        plans.push((entry, repo, main, branch.to_owned(), tree, conflicted));
    }
    if unresolved || plans.iter().any(|plan| plan.5) {
        conflict_files.sort();
        conflict_files.dedup();
        run.status = "conflict".into();
        if let Some(limit) = repair_limit {
            if run.conflict_attempts >= limit.min(3) {
                run.status = "merge_failed".into();
            } else {
                run.conflict_attempts += 1;
                if !unresolved {
                    // Apply the complete merge result (including clean incoming changes)
                    // only after all roots have been computed. Main refs stay untouched.
                    for (entry, _, _, branch, tree, _) in &plans {
                        if git_ok(Some(Path::new(&entry.worktree_path)), &["rev-parse", "HEAD"])?.trim() != branch {
                            return Err("冲突准备时 Session 分支已变化".into());
                        }
                        let current = capture_tree_in_worktree(Path::new(&entry.worktree_path))?;
                        if current != git_repo_ok(Path::new(&entry.repo_dir), &["rev-parse", &format!("{branch}^{{tree}}")])?.trim() {
                            return Err("冲突准备时 Worktree 已变化".into());
                        }
                        // Validate tree transition without touching checkout files.
                        git_ok(Some(Path::new(&entry.worktree_path)), &["read-tree", "--dry-run", "-m", "-u", branch, tree])?;
                    }
                    for (entry, _, main, branch, tree, conflicted) in &plans {
                        git_ok(Some(Path::new(&entry.worktree_path)), &["read-tree", "-m", "-u", branch, tree])?;
                        let root = run.roots.iter_mut().find(|root| root.root_path == entry.root_path).ok_or("run root missing")?;
                        root.base_commit.clone_from(main);
                        root.repair_tree = conflicted.then(|| tree.clone());
                    }
                }
            }
        }
        run.error = Some(if unresolved || conflict_files.is_empty() { "仍有未解决的冲突；请实际修订冲突文件并移除标记".into() } else { conflict_files.join(", ") });
        write_json(&run_file(base, run_id), &run)?;
        return Ok(MergeOutcome { merged: false, status: run.status, conflict_files });
    }
    let mut updates = Vec::new();
    for (entry, repo, main, branch, tree, _) in plans {
        let root_key = entry.root_path.clone();
        let main_tree = git_repo_ok(&repo, &["rev-parse", &format!("{main}^{{tree}}")]).unwrap_or_default().trim().to_string();
        let commit = if tree == main_tree {
            main.clone()
        } else {
            commit_tree(&repo, &tree, Some(&main), &format!("squash merge {run_id}"))?
        };
        // Keep every object reachable before publishing the transaction intent.
        git_repo_ok(&repo, &["update-ref", &transaction_ref(run_id), &commit])?;
        updates.push(RefUpdate { root: root_key, main, commit, end: Some(branch) });
    }
    let journal = MergeTransaction { run_id: run_id.into(), session_id: session_id.into(), updates };
    write_json(&transaction_file(base, run_id), &journal)?;
    recover_merge_locked(base, run_id)?;
    Ok(MergeOutcome { merged: true, status: "merged".into(), conflict_files: Vec::new() })
}

fn transaction_ref(run_id: &str) -> String {
    format!("refs/orbit/v3/transactions/{}", safe_session_id(run_id))
}

fn recover_merge_locked(base: &Path, run_id: &str) -> Result<(), String> {
    let transaction = read_json::<MergeTransaction>(&transaction_file(base, run_id)).ok_or("损坏的 V3 事务")?;
    let mut run = load_run(base, &transaction.session_id, run_id)?;
    let mut session = get_session(base, &run.session_id).ok_or("事务对应的 session 不存在")?;
    // Check all roots before touching any ref, including recovery after a crash.
    for update in &transaction.updates {
        let root = run.roots.iter().find(|root| root.root_path == update.root).ok_or("事务 root 不匹配")?;
        let repo = Path::new(&root.repo_dir);
        let current = main_commit(repo)?;
        if current != update.main && current != update.commit {
            return Err(format!("事务 {run_id} 的 Main 已偏离，拒绝覆盖"));
        }
        git_repo_ok(repo, &["cat-file", "-e", &format!("{}^{{commit}}", update.commit)])?;
    }
    for update in &transaction.updates {
        let root = run.roots.iter_mut().find(|root| root.root_path == update.root).ok_or("事务 root 不匹配")?;
        let repo = Path::new(&root.repo_dir);
        if main_commit(repo)? != update.commit {
            git_repo_ok(repo, &["update-ref", MAIN_REF, &update.commit, &update.main])?;
        }
        root.merged_main_commit = Some(update.commit.clone());
        root.end_commit = update.end.clone().or_else(|| root.end_commit.clone());
        if let Some(entry) = session.roots.iter_mut().find(|entry| entry.root_path == update.root) {
            entry.last_merged_commit.clone_from(&root.end_commit);
        }
    }
    if !matches!(run.status.as_str(), "completed" | "syncing") { run.status = "merged".into(); }
    write_json(&session_file(base, &run.session_id), &session)?;
    write_json(&run_file(base, run_id), &run)
}

/// Safely sync a merged run's Main trees into Original Workspace. Refuses to
/// overwrite any external edit detected relative to the last synced tree.
pub(crate) fn sync_run(base: &Path, session_id: &str, run_id: &str) -> Result<SyncOutcome, String> {
    let _guard = V3_API_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    sync_run_locked(base, session_id, run_id)
}

fn sync_run_locked(base: &Path, session_id: &str, run_id: &str) -> Result<SyncOutcome, String> {
    let mut run = load_run(base, session_id, run_id)?;
    if run.status == "completed" {
        cleanup_transaction(base, session_id, run_id)?;
        return Ok(SyncOutcome { synced: true, status: "completed".into(), external_files: Vec::new() });
    }
    if !matches!(run.status.as_str(), "merged" | "syncing") {
        return Err("run 尚未合并，不能同步".into());
    }
    let session = get_session(base, session_id).ok_or_else(|| "session 不存在".to_string())?;
    check_pending(base, &session.roots, run_id)?;
    // Only the filesystem sync takes an Original Workspace lease. Repair
    // inference and tools in independent Session worktrees never hold it.
    let paths = session.roots.iter().map(|root| PathBuf::from(&root.root_path)).collect::<Vec<_>>();
    let coordinator = crate::workspace_coordinator::coordinator();
    let lease = coordinator.try_acquire(&paths, &crate::workspace_coordinator::LockOwnerInput {
        session_id: session_id.into(), run_id: run_id.into(), iteration_id: "shadow-v3-sync".into(),
    }, None);
    let _lease = SyncLease(lease.owner.ok_or_else(|| lease.message.unwrap_or_else(|| "原工作区正在使用，未同步".into()))?);
    let mut sync_state = read_json::<SyncState>(&sync_file(base)).unwrap_or_default();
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
            crate::shadow_v3_watcher::force_full_scan(&root);
            let old = last_synced;
            let diff = git_repo_ok(&repo, &["diff-tree", "-r", "--name-only", "-z", &old, &current_tree])?;
            external_files.extend(diff.split('\0').filter(|line| !line.is_empty()).map(|line| root.join(line).to_string_lossy().into_owned()));
            continue;
        }
        if current_tree != main_tree {
            sync_workspace_tree(&repo, &root, &current_tree, &main_tree, true)?;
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
            if capture_tree_for_workspace(&repo, &root)? != old_tree {
                return Err(format!("同步前工作目录已变化：{}", root.display()));
            }
            sync_workspace_tree(&repo, &root, &old_tree, &main_tree, false)?;
            if capture_tree_for_workspace(&repo, &root)? != main_tree {
                return Err(format!("同步后目录验证失败：{}", root.display()));
            }
        }
        sync_state.roots.insert(root_key.clone(), main_tree);
        sync_state.commits.insert(root_key, main);
    }
    write_json(&sync_file(base), &sync_state)?;
    run.status = "completed".into();
    run.error = None;
    write_json(&run_file(base, run_id), &run)?;
    cleanup_transaction(base, session_id, run_id)?;
    Ok(SyncOutcome { synced: true, status: "completed".into(), external_files: Vec::new() })
}

struct SyncLease(crate::workspace_coordinator::WorkspaceLockOwner);

impl Drop for SyncLease {
    fn drop(&mut self) {
        crate::workspace_coordinator::coordinator().release(&self.0);
    }
}

fn cleanup_transaction(base: &Path, session_id: &str, run_id: &str) -> Result<(), String> {
    let journal = transaction_file(base, run_id);
    if journal.exists() {
        let session = get_session(base, session_id).ok_or("事务对应的 session 不存在")?;
        for entry in &session.roots {
            git_repo_ok(Path::new(&entry.repo_dir), &["update-ref", "-d", &transaction_ref(run_id)])?;
        }
        fs::remove_file(journal).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn sync_workspace_tree(repo: &Path, root: &Path, old_tree: &str, new_tree: &str, dry_run: bool) -> Result<(), String> {
    let repo_str = repo.to_string_lossy().into_owned();
    let root_str = root.to_string_lossy().into_owned();
    let scratch = tempfile::tempdir().map_err(|e| e.to_string())?;
    let env = [("GIT_INDEX_FILE", scratch.path().join("index").to_string_lossy().into_owned())];
    // Git's two-tree checkout may overwrite ignored files, which are absent
    // from our workspace snapshot. Reject collisions before asking Git to apply.
    let added = git_repo(repo, &["diff-tree", "-r", "--no-renames", "--name-only", "--diff-filter=A", "-z", old_tree, new_tree])?;
    if !added.status.success() { return Err("无法检查同步路径".into()); }
    for relative in std::str::from_utf8(&added.stdout).map_err(|_| "同步路径不是有效 UTF-8")?.split('\0').filter(|path| !path.is_empty()) {
        let target = root.join(relative);
        match fs::symlink_metadata(&target) {
            Ok(_) => return Err(format!("同步会覆盖未跟踪或私有路径：{}", target.display())),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {},
            Err(error) => return Err(format!("无法检查同步路径 {}：{error}", target.display())),
        }
        for ancestor in target.ancestors().skip(1).take_while(|path| *path != root) {
            if fs::symlink_metadata(ancestor).is_ok_and(|metadata| !metadata.is_dir()) {
                return Err(format!("同步路径的父目录被文件或链接占用：{}", ancestor.display()));
            }
        }
    }
    // Update only changed paths, without sharing the V2 or user's index.
    let prefix = ["--git-dir", &repo_str, "--work-tree", &root_str, "read-tree"];
    let mut args = prefix.to_vec();
    args.push(old_tree);
    git_checked_output(git_command(Some(root), &args, &env)?, "seed sync index")?;
    git_checked_output(git_command(Some(root), &["--git-dir", &repo_str, "--work-tree", &root_str, "update-index", "--refresh"], &env)?, "refresh sync index")?;
    let mut args = prefix.to_vec();
    if dry_run { args.push("--dry-run"); }
    args.extend(["--no-sparse-checkout", "-m", "-u", old_tree, new_tree]);
    git_checked_output(git_command(Some(root), &args, &env)?, "sync Original Workspace")?;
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
    let output = git_command(None, &full[..], &identity_envs())?;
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
    check_pending(base, &session.roots, "")?;
    let target = checkpoint_at(base, checkpoint_id).filter(|cp| cp.session_id == session_id)
        .ok_or("checkpoint 不属于此会话")?;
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
        let output = merge_tree(&repo, &merge_commit, &before, &main, false)?;
        let stdout = String::from_utf8_lossy(&output.stdout);
        let tree = stdout.lines().next().unwrap_or("").trim().to_string();
        if !output.success || tree.is_empty() {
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
    check_pending(base, &source.roots, "")?;
    let checkpoint = checkpoint_at(base, checkpoint_id).filter(|cp| cp.session_id == source_session_id)
        .ok_or("checkpoint 不属于源会话")?;
    if new_session_id.trim().is_empty() || session_file(base, new_session_id).exists() {
        return Err("分叉会话 ID 无效或已存在".into());
    }
    if source.roots.iter().any(|root| !checkpoint.roots.iter().any(|cp| cp.root_path == root.root_path)) {
        return Err("checkpoint 缺少源会话的根目录".into());
    }
    let mut roots = Vec::new();
    for entry in &source.roots {
        let target = checkpoint.roots.iter().find(|r| r.root_path == entry.root_path).ok_or("checkpoint root missing")?;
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
        isolated: true,
    };
    // Fork stays isolated (not promoted). Do not update Shadow Main.
    write_json(&session_file(base, new_session_id), &session)?;
    Ok(session)
}

/// Recover interrupted merge transactions. Idempotently finishes ref updates
/// that were durably journaled before a crash.
pub(crate) fn recover_transactions(base: &Path) -> Result<usize, String> {
    let _guard = V3_API_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    recover_transactions_locked(base)
}

fn recover_transactions_locked(base: &Path) -> Result<usize, String> {
    let pending = transactions(base)?;
    let pending_external = external_transactions(base)?;
    let mut recovered = 0;
    let mut failures = Vec::new();
    for transaction in &pending {
        let result = recover_merge_locked(base, &transaction.run_id)
            .and_then(|()| sync_run_locked(base, &transaction.session_id, &transaction.run_id));
        match result {
            Ok(outcome) if outcome.synced => recovered += 1,
            Ok(_outcome) => {
                // New external edits appeared between merge and sync. Merge
                // them on top of the already-updated Shadow Main, then retry
                // the pending run sync; never overwrite or discard either side.
                let roots: Vec<PathBuf> = get_session(base, &transaction.session_id)
                    .map(|session| session.roots.into_iter().map(|root| PathBuf::from(root.root_path)).collect())
                    .unwrap_or_default();
                for root in &roots {
                    crate::shadow_v3_watcher::force_full_scan(root);
                }
                match reconcile_roots_locked_with(base, &roots, false) {
                    Ok(reconciled) if reconciled.status != "conflict" => {
                        match sync_run_locked(base, &transaction.session_id, &transaction.run_id) {
                            Ok(retry) if retry.synced => recovered += 1,
                            Ok(retry) => failures.push(format!("{}: {}", transaction.run_id, retry.external_files.join(", "))),
                            Err(error) => failures.push(format!("{}: {error}", transaction.run_id)),
                        }
                    }
                    Ok(reconciled) => failures.push(format!("{}: external conflict: {}", transaction.run_id, reconciled.conflict_files.join(", "))),
                    Err(error) => failures.push(format!("{}: {error}", transaction.run_id)),
                }
            }
            Err(error) => failures.push(format!("{}: {error}", transaction.run_id)),
        }
    }
    for transaction in &pending_external {
        match recover_external_transaction_locked(base, &transaction.transaction_id) {
            Ok(()) => recovered += 1,
            Err(error) => failures.push(format!("{}: {error}", transaction.transaction_id)),
        }
    }
    if failures.is_empty() { Ok(recovered) } else { Err(failures.join("; ")) }
}

fn known_workspace_roots(base: &Path) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    let dir = v3_dir(base).join("sessions");
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let Some(session) = read_json::<SessionWorkspace>(&entry.path()) else { continue };
            for root in session.roots {
                let path = PathBuf::from(root.root_path);
                if let Ok(canonical) = canonical_root(&path) {
                    if canonical.is_dir()
                        && !crate::shadow_git::is_unsafe_shadow_root(base, &canonical)
                        && !roots.contains(&canonical)
                    {
                        roots.push(canonical);
                    }
                }
            }
        }
    }
    roots.sort();
    roots
}

/// Host startup entry: finish durable transactions, recover watchers and run a
/// full original-workspace check in the background (restart invalidates
/// runtime watcher generations).
pub(crate) fn on_host_start(base: &Path) -> Result<usize, String> {
    let recovered = recover_transactions(base)?;
    let roots = known_workspace_roots(base);
    for root in &roots {
        if let Ok(repo) = ensure_repo(base, root) {
            ensure_workspace_watcher(root, &repo);
        }
    }
    if !roots.is_empty() {
        let background_base = base.to_path_buf();
        std::thread::spawn(move || {
            if let Err(error) = reconcile_workspace(&background_base, &roots) {
                log::warn!("[shadow-v3] 启动时外部工作区检查未完成：{error}");
            }
        });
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
pub(crate) fn cancel_run(base: &Path, session_id: &str, run_id: &str) -> Result<RunState, String> {
    let _guard = V3_API_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut run = load_run(base, session_id, run_id)?;
    if transaction_file(base, run_id).exists() { return Err("合并事务已经提交，不能取消".into()); }
    if matches!(run.status.as_str(), "running" | "conflict" | "merging") {
        run.status = "cancelled".into();
        write_json(&run_file(base, run_id), &run)?;
    }
    Ok(run)
}

pub(crate) fn finish_run(base: &Path, session_id: &str, run_id: &str, max_attempts: u8) -> Result<FinishRunOutcome, String> {
    let _guard = V3_API_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let merge = merge_run_locked(base, session_id, run_id, Some(max_attempts))?;
    let run = load_run(base, session_id, run_id)?;
    if merge.status == "external_conflict" {
        return Ok(FinishRunOutcome {
            status: "external_conflict".into(),
            merged: false,
            synced: false,
            conflict_files: merge.conflict_files.clone(),
            message: Some(format!(
                "外部修改与 Shadow Main 冲突，原目录和 Shadow Main 都已保留，未自动覆盖。请手动处理这些文件后重试：\n{}",
                merge.conflict_files.iter().map(|file| format!("- {file}")).collect::<Vec<_>>().join("\n")
            )),
            attempts: run.conflict_attempts,
        });
    }
    if merge.status == "conflict" {
        let incoming = run.roots.iter().map(|root| format!("{}: {}", root.root_path, root.base_commit)).collect::<Vec<_>>().join("\n");
        let mut message = conflict_message(&run, &incoming, &merge.conflict_files);
        if let Some(error) = &run.error {
            message.push('\n');
            message.push_str(error);
        }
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
    let sync = sync_run_locked(base, session_id, run_id)?;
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
pub(crate) fn supports_roots(base: &Path, roots: &[PathBuf]) -> bool {
    !roots.is_empty()
        && roots
            .iter()
            .all(|root| !crate::shadow_git::is_unsafe_shadow_root(base, root))
}

fn standby_markers_dir(base: &Path) -> PathBuf {
    base.join("v3").join("standby-unclaimed")
}

fn standby_marker_path(base: &Path, session_id: &str) -> PathBuf {
    standby_markers_dir(base).join(format!("{}.marker", safe_session_id(session_id)))
}

/// Mark a pre-warmed standby session as unclaimed until `pi_connect` adopts it.
pub(crate) fn mark_standby_unclaimed(base: &Path, session_id: &str, session_file: Option<&Path>) {
    let dir = standby_markers_dir(base);
    if fs::create_dir_all(&dir).is_ok() {
        let payload = match session_file {
            Some(file) => format!("{session_id}\n{}\n", file.to_string_lossy()),
            None => format!("{session_id}\n"),
        };
        let _ = fs::write(standby_marker_path(base, session_id), payload.as_bytes());
    }
}

/// Mark a pre-warmed standby session as claimed so startup recovery preserves it.
pub(crate) fn clear_standby_unclaimed(base: &Path, session_id: &str) {
    let _ = fs::remove_file(standby_marker_path(base, session_id));
}

/// A pre-warmed standby session JSONL only contains startup metadata
/// (header/model_change/thinking_level_change) until it is claimed and a real
/// conversation message is written. Warm probes produce those extra lines
/// even though no user message ever existed.
pub(crate) fn is_empty_session_file(file: &Path) -> bool {
    use std::io::{BufRead, BufReader};
    let Ok(handle) = fs::File::open(file) else {
        return false;
    };
    let mut reader = BufReader::new(handle);
    let mut line = String::new();
    let mut saw_header = false;
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) => {}
            Err(_) => return false,
        }
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
            return false;
        };
        match value.get("type").and_then(serde_json::Value::as_str) {
            Some("session") => saw_header = true,
            Some("model_change" | "thinking_level_change") => {}
            // Stop at the first real message instead of reading the rest of a huge session.
            _ => return false,
        }
    }
    saw_header
}

/// Remove a pre-warmed session JSONL file only when it never contained a real
/// message (only session header / automatic model or thinking metadata).
pub(crate) fn remove_empty_standby_session_file(file: &Path) {
    if is_empty_session_file(file) {
        let _ = fs::remove_file(file);
    }
}

/// Hidden from the project history list:
/// - active unclaimed standby sessions (marked until claimed);
/// - orphaned temporary JSONLs whose V3 session record was already removed and
///   which never received a real message (left by older cleanup bugs).
pub(crate) fn should_hide_prewarm_session(base: &Path, session_id: &str, session_file: &Path) -> bool {
    if is_unclaimed(base, session_id) {
        return true;
    }
    get_session(base, session_id).is_none() && is_empty_session_file(session_file)
}

/// Remove an empty session's V3 record/worktree and its JSONL file. Only
/// metadata-only `orbit-<id>.jsonl` files created by Orbit are touched.
pub(crate) fn cleanup_empty_v3_session(base: &Path, session_id: &str, root: &Path) {
    let file = crate::sessions::encoded_sessions_dir(root).join(format!("orbit-{session_id}.jsonl"));
    cleanup_empty_session_file(base, session_id, &file);
}

fn cleanup_empty_session_file(base: &Path, session_id: &str, file: &Path) {
    if !file.is_file() || !is_empty_session_file(file) {
        return;
    }
    if get_session(base, session_id).is_some() {
        let _ = remove_session(base, session_id, true);
    }
    let _ = fs::remove_file(file);
}

/// Startup sweep for empty sessions left by earlier new-chat opens or crashes.
fn prune_abandoned_empty_sessions(base: &Path) {
    let dir = v3_dir(base).join("sessions");
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Some(session) = read_json::<SessionWorkspace>(&entry.path()) else {
            continue;
        };
        for root in &session.roots {
            let file = crate::sessions::encoded_sessions_dir(Path::new(&root.root_path))
                .join(format!("orbit-{}.jsonl", session.session_id));
            if file.is_file() && is_empty_session_file(&file) {
                cleanup_empty_session_file(base, &session.session_id, &file);
                break;
            }
        }
    }
}

/// Remove any unclaimed pre-warmed standby worktrees left behind by a prior run.
pub(crate) fn prune_orphaned_standbys(base: &Path) {
    let Ok(entries) = fs::read_dir(standby_markers_dir(base)) else {
        return;
    };
    for entry in entries.flatten() {
        let marker = entry.path();
        if let Ok(raw) = fs::read_to_string(&marker) {
            let mut lines = raw.lines();
            let session_id = lines.next().map(str::trim).unwrap_or("");
            if !session_id.is_empty() {
                let _ = remove_session(base, session_id, true);
            }
            if let Some(session_file) = lines.next().map(str::trim).filter(|p| !p.is_empty()) {
                remove_empty_standby_session_file(Path::new(session_file));
            }
        }
        let _ = fs::remove_file(&marker);
    }
    // Removing empty worktrees can touch many files; never delay the boot
    // prewarm or the first session open behind this hygiene sweep.
    let sweep_base = base.to_path_buf();
    let _ = std::thread::Builder::new()
        .name("orbit-empty-session-prune".into())
        .spawn(move || prune_abandoned_empty_sessions(&sweep_base));
}

#[allow(dead_code)]
pub(crate) fn session_for_app(app: &tauri::AppHandle, session_id: &str, roots: &[PathBuf]) -> Result<SessionWorkspace, String> {
    let base = app_base(app)?;
    let session = create_session(&base, session_id, roots)?;
    crate::shadow_v3_environment::prepare_fast(&base, &session)?;
    Ok(session)
}

pub(crate) fn supports_root(app: &tauri::AppHandle, root: &Path) -> bool {
    app_base(app).is_ok_and(|base| !crate::shadow_git::is_unsafe_shadow_root(&base, root))
}
pub(crate) fn app_base(app: &tauri::AppHandle) -> Result<PathBuf, String> {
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
    use tauri::Manager;
    let _launch = crate::pi_session::SESSION_LAUNCH_GATE.lock().map_err(|e| e.to_string())?;
    if app.state::<crate::bridge::Bridge>().has_v3_worker(&session_id)? {
        return Err("请先关闭会话再删除工作树".into());
    }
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
    /// `merge_tree` agrees with `merge-tree` on a clean merge and a conflict,
    /// on git that has `--merge-base` and (as with Apple's 2.39) on git that
    /// does not: the fallback must still return a tree with markers and the
    /// conflicted paths in the same layout.
    #[test]
    fn merge_tree_agrees_on_clean_and_conflicting_merges_on_any_git() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        let run = |args: &[&str]| git_command(Some(&repo), args, &[]).unwrap();
        run(&["init", "-q", "-b", "main"]);
        let commit = |message: &str, files: &[(&str, &str)]| {
            for (name, body) in files {
                fs::write(repo.join(name), body).unwrap();
            }
            run(&["add", "-A"]);
            let mut command = std::process::Command::new("git");
            command.current_dir(&repo).args(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", message]);
            assert!(command.status().unwrap().success());
            String::from_utf8_lossy(&git_command(Some(&repo), &["rev-parse", "HEAD"], &[]).unwrap().stdout).trim().to_string()
        };
        let base = commit("base", &[("keep", "k\n")]);
        run(&["checkout", "-q", "-b", "theirs"]);
        let theirs = commit("theirs", &[("theirs.txt", "t\n")]);
        run(&["checkout", "-q", "main"]);
        let ours = commit("ours", &[("ours.txt", "o\n")]);
        let git_dir = repo.join(".git");
        let clean = merge_tree(&git_dir, &base, &ours, &theirs, true).unwrap();
        assert!(clean.success);
        let fields = String::from_utf8_lossy(&clean.stdout).into_owned();
        let mut parts = fields.split('\0');
        let tree = parts.next().unwrap_or("").to_string();
        assert!(!tree.is_empty());
        let names = git_repo_ok(&git_dir, &["ls-tree", "--name-only", &tree]).unwrap();
        for expected in ["keep", "ours.txt", "theirs.txt"] {
            assert!(names.lines().any(|line| line.trim() == expected), "merged tree lacks {expected}: {names}");
        }
        // Conflicting changes to the same file.
        run(&["checkout", "-q", "theirs"]);
        let conflicting = commit("theirs-conflict", &[("keep", "theirs\n")]);
        run(&["checkout", "-q", "main"]);
        let conflicted = commit("ours-conflict", &[("keep", "ours\n")]);
        for name_only_z in [true, false] {
            let conflict = merge_tree(&git_dir, &base, &conflicted, &conflicting, name_only_z).unwrap();
            assert!(!conflict.success);
            assert_eq!(conflict.code, 1);
            let text = String::from_utf8_lossy(&conflict.stdout).into_owned();
            // Read the way the call sites do: with `-z`, conflicted files run until
            // the first empty field and informational messages follow it.
            let (tree, rest) = if name_only_z {
                let mut parts = text.split('\0');
                (parts.next().unwrap_or("").to_string(), parts.take_while(|part| !part.is_empty()).map(str::to_string).collect::<Vec<_>>())
            } else {
                let mut lines = text.lines();
                (lines.next().unwrap_or("").trim().to_string(), lines.filter_map(|line| line.strip_prefix("CONFLICT (")).filter_map(|rest| rest.split_once("): ")).map(|(_, file)| file.rsplit(" in ").next().unwrap_or(file).trim().to_string()).collect())
            };
            assert!(!tree.is_empty(), "a conflicted merge still carries a tree with markers");
            assert_eq!(rest, vec!["keep".to_string()]);
            let content = git_repo_ok(&git_dir, &["show", &format!("{tree}:keep")]).unwrap();
            assert!(content.contains("<<<<<<<") && content.contains(">>>>>>>"), "conflict markers expected:\n{content}");
        }
    }

    use super::*;
    use serde_json::json;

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
    fn recovers_interrupted_multi_root_refs_and_partially_synced_workspace() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("shadow-base");
        let roots = [workspace(tmp.path(), "first"), workspace(tmp.path(), "second")];
        let session = create_session(&base, "s", &roots).unwrap();
        begin_run(&base, "s", "run-recover").unwrap();
        for root in &session.roots {
            fs::write(Path::new(&root.worktree_path).join("a.txt"), "changed\n").unwrap();
        }
        checkpoint_iteration(&base, "s", "run-recover", "turn", Some("entry")).unwrap();
        merge_run(&base, "s", "run-recover").unwrap();
        let journal = transaction_file(&base, "run-recover");
        let transaction: MergeTransaction = read_json(&journal).unwrap();
        // Simulate a stop after updating only the first ref and syncing only
        // the first directory. Neither sync metadata nor completion was saved.
        let interrupted = &transaction.updates[1];
        let repo = Path::new(&session.roots[1].repo_dir);
        git_repo_ok(repo, &["update-ref", MAIN_REF, &interrupted.main, &interrupted.commit]).unwrap();
        fs::write(roots[0].join("a.txt"), "changed\n").unwrap();
        fs::write(roots[1].join("b.txt"), "external\n").unwrap();
        crate::shadow_v3_watcher::force_full_scan(&roots[1]);
        // External edits during an interrupted sync are reconciled onto the
        // journaled Main commit, preserving both sides and completing sync.
        assert_eq!(recover_transactions(&base).unwrap(), 1);
        assert_eq!(recover_transactions(&base).unwrap(), 0);
        assert!(!journal.exists());
        assert!(git_repo(repo, &["merge-base", "--is-ancestor", &interrupted.commit, MAIN_REF]).unwrap().status.success());
        let main = main_commit(repo).unwrap();
        let tree = git_repo_ok(repo, &["rev-parse", &format!("{main}^{{tree}}")]).unwrap();
        assert_eq!(git_repo_ok(repo, &["show", &format!("{}:a.txt", tree.trim())]).unwrap(), "changed\n");
        assert_eq!(git_repo_ok(repo, &["show", &format!("{}:b.txt", tree.trim())]).unwrap(), "external\n");
        assert_eq!(fs::read_to_string(roots[1].join("a.txt")).unwrap(), "changed\n");
        assert_eq!(fs::read_to_string(roots[1].join("b.txt")).unwrap(), "external\n");
    }

    #[test]
    fn refuses_to_overwrite_ignored_original_file_created_after_session_launch() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("shadow-base");
        let root = workspace(tmp.path(), "project");
        fs::write(root.join(".gitignore"), "private.txt\n").unwrap();
        let session = create_session(&base, "s", std::slice::from_ref(&root)).unwrap();
        let wt = Path::new(&session.roots[0].worktree_path);
        begin_run(&base, "s", "run").unwrap();
        fs::write(wt.join(".gitignore"), "").unwrap();
        fs::write(wt.join("private.txt"), "generated\n").unwrap();
        fs::write(root.join("private.txt"), "original private data\n").unwrap();
        checkpoint_iteration(&base, "s", "run", "turn", None).unwrap();
        let outcome = finish_run(&base, "s", "run", 3).unwrap();
        assert!(!outcome.synced);
        assert_eq!(outcome.status, "sync_failed");
        assert_eq!(fs::read_to_string(root.join("private.txt")).unwrap(), "original private data\n");
    }

    #[test]
    fn persistent_worktree_and_parallel_sessions_merge_without_polluting_real_git() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("shadow-base");
        let root = workspace(tmp.path(), "project");
        // Real repo should never be touched.
        git_ok(Some(&root), &["init", "-q"]).unwrap();
        git_ok(Some(&root), &["add", "-A"]).unwrap();
        git_ok(Some(&root), &["-c", "user.name=Test", "-c", "user.email=test@local", "commit", "-qm", "real base"]).unwrap();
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
        begin_run(&base, "session-a", "run-a").unwrap();
        begin_run(&base, "session-b", "run-b").unwrap();
        fs::write(wt_a.join("a.txt"), "A\n").unwrap();
        fs::write(wt_b.join("b.txt"), "B\n").unwrap();
        let cp_a = checkpoint_iteration(&base, "session-a", "run-a", "it-1", Some("msg-a")).unwrap();
        let cp_b = checkpoint_iteration(&base, "session-b", "run-b", "it-1", Some("msg-b")).unwrap();
        assert_eq!(cp_a.roots[0].reused, false);
        assert_eq!(cp_b.roots[0].reused, false);
        let merged_a = merge_run(&base, "session-a", "run-a").unwrap();
        assert!(merged_a.merged);
        assert!(merge_run(&base, "session-b", "run-b").is_err());
        assert_eq!(fs::read_to_string(root.join("a.txt")).unwrap().trim(), "one");
        assert!(sync_run(&base, "session-a", "run-a").unwrap().synced);
        let merged_b = merge_run(&base, "session-b", "run-b").unwrap();
        assert!(merged_b.merged);

        let repo = PathBuf::from(&session_a.roots[0].repo_dir);
        let main_tree = git_repo_ok(&repo, &["rev-parse", &format!("{MAIN_REF}^{{tree}}")]).unwrap();
        let a = git_repo_ok(&repo, &["show", &format!("{}:a.txt", main_tree.trim())]).unwrap();
        let b = git_repo_ok(&repo, &["show", &format!("{}:b.txt", main_tree.trim())]).unwrap();
        assert_eq!(a.trim(), "A");
        assert_eq!(b.trim(), "B");
        // The second session's change remains private until its sync.
        assert_eq!(fs::read_to_string(root.join("b.txt")).unwrap().trim(), "two");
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
        begin_run(&base, "session-a", "run-a").unwrap();
        begin_run(&base, "session-b", "run-b").unwrap();
        fs::write(wt_a.join("a.txt"), "A\n").unwrap();
        fs::write(wt_b.join("a.txt"), "B\n").unwrap();
        checkpoint_iteration(&base, "session-a", "run-a", "it-1", None).unwrap();
        checkpoint_iteration(&base, "session-b", "run-b", "it-1", None).unwrap();
        assert!(finish_run(&base, "session-a", "run-a", 3).unwrap().synced);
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
    fn finish_materializes_conflict_and_retries_same_run() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("shadow-base");
        let root = workspace(tmp.path(), "project");
        let a = create_session(&base, "session-a", std::slice::from_ref(&root)).unwrap();
        let b = create_session(&base, "session-b", std::slice::from_ref(&root)).unwrap();
        begin_run(&base, "session-a", "run-a").unwrap();
        begin_run(&base, "session-b", "run-b").unwrap();
        let file_a = Path::new(&a.roots[0].worktree_path).join("a.txt");
        let file_b = Path::new(&b.roots[0].worktree_path).join("a.txt");
        fs::write(file_a, "incoming\n").unwrap();
        fs::write(&file_b, "session\n").unwrap();
        checkpoint_iteration(&base, "session-a", "run-a", "1", None).unwrap();
        checkpoint_iteration(&base, "session-b", "run-b", "1", None).unwrap();
        assert!(finish_run(&base, "session-a", "run-a", 3).unwrap().synced);
        let conflict = finish_run(&base, "session-b", "run-b", 3).unwrap();
        assert_eq!(conflict.status, "conflict");
        let contents = fs::read_to_string(&file_b).unwrap();
        assert!(contents.contains("<<<<<<<") && contents.contains("incoming") && contents.contains("session"));
        assert_eq!(fs::read_to_string(root.join("a.txt")).unwrap(), "incoming\n");
        fs::write(file_b, "incoming and session\n").unwrap();
        checkpoint_iteration(&base, "session-b", "run-b", "2", None).unwrap();
        assert!(finish_run(&base, "session-b", "run-b", 3).unwrap().synced);
        assert_eq!(fs::read_to_string(root.join("a.txt")).unwrap(), "incoming and session\n");
    }

    #[test]
    fn cancelled_work_is_not_implicitly_carried_into_a_later_run() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("shadow-base");
        let root = workspace(tmp.path(), "project");
        let session = create_session(&base, "session-a", std::slice::from_ref(&root)).unwrap();
        let wt = Path::new(&session.roots[0].worktree_path);
        begin_run(&base, "session-a", "cancelled").unwrap();
        fs::write(wt.join("a.txt"), "cancelled text\n").unwrap();
        cancel_run(&base, "session-a", "cancelled").unwrap();
        assert!(finish_run(&base, "session-a", "cancelled", 3).is_err());
        begin_run(&base, "session-a", "next").unwrap();
        fs::write(wt.join("b.txt"), "next run\n").unwrap();
        checkpoint_iteration(&base, "session-a", "next", "1", None).unwrap();
        assert!(finish_run(&base, "session-a", "next", 3).unwrap().synced);
        assert_eq!(fs::read_to_string(root.join("a.txt")).unwrap(), "one\n");
        assert_eq!(fs::read_to_string(root.join("b.txt")).unwrap(), "next run\n");
    }

    #[test]
    fn external_modification_blocks_sync_and_retry_does_not_duplicate_merge() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("shadow-base");
        let root = workspace(tmp.path(), "project");
        let session = create_session(&base, "session-a", std::slice::from_ref(&root)).unwrap();
        let wt = PathBuf::from(&session.roots[0].worktree_path);
        begin_run(&base, "session-a", "run-a").unwrap();
        fs::write(wt.join("a.txt"), "changed\n").unwrap();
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

        begin_run(&base, "session-a", "run-1").unwrap();
        fs::write(wt.join("a.txt"), "one-run1\n").unwrap();
        checkpoint_iteration(&base, "session-a", "run-1", "it-1", None).unwrap();
        // Unchanged iteration reuses the branch commit.
        let reused = checkpoint_iteration(&base, "session-a", "run-1", "it-2", None).unwrap();
        assert!(reused.roots[0].reused);
        assert_eq!(reused.roots[0].commit, list_checkpoints(&base, "session-a")[0].roots[0].commit);
        let commits_branch_before = count_commits(&repo, &format!("refs/heads/{}", session.roots[0].branch));
        assert!(merge_run(&base, "session-a", "run-1").unwrap().merged);
        sync_run(&base, "session-a", "run-1").unwrap();

        begin_run(&base, "session-a", "run-2").unwrap();
        fs::write(wt.join("a.txt"), "one-run2\n").unwrap();
        fs::write(wt.join("b.txt"), "two-run2\n").unwrap();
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
        begin_run(&base, "session-a", "run-a").unwrap();
        fs::write(wt.join("a.txt"), "unmerged\n").unwrap();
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

        begin_run(&base, "session-a", "run-1").unwrap();
        fs::write(wt.join("a.txt"), "run-one\n").unwrap();
        let cp1 = checkpoint_iteration(&base, "session-a", "run-1", "it-1", None).unwrap();
        assert!(merge_run(&base, "session-a", "run-1").unwrap().merged);
        sync_run(&base, "session-a", "run-1").unwrap();

        begin_run(&base, "session-a", "run-2").unwrap();
        fs::write(wt.join("a.txt"), "run-two\n").unwrap();
        let cp2 = checkpoint_iteration(&base, "session-a", "run-2", "it-1", None).unwrap();
        assert!(merge_run(&base, "session-a", "run-2").unwrap().merged);
        sync_run(&base, "session-a", "run-2").unwrap();

        // Fork from cp1: new branch/worktree has old file state, Main untouched.
        let main_before = main_commit(&repo).unwrap();
        let fork = fork_from_checkpoint(&base, "session-a", &cp1.checkpoint_id, "session-fork").unwrap();
        assert!(PathBuf::from(&fork.roots[0].worktree_path).join("a.txt").is_file());
        assert_eq!(fs::read_to_string(PathBuf::from(&fork.roots[0].worktree_path).join("a.txt")).unwrap().trim(), "run-one");
        assert_eq!(main_commit(&repo).unwrap(), main_before);

        assert!(fork.isolated);
        begin_run(&base, "session-fork", "fork-local").unwrap();
        fs::write(Path::new(&fork.roots[0].worktree_path).join("fork.txt"), "isolated\n").unwrap();
        checkpoint_iteration(&base, "session-fork", "fork-local", "turn", Some("entry")).unwrap();
        let local = finish_run(&base, "session-fork", "fork-local", 3).unwrap();
        assert_eq!(local.status, "isolated");
        assert!(!local.merged && !local.synced && !root.join("fork.txt").exists());
        assert_eq!(main_commit(&repo).unwrap(), main_before);
        assert!(restore_checkpoint(&base, "session-fork", &cp1.checkpoint_id).is_err());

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

    #[test]
    fn standby_markers_prune_only_unclaimed_and_recover_stale_index_lock() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("shadow-base");
        let root = workspace(tmp.path(), "project");
        assert!(supports_roots(&base, std::slice::from_ref(&root)));
        assert!(!supports_roots(&base, &[tmp.path().to_path_buf()]));

        // Simulate a stale index.lock left behind before ensure_project runs:
        // V3 uses a private scratch index so stale repo.git/index.lock never blocks it.
        let repo = ensure_repo(&base, &root).unwrap();
        fs::write(repo.join("index.lock"), b"stale").unwrap();
        let commit = ensure_project(&base, &root).unwrap();
        assert!(!commit.is_empty());

        // Create two standby sessions: claim one, leave the other unclaimed.
        let orphan_file = tmp.path().join("orphan.jsonl");
        fs::write(&orphan_file, "{\"type\":\"session\",\"id\":\"orbit-standby-orphan\"}\n").unwrap();
        mark_standby_unclaimed(&base, "orbit-standby-claimed", None);
        let claimed = create_session(&base, "orbit-standby-claimed", std::slice::from_ref(&root)).unwrap();
        clear_standby_unclaimed(&base, "orbit-standby-claimed");

        mark_standby_unclaimed(&base, "orbit-standby-orphan", Some(&orphan_file));
        let orphan = create_session(&base, "orbit-standby-orphan", std::slice::from_ref(&root)).unwrap();

        prune_orphaned_standbys(&base);
        assert!(PathBuf::from(&claimed.roots[0].worktree_path).is_dir());
        assert!(get_session(&base, "orbit-standby-claimed").is_some());
        assert!(!PathBuf::from(&orphan.roots[0].worktree_path).exists());
        assert!(get_session(&base, "orbit-standby-orphan").is_none());
        assert!(!orphan_file.exists());
    }

    #[test]
    fn project_owners_map_persistent_worktrees_back_to_their_root() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("shadow-base");
        let root = workspace(tmp.path(), "project");
        let session = create_session(&base, "owner-map", std::slice::from_ref(&root)).unwrap();
        let canonical_root = canonical_root(&root).unwrap();
        let worktree = PathBuf::from(&session.roots[0].worktree_path);
        assert_eq!(owning_root(&base, &worktree), Some(canonical_root.clone()));
        assert_eq!(owning_root(&base, &canonical_root), None);
        let owners = project_owners(&base);
        assert!(owners.iter().any(|owner| {
            owner["cwd"].as_str() == Some(worktree.to_string_lossy().as_ref())
                && owner["project"].as_str() == Some(canonical_root.to_string_lossy().as_ref())
        }));
    }

    #[test]
    fn external_changes_merge_with_shadow_main_and_sync_without_losing_either_side() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("shadow-base");
        let root = workspace(tmp.path(), "project");
        fs::write(root.join("a.py"), "1\n").unwrap();
        fs::write(root.join("b.py"), "1\n").unwrap();
        let _session = create_session(&base, "session-a", std::slice::from_ref(&root)).unwrap();
        let repo = repo_for(&base, &canonical_root(&root).unwrap());

        // Make an agent change on Shadow Main but pretend its sync is still
        // outstanding: last-synced tree remains the original baseline.
        begin_run(&base, "session-a", "run-a").unwrap();
        fs::write(Path::new(&_session.roots[0].worktree_path).join("a.py"), "2\n").unwrap();
        checkpoint_iteration(&base, "session-a", "run-a", "turn", Some("entry")).unwrap();
        assert!(merge_run(&base, "session-a", "run-a").unwrap().merged);
        let run_tx = transaction_file(&base, "run-a");
        if run_tx.exists() { fs::remove_file(&run_tx).unwrap(); }
        let _ = git_repo_ok(&repo, &["update-ref", "-d", &transaction_ref("run-a")]);
        let main_before_external = main_commit(&repo).unwrap();

        // External user edits a different file in Original Workspace.
        fs::write(root.join("b.py"), "3\n").unwrap();
        crate::shadow_v3_watcher::force_full_scan(&root);
        let outcome = reconcile_workspace(&base, std::slice::from_ref(&root)).unwrap();
        assert_eq!(outcome.status, "updated", "{outcome:?}");
        assert!(outcome.conflict_files.is_empty());
        let main = main_commit(&repo).unwrap();
        assert_ne!(main, main_before_external);
        let main_tree = git_repo_ok(&repo, &["rev-parse", &format!("{main}^{{tree}}")]).unwrap();
        assert_eq!(git_repo_ok(&repo, &["show", &format!("{}:a.py", main_tree.trim())]).unwrap(), "2\n");
        assert_eq!(git_repo_ok(&repo, &["show", &format!("{}:b.py", main_tree.trim())]).unwrap(), "3\n");
        assert_eq!(fs::read_to_string(root.join("a.py")).unwrap(), "2\n");
        assert_eq!(fs::read_to_string(root.join("b.py")).unwrap(), "3\n");
        let message = git_repo_ok(&repo, &["log", "-1", "--format=%B", &main]).unwrap();
        assert!(message.contains("Origin: external"));
        assert!(message.contains("Transaction: external-"));
        assert!(!message.contains("Session:"));
        assert!(!message.contains("Run:"));

        // Self-generated sync events are deduplicated by generation + tree
        // comparison (clean, no new commit). Once the watcher settles, the
        // next reconciliation takes the fast path and skips all Git captures.
        let mut skipped: Option<ReconcileOutcome> = None;
        for _ in 0..80 {
            let outcome = reconcile_workspace(&base, std::slice::from_ref(&root)).unwrap();
            assert!(matches!(outcome.status.as_str(), "clean" | "skipped"), "{outcome:?}");
            if outcome.status == "skipped" {
                skipped = Some(outcome);
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
        assert!(skipped.is_some(), "watcher fast path never became fresh");
        assert_eq!(main_commit(&repo).unwrap(), main);
        assert_eq!(count_commits(&repo, MAIN_REF), 3, "baseline + agent merge + one external commit");
        let sync_state = read_json::<SyncState>(&sync_file(&base)).unwrap();
        let canonical_key = canonical_root(&root).unwrap().to_string_lossy().into_owned();
        assert_eq!(sync_state.roots.get(&canonical_key).map(String::as_str), Some(main_tree.trim()));
        assert_eq!(sync_state.commits.get(&canonical_key).map(String::as_str), Some(main.as_str()));
    }

    #[test]
    fn external_conflict_preserves_both_workspaces_until_user_resolves() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("shadow-base");
        let root = workspace(tmp.path(), "project");
        fs::write(root.join("a.txt"), "base\n").unwrap();
        let session = create_session(&base, "session-c", std::slice::from_ref(&root)).unwrap();
        let repo = repo_for(&base, &canonical_root(&root).unwrap());
        begin_run(&base, "session-c", "run-c").unwrap();
        fs::write(Path::new(&session.roots[0].worktree_path).join("a.txt"), "agent\n").unwrap();
        checkpoint_iteration(&base, "session-c", "run-c", "turn", Some("entry")).unwrap();
        assert!(merge_run(&base, "session-c", "run-c").unwrap().merged);
        let tx = transaction_file(&base, "run-c");
        if tx.exists() { fs::remove_file(&tx).unwrap(); }
        let _ = git_repo_ok(&repo, &["update-ref", "-d", &transaction_ref("run-c")]);
        let main_before = main_commit(&repo).unwrap();

        fs::write(root.join("a.txt"), "external\n").unwrap();
        crate::shadow_v3_watcher::force_full_scan(&root);
        let conflict = reconcile_workspace(&base, std::slice::from_ref(&root)).unwrap();
        assert_eq!(conflict.status, "conflict", "{conflict:?}");
        assert!(conflict.conflict_files.iter().any(|path| path.ends_with("a.txt")));
        assert_eq!(main_commit(&repo).unwrap(), main_before);
        assert_eq!(fs::read_to_string(root.join("a.txt")).unwrap(), "external\n");
        assert_eq!(external_conflicts(&base).len(), 1);
        assert!(transactions(&base).unwrap().is_empty());
        assert!(external_transactions(&base).unwrap().is_empty());

        // Resolving the original side to match Main clears the conflict.
        fs::write(root.join("a.txt"), "agent\n").unwrap();
        crate::shadow_v3_watcher::force_full_scan(&root);
        let resolved = reconcile_workspace(&base, std::slice::from_ref(&root)).unwrap();
        assert_eq!(resolved.status, "updated", "{resolved:?}");
        assert!(external_conflicts(&base).is_empty());
        assert_eq!(fs::read_to_string(root.join("a.txt")).unwrap(), "agent\n");
        assert_eq!(main_commit(&repo).unwrap(), main_before);
    }

    #[test]
    fn multi_root_external_reconcile_updates_all_roots_and_recovers_partial_transaction() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("shadow-base");
        let root_a = workspace(tmp.path(), "first");
        let root_b = workspace(tmp.path(), "second");
        fs::write(root_a.join("a.txt"), "one\n").unwrap();
        fs::write(root_b.join("a.txt"), "one\n").unwrap();
        let session = create_session(&base, "session-multi", &[root_a.clone(), root_b.clone()]).unwrap();
        let repo_a = repo_for(&base, &canonical_root(&root_a).unwrap());
        let repo_b = repo_for(&base, &canonical_root(&root_b).unwrap());
        let main_a = main_commit(&repo_a).unwrap();
        let main_b = main_commit(&repo_b).unwrap();
        fs::write(root_a.join("a.txt"), "external-a\n").unwrap();
        fs::write(root_b.join("a.txt"), "external-b\n").unwrap();
        crate::shadow_v3_watcher::force_full_scan(&root_a);
        crate::shadow_v3_watcher::force_full_scan(&root_b);
        let outcome = reconcile_workspace(&base, &[root_a.clone(), root_b.clone()]).unwrap();
        assert_eq!(outcome.status, "updated", "{outcome:?}");
        assert_ne!(main_commit(&repo_a).unwrap(), main_a);
        assert_ne!(main_commit(&repo_b).unwrap(), main_b);
        assert_eq!(fs::read_to_string(root_a.join("a.txt")).unwrap(), "external-a\n");
        assert_eq!(fs::read_to_string(root_b.join("a.txt")).unwrap(), "external-b\n");
        assert!(external_transactions(&base).unwrap().is_empty());
        assert!(transactions(&base).unwrap().is_empty());

        // Build a second external transaction by hand, apply only root A's
        // ref/sync, then replay recovery: it must finish root B without a
        // duplicate commit on root A.
        fs::write(root_a.join("a.txt"), "external-a-2\n").unwrap();
        fs::write(root_b.join("a.txt"), "external-b-2\n").unwrap();
        let tree_a = capture_tree_for_workspace(&repo_a, &root_a).unwrap();
        let tree_b = capture_tree_for_workspace(&repo_b, &root_b).unwrap();
        let old_a = main_commit(&repo_a).unwrap();
        let old_b = main_commit(&repo_b).unwrap();
        let new_a = commit_tree(&repo_a, &tree_a, Some(&old_a), "external crash test a").unwrap();
        let new_b = commit_tree(&repo_b, &tree_b, Some(&old_b), "external crash test b").unwrap();
        let transaction_id = "external-crash-replay";
        git_repo_ok(&repo_a, &["update-ref", &transaction_ref(transaction_id), &new_a]).unwrap();
        git_repo_ok(&repo_b, &["update-ref", &transaction_ref(transaction_id), &new_b]).unwrap();
        let old_tree_a = git_repo_ok(&repo_a, &["rev-parse", &format!("{old_a}^{{tree}}")]).unwrap().trim().to_string();
        let old_tree_b = git_repo_ok(&repo_b, &["rev-parse", &format!("{old_b}^{{tree}}")]).unwrap().trim().to_string();
        let transaction = ExternalMergeTransaction {
            kind: external_transaction_kind(),
            transaction_id: transaction_id.into(),
            updates: vec![
                ExternalRefUpdate { root: canonical_root(&root_a).unwrap().to_string_lossy().into_owned(), repo_dir: repo_a.to_string_lossy().into_owned(), old_main: old_a.clone(), new_main: new_a.clone(), base_tree: old_tree_a.clone(), original_tree: tree_a.clone(), target_tree: tree_a.clone() },
                ExternalRefUpdate { root: canonical_root(&root_b).unwrap().to_string_lossy().into_owned(), repo_dir: repo_b.to_string_lossy().into_owned(), old_main: old_b.clone(), new_main: new_b.clone(), base_tree: old_tree_b.clone(), original_tree: tree_b.clone(), target_tree: tree_b.clone() },
            ],
        };
        write_json(&external_transaction_file(&base, transaction_id), &transaction).unwrap();
        git_repo_ok(&repo_a, &["update-ref", MAIN_REF, &new_a, &old_a]).unwrap();
        let mut sync_state = read_json::<SyncState>(&sync_file(&base)).unwrap();
        sync_state.roots.insert(transaction.updates[0].root.clone(), tree_a.clone());
        sync_state.commits.insert(transaction.updates[0].root.clone(), new_a.clone());
        write_json(&sync_file(&base), &sync_state).unwrap();
        assert_eq!(recover_transactions(&base).unwrap(), 1);
        assert_eq!(main_commit(&repo_a).unwrap(), new_a);
        assert_eq!(main_commit(&repo_b).unwrap(), new_b);
        assert_eq!(fs::read_to_string(root_a.join("a.txt")).unwrap(), "external-a-2\n");
        assert_eq!(fs::read_to_string(root_b.join("a.txt")).unwrap(), "external-b-2\n");
        assert!(external_transactions(&base).unwrap().is_empty());
        let sync_state = read_json::<SyncState>(&sync_file(&base)).unwrap();
        assert_eq!(sync_state.commits.get(&transaction.updates[1].root).map(String::as_str), Some(new_b.as_str()));
        let _ = session;
    }

    #[test]
    fn run_start_aligns_clean_session_worktree_and_preserves_external_and_agent_changes() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("shadow-base");
        let root = workspace(tmp.path(), "project");
        let session = create_session(&base, "session-sync", std::slice::from_ref(&root)).unwrap();
        let worktree = PathBuf::from(&session.roots[0].worktree_path);
        let repo = repo_for(&base, &canonical_root(&root).unwrap());

        // External change lands while no run is active.
        fs::write(root.join("external.txt"), "from editor\n").unwrap();
        crate::shadow_v3_watcher::force_full_scan(&root);
        let reconciled = reconcile_workspace(&base, std::slice::from_ref(&root)).unwrap();
        assert_eq!(reconciled.status, "updated");

        // Reopening aligns the persistent worktree; Run Start picks up Main.
        let reopened = create_session(&base, "session-sync", std::slice::from_ref(&root)).unwrap();
        assert_eq!(reopened.roots[0].worktree_path, session.roots[0].worktree_path);
        assert_eq!(fs::read_to_string(worktree.join("external.txt")).unwrap(), "from editor\n");
        begin_run(&base, "session-sync", "run-sync").unwrap();
        fs::write(worktree.join("agent.txt"), "from agent\n").unwrap();
        checkpoint_iteration(&base, "session-sync", "run-sync", "turn", Some("entry")).unwrap();
        let finished = finish_run(&base, "session-sync", "run-sync", 3).unwrap();
        assert_eq!(finished.status, "completed", "{finished:?}");
        assert_eq!(fs::read_to_string(root.join("external.txt")).unwrap(), "from editor\n");
        assert_eq!(fs::read_to_string(root.join("agent.txt")).unwrap(), "from agent\n");
        assert_eq!(main_commit(&repo).unwrap(), load_run(&base, "session-sync", "run-sync").unwrap().roots[0].merged_main_commit.clone().unwrap());
    }

    #[test]
    fn external_changes_do_not_auto_update_isolated_fork() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("shadow-base");
        let root = workspace(tmp.path(), "project");
        let session = create_session(&base, "session-main", std::slice::from_ref(&root)).unwrap();
        let worktree = PathBuf::from(&session.roots[0].worktree_path);
        begin_run(&base, "session-main", "run-1").unwrap();
        fs::write(worktree.join("a.txt"), "one-agent\n").unwrap();
        let checkpoint = checkpoint_iteration(&base, "session-main", "run-1", "turn", None).unwrap();
        assert!(merge_run(&base, "session-main", "run-1").unwrap().merged);
        sync_run(&base, "session-main", "run-1").unwrap();

        let fork = fork_from_checkpoint(&base, "session-main", &checkpoint.checkpoint_id, "session-fork").unwrap();
        let fork_worktree = PathBuf::from(&fork.roots[0].worktree_path);
        assert_eq!(fs::read_to_string(fork_worktree.join("a.txt")).unwrap(), "one-agent\n");
        let main_before = main_commit(&repo_for(&base, &canonical_root(&root).unwrap())).unwrap();

        fs::write(root.join("b.txt"), "external\n").unwrap();
        crate::shadow_v3_watcher::force_full_scan(&root);
        let outcome = reconcile_workspace(&base, std::slice::from_ref(&root)).unwrap();
        assert_eq!(outcome.status, "updated");
        let repo = repo_for(&base, &canonical_root(&root).unwrap());
        assert_ne!(main_commit(&repo).unwrap(), main_before);
        assert_eq!(fs::read_to_string(fork_worktree.join("b.txt")).unwrap(), "two\n");
        assert_eq!(fs::read_to_string(root.join("b.txt")).unwrap(), "external\n");

        begin_run(&base, "session-fork", "fork-local").unwrap();
        fs::write(fork_worktree.join("fork.txt"), "isolated\n").unwrap();
        checkpoint_iteration(&base, "session-fork", "fork-local", "turn", Some("entry")).unwrap();
        let local = finish_run(&base, "session-fork", "fork-local", 3).unwrap();
        assert_eq!(local.status, "isolated");
        assert!(!root.join("fork.txt").exists());
        assert_eq!(fs::read_to_string(root.join("b.txt")).unwrap(), "external\n");
    }


    #[test]
    fn external_change_during_active_run_merges_with_agent_delta() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("shadow-base");
        let root = workspace(tmp.path(), "project");
        let session = create_session(&base, "session-busy", std::slice::from_ref(&root)).unwrap();
        let worktree = PathBuf::from(&session.roots[0].worktree_path);
        let repo = repo_for(&base, &canonical_root(&root).unwrap());
        begin_run(&base, "session-busy", "run-busy").unwrap();
        fs::write(worktree.join("agent.txt"), "agent\n").unwrap();
        fs::write(root.join("external.txt"), "external\n").unwrap();
        crate::shadow_v3_watcher::force_full_scan(&root);
        checkpoint_iteration(&base, "session-busy", "run-busy", "turn", Some("entry")).unwrap();
        let outcome = finish_run(&base, "session-busy", "run-busy", 3).unwrap();
        assert_eq!(outcome.status, "completed", "{outcome:?}");
        assert_eq!(fs::read_to_string(root.join("agent.txt")).unwrap(), "agent\n");
        assert_eq!(fs::read_to_string(root.join("external.txt")).unwrap(), "external\n");
        // Agent worktree is still isolated from Original until sync; after
        // finish its own file was synced through Main as well.
        assert_eq!(fs::read_to_string(worktree.join("external.txt")).unwrap_or_default(), "");
        let main = main_commit(&repo).unwrap();
        let main_tree = git_repo_ok(&repo, &["rev-parse", &format!("{main}^{{tree}}")]).unwrap();
        assert_eq!(git_repo_ok(&repo, &["show", &format!("{}:agent.txt", main_tree.trim())]).unwrap(), "agent\n");
        assert_eq!(git_repo_ok(&repo, &["show", &format!("{}:external.txt", main_tree.trim())]).unwrap(), "external\n");
    }

    #[test]
    fn external_conflict_with_active_run_is_repaired_by_same_session_and_run_id() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("shadow-base");
        let root = workspace(tmp.path(), "project");
        let session = create_session(&base, "session-repair", std::slice::from_ref(&root)).unwrap();
        let worktree = PathBuf::from(&session.roots[0].worktree_path);
        begin_run(&base, "session-repair", "run-shared").unwrap();
        fs::write(worktree.join("a.txt"), "agent\n").unwrap();
        fs::write(root.join("a.txt"), "external\n").unwrap();
        crate::shadow_v3_watcher::force_full_scan(&root);
        checkpoint_iteration(&base, "session-repair", "run-shared", "turn-1", Some("entry-1")).unwrap();
        let first = finish_run(&base, "session-repair", "run-shared", 3).unwrap();
        assert_eq!(first.status, "conflict", "{first:?}");
        assert!(first.message.as_deref().unwrap_or("").contains("MERGE_CONFLICT"));
        assert!(fs::read_to_string(worktree.join("a.txt")).unwrap().contains("<<<<<<<"));
        assert_eq!(fs::read_to_string(root.join("a.txt")).unwrap(), "external\n");

        fs::write(worktree.join("a.txt"), "external + agent\n").unwrap();
        checkpoint_iteration(&base, "session-repair", "run-shared", "turn-2", Some("entry-2")).unwrap();
        let second = finish_run(&base, "session-repair", "run-shared", 3).unwrap();
        assert_eq!(second.status, "completed", "{second:?}");
        assert_eq!(fs::read_to_string(root.join("a.txt")).unwrap(), "external + agent\n");
        assert_eq!(load_run(&base, "session-repair", "run-shared").unwrap().run_id, "run-shared");
    }


    #[test]
    fn pending_merge_sync_race_reconciles_external_change_and_finishes_idempotently() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("shadow-base");
        let root = workspace(tmp.path(), "project");
        let session = create_session(&base, "session-race", std::slice::from_ref(&root)).unwrap();
        let worktree = PathBuf::from(&session.roots[0].worktree_path);
        let repo = repo_for(&base, &canonical_root(&root).unwrap());
        begin_run(&base, "session-race", "run-race").unwrap();
        fs::write(worktree.join("a.txt"), "agent\n").unwrap();
        checkpoint_iteration(&base, "session-race", "run-race", "turn", Some("entry")).unwrap();
        assert!(merge_run(&base, "session-race", "run-race").unwrap().merged);

        // Original changes after Main merge but before Original sync.
        fs::write(root.join("b.txt"), "external-during-sync\n").unwrap();
        crate::shadow_v3_watcher::force_full_scan(&root);
        assert_eq!(recover_transactions(&base).unwrap(), 1);
        assert_eq!(recover_transactions(&base).unwrap(), 0);
        assert_eq!(fs::read_to_string(root.join("a.txt")).unwrap(), "agent\n");
        assert_eq!(fs::read_to_string(root.join("b.txt")).unwrap(), "external-during-sync\n");
        let run = load_run(&base, "session-race", "run-race").unwrap();
        assert_eq!(run.status, "completed");
        let main = main_commit(&repo).unwrap();
        let main_tree = git_repo_ok(&repo, &["rev-parse", &format!("{main}^{{tree}}")]).unwrap();
        assert_eq!(git_repo_ok(&repo, &["show", &format!("{}:a.txt", main_tree.trim())]).unwrap(), "agent\n");
        assert_eq!(git_repo_ok(&repo, &["show", &format!("{}:b.txt", main_tree.trim())]).unwrap(), "external-during-sync\n");
        assert!(transactions(&base).unwrap().is_empty());
        assert!(external_transactions(&base).unwrap().is_empty());
    }


    #[test]
    fn prewarm_temp_session_jsonl_is_cleaned_and_hidden_from_history() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("shadow-base");
        let root = workspace(tmp.path(), "project");
        let dir = tmp.path().join("sessions");
        fs::create_dir(&dir).unwrap();

        let temp_file = dir.join("orbit-standby-empty.jsonl");
        let header = json!({"type":"session","version":3,"id":"standby-empty","cwd":root});
        let model = json!({"type":"model_change","id":"m1","modelId":"fixture"});
        let thinking = json!({"type":"thinking_level_change","id":"t1","thinkingLevel":"medium"});
        fs::write(&temp_file, format!("{header}\n{model}\n{thinking}\n")).unwrap();
        mark_standby_unclaimed(&base, "standby-empty", Some(&temp_file));
        assert!(should_hide_prewarm_session(&base, "standby-empty", &temp_file));
        remove_empty_standby_session_file(&temp_file);
        assert!(!temp_file.exists(), "startup model/thinking metadata must not block cleanup");

        let claimed_file = dir.join("orbit-standby-claimed.jsonl");
        fs::write(&claimed_file, format!("{header}\n{model}\n{thinking}\n")).unwrap();
        let _session = create_session(&base, "standby-claimed", std::slice::from_ref(&root)).unwrap();
        mark_standby_unclaimed(&base, "standby-claimed", Some(&claimed_file));
        assert!(should_hide_prewarm_session(&base, "standby-claimed", &claimed_file));
        clear_standby_unclaimed(&base, "standby-claimed");
        assert!(!should_hide_prewarm_session(&base, "standby-claimed", &claimed_file));
        remove_empty_standby_session_file(&claimed_file);
        assert!(!claimed_file.exists());

        let orphan = dir.join("orbit-orphan.jsonl");
        fs::write(&orphan, format!("{header}\n{model}\n")).unwrap();
        assert!(should_hide_prewarm_session(&base, "standby-orphan", &orphan));
        let message = json!({"type":"message","id":"entry","timestamp":"2026-01-01T00:00:00Z","message":{"role":"user","content":[{"type":"text","text":"hello"}]}});
        fs::write(&orphan, format!("{header}\n{message}\n")).unwrap();
        assert!(!should_hide_prewarm_session(&base, "standby-orphan", &orphan));
        remove_empty_standby_session_file(&orphan);
        assert!(orphan.exists(), "a session containing a real message must never be treated as empty");
    }


    #[test]
    fn turn_changes_survive_later_notification_runs_without_edits() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("shadow-base");
        let root = workspace(tmp.path(), "project");
        let session = create_session(&base, "session-turn", std::slice::from_ref(&root)).unwrap();
        let worktree = PathBuf::from(&session.roots[0].worktree_path);
        let since_user_message = now_ms();
        std::thread::sleep(std::time::Duration::from_millis(3));
        begin_run(&base, "session-turn", "run-edit").unwrap();
        fs::write(worktree.join("a.txt"), "changed-by-subagent\n").unwrap();
        checkpoint_iteration(&base, "session-turn", "run-edit", "turn-1", Some("assistant-1")).unwrap();
        assert_eq!(finish_run(&base, "session-turn", "run-edit", 3).unwrap().status, "completed");

        // A delayed subagent notification starts a new Host Run after the
        // first Run already merged the edits; this Run changes nothing.
        std::thread::sleep(std::time::Duration::from_millis(3));
        begin_run(&base, "session-turn", "run-notification").unwrap();
        checkpoint_iteration(&base, "session-turn", "run-notification", "turn-1", Some("assistant-2")).unwrap();
        assert_eq!(finish_run(&base, "session-turn", "run-notification", 3).unwrap().status, "completed");
        let files = turn_changes_at(&base, "session-turn", since_user_message).unwrap();
        assert!(files.iter().any(|file| file.path.ends_with("a.txt") && file.additions >= 1), "{files:?}");

        // A later user turn with no edits starts a fresh card window and must
        // not show the previous turn's files.
        let next_user_message = now_ms();
        std::thread::sleep(std::time::Duration::from_millis(3));
        begin_run(&base, "session-turn", "run-noop").unwrap();
        checkpoint_iteration(&base, "session-turn", "run-noop", "turn-1", Some("assistant-3")).unwrap();
        assert_eq!(finish_run(&base, "session-turn", "run-noop", 3).unwrap().status, "completed");
        assert!(turn_changes_at(&base, "session-turn", next_user_message).unwrap().is_empty());
    }

    #[test]
    fn turn_changes_keep_edits_made_before_a_mid_run_user_message() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("shadow-base");
        let root = workspace(tmp.path(), "project");
        let session = create_session(&base, "session-midturn", std::slice::from_ref(&root)).unwrap();
        let worktree = PathBuf::from(&session.roots[0].worktree_path);
        let since_user_message = now_ms();
        std::thread::sleep(std::time::Duration::from_millis(3));
        begin_run(&base, "session-midturn", "run-edit").unwrap();
        fs::write(worktree.join("a.txt"), "edited-before-followup\n").unwrap();
        checkpoint_iteration(&base, "session-midturn", "run-edit", "turn-1", Some("assistant-1")).unwrap();
        // The user sends another message while the run is still working.
        std::thread::sleep(std::time::Duration::from_millis(3));
        let mid_run_user_message = now_ms();
        std::thread::sleep(std::time::Duration::from_millis(3));
        fs::write(worktree.join("b.txt"), "edited-after-followup\n").unwrap();
        checkpoint_iteration(&base, "session-midturn", "run-edit", "turn-1", Some("assistant-2")).unwrap();
        assert_eq!(finish_run(&base, "session-midturn", "run-edit", 3).unwrap().status, "completed");
        for since in [since_user_message, mid_run_user_message] {
            let files = turn_changes_at(&base, "session-midturn", since).unwrap();
            assert!(files.iter().any(|file| file.path.ends_with("a.txt")), "missing earlier edit: {files:?}");
            assert!(files.iter().any(|file| file.path.ends_with("b.txt")), "missing later edit: {files:?}");
        }
    }

    #[test]
    fn empty_v3_sessions_are_reclaimed_but_nonempty_sessions_stay() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("shadow-base");
        let root = workspace(tmp.path(), "project");
        let empty = create_session(&base, "empty-session", std::slice::from_ref(&root)).unwrap();
        let nonempty = create_session(&base, "nonempty-session", std::slice::from_ref(&root)).unwrap();
        let dir = tmp.path().join("sessions");
        fs::create_dir_all(&dir).unwrap();
        let header = json!({"type":"session","version":3,"id":"empty-session","cwd":root});
        let model = json!({"type":"model_change","id":"m1","modelId":"fixture"});
        let empty_file = dir.join("orbit-empty-session.jsonl");
        fs::write(&empty_file, format!("{header}\n{model}\n")).unwrap();
        cleanup_empty_session_file(&base, "empty-session", &empty_file);
        assert!(!empty_file.exists());
        assert!(get_session(&base, "empty-session").is_none());
        assert!(!PathBuf::from(&empty.roots[0].worktree_path).exists());

        let message = json!({"type":"message","id":"m","timestamp":"2026-01-01T00:00:00Z","message":{"role":"user","content":[{"type":"text","text":"hi"}]}});
        let nonempty_file = dir.join("orbit-nonempty-session.jsonl");
        fs::write(&nonempty_file, format!("{header}\n{message}\n")).unwrap();
        cleanup_empty_session_file(&base, "nonempty-session", &nonempty_file);
        assert!(nonempty_file.exists());
        assert!(get_session(&base, "nonempty-session").is_some());
        assert!(PathBuf::from(&nonempty.roots[0].worktree_path).is_dir());
    }

}
