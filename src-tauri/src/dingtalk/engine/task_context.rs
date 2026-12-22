use super::tasks::scoped_record;
use super::*;
use crate::gitlab::{task_mr::Repository, GitlabConfig};
use regex::Regex;
use std::sync::LazyLock;

const CONTINUATION_WINDOW: i64 = 2 * 60 * 60 * 1000;
static WEB_URL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"https?://[^\s<>()（）\x60，。；、]+").unwrap());

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskContext {
    quoted: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    task_brief: String,
    thread: Vec<draft_context::Turn>,
    recent_task: Option<draft_context::Turn>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    evolved_skills: Vec<super::evolution::ActiveSkill>,
}

#[derive(PartialEq, Eq, Serialize)]
struct Publication {
    project: String,
    source: String,
    target: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PublicationCandidate {
    id: String,
    request: String,
    previous_reply: String,
    publication: Publication,
}

// Read the structured GitLab creation URL in the prior delivery. A link without
// a target parameter leaves the branch unknown until the drafting model proposes it.
fn pending_publication(reply: &str) -> Option<Publication> {
    let mut result = None;
    for link in WEB_URL.find_iter(reply) {
        let Ok(mut url) = tauri::Url::parse(link.as_str()) else {
            continue;
        };
        let Some(project) = url.path().strip_suffix("/-/merge_requests/new") else {
            continue;
        };
        if !url.username().is_empty()
            || url.password().is_some()
            || url.fragment().is_some()
            || result.is_some()
        {
            return None;
        }
        let mut source = None;
        let mut target = None;
        for (key, value) in url.query_pairs() {
            let branch = match key.as_ref() {
                "merge_request[source_branch]" => &mut source,
                "merge_request[target_branch]" => &mut target,
                _ => continue,
            };
            if value.is_empty() || value.len() > 240 || branch.replace(value.into_owned()).is_some()
            {
                return None;
            }
        }
        let source = source?;
        if target.as_ref() == Some(&source) {
            return None;
        }
        let project = project.to_owned();
        url.set_path(&project);
        url.set_query(None);
        result = Some(Publication {
            project: url.to_string(),
            source,
            target,
        });
    }
    result
}

fn prior_task(current: &Record, other: &Record) -> bool {
    !current.sender_id.is_empty()
        && current.sender_id == other.sender_id
        && current.id != other.id
        && current.binding_id == other.binding_id
        && current.owner_profile == other.owner_profile
        && current.cwd == other.cwd
        && current.conversation_id == other.conversation_id
        && other.assignment.is_none()
        && !other.owner_command
        && other.has_development()
        && other.received_at <= current.received_at
        && if !current.thread_id.is_empty() {
            draft_context::root(other) == current.thread_id
        } else {
            current.quoted_message_id.is_empty()
                && current.received_at.saturating_sub(other.received_at) <= CONTINUATION_WINDOW
        }
}

pub(super) fn publication_candidates(inner: &Inner, current: &Record) -> Vec<PublicationCandidate> {
    let reviews = inner.reviews(current);
    let mut candidates: Vec<_> = inner
        .inbox
        .iter()
        .filter(|other| prior_task(current, other) && other.status == status::SENT)
        .collect();
    candidates.sort_by_key(|record| std::cmp::Reverse(record.received_at));
    candidates
        .into_iter()
        .filter_map(|other| {
            let reply = reviews
                .by_message(&other.reply_message_id)
                .unwrap_or(&other.reply);
            Some(PublicationCandidate {
                id: other.id.clone(),
                request: other.text.chars().take(320).collect(),
                previous_reply: reply.chars().take(900).collect(),
                publication: pending_publication(reply)?,
            })
        })
        .take(5)
        .collect()
}

fn select_publication(
    inner: &Inner,
    current: &Record,
    task_id: &str,
) -> Result<Publication, String> {
    publication_candidates(inner, current)
        .into_iter()
        .find(|candidate| candidate.id == task_id)
        .map(|candidate| candidate.publication)
        .ok_or_else(|| "找不到这次续接的原任务发布记录，请引用原任务或在收件箱确认。".into())
}

impl Core {
    pub(crate) fn task_context(&self, id: &str, run: Option<&str>) -> Result<TaskContext, String> {
        let (inner, owner) = self.verified_owner()?;
        let record = scoped_record(&inner, id, &owner)?;
        if run.is_some_and(|run| {
            run.is_empty() || record.draft_run != run || record.status != status::RUNNING
        }) {
            return Err("这轮开发任务已经结束".into());
        }
        let reviews = inner.reviews(record);
        let mut context = TaskContext {
            quoted: reviews
                .by_message(&record.quoted_message_id)
                .map(draft_context::review_notice)
                .unwrap_or_else(|| record.quoted.clone()),
            task_brief: record.task_brief.clone(),
            thread: draft_context::turns(
                record,
                &inner.inbox,
                inner.ledger_for_thread(record),
                &reviews,
            ),
            recent_task: None,
            evolved_skills: self.evolved_skills(record),
        };
        if context.thread.is_empty() && record.quoted_message_id.is_empty() {
            let mut candidates = inner
                .inbox
                .iter()
                .filter(|other| prior_task(record, other) && other.status == status::SENT);
            if let Some(previous) = candidates.next().filter(|_| candidates.next().is_none()) {
                let reply = reviews
                    .by_message(&previous.reply_message_id)
                    .unwrap_or(&previous.reply);
                context.recent_task = Some(draft_context::Turn {
                    sender: previous.sender.chars().take(80).collect(),
                    text: previous.text.chars().take(400).collect(),
                    reply: reply.chars().take(700).collect(),
                    auto: previous.auto,
                    correction: None,
                });
            }
        }
        Ok(context)
    }

