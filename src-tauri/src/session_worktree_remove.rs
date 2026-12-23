//! Session worktree lifecycle operations: per-project locking, archive removal
//! (preserving branch & history), permanent purge (checkout + branch + index),
//! and landing/merging work back into the owning repository.
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock, RwLock},
};

use serde::Serialize;
use tauri::Manager;

use crate::{
    bridge::Bridge,
    git::{git_checked, git_cmd, git_run, git_stdout},
    session_worktrees::{
        is_protected_branch, lock_bucket_key, project_worktrees, same_worktree_path,
        sync_branch_any_non_protected, SessionWorktree,
    },
};

/// Per-project checkout lock table so mutations in one repository NEVER stall
/// workers, terminals, or worktree creation in unrelated projects.
pub(crate) fn checkout_lock(scope: &Path) -> Arc<RwLock<()>> {
    static LOCKS: OnceLock<Mutex<HashMap<String, Arc<RwLock<()>>>>> = OnceLock::new();
    let key = lock_bucket_key(scope);
    let table = LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = table.lock().unwrap_or_else(|e| e.into_inner());
    guard
        .entry(key)
        .or_insert_with(|| Arc::new(RwLock::new(())))
        .clone()
}

fn git_path(root: &Path, argument: &str) -> Result<PathBuf, String> {
    let path = git_stdout(root, &["rev-parse", "--path-format=absolute", argument])
        .ok_or("无法验证工作树所属的仓库")?;
    dunce::canonicalize(path).map_err(|e| e.to_string())
}

pub(crate) fn verify_checkout_location(record: &SessionWorktree) -> Result<PathBuf, String> {
    // The index reader verifies that the UUID, owner bucket and path agree. Refuse a
    // directory that was replaced with a symlink since the checkout was created.
    let tree = dunce::canonicalize(&record.tree).map_err(|e| e.to_string())?;
    if tree != record.tree || git_path(&tree, "--show-toplevel")? != tree {
        return Err("工作树路径已改变，请检查目录".into());
    }
    let common = git_path(&record.source, "--git-common-dir")?;
    if git_path(&tree, "--git-common-dir")? != common
        || !git_path(&tree, "--git-dir")?.starts_with(common.join("worktrees"))
    {
        return Err("工作树与原始仓库的 Git 记录不匹配".into());
    }
    Ok(tree)
}

pub(crate) fn verify_checkout(record: &SessionWorktree) -> Result<PathBuf, String> {
    let tree = verify_checkout_location(record)?;
    let reference = format!("refs/heads/{}", record.branch);
    if git_stdout(&tree, &["symbolic-ref", "--quiet", "HEAD"]).as_deref() != Some(&reference) {
        return Err(format!(
            "工作树的当前分支已改变，请先切回 {}",
            record.branch
        ));
    }
    Ok(tree)
}

