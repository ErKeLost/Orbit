//! Ordinary Pi sessions for group tasks, and the worktree metadata stored by older Orbit builds.
use crate::channels::cli_process;
use crate::git::{expand_home, git_run, git_stdout};
use crate::gitlab::task_mr::MergeRequest;
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::path::{Path, PathBuf};
use std::time::Duration;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSession {
    pub cwd: String,
    pub session_path: String,
}

impl ProjectSession {
    /// Reserve a standard Pi session file alongside the project's other conversations.
    /// Deriving its name from the record makes the first prompt and subsequent opens refer to the same session.
    pub(super) fn reserve(cwd: &str, id: &str) -> Result<Self, String> {
        let root = expand_home(cwd);
        if !root.is_dir() { return Err("群绑定的项目目录不存在".into()); }
        let dir = crate::sessions::encoded_sessions_dir(&root);
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let hash = super::learning::hash(id);
        let file = dir.join(format!("orbit-{}.jsonl", &hash[..20]));
        let mut options = OpenOptions::new();
        options.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        match options.open(&file) {
            Ok(_) => {},
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists && fs::symlink_metadata(&file).is_ok_and(|m| m.is_file()) => {},
            Err(e) => return Err(format!("无法准备开发会话：{e}")),
        }
        Ok(Self { cwd: cwd.into(), session_path: file.to_string_lossy().into_owned() })
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PublicationDraft {
    pub title: String,
    pub description: String,
}

fn is_false(value: &bool) -> bool {
    !*value
}

/// 开发会话里每个项目 root 实际使用的目录。需要修改的 Git 仓库 root 有一份基于群绑定基线分支的
/// 独立检出，各会话因此可以同时修改同一个相对路径；未改动或非 Git 目录原样交给会话。
/// 第一项总是主开发目录，其余按附加 root 的顺序。
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskWorkspace {
    /// 群绑定的项目目录或附加 root 的原路径。
    pub root: String,
    /// 切出独立工作树的起始基线分支（或堆叠任务的父分支）；未单独指定 `target_branch` 时也是 MR 目标。
    pub base_branch: String,
    /// MR 合入的目标分支（当切出源分支与 MR 目标不同，如从他人特性分支切出、合回 dev，或 Stacked MR 时设置）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_branch: Option<String>,
    /// 独立工作树；None 表示未为该目录建工作树（非 Git 目录或按需懒检出后仅作只读参考的附加仓）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worktree: Option<crate::session_worktrees::SessionWorktree>,
    /// True 表示该目录是按需懒检出后仅作读取参考的附加 Git 仓库（未建独立工作树，或收尾时因未改动已自动回收）。
    #[serde(default, skip_serializing_if = "is_false")]
    pub reference_only: bool,
}

/// 一次开发任务的落点：主 root 的会话文件，以及所有 root 的工作目录。
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedTask {
    #[serde(flatten)]
    pub session: ProjectSession,
    pub workspaces: Vec<TaskWorkspace>,
}

/// Historical task records can still open their session and publish their existing commits.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Task {
    pub base_branch: String,
    pub base_sha: String,
    pub branch: String,
    pub remote: String,
    pub worktree: String,
    pub session_path: String,
    pub(super) remote_fingerprint: Option<String>,
    pub(super) publish_project: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub publication_draft: Option<PublicationDraft>,
    pub mr: Option<MergeRequest>,
}

fn remote_url(root: &Path, remote: &str, push: bool) -> Option<String> {
    let mut args = vec!["remote", "get-url", "--all"];
    if push { args.push("--push"); }
    args.extend(["--", remote]);
    git_stdout(root, &args)
}

impl Task {
    pub(super) fn verify_checkout(&self, cwd: &str) -> Result<(), String> {
        let tree = Path::new(&self.worktree);
        let directory = |path: &Path, key: &str| -> Option<PathBuf> {
            dunce::canonicalize(git_stdout(path, &["rev-parse", "--path-format=absolute", key])?).ok()
        };
        let common = directory(&expand_home(cwd), "--git-common-dir").ok_or("找不到绑定的 Git 仓库")?;
        if directory(tree, "--show-toplevel").as_deref() != Some(tree)
            || directory(tree, "--git-common-dir").as_ref() != Some(&common)
            || git_stdout(tree, &["symbolic-ref", "--quiet", "HEAD"]).as_deref()
                != Some(&format!("refs/heads/{}", self.branch))
        {
            return Err("任务工作树或当前分支已变更，请核对工作目录".into());
        }
        Ok(())
    }

    pub(super) fn publish_head(&self, cwd: &str) -> Result<String, String> {
        self.verify_checkout(cwd)?;
        let tree = Path::new(&self.worktree);
        let head = git_stdout(tree, &["rev-parse", "--verify", "HEAD^{commit}"]).ok_or("找不到任务提交")?;
        let tree_of = |commit: &str| git_stdout(tree, &["rev-parse", "--verify", &format!("{commit}^{{tree}}")]);
        if head == self.base_sha || tree_of(&head) == tree_of(&self.base_sha) {
            return Err("请先在开发会话中核对并提交相对基线的改动".into());
        }
        if git_run(tree, &["merge-base", "--is-ancestor", &self.base_sha, &head]).is_none() {
            return Err("当前提交不再基于任务选定的基线".into());
        }
        Ok(head)
    }

    pub(super) fn remote_urls(&self) -> Result<(String, String), String> {
        let tree = Path::new(&self.worktree);
        let fetch = remote_url(tree, &self.remote, false).ok_or("请配置任务仓库的 GitLab 远端")?;
        let push = remote_url(tree, &self.remote, true).ok_or("找不到远端推送地址")?;
        if fetch.lines().count() != 1 || push.lines().count() != 1 {
            return Err("任务远端需要唯一的拉取地址和推送地址".into());
        }
        if self.remote_fingerprint.as_ref().is_some_and(|hash| hash != &super::learning::hash(&fetch)) {
            return Err("任务创建后 Git 远端已变更，请核对仓库地址".into());
        }
        Ok((fetch, push))
    }

    pub(super) fn push(&self, head: &str, verified_url: &str) -> Result<(), String> {
        let refspec = format!("{head}:refs/heads/{}", self.branch);
        let args = ["-c", "credential.interactive=false", "-c", "push.pushOption=", "push", "--no-follow-tags", "--recurse-submodules=no", "--", verified_url, &refspec].map(String::from);
        let result = cli_process::run(Path::new("git"), &args, Some(Path::new(&self.worktree)), Duration::from_secs(60))?;
        // Git stderr can contain credential-bearing URLs. Only surface known categories.
        if result.success() { return Ok(()); }
        if result.timed_out { return Err("Git 推送超时。恢复网络后可重试同一任务分支".into()); }
        if result.stderr.contains("non-fast-forward") || result.stderr.contains("fetch first") {
            return Err("远端任务分支有其他提交，请先核对并同步".into());
        }
        Err("Git 推送失败，请检查内网连接、Git 凭据和分支写入权限后重试".into())
    }
}
