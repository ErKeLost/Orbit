//! Session checkout ownership lives outside the repository. Pi still stores the
//! transcript in its normal per-cwd directory and runs every tool in that cwd.
mod changes;
mod fetch;
mod include;

use crate::git::{git_checked, git_run, git_stdout};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
};
use uuid::Uuid;

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SessionWorktree {
    pub id: String,
    pub project: PathBuf,
    pub source: PathBuf,
    pub tree: PathBuf,
    pub cwd: PathBuf,
    pub branch: String,
    pub base: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_ref: Option<String>,
    pub session_path: PathBuf,
    /// True when this worktree is mounted as an auxiliary extra-root for another project's session
    /// (it has no standalone Pi conversation of its own and must not create or list ghost sessions).
    #[serde(default, skip_serializing_if = "is_false")]
    pub attached: bool,
}

fn canonical(path: &Path) -> Result<PathBuf, String> {
    dunce::canonicalize(path).map_err(|error| format!("无法打开目录 {}：{error}", path.display()))
}

pub(crate) fn storage() -> Result<PathBuf, String> {
    Ok(crate::sessions::agent_dir()?.join("worktrees"))
}

/// Stable per-project shard key for `session_worktree_remove::checkout_lock`.
/// Both `<storage>/<bucket_hex>/<uuid>/...` and `<project>` map to the exact same key
/// in O(1) without spawning Git or reading metadata files.
pub(crate) fn lock_bucket_key(path: &Path) -> String {
    let normalized = dunce::canonicalize(path).unwrap_or_else(|_| dunce::simplified(path).to_path_buf());
    if let Ok(root) = storage() {
        let root_norm = dunce::canonicalize(&root).unwrap_or(root);
        if let Ok(rel) = normalized.strip_prefix(&root_norm) {
            if let Some(std::path::Component::Normal(first)) = rel.components().next() {
                return first.to_string_lossy().into_owned();
            }
        }
    }
    let key_str = normalize_worktree_compare_path(&normalized.to_string_lossy());
    #[cfg(windows)]
    let key_bytes = key_str.to_ascii_lowercase();
    #[cfg(not(windows))]
    let key_bytes = key_str;
    format!("{:x}", Sha256::digest(key_bytes.as_bytes()))
}

fn bucket(storage: &Path, project: &Path) -> PathBuf {
    storage.join(format!(
        "{:x}",
        Sha256::digest(project.as_os_str().as_encoded_bytes())
    ))
}

fn valid_branch_slug(slug: &str) -> bool {
    !slug.is_empty()
        && slug.len() <= 64
        && !slug.starts_with('-')
        && !slug.ends_with('-')
        && !slug.contains("--")
        && slug
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

/// 保护共享基线分支：任务工作树绝不能被重命名或同步成公共集成/发版分支。
pub(crate) fn is_protected_branch(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "main" | "master" | "dev" | "develop" | "alpha" | "beta" | "staging" | "head"
    ) || lower.starts_with("release/")
}

/// 校验合规的任务分支名（兼容 `orbit/<uuid>`、`feat/xxx`、`fix/xxx`、`hotfix/xxx` 或三词连字符规范）。
pub(crate) fn valid_task_branch(name: &str) -> bool {
    if name.is_empty()
        || name.len() > 120
        || name.starts_with('-')
        || name.starts_with('/')
        || name.ends_with('/')
        || name.ends_with('.')
        || name == "@"
        || name.contains("..")
        || name.contains("@{")
        || name.contains('\\')
        || is_protected_branch(name)
    {
        return false;
    }
    if name
        .chars()
        .any(|c| c.is_ascii_control() || c.is_whitespace() || "~^:?*[".contains(c))
    {
        return false;
    }
    name.split('/')
        .all(|part| !part.is_empty() && !part.starts_with('.') && !part.ends_with(".lock"))
}

fn read_record(meta: &Path) -> Option<SessionWorktree> {
    if !meta.symlink_metadata().ok()?.is_file() {
        return None;
    }
    let record: SessionWorktree = serde_json::from_slice(&fs::read(meta).ok()?).ok()?;
    let id = Uuid::parse_str(&record.id).ok()?;
    let valid_branch = record.branch == format!("orbit/{id}")
        || record
            .branch
            .strip_prefix("orbit/")
            .is_some_and(valid_branch_slug)
        || valid_task_branch(&record.branch);
    (record.id == id.to_string()
        && record.tree == meta.with_extension("")
        && record.tree.file_name()?.to_str()? == record.id
        && valid_branch
        && record.cwd.starts_with(&record.tree)
        && !record
            .cwd
            .components()
            .any(|p| matches!(p, std::path::Component::ParentDir)))
    .then_some(record)
}

fn tree_for_path(storage: &Path, path: &Path) -> Option<PathBuf> {
    let mut parts = path.strip_prefix(storage).ok()?.components();
    Some(storage.join(parts.next()?).join(parts.next()?))
}

fn indexed_tree(storage: &Path, tree: &Path) -> Option<SessionWorktree> {
    read_record(&tree.with_extension("json"))
        .filter(|record| tree.parent() == Some(bucket(storage, &record.project).as_path()))
}

fn owner(storage: &Path, path: &Path) -> PathBuf {
    tree_for_path(storage, path)
        .and_then(|tree| indexed_tree(storage, &tree))
        .map_or_else(|| path.to_owned(), |record| record.project)
}