    pub(crate) fn retry_project_mr(
        &self,
        id: &str,
        run: &str,
        task_id: &str,
        model_target: Option<&str>,
        roots: &[String],
        get_config: impl FnOnce() -> Result<GitlabConfig, String>,
    ) -> Result<Record, String> {
        let claim = self.claim_task(id, Some(run))?;
        let publication = {
            let inner = self.lock();
            claim.check(&inner)?;
            let binding = inner
                .config
                .binding(&claim.record.binding_id)
                .ok_or("找不到群绑定")?;
            if binding.allow_auto_develop != Some(true) {
                return Err("本群需要手动开始开发".into());
            }
            select_publication(&inner, &claim.record, task_id)?
        };
        let original = self.claim_task(task_id, None)?;
        let config = get_config()?;
        let repo = std::iter::once(&claim.record.cwd)
            .chain(roots.iter().take(20))
            .filter_map(|root| Repository::for_checkout(&config, root).ok())
            .find(|repo| repo.url == publication.project)
            .ok_or("找不到与原任务发布链接一致的绑定项目 GitLab 仓库")?;
        let target = match (publication.target.as_deref(), model_target) {
            (Some(saved), Some(proposed)) if saved != proposed => {
                return Err("续接目标分支与原任务记录不一致，请确认。".into());
            }
            (Some(saved), _) => saved,
            (None, Some(proposed))
                if proposed != publication.source
                    && proposed.len() <= 240
                    && !proposed.is_empty()
                    && !proposed.chars().any(char::is_control) =>
            {
                proposed
            }
            _ => return Err("原任务的目标分支待确认。".into()),
        };
        let outcome = match repo.find_with_state(&config, &publication.source, target)? {
            Some((receipt, state)) => {
                let detail = match state.as_str() {
                    "opened" => "已存在",
                    "closed" => "已关闭",
                    "merged" => "已合并",
                    _ => return Err("GitLab 返回了未知的 MR 状态，请在原任务中核对".into()),
                };
                format!(
                    "MR !{}（{} → {}）{}。{}",
                    receipt.number, publication.source, target, detail, receipt.url
                )
            }
            None => {
                // An old free-text reply is sufficient for checking existing MRs, but
                // confirm a proposed target against GitLab metadata before creating one.
                if publication.target.is_none() && repo.default_branch.as_deref() != Some(target) {
                    return Err(
                        "历史记录没有结构化目标，且推断分支与 GitLab 默认分支不同，请确认后发布。"
                            .into(),
                    );
                }
                repo.check_target(&config, &publication.source)?;
                let base = repo.branch_head(&config, target)?;
                claim.check_account()?;
                original.check_account()?;
                {
                    let inner = self.lock();
                    let active = inner
                        .config
                        .binding(&claim.record.binding_id)
                        .is_some_and(|b| b.allow_auto_develop == Some(true));
                    if !active || select_publication(&inner, &claim.record, task_id)? != publication
                    {
                        return Err("原任务的发布信息已变更".into());
                    }
                }
                let subject: String = publication.source.chars().take(170).collect();
                let receipt =
                    repo.create(&config, &publication.source, target, &subject, "", &base)?;
                format!(
                    "已创建草稿 MR !{}（{} → {}）。{}",
                    receipt.number, publication.source, target, receipt.url
                )
            }
        };
        claim.check_account()?;
        claim.save(|row| {
            row.thread_id = draft_context::root(&original.record).to_owned();
            row.draft = outcome;
            row.confidence = Some(1.0);
            row.status = status::DRAFTED.into();
            row.orbit_only = false;
            row.needs_human = false;
            row.draft_run.clear();
        })
    }
}
