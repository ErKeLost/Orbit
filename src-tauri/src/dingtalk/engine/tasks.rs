use super::base_branch;
use super::task_route::continuation_origin;
use super::*;
use crate::dingtalk::development::{PreparedTask, ProjectSession, PublicationDraft, Task, TaskWorkspace};
use crate::gitlab::{task_mr::Repository, GitlabConfig};
use serde::Deserialize;
use std::path::Path;

/// 一拆多派单（`1 Envelope -> N WorkUnits`）中单个子任务的规划描述。
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubTaskSpec {
    /// 子任务摘要（写入子记录 `text` 并在父记录汇总进度）。
    pub title: String,
    /// 子任务详细需求与验收范围；空则沿用 `title`。
    #[serde(default)]
    pub prompt: String,
    /// 子任务切出 Worktree 的起始基线分支（可留空使用群默认基线或上游堆叠分支）。
    #[serde(default)]
    pub source_branch: Option<String>,
    /// 子任务 MR 目标分支（可与 `source_branch` 不同）。
    #[serde(default)]
    pub target_branch: Option<String>,
    /// 多仓库项目下本子任务实际需要修改的仓库目录子集（为空表示按全部绑定 root 处理）。
    #[serde(default)]
    pub roots: Vec<String>,
    /// 串行/堆叠分支依赖的上游子任务下标（0-based，必须小于当前下标，防成环）。
    #[serde(default)]
    pub depends_on: Option<usize>,
}