pub(crate) fn verify_worker_cwd(requested: &Path, resolved: &Path) -> Result<(), String> {
    let storage = storage()?;
    if !storage.exists() {
        return Ok(());
    }
    let storage = canonical(&storage)?;
    // Legacy subagent worktrees lived under `<storage>/subagents/<slug>-<id>` without
    // session_worktrees JSON metadata; allow opening them without false rejection.
    let legacy_subagents = storage.join("subagents");
    if dunce::simplified(requested).starts_with(&legacy_subagents)
        || dunce::simplified(resolved).starts_with(&legacy_subagents)
    {
        return Ok(());
    }
    let tree = tree_for_path(&storage, dunce::simplified(requested))
        .or_else(|| tree_for_path(&storage, dunce::simplified(resolved)));
    if let Some(tree) = tree {
        let record =
            indexed_tree(&storage, &tree).ok_or("工作树记录缺失，请在原项目中检查独立会话")?;
        if !dunce::simplified(resolved).starts_with(&record.tree) {
            return Err("工作目录已移出独立工作树".into());
        }
        crate::session_worktree_remove::verify_checkout_location(&record)?;
    }
    Ok(())
}

/// Look up the managed `SessionWorktree` owning `cwd` (if `cwd` lies inside a managed checkout).
pub(crate) fn find_worktree_for_cwd(cwd: &Path) -> Option<SessionWorktree> {
    let storage = storage().ok()?;
    if !storage.exists() {
        return None;
    }
    let storage = canonical(&storage).ok()?;
    let resolved = dunce::canonicalize(cwd).unwrap_or_else(|_| dunce::simplified(cwd).to_path_buf());
    let tree = tree_for_path(&storage, &resolved)?;
    indexed_tree(&storage, &tree)
}

/// Persist the checkout's actual Git branch into `<tree>.json` whenever the user or an agent
/// switches/renames branches inside a managed worktree (ignoring protected shared branches).
pub(crate) fn sync_branch_for_cwd(cwd: &Path) {
    if let Some(record) = find_worktree_for_cwd(cwd) {
        let _ = sync_branch_any_non_protected(&record);
    }
}

/// Sync `<tree>.json` to the checkout's current non-protected symbolic branch (even if the user
/// switched to another local topic branch via BranchPicker).
pub(crate) fn sync_branch_any_non_protected(record: &SessionWorktree) -> Option<SessionWorktree> {
    let tree = crate::session_worktree_remove::verify_checkout_location(record).ok()?;
    let current = git_stdout(&tree, &["symbolic-ref", "--quiet", "--short", "HEAD"])?;
    if current == record.branch || !valid_task_branch(&current) {
        return None;
    }
    let mut updated = record.clone();
    updated.branch = current;
    write_replace(&record.tree.with_extension("json"), &updated).ok()?;
    Some(updated)
}

/// Atomically tear down a freshly-created worktree (checkout + ref + json + session file)
/// when a downstream step (e.g. fork JSONL write or multi-root task save) fails.
pub(crate) fn rollback_created(record: &SessionWorktree) {
    if !record.session_path.as_os_str().is_empty() {
        let _ = fs::remove_file(&record.session_path);
    }
    let _ = fs::remove_file(record.tree.with_extension("json"));
    if let Some(path) = record.tree.to_str() {
        if git_checked(&record.source, &["worktree", "remove", "--force", "--", path]).is_err()
            && record.tree.exists()
        {
            let _ = fs::remove_dir_all(&record.tree);
        }
    }
    if !is_protected_branch(&record.branch) {
        let reference = format!("refs/heads/{}", record.branch);
        let _ = git_checked(&record.source, &["update-ref", "-d", &reference, &record.base]);
    }
}

/// Prune an auxiliary worktree that received zero commits, zero tracked/untracked changes,
/// and kept its original branch name. Returns `true` when cleaned up.
pub(crate) fn prune_if_untouched(record: &SessionWorktree) -> bool {
    if record.base.is_empty() || is_protected_branch(&record.branch) {
        return false;
    }
    let Ok(tree) = crate::session_worktree_remove::verify_checkout_location(record) else {
        return false;
    };
    let Some(current_branch) = git_stdout(&tree, &["symbolic-ref", "--quiet", "--short", "HEAD"]) else {
        return false;
    };
    if current_branch != record.branch {
        return false;
    }
    let Some(head) = git_stdout(&tree, &["rev-parse", "--verify", "HEAD^{commit}"]) else {
        return false;
    };
    if head != record.base {
        return false;
    }
    let Some(status) = git_run(
        &tree,
        &[
            "status",
            "--porcelain=v1",
            "-z",
            "--untracked-files=normal",
            "--ignore-submodules=none",
        ],
    ) else {
        return false;
    };
    if !status.is_empty() {
        return false;
    }
    rollback_created(record);
    true
}

pub(crate) fn project_worktrees(project: &Path) -> Result<Vec<SessionWorktree>, String> {
    records_in(&storage()?, project)
}

/// Project navigation needs only the checkout cwd and owning project. Restore
/// both from the same validated records used to open sessions after restart.
pub(crate) fn project_owners() -> Result<Vec<serde_json::Value>, String> {
    let storage = storage()?;
    if !storage.exists() {
        return Ok(Vec::new());
    }
    let storage = canonical(&storage)?;
    let mut owners = Vec::new();
    for group in fs::read_dir(&storage).map_err(|e| e.to_string())?.flatten() {
        if !group.file_type().is_ok_and(|ty| ty.is_dir()) {
            continue;
        }
        for entry in fs::read_dir(group.path()).map_err(|e| e.to_string())?.flatten() {
            let meta = entry.path();
            if meta.extension().is_some_and(|ext| ext == "json") {
                if let Some(record) = indexed_tree(&storage, &meta.with_extension("")) {
                    owners.push(serde_json::json!({ "cwd": record.cwd, "project": record.project }));
                }
            }
        }
    }
    Ok(owners)
}

