use super::task_route::{continuation_origin, mentions_branch};
use super::*;
use crate::dingtalk::development::{PreparedTask, ProjectSession, PublicationDraft, Task, TaskWorkspace};
use crate::gitlab::{task_mr::Repository, GitlabConfig};
use std::path::Path;

pub(super) fn is_requested_base(record: &Record, branch: &str) -> bool {
    model::valid_branch_name(branch) && branch != "HEAD" && mentions_branch(&record.text, branch)
}

pub(super) fn scoped_record<'a>(inner: &'a Inner, id: &str, owner: &str) -> Result<&'a Record, String> {
    let record = inner
        .inbox
        .iter()
        .find(|r| r.id == id && r.owner_profile == owner && r.source == crate::channels::record::SOURCE_DINGTALK)
        .ok_or("当前钉钉账号下找不到这条消息")?;
    if !inner.config.binding_for(&record.conversation_id).is_some_and(|binding| {
        binding.enabled && binding.id == record.binding_id && binding.cwd == record.cwd && !record.cwd.is_empty()
    }) {
        return Err("这条消息的群或项目绑定已变更".into());
    }
    Ok(record)
}

pub(super) struct Claim<'a> {
    core: &'a Core,
    pub(super) record: Record,
    profile: String,
    dws_path: String,
    run: Option<String>,
}

impl Drop for Claim<'_> {
    fn drop(&mut self) {
        self.core.lock().task_busy.remove(&self.record.id);
    }
}

impl Claim<'_> {
    pub(super) fn check(&self, inner: &Inner) -> Result<(), String> {
        if inner.config.profile != self.profile || inner.config.dws_path != self.dws_path {
            return Err("钉钉账号设置已变更".into());
        }
        let record = scoped_record(inner, &self.record.id, &self.record.owner_profile)?;
        if self.record.cwd != record.cwd
            || self.record.binding_id != record.binding_id
            || self.record.conversation_id != record.conversation_id
        {
            return Err("群绑定已变更".into());
        }
        if let Some(run) = &self.run {
            let binding = inner.config.binding(&record.binding_id).ok_or("找不到群绑定")?;
            if !inner.config.enabled || (!binding.allowed_senders.is_empty() && !binding.allowed_senders.contains(&record.sender_id)) {
                return Err("钉钉监听已关闭，或发送人已移出本群名单".into());
            }
            if run.is_empty() || record.draft_run != *run || record.status != status::RUNNING || !record.orbit_only {
                return Err("这轮开发任务已经结束".into());
            }
        }
        Ok(())
    }

    pub(super) fn check_account(&self) -> Result<(), String> {
        let (inner, owner) = self.core.verified_owner()?;
        if owner != self.record.owner_profile {
            return Err("当前钉钉账号已变更".into());
        }
        self.check(&inner)
    }

    pub(super) fn save(&self, update: impl FnOnce(&mut Record)) -> Result<Record, String> {
        self.save_checked(|_| Ok(()), update)
    }

    fn save_checked(&self, check: impl FnOnce(&Inner) -> Result<(), String>, update: impl FnOnce(&mut Record)) -> Result<Record, String> {
        let mut inner = self.core.lock();
        self.check(&inner)?;
        check(&inner)?;
        // Preserve concurrent reply/receipt changes. Only publish the in-memory
        // value after the rename succeeds so a disk failure remains retryable.
        let mut inbox = inner.inbox.clone();
        let row = inbox.iter_mut().find(|r| r.id == self.record.id).ok_or("消息已删除")?;
        update(row);
        let result = row.clone();
        write_json(&self.core.dir.join("dingtalk-inbox.json"), &inbox)?;
        inner.inbox = inbox;
        drop(inner);
        self.core.sink.changed();
        Ok(result)
    }
}

impl Core {
    pub(crate) fn visible_inbox(self: &Arc<Self>) -> Vec<Record> {
        let report = self.status(false);
        let reported = report["auth"]["ownerProfile"].as_str().unwrap_or_default();
        let inner = self.lock();
        let owner = inner.auth.as_ref().filter(|(_, auth)| auth.authenticated && !auth.failed && auth.owner_profile == reported)
            .map_or("", |(_, auth)| auth.owner_profile.as_str());
        let mut records: Vec<_> = inner.inbox.iter().filter(|r| r.owner_profile.is_empty() || r.owner_profile == owner).cloned().collect();
        for record in &mut records {
            if record.owner_profile.is_empty() {
                record.memory_receipt = None;
                record.mr_follow_up = None;
                record.session_path.clear();
                record.draft_run.clear();
                record.dev_task = None;
                record.task_session = None;
                record.task_workspaces = None;
                record.task_origin_id.clear();
                record.assignment = None;
            } else if record.has_development() && scoped_record(&inner, &record.id, owner).is_err() {
                record.mr_follow_up = None;
                record.dev_task = None;
                record.task_session = None;
                record.task_workspaces = None;
                record.task_origin_id.clear();
            }
        }
        records.sort_by_key(|record| std::cmp::Reverse(record.received_at));
        records
    }