/// 兼容测试辅助：委托给 `base_branch::resolve` 核实模型选出的基线分支是否直接被认可（不含安全降级）。
#[cfg(test)]
pub(super) fn is_requested_base_with_context(
    record: &Record,
    branch: &str,
    release_branches: &[(String, String)],
    repo_branches: &[String],
) -> bool {
    let facts_list: Vec<facts::ReleaseBranchFact> = release_branches
        .iter()
        .map(|(key, fact_branch)| facts::ReleaseBranchFact {
            key: key.clone(),
            value: String::new(),
            branch: fact_branch.clone(),
            authority: "verified".into(),
            group_exact: true,
        })
        .collect();
    let ctx = base_branch::Context {
        record,
        configured_base: None,
        repo_default_branch: None,
        repo_branches,
        release_facts: &facts_list,
        awaiting_plans: &[],
        recent_sender_texts: &[],
    };
    matches!(base_branch::resolve(branch, &ctx), base_branch::Resolution::Accepted { .. })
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
    /// base branch (always attempting remote fetch first when a branch is named, falling back
    /// to local ref if offline; for stacked sub-tasks cuts directly from the upstream branch).
    /// A directory outside Git is handed to the session as-is and noted in the inbox.
    fn open_task_workspace(
        storage: &Path,
        root: &str,
        branch: Option<&str>,
        target_branch: Option<&str>,
        stacked_from: Option<&str>,
        attached: bool,
        notes: &mut Vec<String>,
    ) -> Result<TaskWorkspace, String> {
        let path = crate::git::expand_home(root);
        if !path.is_dir() {
            return Err(format!("项目目录不存在：{root}"));
        }
        if crate::git::git_stdout(&path, &["rev-parse", "--show-toplevel"]).is_none() {
            notes.push(format!("{root} 不是 Git 仓库，开发会话直接在该目录工作"));
            return Ok(TaskWorkspace {
                root: root.into(),
                base_branch: branch.unwrap_or_default().into(),
                target_branch: target_branch.map(str::to_owned),
                worktree: None,
                reference_only: false,
            });
        }
        let checkout_branch = crate::git::git_stdout(&path, &["symbolic-ref", "--quiet", "--short", "HEAD"]);
        let remote_default = crate::git::git_stdout(&path, &["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"])
            .map(|s| s.strip_prefix("origin/").unwrap_or(&s).to_owned());
        let create = |revision, fetch_latest| crate::session_worktrees::create(
            storage,
            &path,
            &path,
            revision,
            crate::session_worktrees::SetupOptions { fetch_latest, attached, ..Default::default() },
            crate::sessions::encoded_sessions_dir,
        );
        // 堆叠子任务（Stacked Worktree）：直接从上游子任务的本地任务分支切出。
        if let Some(upstream) = stacked_from {
            let local_ref = format!("refs/heads/{upstream}");
            if crate::git::git_stdout(&path, &["rev-parse", "--verify", &format!("{local_ref}^{{commit}}")]).is_some() {
                let worktree = create(&local_ref, false)
                    .map_err(|error| format!("项目 {root}（堆叠自上游分支 {upstream}）：{error}"))?;
                let effective_target = target_branch
                    .or(branch)
                    .unwrap_or(upstream)
                    .to_owned();
                notes.push(format!(
                    "堆叠开发工作树 {} 基于上游分支 {}（{}），MR 目标 {}",
                    worktree.branch,
                    upstream,
                    worktree.base.chars().take(8).collect::<String>(),
                    effective_target
                ));
                return Ok(TaskWorkspace {
                    root: root.into(),
                    base_branch: upstream.to_owned(),
                    target_branch: Some(effective_target),
                    worktree: Some(worktree),
                    reference_only: false,
                });
            }
        }

        let effective_branch = branch.or(remote_default.as_deref());
        let display_branch = effective_branch.or(checkout_branch.as_deref()).unwrap_or("HEAD");
        let result = if let Some(branch_name) = effective_branch {
            let local = format!("refs/heads/{branch_name}");
            let tracking = format!("refs/remotes/origin/{branch_name}");
            let exists = |reference: &str| {
                crate::git::git_stdout(&path, &["rev-parse", "--verify", &format!("{reference}^{{commit}}")]).is_some()
            };
            // 修复旧 Bug：即使本机当前目录刚好停在同名分支上，也优先拉取 origin 最新提交，
            // 避免基于落后几十个 commit 的本地旧 HEAD 切出过时代码；离线时再平滑回退本地引用。
            let reference = if exists(&tracking) {
                Some(tracking)
            } else if exists(&local) {
                Some(local)
            } else {
                None
            };
            if let Some(reference) = reference {
                create(&reference, true).or_else(|_| {
                    let worktree = create(&reference, false)?;
                    notes.push(format!("未能拉取 {branch_name} 的最新远端提交，{root} 使用本地已有分支引用"));
                    Ok(worktree)
                })
            } else if branch.is_some() {
                return Err(format!("项目 {root} 找不到指定基线分支 {branch_name}，请核对本地或 origin 分支。"));
            } else {
                create("HEAD", false)
            }
        } else {
            create("HEAD", false)
        };
        let worktree = result.map_err(|error: String| format!("项目 {root}（基线 {display_branch}）：{error}"))?;
        let target = target_branch.map(str::to_owned).filter(|t| t != display_branch);
        if let Some(mr_target) = &target {
            notes.push(format!(
                "开发工作树 {} 切自 {display_branch}（{}），MR 目标 {mr_target}",
                worktree.branch,
                worktree.base.chars().take(8).collect::<String>()
            ));
        } else {
            notes.push(format!(
                "开发工作树 {} 基于 {display_branch}（{}）",
                worktree.branch,
                worktree.base.chars().take(8).collect::<String>()
            ));
        }
        Ok(TaskWorkspace {
            root: root.into(),
            base_branch: display_branch.into(),
            target_branch: target,
            worktree: Some(worktree),
            reference_only: false,
        })
    }

    pub(crate) fn prepare_project_session(
        &self,
        id: &str,
        run: Option<&str>,
        extra_roots: &[String],
        base_branch: Option<&str>,
        confirmed_base: bool,
    ) -> Result<PreparedTask, String> {
        self.prepare_project_session_inner(
            &crate::session_worktrees::storage()?,
            id,
            run,
            extra_roots,
            base_branch,
            confirmed_base,
        )
    }

    #[cfg(test)]
    pub(super) fn prepare_project_session_in(&self, storage: &Path, id: &str, run: Option<&str>, extra_roots: &[String]) -> Result<PreparedTask, String> {
        self.prepare_project_session_inner(storage, id, run, extra_roots, None, false)
    }

    #[cfg(test)]
    pub(super) fn prepare_project_session_with_base(&self, storage: &Path, id: &str, run: Option<&str>, extra_roots: &[String], base_branch: Option<&str>) -> Result<PreparedTask, String> {
        self.prepare_project_session_inner(storage, id, run, extra_roots, base_branch, false)
    }

    pub(super) fn prepare_project_session_inner(
        &self,
        storage: &Path,
        id: &str,
        run: Option<&str>,
        extra_roots: &[String],
        base_branch: Option<&str>,
        confirmed_base: bool,
    ) -> Result<PreparedTask, String> {
        let claim = self.claim_task(id, run)?;
        let owner_confirmed = run.is_none() && confirmed_base;
        let requested_base = base_branch.or(claim.record.requested_base_branch.as_deref());
        let target_branch = claim.record.requested_target_branch.as_deref();
        let all_roots = Self::task_roots(&claim.record.cwd, extra_roots)?;
        // 多仓库懒检出：若任务显式指定了 `target_roots`，仅在指定仓库上创建 Worktree，
        // 其余附加目录仍按参考目录挂载（`worktree: None, reference_only: true`），不白建工作树与空分支。
        let (roots, checkout_flags): (Vec<String>, Vec<bool>) = if claim.record.target_roots.is_empty() {
            let len = all_roots.len();
            (all_roots.clone(), vec![true; len])
        } else {
            let norm = |p: &str| p.trim().trim_end_matches(['/', '\\']).to_owned();
            let wanted: Vec<String> = claim.record.target_roots.iter().map(|r| norm(r)).collect();
            let is_wanted = |root: &str| {
                let nr = norm(root);
                let base_name = Path::new(&nr).file_name().and_then(|n| n.to_str()).unwrap_or("");
                wanted.iter().any(|w| w == &nr || (!base_name.is_empty() && w == base_name))
            };
            let mut targeted = Vec::new();
            let mut reference = Vec::new();
            for root in &all_roots {
                if is_wanted(root) {
                    targeted.push(root.clone());
                } else {
                    reference.push(root.clone());
                }
            }
            if targeted.is_empty() {
                let len = all_roots.len();
                (all_roots.clone(), vec![true; len])
            } else {
                let mut flags = vec![true; targeted.len()];
                flags.extend(std::iter::repeat_n(false, reference.len()));
                targeted.extend(reference);
                (targeted, flags)
            }
        };
        let now = now_ms();
        let (release_facts, awaiting_plans, recent_texts, configured_primary) = {
            let inner = self.lock();
            let configured = inner.config.binding(&claim.record.binding_id)
                .and_then(|b| roots.first().and_then(|r| b.base_branch_for(r)))
                .map(str::to_owned);
            (
                facts::active_release_branch_facts(&inner.facts, memory::Scope::from(&claim.record), now),
                draft_context::awaiting_plans(&claim.record, &inner.inbox, now),
                base_branch::recent_sender_texts(&claim.record, &inner.inbox),
                configured,
            )
        };
        let discovered: Vec<draft_context::RepoBranches> = roots
            .iter()
            .zip(&checkout_flags)
            .filter(|(_, should_checkout)| **should_checkout)
            .filter_map(|(dir, _)| draft_context::discover_repo_branches(dir, None))
            .collect();
        let primary_default = discovered.first().map(|info| info.default_branch.as_str()).filter(|s| !s.is_empty());
        let repo_branches: Vec<String> = discovered.iter().flat_map(|info| info.branches.iter().cloned()).collect();
        let mut prep_notes = Vec::new();
        let resolved_base: Option<String> = if let Some(branch) = requested_base {
            if owner_confirmed {
                let trimmed = branch.trim();
                if !model::valid_branch_name(trimmed) || trimmed == "HEAD" {
                    return Err(format!("所选基线分支名无效：{trimmed}"));
                }
                Some(trimmed.to_owned())
            } else if claim.record.parent_id.is_empty() {
                let ctx = base_branch::Context {
                    record: &claim.record,
                    configured_base: configured_primary.as_deref(),
                    repo_default_branch: primary_default,
                    repo_branches: &repo_branches,
                    release_facts: &release_facts,
                    awaiting_plans: &awaiting_plans,
                    recent_sender_texts: &recent_texts,
                };
                match base_branch::resolve(branch, &ctx) {
                    base_branch::Resolution::Accepted { branch: resolved, .. } => Some(resolved),
                    base_branch::Resolution::FallbackToDefault { fallback, reason, .. } => {
                        prep_notes.push(reason);
                        Some(fallback)
                    }
                    base_branch::Resolution::NeedsConfirmation { message, .. } => {
                        return Err(message);
                    }
                }
            } else {
                Some(branch.to_owned())
            }
        } else {
            None
        };
        let fact_default = base_branch::default_from_facts(&release_facts, &repo_branches);
        let (branches, continuation, stacked_branches) = {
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
                if index == 0 {
                    resolved_base
                        .as_deref()
                        .or_else(|| binding.base_branch_for(root))
                        .or(fact_default.as_deref())
                } else if !claim.record.target_roots.is_empty() {
                    resolved_base.as_deref().or_else(|| binding.base_branch_for(root))
                } else {
                    binding.base_branch_for(root)
                }
                .map(str::to_owned)
            }).collect();
            let continuation = if claim.record.task_origin_id.is_empty() {
                None
            } else {
                let origin = continuation_origin(&claim.record, &inner.inbox, &claim.record.task_origin_id, Some(binding))?;
                Some(PreparedTask {
                    session: origin.task_session.clone().ok_or("找不到原开发会话")?,
                    workspaces: origin.task_workspaces.clone().ok_or("找不到原开发工作目录")?,
                })
            };
            // 若该子任务声明了 `depends_on_id`，读取上游子任务对应仓库的工作分支用于 Stacked Worktree。
            let stacked_branches: HashMap<String, String> = if !claim.record.depends_on_id.is_empty() {
                inner
                    .inbox
                    .iter()
                    .find(|row| row.id == claim.record.depends_on_id && row.owner_profile == claim.record.owner_profile)
                    .and_then(|upstream| upstream.task_workspaces.as_ref())
                    .map(|list| {
                        list.iter()
                            .filter_map(|w| w.worktree.as_ref().map(|t| (w.root.clone(), t.branch.clone())))
                            .collect()
                    })
                    .unwrap_or_default()
            } else {
                HashMap::new()
            };
            (branches, continuation, stacked_branches)
        };
        let mut notes = prep_notes;
        let _gate = crate::session_worktree_remove::checkout_lock(&crate::git::expand_home(&claim.record.cwd));
        let _checkout = _gate.read().map_err(|e| e.to_string())?;
        let saved = continuation.as_ref().map(|task| &task.workspaces).or(claim.record.task_workspaces.as_ref());
        // Records from before per-root checkouts keep their session in the bound directory.
        let legacy = claim.record.task_session.is_some() && saved.is_none();
        let mut synced_branch_changed = false;
        let mut newly_created_worktrees: Vec<crate::session_worktrees::SessionWorktree> = Vec::new();
        let workspaces = if legacy {
            roots.iter().zip(&branches).map(|(root, branch)| TaskWorkspace {
                root: root.clone(),
                base_branch: branch.clone().unwrap_or_default(),
                target_branch: target_branch.map(str::to_owned),
                worktree: None,
                reference_only: false,
            }).collect()
        } else {
            match saved {
                Some(saved) if saved.iter().map(|w| w.root.as_str()).eq(roots.iter().map(String::as_str)) => {
                    if base_branch.is_some_and(|branch| saved.first().is_none_or(|workspace| {
                        workspace.base_branch != branch && workspace.worktree.as_ref().is_none_or(|tree| tree.branch != branch)
                    })) {
                        return Err("消息指定的分支与原任务工作树不同，请确认是续做还是发起新任务。".into());
                    }
                    let mut synced = saved.clone();
                    for workspace in &mut synced {
                        if let Some(worktree) = workspace.worktree.as_mut() {
                            if let Some(updated) = crate::session_worktrees::sync_branch_from_checkout(worktree) {
                                *worktree = updated;
                                synced_branch_changed = true;
                            }
                            crate::session_worktrees::ensure_present(worktree)?;
                            if continuation.is_some() {
                                crate::session_worktree_remove::verify_checkout(worktree)?;
                            }
                        }
                    }
                    synced
                }
                Some(_) => return Err("开发会话的项目目录已变更，请在原项目中检查独立会话".into()),
                None => {
                    let mut workspaces = Vec::with_capacity(roots.len());
                    for (index, ((root, branch), should_checkout)) in roots.iter().zip(&branches).zip(&checkout_flags).enumerate() {
                        if !should_checkout {
                            workspaces.push(TaskWorkspace {
                                root: root.clone(),
                                base_branch: String::new(),
                                target_branch: None,
                                worktree: None,
                                reference_only: true,
                            });
                            continue;
                        }
                        let upstream = stacked_branches.get(root).map(String::as_str);
                        match Self::open_task_workspace(
                            storage,
                            root,
                            branch.as_deref(),
                            target_branch,
                            upstream,
                            index > 0,
                            &mut notes,
                        ) {
                            Ok(ws) => {
                                if let Some(wt) = &ws.worktree {
                                    newly_created_worktrees.push(wt.clone());
                                }
                                workspaces.push(ws);
                            }
                            Err(err) => {
                                // Roll back any earlier roots' worktrees created in this multi-root batch.
                                for wt in &newly_created_worktrees {
                                    crate::session_worktrees::rollback_created(wt);
                                }
                                return Err(err);
                            }
                        }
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
                let binding = inner.config.binding(&claim.record.binding_id);
                continuation_origin(&claim.record, &inner.inbox, &claim.record.task_origin_id, binding)?;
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
            Some(_) => {
                check_session(&self.lock())?;
                if synced_branch_changed {
                    let updated = workspaces.clone();
                    let _ = claim.save(|row| {
                        row.task_workspaces = Some(updated.clone());
                    });
                }
            }
            None => {
                if let Err(err) = claim.save_checked(check_session, |row| {
                    row.task_session = Some(session.clone());
                    row.task_workspaces = Some(workspaces.clone());
                    row.task_started_at = Some(now_ms());
                    row.base_branch_prompt = None;
                    row.last_error.clear();
                    if owner_confirmed {
                        row.requested_base_branch = resolved_base.clone();
                        row.error.clear();
                    }
                    row.notes.extend(notes);
                }) {
                    for wt in &newly_created_worktrees {
                        crate::session_worktrees::rollback_created(wt);
                    }
                    return Err(err);
                }
            }
        }
        Ok(PreparedTask { session, workspaces })
    }

    /// 将某个任务的工作树分支按仓库 `uniapp.md` / `SKILL.md` 规范重命名，并原子同步工作树元数据与收件箱台账。
    pub(crate) fn relabel_task_branch(&self, id: &str, run: Option<&str>, root: &str, branch: &str) -> Result<Vec<TaskWorkspace>, String> {
        let claim = self.claim_task(id, run)?;
        let mut workspaces = claim.record.task_workspaces.clone().ok_or("该任务尚未建立独立工作树")?;
        let norm = |p: &str| p.trim().trim_end_matches(['/', '\\']).to_owned();
        let wanted = norm(root);
        let mut renamed = false;
        let _gate = crate::session_worktree_remove::checkout_lock(&crate::git::expand_home(&claim.record.cwd));
        let _checkout = _gate.write().map_err(|e| e.to_string())?;
        claim.check_account()?;
        for workspace in &mut workspaces {
            let root_norm = norm(&workspace.root);
            let matches = wanted.is_empty()
                || root_norm == wanted
                || workspace.worktree.as_ref().is_some_and(|w| norm(&w.cwd.to_string_lossy()) == wanted);
            if !matches {
                continue;
            }
            if let Some(worktree) = workspace.worktree.as_mut() {
                *worktree = crate::session_worktrees::relabel_branch(worktree, branch)?;
                renamed = true;
                break;
            }
        }
        if !renamed {
            return Err("未找到匹配的 Git 工作树进行分支重命名".into());
        }
        let updated = workspaces.clone();
        claim.save(|row| {
            row.task_workspaces = Some(updated.clone());
            // 台账跟着工作树走：总汇报的「（分支 …）」标签优先读工作树，这里是它的回退。
            row.task_branch = branch.to_owned();
            row.notes.push(format!("任务分支已按规范重命名为 {branch}"));
        })?;
        Ok(workspaces)
    }

    /// 一拆多派单（`1 Envelope -> N WorkUnits`）：
    /// 领导一条消息同时委派多件独立或有依赖的任务时，为每个子任务创建独立的收件箱开发单元（各自独立 Worktree / 分支 / MR），
    /// 并把上游依赖下标连成 `depends_on_id`（支持 Stacked Worktree 堆叠分支）。
    pub(crate) fn dispatch_multi_tasks(
        &self,
        parent_id: &str,
        run: &str,
        specs: Vec<SubTaskSpec>,
        summary: &str,
        confidence: f64,
    ) -> Result<Vec<Record>, String> {
        if specs.is_empty() || specs.len() > 6 {
            return Err("一拆多派单需包含 1 至 6 个子任务".into());
        }
        let claim = self.claim_task(parent_id, Some(run))?;
        let (children, allow_auto) = {
            let mut inner = self.lock();
            claim.check(&inner)?;
            let binding = inner.config.binding(&claim.record.binding_id).ok_or("找不到群绑定")?.clone();
            let allow_auto = binding.allow_auto_develop == Some(true);
            let now = now_ms();
            let mut ids: Vec<String> = Vec::with_capacity(specs.len());
            for _ in 0..specs.len() {
                ids.push(uuid::Uuid::new_v4().to_string());
            }
            let mut created = Vec::with_capacity(specs.len());
            for (index, spec) in specs.into_iter().enumerate() {
                let title = spec.title.trim();
                if title.is_empty() {
                    return Err(format!("第 {} 个子任务缺少标题", index + 1));
                }
                if let Some(dep) = spec.depends_on {
                    if dep >= index {
                        return Err(format!("第 {} 个子任务的依赖下标 {dep} 必须指向前面的上游子任务", index + 1));
                    }
                }
                let source_branch = spec.source_branch.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
                if let Some(ref b) = source_branch {
                    if !model::valid_branch_name(b) {
                        return Err(format!("子任务起始分支名无效：{b}"));
                    }
                }
                let target_branch = spec.target_branch.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
                if let Some(ref b) = target_branch {
                    if !model::valid_branch_name(b) {
                        return Err(format!("子任务目标分支名无效：{b}"));
                    }
                }
                let prompt = if spec.prompt.trim().is_empty() {
                    title.to_owned()
                } else {
                    format!("{title}\n{}", spec.prompt.trim())
                };
                let child = Record {
                    id: ids[index].clone(),
                    event_key: format!("subtask:{parent_id}:{}", index + 1),
                    message_id: claim.record.message_id.clone(),
                    conversation_id: claim.record.conversation_id.clone(),
                    title: claim.record.title.clone(),
                    sender: claim.record.sender.clone(),
                    sender_id: claim.record.sender_id.clone(),
                    text: prompt,
                    quoted: claim.record.text.clone(),
                    quoted_message_id: claim.record.message_id.clone(),
                    thread_id: draft_context::root(&claim.record).to_owned(),
                    owner_profile: claim.record.owner_profile.clone(),
                    created_at: now + index as i64,
                    received_at: now + index as i64,
                    status: if allow_auto { status::QUEUED } else { status::NEEDS_YOU }.into(),
                    binding_id: claim.record.binding_id.clone(),
                    cwd: claim.record.cwd.clone(),
                    parent_id: parent_id.to_owned(),
                    depends_on_id: spec.depends_on.map(|dep| ids[dep].clone()).unwrap_or_default(),
                    requested_base_branch: source_branch,
                    requested_target_branch: target_branch,
                    target_roots: spec.roots,
                    orbit_only: !allow_auto,
                    needs_human: !allow_auto,
                    notes: vec![format!("拆自原消息的第 {}/{} 项子任务：{title}", index + 1, ids.len())],
                    ..Record::default()
                };
                created.push(child);
            }
            let mut inbox = inner.inbox.clone();
            let parent = inbox.iter_mut().find(|r| r.id == parent_id).ok_or("原消息已删除")?;
            parent.sub_task_ids = ids;
            parent.draft_run.clear();
            parent.claimed_at = None;
            parent.orbit_only = false;
            parent.needs_human = false;
            parent.confidence = Some(confidence.clamp(0.0, 1.0));
            parent.status = status::DRAFTED.into();
            parent.draft = if summary.trim().is_empty() {
                format!("已拆分为 {} 项独立子任务处理中。", created.len())
            } else {
                summary.trim().to_owned()
            };
            parent.notes.push(format!("已拆分为 {} 项子任务（各自独立 Worktree / 分支）", created.len()));
            inbox.extend(created.iter().cloned());
            write_json(&self.dir.join("dingtalk-inbox.json"), &inbox)?;
            inner.inbox = inbox;
            (created, allow_auto)
        };
        self.sink.changed();
        if allow_auto {
            for child in &children {
                if child.depends_on_id.is_empty() {
                    self.sink.message(child);
                }
            }
        }
        Ok(children)
    }

    #[allow(clippy::too_many_arguments, reason = "one field per column the finish writes")]
    /// `finish_automatic_task_with_lesson` 的无经验捕获入口；宿主循环走的是带经验的那个，
    /// 这一层目前只有测试在用。
    #[cfg(test)]
    pub(crate) fn finish_automatic_task(
        &self,
        id: &str,
        run: &str,
        session: &str,
        reply: &str,
        confidence: f64,
        basis: Option<&str>,
        notes: Vec<String>,
    ) -> Result<Record, String> {
        self.finish_automatic_task_with_lesson(id, run, session, reply, Some(confidence), false, None, basis, notes, None, &[], Vec::new())
    }

    #[allow(clippy::too_many_arguments, reason = "extends finish_automatic_task with optional verified dev lesson capture, pending media attachments, and manual-review handoff")]
    pub(crate) fn finish_automatic_task_with_lesson(
        &self,
        id: &str,
        run: &str,
        session: &str,
        reply: &str,
        confidence: Option<f64>,
        needs_human: bool,
        warning: Option<&str>,
        basis: Option<&str>,
        notes: Vec<String>,
        candidate: Option<learning::Candidate>,
        roots: &[String],
        pending_attachments: Vec<String>,
    ) -> Result<Record, String> {
        let claim = self.claim_task(id, Some(run))?;
        if claim.record.task_session.as_ref().map(|s| s.session_path.as_str()) != Some(session) {
            return Err("开发会话已变更".into());
        }
        let valid_confidence = confidence.filter(|c| c.is_finite() && (0.0..=1.0).contains(c));
        if reply.trim().is_empty() {
            return Err("开发会话尚无完整的回复内容".into());
        }
        if !needs_human && valid_confidence.is_none() {
            return Err("开发会话尚无完整的回复或有效的把握值".into());
        }
        let require_manual = needs_human || valid_confidence.is_none();
        // 同步开发会话中可能按 `uniapp.md` 重命名的合规分支名回 Worktree 元数据与台账；
        // 同时对附加仓库（`index > 0`）中零提交且零改动的冗余工作树自动回收，避免本机残留空工作树与空分支。
        let mut pruned_notes: Vec<String> = Vec::new();
        let synced_workspaces = claim.record.task_workspaces.as_ref().map(|list| {
            list.iter()
                .enumerate()
                .map(|(index, ws)| {
                    let mut next = ws.clone();
                    let Some(tree) = next.worktree.as_ref() else {
                        return next;
                    };
                    let gate = crate::session_worktree_remove::checkout_lock(&crate::git::expand_home(&ws.root));
                    if index > 0 {
                        if let Ok(_guard) = gate.write() {
                            if crate::session_worktrees::prune_if_untouched(tree) {
                                next.worktree = None;
                                next.reference_only = true;
                                let label = Path::new(&ws.root)
                                    .file_name()
                                    .and_then(|n| n.to_str())
                                    .unwrap_or(&ws.root);
                                pruned_notes.push(format!("已自动回收未改动的附加工作树：{label}"));
                                return next;
                            }
                        }
                    }
                    if let Ok(_guard) = gate.read() {
                        if let Some(updated) = crate::session_worktrees::sync_branch_from_checkout(tree) {
                            next.worktree = Some(updated);
                        }
                    }
                    next
                })
                .collect::<Vec<_>>()
        });
        // 从开发会话捕获 L3 抗演进工程经验（根因/修改源码锚点）。
        let lesson = candidate.and_then(|cand| {
            let cwd = claim.record.task_session.as_ref().map_or(claim.record.cwd.as_str(), |s| s.cwd.as_str());
            learning::Lesson::capture(cand, reply.trim(), cwd, roots)
        });
        let parent_id = claim.record.parent_id.clone();
        claim.check_account()?;
        let finished = claim.save(|row| {
            if let Some(ws) = synced_workspaces {
                row.task_workspaces = Some(ws);
            }
            if lesson.is_some() {
                row.pending_lesson = lesson;
            }
            row.orbit_only = false;
            row.draft_run.clear();
            row.claimed_at = None;
            row.status = if require_manual { status::NEEDS_YOU } else { status::DRAFTED }.into();
            row.needs_human = require_manual;
            row.confidence = valid_confidence;
            row.development_completed = true;
            row.base_branch_prompt = None;
            row.last_error.clear();
            row.error = warning.map(str::trim).unwrap_or_default().to_owned();
            row.draft = reply.trim().to_owned();
            row.pending_attachments = pending_attachments
                .into_iter()
                .map(|p| p.trim().to_owned())
                .filter(|p| !p.is_empty())
                .take(5)
                .collect();
            if let Some(basis) = basis.map(str::trim).filter(|text| !text.is_empty()) {
                row.notes.push(format!("依据：{basis}"));
            }
            // 网页端核对过的：开发会话到底读没读群勾选的技能，以及自动回收的空闲附加工作树记录。
            row.notes.extend(pruned_notes);
            row.notes.extend(notes.into_iter().filter(|note| !note.trim().is_empty()));
        })?;
        // 若为「一拆多」子任务，把完成进度回写到父记录、唤醒下游堆叠子任务，并在全部完工时生成总汇报草稿。
        if !parent_id.is_empty() {
            let unblocked: Vec<Record> = {
                let mut inner = self.lock();
                let wake = self.sync_multi_task_parent(&mut inner, &parent_id, Some(id), Some(reply));
                self.persist_inbox(&mut inner);
                wake
            };
            self.sink.changed();
            for next in &unblocked {
                self.sink.message(next);
            }
        }
        Ok(finished)
    }

    /// 同步「一拆多」父记录的进度、解除/级联暂停堆叠依赖，并在全部子任务收口时幂等生成总汇报草稿。
    pub(super) fn sync_multi_task_parent(
        &self,
        inner: &mut Inner,
        parent_id: &str,
        trigger_child_id: Option<&str>,
        finished_reply: Option<&str>,
    ) -> Vec<Record> {
        let Some(parent_idx) = inner.inbox.iter().position(|r| r.id == parent_id) else {
            return Vec::new();
        };
        let sub_ids = inner.inbox[parent_idx].sub_task_ids.clone();
        if sub_ids.is_empty() {
            return Vec::new();
        }
        if let Some(cid) = trigger_child_id {
            if !sub_ids.iter().any(|sub| sub == cid) {
                return Vec::new();
            }
            let trigger_blocked = inner
                .inbox
                .iter()
                .find(|r| r.id == cid)
                .is_some_and(|r| matches!(r.status.as_str(), status::FAILED | status::NEEDS_YOU | status::IGNORED));
            if trigger_blocked {
                // 上游堆叠任务失败/受阻时，级联暂停依赖它的下游排队任务，防止 DAG 死等。
                let mut blocked_set = vec![cid.to_owned()];
                loop {
                    let mut newly_blocked = Vec::new();
                    for row in &mut inner.inbox {
                        if row.parent_id == parent_id
                            && row.status == status::QUEUED
                            && blocked_set.iter().any(|b| b == &row.depends_on_id)
                        {
                            row.status = status::NEEDS_YOU.into();
                            row.orbit_only = true;
                            row.needs_human = true;
                            row.error = "上游依赖子任务未完成，已暂停执行".into();
                            row.notes.push("上游堆叠子任务受阻，已暂停等待确认".into());
                            newly_blocked.push(row.id.clone());
                        }
                    }
                    if newly_blocked.is_empty() {
                        break;
                    }
                    blocked_set.extend(newly_blocked);
                }
            }
        }

        let trigger_succeeded = trigger_child_id.is_some_and(|cid| {
            inner
                .inbox
                .iter()
                .find(|r| r.id == cid)
                .is_some_and(|r| matches!(r.status.as_str(), status::DRAFTED | status::SENT))
        });
        let unblocked: Vec<Record> = if trigger_succeeded {
            let cid = trigger_child_id.unwrap_or_default();
            inner
                .inbox
                .iter()
                .filter(|r| r.depends_on_id == cid && r.status == status::QUEUED)
                .cloned()
                .collect()
        } else {
            Vec::new()
        };

        let mut done_count = 0usize;
        let mut blocked_count = 0usize;
        let mut active_count = 0usize;
        let mut min_confidence: Option<f64> = None;
        let mut lines = Vec::with_capacity(sub_ids.len());
        for (idx, sub_id) in sub_ids.iter().enumerate() {
            let Some(child) = inner.inbox.iter().find(|r| r.id == *sub_id) else {
                continue;
            };
            let title: String = child.text.lines().next().unwrap_or("子任务").trim().chars().take(60).collect();
            let branch = child
                .task_workspaces
                .as_ref()
                .and_then(|list| list.first())
                .and_then(|ws| ws.worktree.as_ref())
                .map(|wt| wt.branch.as_str())
                .filter(|b| !b.is_empty())
                .or_else(|| (!child.task_branch.is_empty()).then_some(child.task_branch.as_str()));
            let branch_tag = branch.map(|b| format!("（分支 {b}）")).unwrap_or_default();
            match child.status.as_str() {
                status::DRAFTED | status::SENT => {
                    done_count += 1;
                    if let Some(c) = child.confidence {
                        min_confidence = Some(min_confidence.map_or(c, |prev| prev.min(c)));
                    }
                    let raw = if !child.reply.trim().is_empty() {
                        child.reply.as_str()
                    } else {
                        child.draft.as_str()
                    };
                    let snippet: String = raw.trim().lines().next().unwrap_or("已完成").chars().take(120).collect();
                    lines.push(format!("{}. ✅ {title}{branch_tag}：{snippet}", idx + 1));
                }
                status::FAILED | status::NEEDS_YOU | status::IGNORED => {
                    blocked_count += 1;
                    let reason_raw = if !child.error.trim().is_empty() {
                        child.error.as_str()
                    } else if !child.draft.trim().is_empty() {
                        child.draft.as_str()
                    } else {
                        "需要人工确认"
                    };
                    let reason: String = reason_raw.trim().lines().next().unwrap_or("需要人工确认").chars().take(120).collect();
                    let label = match child.status.as_str() {
                        status::FAILED => "失败",
                        status::IGNORED => "已忽略",
                        _ => "待确认",
                    };
                    lines.push(format!("{}. ⚠️ {title}{branch_tag}（{label}）：{reason}", idx + 1));
                }
                _ => {
                    active_count += 1;
                }
            }
        }

        if let Some(reply) = finished_reply {
            let summary: String = reply.trim().lines().next().unwrap_or("").chars().take(120).collect();
            if let Some(parent) = inner.inbox.get_mut(parent_idx) {
                parent.notes.push(format!(
                    "子任务进展（{}/{}）：{summary}",
                    done_count + blocked_count,
                    sub_ids.len()
                ));
            }
        }

        if active_count == 0 && !lines.is_empty() {
            let total = sub_ids.len();
            let any_blocked = blocked_count > 0;
            let rollup_body = format!(
                "【多任务总汇报】（完成 {done_count}/{total} 项{}）\n{}",
                if any_blocked { format!("，待处理 {blocked_count} 项") } else { String::new() },
                lines.join("\n")
            );
            let confidence = if any_blocked {
                0.4
            } else {
                min_confidence.unwrap_or(0.85).clamp(0.0, 1.0)
            };
            let rollup_key = format!("rollup:{parent_id}");
            if let Some(existing) = inner.inbox.iter_mut().find(|r| r.event_key == rollup_key) {
                if existing.status != status::SENT {
                    existing.draft = rollup_body;
                    existing.confidence = Some(confidence);
                    existing.needs_human = any_blocked;
                    existing.status = if any_blocked { status::NEEDS_YOU } else { status::DRAFTED }.into();
                }
            } else {
                let parent = inner.inbox[parent_idx].clone();
                if parent.status != status::SENT {
                    if let Some(row) = inner.inbox.get_mut(parent_idx) {
                        row.draft = rollup_body;
                        row.confidence = Some(confidence);
                        row.needs_human = any_blocked;
                        row.orbit_only = false;
                        row.status = if any_blocked { status::NEEDS_YOU } else { status::DRAFTED }.into();
                        row.notes.push(format!("全部 {total} 项子任务已收口（完成 {done_count} 项），已自动汇总至总汇报草稿"));
                    }
                } else {
                    let headline: String = parent.text.lines().next().unwrap_or("多任务").trim().chars().take(48).collect();
                    let now = now_ms();
                    let rollup = Record {
                        id: uuid::Uuid::new_v4().to_string(),
                        event_key: rollup_key,
                        message_id: parent.message_id.clone(),
                        conversation_id: parent.conversation_id.clone(),
                        title: parent.title.clone(),
                        sender: parent.sender.clone(),
                        sender_id: parent.sender_id.clone(),
                        text: format!("【总汇报】{headline}"),
                        quoted: parent.text.clone(),
                        quoted_message_id: parent.message_id.clone(),
                        thread_id: draft_context::root(&parent).to_owned(),
                        owner_profile: parent.owner_profile.clone(),
                        created_at: now,
                        received_at: now,
                        status: if any_blocked { status::NEEDS_YOU } else { status::DRAFTED }.into(),
                        binding_id: parent.binding_id.clone(),
                        cwd: parent.cwd.clone(),
                        parent_id: parent_id.to_owned(),
                        draft: rollup_body,
                        confidence: Some(confidence),
                        needs_human: any_blocked,
                        orbit_only: false,
                        notes: vec![format!("全部 {total} 项子任务已收口（完成 {done_count} 项，待确认 {blocked_count} 项），已自动生成总汇报草稿")],
                        ..Record::default()
                    };
                    if let Some(row) = inner.inbox.get_mut(parent_idx) {
                        row.notes.push(format!("全部 {total} 项子任务已收口，已生成总汇报草稿"));
                    }
                    inner.inbox.push(rollup);
                }
            }
        }
        unblocked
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

#[cfg(test)]
mod unit_tests {
    use super::*;

    #[test]
    fn requested_base_resolution_handles_exact_facts_and_colloquial_aliases() {
        let branches = vec![
            "dev".to_string(),
            "release/4.35".to_string(),
            "release/4.36".to_string(),
            "release/qa".to_string(),
        ];
        let facts = vec![("封版".to_string(), "release/4.35".to_string())];

        let mut r = Record::default();
        r.text = "请在 4.35 那个分支上修复登录闪退".into();
        assert!(is_requested_base_with_context(&r, "release/4.35", &[], &branches));
        assert!(!is_requested_base_with_context(&r, "release/4.36", &[], &branches));

        // L2 active release fact matches release cues
        r.text = "这个 bug 急，走当前封版分支修".into();
        assert!(is_requested_base_with_context(&r, "release/4.35", &facts, &branches));

        // Never match partial segment `qa` when text explicitly wrote `release/qa`
        r.text = "以 release/qa 分支为基线增加测试".into();
        assert!(is_requested_base_with_context(&r, "release/qa", &[], &branches));
        assert!(!is_requested_base_with_context(&r, "qa", &[], &branches));
    }

    #[test]
    fn worktree_relabel_and_checkout_sync_reject_protected_branches() {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("orbit-relabel-unit-{nanos}"));
        let repo = dir.join("repo");
        let storage = dir.join("wt");
        std::fs::create_dir_all(&repo).unwrap();
        crate::git::git_checked(&repo, &["init", "-b", "dev"]).unwrap();
        crate::git::git_checked(&repo, &["config", "user.name", "Orbit"]).unwrap();
        crate::git::git_checked(&repo, &["config", "user.email", "orbit@example.com"]).unwrap();
        std::fs::write(repo.join("a.txt"), "hello").unwrap();
        crate::git::git_checked(&repo, &["add", "."]).unwrap();
        crate::git::git_checked(&repo, &["commit", "-m", "init"]).unwrap();

        let sessions = dir.join("sessions");
        let created = crate::session_worktrees::create(
            &storage,
            &repo,
            &repo,
            "HEAD",
            crate::session_worktrees::SetupOptions::default(),
            |_| sessions.clone(),
        )
        .unwrap();
        assert!(crate::session_worktrees::relabel_branch(&created, "dev").is_err());
        assert!(crate::session_worktrees::relabel_branch(&created, "main").is_err());
        let renamed = crate::session_worktrees::relabel_branch(&created, "fix/pay-modal").unwrap();
        assert_eq!(renamed.branch, "fix/pay-modal");

        // Manual git branch -m by agent is synced cleanly on finish
        crate::git::git_checked(&renamed.cwd, &["branch", "-m", "feat/pay-modal-v2"]).unwrap();
        let synced = crate::session_worktrees::sync_branch_from_checkout(&renamed).unwrap();
        assert_eq!(synced.branch, "feat/pay-modal-v2");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sync_multi_task_parent_rolls_up_final_draft_and_cascades_stacked_failures() {
        struct NoopSink;
        impl Sink for NoopSink {
            fn changed(&self) {}
            fn message(&self, _record: &Record) {}
        }
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("orbit-rollup-unit-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();
        let core = Core::new(dir.clone(), Arc::new(NoopSink));

        // Case A: parent already SENT (leader got接单 ack); 2 stacked children finish -> generates 1 idempotent rollup draft.
        let mut parent = Record::default();
        parent.id = "p-sent".into();
        parent.message_id = "msg-1".into();
        parent.conversation_id = "cid-1".into();
        parent.title = "核心研发群".into();
        parent.sender = "王总".into();
        parent.text = "同时修登录超时和更新前端提示".into();
        parent.owner_profile = "corp:me".into();
        parent.binding_id = "b-1".into();
        parent.cwd = "/repo/app".into();
        parent.status = status::SENT.into();
        parent.sub_task_ids = vec!["c-1".into(), "c-2".into()];

        let mut c1 = Record::default();
        c1.id = "c-1".into();
        c1.parent_id = "p-sent".into();
        c1.text = "修复登录接口\n延长过期校验".into();
        c1.task_branch = "fix/login-timeout".into();
        c1.status = status::DRAFTED.into();
        c1.confidence = Some(0.92);
        c1.draft = "已完成登录接口修复，单测全绿。".into();

        let mut c2 = Record::default();
        c2.id = "c-2".into();
        c2.parent_id = "p-sent".into();
        c2.depends_on_id = "c-1".into();
        c2.text = "更新前端提示文案".into();
        c2.task_branch = "fix/login-toast".into();
        c2.status = status::QUEUED.into();

        {
            let mut inner = core.lock();
            inner.inbox = vec![parent, c1, c2];
            let wake = core.sync_multi_task_parent(&mut inner, "p-sent", Some("c-1"), Some("已完成登录接口修复，单测全绿。"));
            assert_eq!(wake.len(), 1);
            assert_eq!(wake[0].id, "c-2");
            assert!(!inner.inbox.iter().any(|r| r.event_key == "rollup:p-sent"), "no rollup while c-2 is still queued");

            // Now finish c-2 -> all children terminal -> rollup record created once.
            let c2_row = inner.inbox.iter_mut().find(|r| r.id == "c-2").unwrap();
            c2_row.status = status::DRAFTED.into();
            c2_row.confidence = Some(0.88);
            c2_row.draft = "已同步错误文案并补充 Vitest。".into();
            let wake2 = core.sync_multi_task_parent(&mut inner, "p-sent", Some("c-2"), Some("已同步错误文案并补充 Vitest。"));
            assert!(wake2.is_empty());

            // Calling sync again must remain idempotent (only 1 rollup record).
            let _ = core.sync_multi_task_parent(&mut inner, "p-sent", Some("c-2"), None);
            let rollups: Vec<_> = inner.inbox.iter().filter(|r| r.event_key == "rollup:p-sent").collect();
            assert_eq!(rollups.len(), 1);
            let rollup = rollups[0];
            assert_eq!(rollup.status, status::DRAFTED);
            assert_eq!(rollup.confidence, Some(0.88));
            assert!(!rollup.needs_human);
            assert!(rollup.draft.contains("完成 2/2 项"));
            assert!(rollup.draft.contains("fix/login-timeout"));
            assert!(rollup.draft.contains("fix/login-toast"));
        }

        // Case B: unsent parent + upstream child fails -> cascades pause to dependent child & updates parent draft in-place.
        let mut p2 = Record::default();
        p2.id = "p-draft".into();
        p2.status = status::DRAFTED.into();
        p2.sub_task_ids = vec!["d-1".into(), "d-2".into()];

        let mut d1 = Record::default();
        d1.id = "d-1".into();
        d1.parent_id = "p-draft".into();
        d1.text = "后端字段升级".into();
        d1.status = status::FAILED.into();
        d1.error = "缺少测试库权限".into();

        let mut d2 = Record::default();
        d2.id = "d-2".into();
        d2.parent_id = "p-draft".into();
        d2.depends_on_id = "d-1".into();
        d2.text = "前端适配新字段".into();
        d2.status = status::QUEUED.into();

        {
            let mut inner = core.lock();
            inner.inbox = vec![p2, d1, d2];
            let wake = core.sync_multi_task_parent(&mut inner, "p-draft", Some("d-1"), None);
            assert!(wake.is_empty());
            let dep = inner.inbox.iter().find(|r| r.id == "d-2").unwrap();
            assert_eq!(dep.status, status::NEEDS_YOU);
            assert!(dep.error.contains("上游依赖子任务未完成"));
            let updated_p2 = inner.inbox.iter().find(|r| r.id == "p-draft").unwrap();
            assert_eq!(updated_p2.status, status::NEEDS_YOU);
            assert!(updated_p2.needs_human);
            assert!(updated_p2.draft.contains("待处理 2 项"));
            assert!(updated_p2.draft.contains("缺少测试库权限"));
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