pub(crate) fn records_in(storage: &Path, project: &Path) -> Result<Vec<SessionWorktree>, String> {
    // A newly installed app has no index yet.
    if !storage.exists() {
        return Ok(vec![]);
    }
    let storage = canonical(storage)?;
    let project = canonical(project)?;
    let owner = owner(&storage, &project);
    let dir = bucket(&storage, &owner);
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => return Err(e.to_string()),
    };
    let mut records = Vec::new();
    for entry in entries {
        let path = entry.map_err(|e| e.to_string())?.path();
        if path.extension().is_some_and(|ext| ext == "json") {
            if let Some(record) = read_record(&path).filter(|record| record.project == owner) {
                records.push(record);
            }
        }
    }
    records.sort_by(|left, right| left.id.cmp(&right.id));
    Ok(records)
}

fn write_replace(path: &Path, value: &impl Serialize) -> Result<(), String> {
    let mut tmp = tempfile::NamedTempFile::new_in(path.parent().ok_or("无效的会话路径")?)
        .map_err(|e| e.to_string())?;
    serde_json::to_writer(&mut tmp, value).map_err(|e| e.to_string())?;
    tmp.as_file().sync_all().map_err(|e| e.to_string())?;
    tmp.persist(path).map_err(|e| e.error.to_string())?;
    Ok(())
}

/// 将独立工作树的当前分支按仓库规范（如 `uniapp.md` 规定的 `fix/xxx` 或连字符短名）原子重命名并同步索引元数据。
pub(crate) fn relabel_branch(record: &SessionWorktree, new_branch: &str) -> Result<SessionWorktree, String> {
    let target = new_branch.trim();
    if !valid_task_branch(target) {
        return Err(format!("任务分支名不合法或属于受保护基线分支：{target}"));
    }
    let tree = crate::session_worktree_remove::verify_checkout_location(record)?;
    let current = git_stdout(&tree, &["symbolic-ref", "--quiet", "--short", "HEAD"])
        .ok_or("工作树处于游离 HEAD 状态，无法重命名分支")?;
    if !valid_task_branch(&current) {
        return Err(format!("工作树当前位于受保护或非任务分支（{current}），禁止重命名"));
    }
    if !record.branch.is_empty() && current != record.branch {
        return Err(format!("工作树当前分支（{current}）与任务记录分支（{}）不一致，已取消重命名", record.branch));
    }
    if current != target {
        if git_stdout(&tree, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{target}")]).is_some() {
            return Err(format!("本地已存在同名分支：{target}"));
        }
        git_checked(&tree, &["branch", "-m", &current, target])?;
    }
    let mut updated = record.clone();
    updated.branch = target.to_owned();
    write_replace(&record.tree.with_extension("json"), &updated)?;
    Ok(updated)
}

/// 如果开发会话按照 `uniapp.md` / `SKILL.md` 在独立工作树内重命名了分支，核对它仍基于原 `base` 且非受保护分支后同步元数据。
pub(crate) fn sync_branch_from_checkout(record: &SessionWorktree) -> Option<SessionWorktree> {
    let tree = crate::session_worktree_remove::verify_checkout_location(record).ok()?;
    let current = git_stdout(&tree, &["symbolic-ref", "--quiet", "--short", "HEAD"])?;
    if current == record.branch || !valid_task_branch(&current) {
        return None;
    }
    // 确认新分支仍建立在原任务基线提交之上，避免误同步到无关分支。
    if !record.base.is_empty()
        && git_checked(&tree, &["merge-base", "--is-ancestor", &record.base, "HEAD"]).is_err()
    {
        return None;
    }
    let mut updated = record.clone();
    updated.branch = current;
    write_replace(&record.tree.with_extension("json"), &updated).ok()?;
    Some(updated)
}

fn write_new(path: &Path, value: &impl Serialize) -> Result<(), String> {
    let mut tmp = tempfile::NamedTempFile::new_in(path.parent().ok_or("无效的会话路径")?)
        .map_err(|e| e.to_string())?;
    serde_json::to_writer(&mut tmp, value).map_err(|e| e.to_string())?;
    writeln!(tmp).map_err(|e| e.to_string())?;
    tmp.persist_noclobber(path).map_err(|e| e.to_string())?;
    Ok(())
}

#[derive(Default)]
pub(crate) struct SetupOptions {
    pub(crate) include_changes: bool,
    pub(crate) fetch_latest: bool,
    pub(crate) branch_slug: Option<String>,
    /// Pre-fetched commit SHA resolved outside the checkout lock so slow network fetches
    /// never stall concurrent project operations.
    pub(crate) prefetched_base: Option<String>,
    /// Auxiliary extra-root worktree mounted into another project's session: skip creating
    /// an empty standalone `orbit-<id>.jsonl` session file so the auxiliary project's sidebar
    /// never accumulates `(no messages)` ghost sessions.
    pub(crate) attached: bool,
}

/// Pre-fetch the requested revision outside any checkout lock.
pub(crate) fn prefetch_base(cwd: &Path, revision: &str) -> Result<String, String> {
    let cwd = canonical(cwd)?;
    let source = canonical(Path::new(
        &git_stdout(&cwd, &["rev-parse", "--show-toplevel"])
            .ok_or("请在 Git 工作区中创建独立会话")?,
    ))?;
    let base_ref = git_stdout(
        &source,
        &[
            "rev-parse",
            "--symbolic-full-name",
            "--verify",
            "--end-of-options",
            revision,
        ],
    )
    .filter(|name| name.starts_with("refs/"));
    let start = base_ref.as_deref().unwrap_or(revision);
    fetch::fetch_branch_base(&source, start)
}