    pub(super) fn claim_task(&self, id: &str, run: Option<&str>) -> Result<Claim<'_>, String> {
        let (mut inner, owner) = self.verified_owner()?;
        let record = scoped_record(&inner, id, &owner)?.clone();
        if record.owner_command { return Err("电脑指令只在桌面上直接执行".into()); }
        if !inner.task_busy.insert(id.into()) {
            return Err("这条消息的开发任务正在操作，请稍候".into());
        }
        let claim = Claim { core: self, record, profile: inner.config.profile.clone(), dws_path: inner.config.dws_path.clone(), run: run.map(str::to_owned) };
        drop(inner);
        claim.check(&self.lock())?;
        Ok(claim)
    }

    /// The bound directory followed by the project's additional roots, deduplicated.
    /// Each Git root gets its own checkout so concurrent tasks never share a working tree.
    fn task_roots(cwd: &str, extra_roots: &[String]) -> Result<Vec<String>, String> {
        let mut roots = vec![cwd.to_owned()];
        for extra in extra_roots {
            if extra.trim().is_empty() {
                continue;
            }
            let key = extra.trim_end_matches(['/', '\\']);
            if roots.iter().any(|root| root.trim_end_matches(['/', '\\']) == key) {
                continue;
            }
            if !crate::git::expand_home(extra).is_dir() {
                return Err(format!("项目的附加目录不存在：{extra}"));
            }
            roots.push(extra.clone());
        }
        Ok(roots)
    }

    /// A Git root gets a checkout on its own `orbit/<id>` branch cut from the group's
    /// base branch (the remote's tip when reachable, otherwise the local branch).
    /// A directory outside Git is handed to the session as-is and noted in the inbox.
    fn open_task_workspace(storage: &Path, root: &str, branch: Option<&str>, notes: &mut Vec<String>) -> Result<TaskWorkspace, String> {
        let path = crate::git::expand_home(root);
        if !path.is_dir() {
            return Err(format!("项目目录不存在：{root}"));
        }
        if crate::git::git_stdout(&path, &["rev-parse", "--show-toplevel"]).is_none() {
            notes.push(format!("{root} 不是 Git 仓库，开发会话直接在该目录工作"));
            return Ok(TaskWorkspace { root: root.into(), base_branch: branch.unwrap_or_default().into(), worktree: None });
        }
        let checkout_branch = crate::git::git_stdout(&path, &["symbolic-ref", "--quiet", "--short", "HEAD"]);
        let display_branch = branch.or(checkout_branch.as_deref()).unwrap_or("HEAD");
        let create = |revision, fetch_latest| crate::session_worktrees::create(
            storage,
            &path,
            &path,
            revision,
            crate::session_worktrees::SetupOptions { fetch_latest, ..Default::default() },
            crate::sessions::encoded_sessions_dir,
        );
        let result = if let Some(branch) = branch {
            if checkout_branch.as_deref() == Some(branch) {
                create("HEAD", false)
            } else {
                let local = format!("refs/heads/{branch}");
                let tracking = format!("refs/remotes/origin/{branch}");
                let exists = |reference: &str| crate::git::git_stdout(&path, &["rev-parse", "--verify", &format!("{reference}^{{commit}}")]).is_some();
                let reference = if exists(&local) { &local } else if exists(&tracking) { &tracking } else {
                    return Err(format!("项目 {root} 找不到指定基线分支 {branch}，请核对本地或 origin 分支。"));
                };
                create(reference, true).or_else(|_| {
                    let worktree = create(reference, false)?;
                    notes.push(format!("未能拉取 {branch} 的最新远端提交，{root} 使用已检出的分支引用"));
                    Ok(worktree)
                })
            }
        } else {
            create("HEAD", false)
        };
        let worktree = result.map_err(|error: String| format!("项目 {root}（基线 {display_branch}）：{error}"))?;
        notes.push(format!("开发工作树 {} 基于 {display_branch}（{}）", worktree.branch, worktree.base.chars().take(8).collect::<String>()));
        Ok(TaskWorkspace { root: root.into(), base_branch: display_branch.into(), worktree: Some(worktree) })
    }

    pub(crate) fn prepare_project_session(&self, id: &str, run: Option<&str>, extra_roots: &[String], base_branch: Option<&str>) -> Result<PreparedTask, String> {
        self.prepare_project_session_with_base(&crate::session_worktrees::storage()?, id, run, extra_roots, base_branch)
    }

    #[cfg(test)]
    pub(super) fn prepare_project_session_in(&self, storage: &Path, id: &str, run: Option<&str>, extra_roots: &[String]) -> Result<PreparedTask, String> {
        self.prepare_project_session_with_base(storage, id, run, extra_roots, None)
    }

    pub(super) fn prepare_project_session_with_base(&self, storage: &Path, id: &str, run: Option<&str>, extra_roots: &[String], base_branch: Option<&str>) -> Result<PreparedTask, String> {
        let claim = self.claim_task(id, run)?;
        let base_branch = base_branch.or(claim.record.requested_base_branch.as_deref());
        if let Some(branch) = base_branch {
            // A model-selected branch must come from this message, never from history.
            if !is_requested_base(&claim.record, branch) {
                return Err("无法从本条需求核实指定的基线分支，请在 Orbit 中确认。".into());
            }
        }
        let roots = Self::task_roots(&claim.record.cwd, extra_roots)?;
        let (branches, continuation) = {
            let inner = self.lock();
            let binding = inner.config.binding(&claim.record.binding_id).ok_or("找不到群绑定")?;
            if run.is_some() {
                if binding.allow_auto_develop != Some(true) {
                    return Err("本群需要手动开始开发。请在桌面收件箱打开开发会话。".into());
                }
                if !claim.record.task_origin_id.is_empty() && claim.record.task_session.is_some() {
                    return Err("这条续做消息已经开始准备，请打开原开发会话确认进度后继续".into());
                }
            }
            let branches: Vec<_> = roots.iter().enumerate().map(|(index, root)| {
                if index == 0 { base_branch.or_else(|| binding.base_branch_for(root)) }
                else { binding.base_branch_for(root) }.map(str::to_owned)
            }).collect();
            let continuation = if claim.record.task_origin_id.is_empty() {
                None
            } else {
                let origin = continuation_origin(&claim.record, &inner.inbox, &claim.record.task_origin_id)?;
                Some(PreparedTask {
                    session: origin.task_session.clone().ok_or("找不到原开发会话")?,
                    workspaces: origin.task_workspaces.clone().ok_or("找不到原开发工作目录")?,
                })
            };
            (branches, continuation)
        };
        let mut notes = Vec::new();
        let _checkout = crate::session_worktree_remove::CHECKOUT_GATE.read().map_err(|e| e.to_string())?;
        let saved = continuation.as_ref().map(|task| &task.workspaces).or(claim.record.task_workspaces.as_ref());
        // Records from before per-root checkouts keep their session in the bound directory.
        let legacy = claim.record.task_session.is_some() && saved.is_none();
        let workspaces = if legacy {
            roots.iter().zip(&branches).map(|(root, branch)| TaskWorkspace { root: root.clone(), base_branch: branch.clone().unwrap_or_default(), worktree: None }).collect()
        } else {
            match saved {
                Some(saved) if saved.iter().map(|w| w.root.as_str()).eq(roots.iter().map(String::as_str)) => {
                    if base_branch.is_some_and(|branch| saved.first().is_none_or(|workspace| {
                        workspace.base_branch != branch && workspace.worktree.as_ref().is_none_or(|tree| tree.branch != branch)
                    })) {
                        return Err("消息指定的分支与原任务工作树不同，请确认是续做还是发起新任务。".into());
                    }
                    for worktree in saved.iter().filter_map(|w| w.worktree.as_ref()) {
                        crate::session_worktrees::ensure_present(worktree)?;
                        if continuation.is_some() {
                            crate::session_worktree_remove::verify_checkout(worktree)?;
                        }
                    }
                    saved.clone()
                }
                Some(_) => return Err("开发会话的项目目录已变更，请在原项目中检查独立会话".into()),
                None => {
                    let mut workspaces = Vec::with_capacity(roots.len());
                    for (root, branch) in roots.iter().zip(&branches) {
                        workspaces.push(Self::open_task_workspace(storage, root, branch.as_deref(), &mut notes)?);
                    }
                    workspaces
                }
            }
        };
        let session = if let Some(original) = &continuation {
            if !Path::new(&original.session.session_path).symlink_metadata().is_ok_and(|meta| meta.is_file()) {
                return Err("原开发会话文件不可用，请在 Orbit 中检查".into());
            }
            original.session.clone()
        } else if legacy {
            claim.record.task_session.clone().ok_or("找不到开发会话")?
        } else {
            match &workspaces[0].worktree {
                Some(worktree) => ProjectSession {
                    cwd: worktree.cwd.to_string_lossy().into_owned(),
                    session_path: worktree.session_path.to_string_lossy().into_owned(),
                },
                None => ProjectSession::reserve(&claim.record.cwd, id)?,
            }
        };
        let check_session = |inner: &Inner| {
            if continuation.is_some() {
                continuation_origin(&claim.record, &inner.inbox, &claim.record.task_origin_id)?;
            }
            // A running inbox row holds the write slot for the shared Pi session.
            if run.is_some() && inner.inbox.iter().any(|row| {
                row.id != id && row.status == status::RUNNING && row.orbit_only && !row.draft_run.is_empty()
                    && row.task_session.as_ref() == Some(&session)
            }) {
                return Err("原开发会话正在处理另一条消息，请等它完成后重试".into());
            }
            Ok(())
        };
        claim.check_account()?;
        match &claim.record.task_session {
            Some(saved) if !legacy && saved != &session => return Err("开发会话的项目或归属已变更".into()),
            Some(_) => check_session(&self.lock())?,
            None => {
                claim.save_checked(check_session, |row| {
                    row.task_session = Some(session.clone());
                    row.task_workspaces = Some(workspaces.clone());
                    row.task_started_at = Some(now_ms());
                    row.notes.extend(notes);
                })?;
            }
        }
        Ok(PreparedTask { session, workspaces })
    }

    #[allow(clippy::too_many_arguments, reason = "one field per column the finish writes")]
    pub(crate) fn finish_automatic_task(&self, id: &str, run: &str, session: &str, reply: &str, confidence: f64, basis: Option<&str>, notes: Vec<String>) -> Result<Record, String> {
        let claim = self.claim_task(id, Some(run))?;
        if claim.record.task_session.as_ref().map(|s| s.session_path.as_str()) != Some(session) {
            return Err("开发会话已变更".into());
        }
        if reply.trim().is_empty() || !confidence.is_finite() || !(0.0..=1.0).contains(&confidence) {
            return Err("开发会话尚无完整的回复或有效的把握值".into());
        }
        claim.check_account()?;
        claim.save(|row| {
            row.orbit_only = false;
            row.draft_run.clear();
            row.status = status::DRAFTED.into();
            row.needs_human = false;
            row.confidence = Some(confidence);
            row.development_completed = true;
            row.draft = reply.trim().to_owned();
            if let Some(basis) = basis.map(str::trim).filter(|text| !text.is_empty()) {
                row.notes.push(format!("依据：{basis}"));
            }
            // 网页端核对过的：开发会话到底读没读群勾选的技能。
            row.notes.extend(notes.into_iter().filter(|note| !note.trim().is_empty()));
        })
    }

    pub(crate) fn publish_task(
        &self,
        id: &str,
        title: &str,
        description: &str,
        get_config: impl FnOnce() -> Result<GitlabConfig, String>,
    ) -> Result<Task, String> {
        let claim = self.claim_task(id, None)?;
        let mut task = claim.record.dev_task.clone().ok_or("未关联历史工作树")?;
        let save = |task: &Task| claim.save(|row| row.dev_task = Some(task.clone()));
        if task.mr.is_some() {
            return Ok(task);
        }
        let title = title.trim();
        if title.is_empty() || title.chars().count() > 200 || title.chars().any(char::is_control) {
            return Err("请填写 1 至 200 字的单行 MR 标题".into());
        }
        let description = description.trim();
        if description.chars().count() > 4000 {
            return Err("MR 说明最多 4000 字".into());
        }
        let draft = PublicationDraft { title: title.into(), description: description.into() };
        if task.publication_draft.as_ref() != Some(&draft) {
            task.publication_draft = Some(draft);
            save(&task)?;
        }
        let config = get_config()?;
        let (fetch, push) = task.remote_urls()?;
        let repo = Repository::resolve(&config, &fetch, &push)?;
        if task.publish_project.as_ref().is_some_and(|url| url != &repo.url) {
            return Err("该任务先前发布到另一个 GitLab 项目，请核对远端".into());
        }
        let receipt = if let Some(existing) = repo.find(&config, &task.branch, &task.base_branch)? {
            existing
        } else {
            let head = task.publish_head(&claim.record.cwd)?;
            repo.check_target(&config, &task.base_branch)?;
            if task.publish_project.is_none() {
                task.publish_project = Some(repo.url.clone());
                save(&task)?;
            }
            claim.check_account()?;
            task.push(&head, &push)?;
            claim.check_account()?;
            repo.create(&config, &task.branch, &task.base_branch, title, description, &task.base_sha)?
        };
        task.publication_draft = None;
        task.mr = Some(receipt);
        save(&task)?;
        Ok(task)
    }
}