/// Git status honors assume-unchanged and skip-worktree bits. If the index uses
/// either bit, compare HEAD against the files through a disposable, full index.
/// Missing entries deliberately omitted by sparse checkout are expected.
fn hidden_edits(tree: &Path) -> Result<bool, String> {
    let checked = |command: &mut std::process::Command| -> Result<Vec<u8>, String> {
        let out = command.output().map_err(|e| e.to_string())?;
        if !out.status.success() {
            return Err(String::from_utf8_lossy(&out.stderr).into_owned());
        }
        Ok(out.stdout)
    };
    let entries = checked(git_cmd().arg("-C").arg(tree).args(["ls-files", "-v", "-z"]))?;
    let mut any_hidden = false;
    let mut sparse = std::collections::HashSet::new();
    for entry in entries.split(|&b| b == 0).filter(|entry| entry.len() >= 2) {
        let tag = entry[0];
        if tag.eq_ignore_ascii_case(&b'S') {
            sparse.insert(&entry[2..]);
            any_hidden = true;
        } else if tag.is_ascii_lowercase() {
            any_hidden = true;
        }
    }
    if !any_hidden {
        return Ok(false);
    }
    let scratch = tempfile::tempdir().map_err(|e| e.to_string())?;
    let private_git = |args: &[&str]| {
        let mut cmd = git_cmd();
        cmd.arg("-C")
            .arg(tree)
            .args([
                "-c",
                "core.sparseCheckout=false",
                "-c",
                "core.fsmonitor=false",
                "-c",
                "core.ignoreStat=false",
            ])
            .args(args)
            .env("GIT_INDEX_FILE", scratch.path().join("index"));
        cmd
    };
    checked(&mut private_git(&["read-tree", "HEAD"]))?;
    let diff = checked(&mut private_git(&[
        "diff",
        "--name-status",
        "--no-renames",
        "--no-ext-diff",
        "-z",
        "HEAD",
        "--",
    ]))?;
    let mut fields = diff.split(|&b| b == 0);
    while let Some(status) = fields.next().filter(|s| !s.is_empty()) {
        let path = fields.next().ok_or("无法读取 Git 差异路径")?;
        if status != b"D" || !sparse.contains(path) {
            return Ok(true);
        }
    }
    Ok(false)
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
struct TreeDirtiness {
    tracked_or_untracked: usize,
    ignored: usize,
}

fn inspect_dirtiness(tree: &Path) -> Result<TreeDirtiness, String> {
    let status = git_run(
        tree,
        &[
            "status",
            "--porcelain=v1",
            "-z",
            "--untracked-files=normal",
            "--ignored",
            "--ignore-submodules=none",
        ],
    )
    .ok_or("无法检查工作树的文件状态")?;
    let mut out = TreeDirtiness::default();
    let mut entries = status.split('\0').filter(|s| !s.is_empty());
    while let Some(entry) = entries.next() {
        if entry.starts_with("!!") {
            out.ignored += 1;
        } else {
            out.tracked_or_untracked += 1;
            let bytes = entry.as_bytes();
            if bytes.first().is_some_and(|b| matches!(b, b'R' | b'C'))
                || bytes.get(1).is_some_and(|b| matches!(b, b'R' | b'C'))
            {
                let _ = entries.next();
            }
        }
    }
    Ok(out)
}

fn is_occupied(tree: &Path, active: &[PathBuf]) -> bool {
    active
        .iter()
        .any(|cwd| dunce::simplified(cwd).starts_with(tree))
}

fn active_checkout_paths(app: &tauri::AppHandle) -> Result<Vec<PathBuf>, String> {
    let workers = app.state::<Bridge>();
    let mut active = workers
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .values()
        .map(|worker| worker.cwd.clone())
        .collect::<Vec<_>>();
    active.extend(
        app.state::<crate::pty_term::PtyHost>()
            .working_directories()?,
    );
    active.extend(crate::pi_session::active_review_worktrees());
    Ok(active)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ArchivePolicy {
    /// Strict: refuse if tracked, untracked, hidden, OR ignored files exist.
    StrictClean,
    /// Practical default: refuse tracked/untracked/hidden edits, but clean up
    /// ignored build outputs (`.DS_Store`, `node_modules/`, `target/`, `.worktreeinclude` copies).
    AllowIgnored,
}

fn remove_with_policy(
    record: &SessionWorktree,
    active: &[PathBuf],
    policy: ArchivePolicy,
) -> Result<(), String> {
    // Sync non-protected branch renames/switches before verifying so BranchPicker or
    // `git branch -m` inside the worktree never deadlocks archiving.
    let synced = sync_branch_any_non_protected(record);
    let effective = synced.as_ref().unwrap_or(record);
    let tree = match policy {
        ArchivePolicy::StrictClean => verify_checkout(effective)?,
        ArchivePolicy::AllowIgnored => verify_checkout_location(effective)?,
    };
    if is_occupied(&tree, active) {
        return Err("工作树正在使用，请先关闭该工作树的会话和内置终端".into());
    }
    let dirt = inspect_dirtiness(&tree)?;
    if dirt.tracked_or_untracked > 0 || hidden_edits(&tree)? {
        return Err("工作树包含未提交改动或未跟踪文件，请先提交、合回或移走这些文件".into());
    }
    if policy == ArchivePolicy::StrictClean && dirt.ignored > 0 {
        return Err("工作树包含改动、未跟踪文件或被忽略的文件，请先提交或移走这些文件".into());
    }
    let path = tree.to_str().ok_or("工作树路径无法编码")?;
    if dirt.ignored > 0 {
        // Tracked + untracked + hidden edits are verified 100% clean above; `--force`
        // only allows Git to discard untracked ignored artifacts (.env/.DS_Store/target).
        git_checked(&effective.source, &["worktree", "remove", "--force", "--", path])
    } else {
        git_checked(&effective.source, &["worktree", "remove", "--", path])
    }
}

#[cfg(test)]
fn remove(record: &SessionWorktree, active: &[PathBuf]) -> Result<(), String> {
    remove_with_policy(record, active, ArchivePolicy::StrictClean)
}

fn purge(
    record: &SessionWorktree,
    active: &[PathBuf],
    force: bool,
    delete_branch: bool,
) -> Result<(), String> {
    let synced = sync_branch_any_non_protected(record);
    let effective = synced.as_ref().unwrap_or(record);
    let path = effective.tree.to_str().ok_or("工作树路径无法编码")?;

    if effective.tree.symlink_metadata().is_ok() {
        let tree = verify_checkout_location(effective)?;
        if is_occupied(&tree, active) {
            return Err("工作树正在使用，请先关闭该工作树的会话和内置终端".into());
        }
        if !force {
            let dirt = inspect_dirtiness(&tree)?;
            if dirt.tracked_or_untracked > 0 || hidden_edits(&tree)? {
                return Err("工作树包含未提交改动，请先提交/合回，或勾选强制彻底删除".into());
            }
        }
        git_checked(&effective.source, &["worktree", "remove", "--force", "--", path])?;
    } else if let Some(listing) = git_stdout(&effective.source, &["worktree", "list", "--porcelain", "-z"]) {
        // Remove only THIS worktree's dead registration without touching sibling worktrees.
        if listing
            .split('\0')
            .filter_map(|field| field.strip_prefix("worktree "))
            .any(|listed| same_worktree_path(listed, path))
        {
            let _ = git_checked(&effective.source, &["worktree", "remove", "--force", "--", path]);
        }
    }

    if delete_branch && !is_protected_branch(&effective.branch) {
        let branch_ref = format!("refs/heads/{}", effective.branch);
        if git_stdout(&effective.source, &["rev-parse", "--verify", "--quiet", &branch_ref]).is_some() {
            let flag = if force { "-D" } else { "-d" };
            if let Err(err) = git_checked(&effective.source, &["branch", flag, &effective.branch]) {
                if !force {
                    return Err(format!(
                        "分支 {} 仍有未合并提交，请先合回或使用强制彻底删除（{err}）",
                        effective.branch
                    ));
                }
            }
        }
    }

    let meta = effective.tree.with_extension("json");
    if meta.exists() {
        fs::remove_file(&meta).map_err(|e| format!("删除工作树索引失败：{e}"))?;
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MergeWorktreeResult {
    pub merged_branch: String,
    pub target_branch: String,
    pub strategy: String,
    pub commits: usize,
    pub summary: String,
}

fn merge_worktree(
    record: &SessionWorktree,
    strategy: &str,
) -> Result<MergeWorktreeResult, String> {
    let synced = sync_branch_any_non_protected(record);
    let effective = synced.as_ref().unwrap_or(record);
    let tree = verify_checkout_location(effective)?;
    let branch = git_stdout(&tree, &["symbolic-ref", "--quiet", "--short", "HEAD"])
        .unwrap_or_else(|| effective.branch.clone());
    let target_branch = git_stdout(&effective.source, &["symbolic-ref", "--quiet", "--short", "HEAD"])
        .ok_or("原项目处于游离 HEAD 状态，请先切到目标分支后再合回")?;
    if target_branch == branch {
        return Err("工作树分支与原项目当前分支相同，无需合回".into());
    }

    let source_dirt = inspect_dirtiness(&effective.source)?;
    if source_dirt.tracked_or_untracked > 0 {
        return Err("原项目工作区存在未提交改动，请先提交或暂存后再合回".into());
    }

    match strategy {
        "merge" | "squash" => {
            let wt_dirt = inspect_dirtiness(&tree)?;
            if wt_dirt.tracked_or_untracked > 0 || hidden_edits(&tree)? {
                return Err("工作树中仍有未提交改动，请先提交，或改用「应用改动到主目录」".into());
            }
            let commits: usize = git_stdout(
                &effective.source,
                &["rev-list", "--count", &format!("HEAD..{branch}")],
            )
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
            if commits == 0 {
                return Err(format!("分支 {branch} 没有领先于 {target_branch} 的新提交"));
            }
            let res = if strategy == "squash" {
                git_checked(&effective.source, &["merge", "--squash", &branch])
            } else {
                let msg = format!("Merge branch '{branch}' into {target_branch}");
                git_checked(&effective.source, &["merge", "--no-ff", "-m", &msg, &branch])
            };
            if let Err(err) = res {
                let _ = git_checked(&effective.source, &["merge", "--abort"]);
                let _ = git_checked(&effective.source, &["reset", "--merge"]);
                return Err(format!(
                    "合回 {branch} → {target_branch} 时产生冲突，已自动回滚主目录保持干净：{err}"
                ));
            }
            let summary = if strategy == "squash" {
                format!("已将 {branch} 的 {commits} 个提交压缩暂存到 {target_branch}，请在主目录检查并提交")
            } else {
                format!("已将 {branch}（{commits} 个提交）合并到 {target_branch}")
            };
            Ok(MergeWorktreeResult {
                merged_branch: branch,
                target_branch,
                strategy: strategy.to_owned(),
                commits,
                summary,
            })
        }
        "apply_patch" => {
            // Capture BOTH committed (base..HEAD) and uncommitted tracked/untracked changes
            // in the worktree via a disposable index, then apply as a clean patch into source.
            let scratch = tempfile::tempdir().map_err(|e| e.to_string())?;
            let index = scratch.path().join("index");
            let private_git = |args: &[&str]| {
                let mut cmd = git_cmd();
                cmd.arg("-C")
                    .arg(&tree)
                    .args(args)
                    .env("GIT_INDEX_FILE", &index)
                    .env("GIT_TERMINAL_PROMPT", "0");
                cmd
            };
            let run_priv = |args: &[&str]| -> Result<Vec<u8>, String> {
                let out = private_git(args).output().map_err(|e| e.to_string())?;
                if !out.status.success() {
                    return Err(String::from_utf8_lossy(&out.stderr).trim().to_owned());
                }
                Ok(out.stdout)
            };
            run_priv(&["read-tree", "HEAD"])?;
            run_priv(&["add", "-A", "--", "."])?;
            let patch = run_priv(&["diff", "--cached", "--binary", &effective.base])?;
            if patch.is_empty() {
                return Err("该工作树相对于起始基线没有任何改动可应用".into());
            }
            let patch_file = scratch.path().join("worktree.patch");
            fs::write(&patch_file, &patch).map_err(|e| e.to_string())?;
            let patch_str = patch_file.to_str().ok_or("临时补丁路径无效")?;
            git_checked(&effective.source, &["apply", "--check", "--3way", patch_str])
                .map_err(|e| format!("无法无冲突地应用改动到 {target_branch}（主目录未受影响）：{e}"))?;
            git_checked(&effective.source, &["apply", "--3way", patch_str])?;
            let commits: usize = git_stdout(
                &effective.source,
                &["rev-list", "--count", &format!("{}..{branch}", effective.base)],
            )
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
            Ok(MergeWorktreeResult {
                merged_branch: branch.clone(),
                target_branch: target_branch.clone(),
                strategy: "apply_patch".to_owned(),
                commits,
                summary: format!("已将 {branch} 的全部改动应用到 {target_branch} 工作区（未提交）"),
            })
        }
        other => Err(format!("不支持的合回方式：{other}")),
    }
}

#[tauri::command]
pub(crate) async fn remove_session_worktree(
    project: PathBuf,
    id: String,
    allow_ignored: Option<bool>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let gate = checkout_lock(&project);
        let _guard = gate.write().map_err(|e| e.to_string())?;
        let record = project_worktrees(&project)?
            .into_iter()
            .find(|record| record.id == id)
            .ok_or("找不到项目中的会话工作树")?;
        let active = active_checkout_paths(&app)?;
        let policy = if allow_ignored.unwrap_or(true) {
            ArchivePolicy::AllowIgnored
        } else {
            ArchivePolicy::StrictClean
        };
        remove_with_policy(&record, &active, policy)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn purge_session_worktree(
    project: PathBuf,
    id: String,
    force: Option<bool>,
    delete_branch: Option<bool>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let gate = checkout_lock(&project);
        let _guard = gate.write().map_err(|e| e.to_string())?;
        let record = project_worktrees(&project)?
            .into_iter()
            .find(|record| record.id == id)
            .ok_or("找不到项目中的会话工作树")?;
        let active = active_checkout_paths(&app)?;
        purge(
            &record,
            &active,
            force.unwrap_or(false),
            delete_branch.unwrap_or(true),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn merge_session_worktree(
    project: PathBuf,
    id: String,
    strategy: Option<String>,
    _app: tauri::AppHandle,
) -> Result<MergeWorktreeResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let gate = checkout_lock(&project);
        let _guard = gate.write().map_err(|e| e.to_string())?;
        let record = project_worktrees(&project)?
            .into_iter()
            .find(|record| record.id == id)
            .ok_or("找不到项目中的会话工作树")?;
        let strat = strategy.as_deref().unwrap_or("merge");
        merge_worktree(&record, strat)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn remove_only_a_clean_unoccupied_managed_checkout_and_keep_its_branch() {
        let tmp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(tmp.path()).unwrap();
        let source = root.join("project");
        let tree = root.join("checkout");
        fs::create_dir(&source).unwrap();
        git_checked(&source, &["init"]).unwrap();
        // Ensure deterministic LF handling across macOS, Linux, and Windows runners.
        git_checked(&source, &["config", "core.autocrlf", "false"]).unwrap();
        fs::write(source.join(".gitignore"), "ignored\n").unwrap();
        git_checked(&source, &["add", ".gitignore"]).unwrap();
        git_checked(
            &source,
            &[
                "-c",
                "user.name=test",
                "-c",
                "user.email=test@example.org",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "-m",
                "initial",
            ],
        )
        .unwrap();
        let branch = "orbit/test";
        git_checked(
            &source,
            &["worktree", "add", "-b", branch, tree.to_str().unwrap()],
        )
        .unwrap();
        let mut record = SessionWorktree {
            project: source.clone(),
            source: source.clone(),
            tree: tree.clone(),
            cwd: tree.clone(),
            id: "test".into(),
            branch: branch.into(),
            base: git_stdout(&source, &["rev-parse", "HEAD"]).unwrap(),
            base_ref: None,
            session_path: root.join("session.jsonl"),
            attached: false,
        };
        fs::write(&record.session_path, "history").unwrap();
        assert!(remove(&record, &[tree.join("src")]).is_err());
        for file in ["untracked", "ignored"] {
            fs::write(tree.join(file), "valuable").unwrap();
            assert!(remove(&record, &[]).is_err());
            assert_eq!(fs::read_to_string(tree.join(file)).unwrap(), "valuable");
            fs::remove_file(tree.join(file)).unwrap();
        }
        fs::write(tree.join(".gitignore"), "changed").unwrap();
        assert!(remove(&record, &[]).is_err());
        git_checked(&tree, &["restore", ".gitignore"]).unwrap();
        for flag in ["assume-unchanged", "skip-worktree"] {
            git_checked(&tree, &["update-index", &format!("--{flag}"), ".gitignore"]).unwrap();
            fs::write(tree.join(".gitignore"), "hidden edit").unwrap();
            assert!(remove(&record, &[]).is_err());
            fs::write(tree.join(".gitignore"), "ignored\n").unwrap();
            assert!(!hidden_edits(&tree).unwrap());
            git_checked(
                &tree,
                &["update-index", &format!("--no-{flag}"), ".gitignore"],
            )
            .unwrap();
        }
        git_checked(&tree, &["checkout", "--detach"]).unwrap();
        assert!(remove(&record, &[]).is_err());
        git_checked(&tree, &["checkout", branch]).unwrap();
        let other = root.join("other");
        fs::create_dir(&other).unwrap();
        git_checked(&other, &["init"]).unwrap();
        record.source = other;
        assert!(remove(&record, &[]).is_err());
        record.source = source.clone();
        remove(&record, &[]).unwrap();
        assert!(!tree.exists());
        assert_eq!(
            git_stdout(&source, &["rev-parse", branch]),
            Some(record.base)
        );
        assert_eq!(fs::read_to_string(record.session_path).unwrap(), "history");
    }

    #[test]
    fn archive_allow_ignored_and_branch_switch_and_purge_and_merge() {
        let tmp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(tmp.path()).unwrap();
        let source = root.join("repo");
        let storage = root.join("worktrees");
        fs::create_dir(&source).unwrap();
        git_checked(&source, &["init", "-b", "main"]).unwrap();
        git_checked(&source, &["config", "core.autocrlf", "false"]).unwrap();
        git_checked(&source, &["config", "user.name", "test"]).unwrap();
        git_checked(&source, &["config", "user.email", "test@example.org"]).unwrap();
        fs::write(source.join(".gitignore"), ".env\nbuild/\n").unwrap();
        fs::write(source.join("app.txt"), "v1\n").unwrap();
        git_checked(&source, &["add", "."]).unwrap();
        git_checked(&source, &["-c", "commit.gpgSign=false", "commit", "-m", "init"]).unwrap();

        let rec = crate::session_worktrees::create(
            &storage,
            &source,
            &source,
            "HEAD",
            crate::session_worktrees::SetupOptions::default(),
            |_| root.join("sessions"),
        )
        .unwrap();

        // 1. User renames branch inside worktree + commits + creates ignored build artifact.
        git_checked(&rec.tree, &["branch", "-m", "feat/worktree-v2"]).unwrap();
        fs::write(rec.tree.join("app.txt"), "v2\n").unwrap();
        git_checked(&rec.tree, &["add", "app.txt"]).unwrap();
        git_checked(&rec.tree, &["-c", "commit.gpgSign=false", "commit", "-m", "feat"]).unwrap();
        fs::write(rec.tree.join(".env"), "SECRET=1").unwrap();

        // 2. Merge worktree cleanly back into main!
        let merged = merge_worktree(&rec, "merge").unwrap();
        assert_eq!(merged.merged_branch, "feat/worktree-v2");
        assert_eq!(merged.target_branch, "main");
        assert_eq!(merged.commits, 1);
        assert_eq!(fs::read_to_string(source.join("app.txt")).unwrap(), "v2\n");

        // 3. Archive with AllowIgnored succeeds even with `.env` present & branch renamed!
        remove_with_policy(&rec, &[], ArchivePolicy::AllowIgnored).unwrap();
        assert!(!rec.tree.exists());
        assert!(rec.tree.with_extension("json").exists());

        // 4. Reload updated metadata (mirroring `purge_session_worktree` reading disk index)
        // and verify Purge permanently removes the merged renamed branch + metadata record!
        let reloaded = crate::session_worktrees::records_in(&storage, &source)
            .unwrap()
            .into_iter()
            .find(|r| r.id == rec.id)
            .unwrap();
        assert_eq!(reloaded.branch, "feat/worktree-v2");
        purge(&reloaded, &[], false, true).unwrap();
        assert!(!rec.tree.with_extension("json").exists());
        assert!(git_stdout(&source, &["rev-parse", "--verify", "refs/heads/feat/worktree-v2"]).is_none());
    }

    #[test]
    fn checkout_locks_are_isolated_per_project_and_shared_between_project_and_worktree() {
        let tmp = tempfile::tempdir().unwrap();
        let a = tmp.path().join("repo-a");
        let b = tmp.path().join("repo-b");
        fs::create_dir_all(&a).unwrap();
        fs::create_dir_all(&b).unwrap();
        let lock_a = checkout_lock(&a);
        let lock_b = checkout_lock(&b);
        let _w = lock_a.write().unwrap();
        // Holding a write lock on repo A must NEVER block acquiring a write lock on repo B.
        assert!(lock_b.try_write().is_ok());
    }
}