pub(crate) fn create(
    storage: &Path,
    project: &Path,
    cwd: &Path,
    revision: &str,
    options: SetupOptions,
    session_dir: impl Fn(&Path) -> PathBuf,
) -> Result<SessionWorktree, String> {
    let cwd = canonical(cwd)?;
    let source = canonical(Path::new(
        &git_stdout(&cwd, &["rev-parse", "--show-toplevel"])
            .ok_or("请在 Git 工作区中创建独立会话")?,
    ))?;
    // Preserve a named starting ref while resolving HEAD in the source checkout.
    // Detached HEAD and direct commit expressions only have a starting commit.
    let base_ref = git_stdout(
        &source,
        &[
            "rev-parse",
            "--symbolic-full-name",
            "--verify",
            "--end-of-options",
            revision,
        ],
    )
    .filter(|name| name.starts_with("refs/"));
    let start = base_ref.as_deref().unwrap_or(revision);
    let base = if let Some(commit) = options.prefetched_base {
        commit
    } else if options.fetch_latest {
        fetch::fetch_branch_base(&source, start)?
    } else {
        git_stdout(
            &source,
            &[
                "rev-parse",
                "--verify",
                "--end-of-options",
                &format!("{start}^{{commit}}"),
            ],
        )
        .ok_or_else(|| format!("找不到起始提交 {revision}，请检查分支名或先提交一次"))?
    };
    fs::create_dir_all(storage).map_err(|e| e.to_string())?;
    let storage = canonical(storage)?;
    if storage.starts_with(&source) {
        return Err("工作树存储目录位于源仓库内，请选择独立项目或更改 Pi 数据目录".into());
    }
    let project = owner(&storage, &canonical(project)?);
    let dir = bucket(&storage, &project);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let id = Uuid::new_v4().to_string();
    let tree = dir.join(&id);
    let branch = if let Some(raw_slug) = options.branch_slug.as_deref() {
        let slug = raw_slug.trim().to_ascii_lowercase();
        if !valid_branch_slug(&slug) {
            return Err(format!("无效的工作树分支标识：{raw_slug}"));
        }
        let candidate = format!("orbit/{slug}");
        let candidate_ref = format!("refs/heads/{candidate}");
        if git_stdout(&source, &["show-ref", "--verify", "--quiet", &candidate_ref]).is_some()
            || git_checked(&source, &["show-ref", "--verify", "--quiet", &candidate_ref]).is_ok()
        {
            format!("orbit/{slug}-{}", &id[..6])
        } else {
            candidate
        }
    } else {
        format!("orbit/{id}")
    };
    let reference = format!("refs/heads/{branch}");
    let path = tree.to_str().ok_or("工作树路径无法编码")?;
    // Claim our ref atomically. On rollback only delete it if its tip is still the initial commit.
    fs::create_dir(&tree).map_err(|e| e.to_string())?;
    if let Err(error) = git_checked(&source, &["update-ref", &reference, &base, ""]) {
        let _ = fs::remove_dir(&tree);
        return Err(error);
    }
    let setup = (|| {
        git_checked(&source, &["worktree", "add", "--", path, &branch])?;
        if options.include_changes {
            changes::copy_local_changes(&source, &tree)?;
        }
        include::copy_included_files(&source, &tree)?;
        let mapped = tree.join(cwd.strip_prefix(&source).map_err(|e| e.to_string())?);
        let cwd = if mapped.is_dir() {
            canonical(&mapped)?
        } else {
            tree.clone()
        };
        if !cwd.starts_with(&tree) {
            return Err("起始版本中的子目录指向工作树外部".to_owned());
        }
        let session_path = if options.attached {
            PathBuf::new()
        } else {
            let sessions = session_dir(&cwd);
            fs::create_dir_all(&sessions).map_err(|e| e.to_string())?;
            sessions.join(format!("orbit-{id}.jsonl"))
        };
        let record = SessionWorktree {
            id: id.clone(),
            project,
            source: canonical(Path::new(
                git_stdout(&source, &["worktree", "list", "--porcelain", "-z"])
                    .as_deref()
                    .and_then(|listing| listing.split('\0').next())
                    .and_then(|first| first.strip_prefix("worktree "))
                    .ok_or("找不到主工作树")?,
            ))?,
            cwd,
            base: base.clone(),
            base_ref,
            branch,
            tree: tree.clone(),
            session_path,
            attached: options.attached,
        };
        if !options.attached {
            let timestamp = time::OffsetDateTime::now_utc()
                .format(&time::format_description::well_known::Rfc3339)
                .map_err(|e| e.to_string())?;
            write_new(
                &record.session_path,
                &serde_json::json!({
                    "type": "session", "version": 3, "id": id, "timestamp": timestamp, "cwd": record.cwd,
                }),
            )?;
        }
        if let Err(error) = write_new(&tree.with_extension("json"), &record) {
            if !record.session_path.as_os_str().is_empty() {
                fs::remove_file(&record.session_path)
                    .map_err(|e| format!("{error}；清理会话失败：{e}"))?;
            }
            return Err(error);
        }
        Ok(record)
    })();
    if let Err(error) = setup {
        // Git can return failure after a post-checkout hook even though the
        // worktree was registered. Only operate on this request's UUID.
        let removed = git_checked(&source, &["worktree", "remove", "--force", "--", path]);
        if removed.is_err() && tree.is_dir() {
            let _ = fs::remove_dir(&tree);
        }
        if removed.is_err() && tree.exists() {
            return Err(format!("{error}；请检查未完成的工作树 {}", tree.display()));
        }
        git_checked(&source, &["update-ref", "-d", &reference, &base])
            .map_err(|e| format!("{error}；清理临时分支失败：{e}"))?;
        return Err(error);
    }
    setup
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorktreeRefs {
    has_head: bool,
    head_commit: Option<String>,
    current_branch: Option<String>,
    refs: Vec<String>,
}

fn worktree_refs(cwd: &Path) -> Result<WorktreeRefs, String> {
    let cwd = canonical(cwd)?;
    if git_stdout(&cwd, &["rev-parse", "--is-inside-work-tree"]).as_deref() != Some("true") {
        return Err("无法读取当前目录的 Git 仓库，请检查项目目录和 Git 安装。".into());
    }
    let listing = git_run(
        &cwd,
        &[
            "for-each-ref",
            "--sort=-committerdate",
            "--format=%(refname)%09%(symref)",
            "refs/heads",
            "refs/remotes",
            "refs/tags",
        ],
    )
    .ok_or("无法列出当前仓库的分支和标签。")?;
    let refs = listing
        .lines()
        .filter_map(|line| line.split_once('\t'))
        // Ignore aliases like origin/HEAD. The branch they point to has its own row.
        .filter(|(_, target)| target.is_empty())
        .map(|(reference, _)| reference.to_owned())
        .collect();
    let head_commit = git_stdout(&cwd, &["rev-parse", "--verify", "HEAD^{commit}"]);
    Ok(WorktreeRefs {
        has_head: head_commit.is_some(),
        head_commit,
        current_branch: git_stdout(&cwd, &["symbolic-ref", "--quiet", "--short", "HEAD"]),
        refs,
    })
}

#[tauri::command]
pub(crate) async fn list_session_worktree_refs(cwd: PathBuf) -> Result<WorktreeRefs, String> {
    tauri::async_runtime::spawn_blocking(move || worktree_refs(&cwd))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn create_session_worktree(
    project: PathBuf,
    cwd: PathBuf,
    base: String,
    include_changes: Option<bool>,
    fetch_latest: Option<bool>,
    branch_slug: Option<String>,
) -> Result<SessionWorktree, String> {
    tauri::async_runtime::spawn_blocking(move || {
        // Perform any network fetch BEFORE acquiring the per-project checkout lock so
        // slow remotes never block other operations in the same project.
        let prefetched_base = if fetch_latest.unwrap_or(false) {
            Some(prefetch_base(&cwd, &base)?)
        } else {
            None
        };
        let gate = crate::session_worktree_remove::checkout_lock(&project);
        let _checkout = gate.read().map_err(|e| e.to_string())?;
        create(
            &storage()?,
            &project,
            &cwd,
            &base,
            SetupOptions {
                include_changes: include_changes.unwrap_or(false),
                fetch_latest: false,
                branch_slug,
                prefetched_base,
                attached: false,
            },
            crate::sessions::encoded_sessions_dir,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Find the most recent `.jsonl` session file inside `cwd`'s encoded session directory
/// when `record.session_path` was deleted and the user later started a new session there.
fn resolve_latest_session_file(cwd: &Path, recorded: &Path) -> Option<PathBuf> {
    if recorded.is_file() {
        return Some(recorded.to_path_buf());
    }
    let dir = crate::sessions::encoded_sessions_dir(cwd);
    let mut best: Option<(std::time::SystemTime, PathBuf)> = None;
    for entry in fs::read_dir(&dir).ok()?.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("jsonl") || !path.is_file() {
            continue;
        }
        let mtime = entry
            .metadata()
            .and_then(|m| m.modified())
            .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
        if best.as_ref().is_none_or(|(prev, _)| mtime > *prev) {
            best = Some((mtime, path));
        }
    }
    best.map(|(_, p)| p)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorktreeStatus {
    #[serde(flatten)]
    record: SessionWorktree,
    missing: bool,
    has_session: bool,
    branch_exists: bool,
    dirty_count: usize,
    ignored_count: usize,
    ahead_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    current_branch: Option<String>,
}

fn inspect_worktree_status(mut record: SessionWorktree) -> WorktreeStatus {
    let missing = !record.tree.exists();
    let mut current_branch: Option<String> = None;
    let mut dirty_count = 0usize;
    let mut ignored_count = 0usize;
    let mut ahead_count = 0usize;

    if !missing {
        if let Some(synced) = sync_branch_any_non_protected(&record) {
            record = synced;
        }
        current_branch = git_stdout(&record.tree, &["symbolic-ref", "--quiet", "--short", "HEAD"])
            .or_else(|| git_stdout(&record.tree, &["rev-parse", "--short", "HEAD"]));
        if let Some(porcelain) = git_run(
            &record.tree,
            &[
                "status",
                "--porcelain=v1",
                "-z",
                "--untracked-files=normal",
                "--ignored",
                "--ignore-submodules=none",
            ],
        ) {
            let mut entries = porcelain.split('\0').filter(|s| !s.is_empty());
            while let Some(entry) = entries.next() {
                if entry.starts_with("!!") {
                    ignored_count += 1;
                } else {
                    dirty_count += 1;
                    if entry.starts_with('R') || entry.starts_with('C') || entry.as_bytes().get(1) == Some(&b'R') || entry.as_bytes().get(1) == Some(&b'C') {
                        let _ = entries.next();
                    }
                }
            }
        }
        if !record.base.is_empty() {
            if let Some(cnt) = git_stdout(&record.tree, &["rev-list", "--count", &format!("{}..HEAD", record.base)]) {
                ahead_count = cnt.parse().unwrap_or(0);
            }
        }
    }

    let branch_ref = format!("refs/heads/{}", record.branch);
    let branch_exists = git_stdout(&record.source, &["rev-parse", "--verify", "--quiet", &branch_ref]).is_some();
    if missing && branch_exists && !record.base.is_empty() {
        if let Some(cnt) = git_stdout(&record.source, &["rev-list", "--count", &format!("{}..{}", record.base, record.branch)]) {
            ahead_count = cnt.parse().unwrap_or(0);
        }
    }

    let resolved_session = resolve_latest_session_file(&record.cwd, &record.session_path);
    let has_session = resolved_session.is_some();
    if let Some(path) = resolved_session {
        if path != record.session_path {
            record.session_path = path;
            let _ = write_replace(&record.tree.with_extension("json"), &record);
        }
    }

    WorktreeStatus {
        record,
        missing,
        has_session,
        branch_exists,
        dirty_count,
        ignored_count,
        ahead_count,
        current_branch,
    }
}

#[tauri::command]
pub(crate) async fn list_session_worktrees(
    project: PathBuf,
) -> Result<Vec<WorktreeStatus>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        Ok(project_worktrees(&project)?
            .into_iter()
            .map(inspect_worktree_status)
            .collect())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Reuse a checkout that another caller already registered for this task. A removed
/// directory comes back from its retained branch; anything else is reported as-is.
pub(crate) fn ensure_present(record: &SessionWorktree) -> Result<(), String> {
    if record.tree.symlink_metadata().is_err() {
        return restore(record);
    }
    crate::session_worktree_remove::verify_checkout_location(record).map(|_| ())
}

fn normalize_worktree_compare_path(value: &str) -> String {
    let stripped = value
        .strip_prefix(r"\\?\UNC\")
        .map(|rest| format!("//{rest}"))
        .or_else(|| value.strip_prefix(r"\\?\").map(str::to_owned))
        .unwrap_or_else(|| value.to_owned());
    let mut normalized = stripped.replace('\\', "/");
    while normalized.len() > 1 && normalized.ends_with('/') {
        if normalized.len() == 3 && normalized.as_bytes()[1] == b':' {
            break;
        }
        normalized.pop();
    }
    normalized
}

pub(crate) fn same_worktree_path(listed: &str, expected: &str) -> bool {
    let a = normalize_worktree_compare_path(listed);
    let b = normalize_worktree_compare_path(expected);
    if cfg!(windows) {
        a.eq_ignore_ascii_case(&b)
    } else {
        a == b
    }
}

pub(crate) fn restore(record: &SessionWorktree) -> Result<(), String> {
    if record.tree.symlink_metadata().is_ok() {
        return Err("工作树路径已存在，请重新打开列表".into());
    }
    let path = record.tree.to_str().ok_or("工作树路径无法编码")?;
    let reference = format!("refs/heads/{}", record.branch);
    git_checked(
        &record.source,
        &["show-ref", "--verify", "--quiet", &reference],
    )
    .map_err(|_| format!("原分支 {} 已不存在", record.branch))?;
    // A deleted directory may still have this exact registered path in Git.
    // Removing just that missing entry also respects Git's worktree lock.
    let listing = git_stdout(&record.source, &["worktree", "list", "--porcelain", "-z"])
        .ok_or("无法读取仓库工作树列表")?;
    if listing
        .split('\0')
        .filter_map(|field| field.strip_prefix("worktree "))
        .any(|listed| same_worktree_path(listed, path))
    {
        git_checked(&record.source, &["worktree", "remove", "--", path])?;
    }
    if let Err(error) = git_checked(
        &record.source,
        &["worktree", "add", "--", path, &record.branch],
    ) {
        // A post-checkout hook can fail after Git registered our new checkout.
        // Remove only a verified checkout, preserving the pre-existing branch.
        if crate::session_worktree_remove::verify_checkout(record).is_ok() {
            git_checked(
                &record.source,
                &["worktree", "remove", "--force", "--", path],
            )
            .map_err(|e| format!("{error}；恢复失败后无法清理工作树：{e}"))?;
        }
        return Err(error);
    }
    crate::session_worktree_remove::verify_checkout(record)?;
    Ok(())
}

#[tauri::command]
pub(crate) async fn restore_session_worktree(project: PathBuf, id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let gate = crate::session_worktree_remove::checkout_lock(&project);
        let _guard = gate.write().map_err(|e| e.to_string())?;
        let record = project_worktrees(&project)?
            .into_iter()
            .find(|record| record.id == id)
            .ok_or("找不到独立会话记录")?;
        restore(&record)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> (tempfile::TempDir, PathBuf, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        let storage = dir.path().join("worktrees");
        fs::create_dir_all(repo.join("sub")).unwrap();
        git_checked(&repo, &["init", "-b", "main"]).unwrap();
        git_checked(&repo, &["config", "user.name", "test"]).unwrap();
        git_checked(&repo, &["config", "user.email", "test@example.org"]).unwrap();
        fs::write(repo.join("sub/file"), "v1").unwrap();
        git_checked(&repo, &["add", "."]).unwrap();
        git_checked(&repo, &["commit", "-m", "first"]).unwrap();
        git_checked(&repo, &["tag", "v1"]).unwrap();
        fs::write(repo.join("sub/file"), "v2").unwrap();
        git_checked(&repo, &["commit", "-am", "second"]).unwrap();
        fs::write(repo.join("sub/file"), "working").unwrap();
        (dir, repo, storage)
    }

    #[test]
    fn lists_full_refs_from_the_checkout_even_when_names_overlap() {
        let (_dir, repo, _storage) = fixture();
        git_checked(&repo, &["branch", "v1"]).unwrap();
        git_checked(&repo, &["update-ref", "refs/remotes/origin/main", "HEAD"]).unwrap();
        git_checked(&repo, &["update-ref", "refs/remotes/other/topic", "HEAD"]).unwrap();
        git_checked(&repo, &["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]).unwrap();

        let mut catalog = worktree_refs(&repo.join("sub")).unwrap();
        catalog.refs.sort();
        assert!(catalog.has_head);
        assert_eq!(catalog.current_branch.as_deref(), Some("main"));
        assert_eq!(catalog.head_commit, git_stdout(&repo, &["rev-parse", "HEAD"]));
        assert_eq!(catalog.refs, [
            "refs/heads/main", "refs/heads/v1", "refs/remotes/origin/main",
            "refs/remotes/other/topic", "refs/tags/v1",
        ]);
    }

    #[test]
    fn distinguishes_an_unborn_checkout_from_a_directory_without_git() {
        let dir = tempfile::tempdir().unwrap();
        assert!(worktree_refs(dir.path()).is_err());
        git_checked(dir.path(), &["init", "-b", "main"]).unwrap();
        let catalog = worktree_refs(dir.path()).unwrap();
        assert!(!catalog.has_head);
        assert!(catalog.refs.is_empty());
    }

    #[test]
    fn concurrent_sessions_keep_their_own_files_and_resume_at_selected_base() {
        let (dir, repo, storage) = fixture();
        let sessions = dir.path().join("sessions");
        let new_tree = || {
            create(
                &storage,
                &repo,
                &repo.join("sub"),
                "v1",
                SetupOptions::default(),
                |_| sessions.clone(),
            )
            .unwrap()
        };
        let (first, second) = std::thread::scope(|scope| {
            let a = scope.spawn(new_tree);
            let b = scope.spawn(new_tree);
            (a.join().unwrap(), b.join().unwrap())
        });
        assert_ne!(first.branch, second.branch);
        assert_ne!(first.session_path, second.session_path);
        assert_eq!(records_in(&storage, &first.cwd).unwrap().len(), 2);
        assert_eq!(first.base_ref.as_deref(), Some("refs/tags/v1"));
        assert!(records_in(&storage, &repo).unwrap().contains(&first));
        assert_eq!(first.cwd, first.tree.join("sub"));
        let header: serde_json::Value =
            serde_json::from_slice(&fs::read(&first.session_path).unwrap()).unwrap();
        assert_eq!(header["cwd"].as_str(), first.cwd.to_str());
        assert_eq!(header["id"].as_str(), Some(first.id.as_str()));
        fs::write(first.cwd.join("file"), "my work").unwrap();
        assert_eq!(fs::read_to_string(second.cwd.join("file")).unwrap(), "v1");
        assert_eq!(
            fs::read_to_string(repo.join("sub/file")).unwrap(),
            "working"
        );
        git_checked(
            &repo,
            &["worktree", "remove", second.tree.to_str().unwrap()],
        )
        .unwrap();
        restore(&second).unwrap();
        assert_eq!(
            git_stdout(&second.cwd, &["branch", "--show-current"]).unwrap(),
            second.branch
        );
        assert!(second.session_path.exists());
    }

    #[test]
    fn restores_only_its_missing_registration_and_resumes_after_branch_changes() {
        let (dir, repo, storage) = fixture();
        let recorded = create(
            &storage,
            &repo,
            &repo,
            "HEAD",
            SetupOptions::default(),
            |_| dir.path().join("sessions"),
        )
        .unwrap();
        assert_eq!(recorded.base_ref.as_deref(), Some("refs/heads/main"));
        git_checked(&recorded.cwd, &["switch", "-c", "user-topic"]).unwrap();
        let tree = records_in(&storage, &repo).unwrap().pop().unwrap();
        assert_eq!(tree, recorded);
        assert!(crate::session_worktree_remove::verify_checkout_location(&tree).is_ok());
        assert!(crate::session_worktree_remove::verify_checkout(&tree).is_err());

        // Another checkout happens to need pruning too. Restore must leave it alone.
        let other = dir.path().join("other");
        git_checked(
            &repo,
            &["worktree", "add", "--detach", other.to_str().unwrap()],
        )
        .unwrap();
        fs::remove_dir_all(&other).unwrap();
        fs::remove_dir_all(&tree.tree).unwrap();
        restore(&tree).unwrap();
        assert!(crate::session_worktree_remove::verify_checkout(&tree).is_ok());
        assert!(git_stdout(&repo, &["worktree", "list", "--porcelain"])
            .unwrap()
            .contains(other.file_name().unwrap().to_str().unwrap()));

        // The recorded branch now has another live checkout. An explicit
        // restore must not forcibly check it out twice.
        git_checked(&repo, &["worktree", "remove", tree.tree.to_str().unwrap()]).unwrap();
        git_checked(&repo, &["switch", &tree.branch]).unwrap();
        assert!(restore(&tree).is_err());
        assert!(!tree.tree.exists());
        assert_eq!(
            git_stdout(&repo, &["branch", "--show-current"]).unwrap(),
            tree.branch
        );
    }

    #[test]
    fn detached_head_and_legacy_records_keep_the_exact_starting_commit() {
        let (dir, repo, storage) = fixture();
        let commit = git_stdout(&repo, &["rev-parse", "HEAD"]).unwrap();
        git_checked(&repo, &["switch", "--detach"]).unwrap();
        let tree = create(&storage, &repo, &repo, "HEAD", SetupOptions::default(), |_| {
            dir.path().join("sessions")
        })
        .unwrap();
        let metadata = tree.tree.with_extension("json");
        let value: serde_json::Value = serde_json::from_slice(&fs::read(&metadata).unwrap()).unwrap();
        assert!(value.get("baseRef").is_none());
        let legacy = read_record(&metadata).unwrap();
        assert!(legacy.base_ref.is_none());
        assert_eq!(legacy.base, commit);
    }

    #[test]
    fn failure_after_checkout_leaves_no_branch_tree_or_metadata() {
        let (_dir, repo, storage) = fixture();
        let trees = git_stdout(&repo, &["worktree", "list", "--porcelain"]);
        let refs = git_stdout(&repo, &["show-ref"]);
        assert!(create(
            &storage,
            &repo,
            &repo,
            "HEAD",
            SetupOptions::default(),
            |_| repo.join("sub/file")
        )
        .is_err());
        assert_eq!(
            git_stdout(&repo, &["worktree", "list", "--porcelain"]),
            trees
        );
        assert_eq!(git_stdout(&repo, &["show-ref"]), refs);
        assert!(records_in(&storage, &repo).unwrap().is_empty());
    }

    #[test]
    fn custom_task_branch_slug_is_indexed_and_falls_back_on_collision() {
        let (dir, repo, storage) = fixture();
        let sessions = dir.path().join("sessions");
        let first = create(
            &storage,
            &repo,
            &repo,
            "HEAD",
            SetupOptions {
                branch_slug: Some("task-811".into()),
                ..Default::default()
            },
            |_| sessions.clone(),
        )
        .unwrap();
        assert_eq!(first.branch, "orbit/task-811");
        assert!(records_in(&storage, &repo).unwrap().contains(&first));

        let second = create(
            &storage,
            &repo,
            &repo,
            "HEAD",
            SetupOptions {
                branch_slug: Some("task-811".into()),
                ..Default::default()
            },
            |_| sessions.clone(),
        )
        .unwrap();
        assert!(second.branch.starts_with("orbit/task-811-"));
        assert!(records_in(&storage, &repo).unwrap().contains(&second));
    }

    #[test]
    fn worktree_path_comparison_normalizes_slashes_and_windows_case() {
        assert_eq!(
            normalize_worktree_compare_path(r"\\?\D:\Users\Alice\worktrees\abc\"),
            "D:/Users/Alice/worktrees/abc"
        );
        if cfg!(windows) {
            assert!(same_worktree_path(
                "D:/Users/Alice/worktrees/abc",
                r"d:\users\alice\worktrees\abc\"
            ));
        } else {
            assert!(same_worktree_path("/tmp/wt/", "/tmp/wt"));
        }
    }

    #[test]
    fn attached_worktree_omits_session_file_and_prune_if_untouched_protects_modified_checkouts() {
        let (dir, repo, storage) = fixture();
        let sessions = dir.path().join("sessions");

        // 1. Attached worktree creates zero session files and cleans up cleanly when untouched.
        let clean = create(
            &storage,
            &repo,
            &repo,
            "HEAD",
            SetupOptions {
                attached: true,
                ..Default::default()
            },
            |_| sessions.clone(),
        )
        .unwrap();
        assert!(clean.attached);
        assert!(clean.session_path.as_os_str().is_empty());
        assert!(!sessions.exists(), "attached worktree must not create a sessions directory");
        assert!(prune_if_untouched(&clean));
        assert!(!clean.tree.exists());
        assert!(!clean.tree.with_extension("json").exists());
        assert!(git_stdout(&repo, &["show-ref", "--verify", &format!("refs/heads/{}", clean.branch)]).is_none());

        // 2. Untracked file prevents pruning.
        let dirty = create(
            &storage,
            &repo,
            &repo,
            "HEAD",
            SetupOptions {
                attached: true,
                ..Default::default()
            },
            |_| sessions.clone(),
        )
        .unwrap();
        fs::write(dirty.cwd.join("new-file.txt"), "keep me").unwrap();
        assert!(!prune_if_untouched(&dirty));
        assert!(dirty.tree.exists());

        // 3. New commit prevents pruning.
        let committed = create(
            &storage,
            &repo,
            &repo,
            "HEAD",
            SetupOptions {
                attached: true,
                ..Default::default()
            },
            |_| sessions.clone(),
        )
        .unwrap();
        fs::write(committed.cwd.join("sub/file"), "v3").unwrap();
        git_checked(&committed.cwd, &["commit", "-am", "real work"]).unwrap();
        assert!(!prune_if_untouched(&committed));
        assert!(committed.tree.exists());

        // 4. Renamed branch prevents pruning even with 0 commits.
        let renamed = create(
            &storage,
            &repo,
            &repo,
            "HEAD",
            SetupOptions {
                attached: true,
                ..Default::default()
            },
            |_| sessions.clone(),
        )
        .unwrap();
        git_checked(&renamed.cwd, &["branch", "-m", "fix/keep-branch"]).unwrap();
        assert!(!prune_if_untouched(&renamed));
        assert!(renamed.tree.exists());
    }
}
