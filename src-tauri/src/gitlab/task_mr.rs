//! Publish to the repository that owns both sides of the task's Git remote.
//! Use a stable source branch to reconcile a lost create-MR response.
use super::{encode_path_component, gitlab_get, gitlab_post_form, parse_work_item, project_from_remote, GitlabConfig};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct MergeRequest {
    pub repo: String,
    pub number: i64,
    pub url: String,
}

#[derive(Serialize)]
pub(crate) struct FollowNote {
    pub id: i64,
    pub updated_at: String,
    pub body: String,
}

pub(crate) struct FollowSnapshot {
    pub state: String,
    pub head: String,
    pub pipeline_id: Option<i64>,
    pub pipeline_status: String,
    pub notes: Vec<FollowNote>,
}

pub(crate) struct Repository {
    id: i64,
    repo: String,
    pub(crate) url: String,
    pub(crate) default_branch: Option<String>,
}

// Compare GitLab's advertised clone URLs, including protocol and nonstandard
// ports. scp-style SSH and ssh:// on the default port name the same endpoint.
fn clone_endpoint(raw: &str) -> Option<(String, String, u16, String)> {
    let expanded;
    let value = if raw.contains("://") {
        raw
    } else {
        let (host, path) = raw.split_once(':')?;
        expanded = format!("ssh://{host}/{}", path.trim_start_matches('/'));
        &expanded
    };
    let url = tauri::Url::parse(value).ok()?;
    let default_port = match url.scheme() {
        "https" => 443,
        "http" => 80,
        "ssh" => 22,
        _ => return None,
    };
    if url.query().is_some() || url.fragment().is_some() {
        return None;
    }
    let path = url.path().trim_end_matches('/');
    Some((
        url.scheme().into(),
        url.host_str()?.to_ascii_lowercase(),
        url.port().unwrap_or(default_port),
        path.strip_suffix(".git").unwrap_or(path).to_string(),
    ))
}

impl Repository {
    /// Read-only task context uses the checkout's fetch remote. It needs no push access.
    pub(crate) fn for_checkout(config: &GitlabConfig, cwd: &str) -> Result<Self, String> {
        let root = crate::git::expand_home(cwd);
        let remote = crate::git::git_remote_name(&root).ok_or("项目没有 Git 远端")?;
        let url = crate::git::git_stdout(&root, &["remote", "get-url", "--", &remote]).ok_or("找不到项目的拉取地址")?;
        Self::resolve(config, &url, &url)
    }
    pub(crate) fn resolve(config: &GitlabConfig, fetch: &str, push: &str) -> Result<Self, String> {
        // SSH clone paths may omit the instance's HTTP subpath. The project's
        // advertised clone endpoints below still have to match both Git URLs.
        let repo = project_from_remote(fetch, &config.url)
            .or_else(|| {
                let (scheme, _, _, path) = clone_endpoint(fetch)?;
                let repo = path.trim_start_matches('/');
                (scheme == "ssh" && super::valid_project_path(repo)).then(|| repo.to_owned())
            })
            .ok_or("Git 远端与收件箱配置的 GitLab 实例不匹配")?;
        let result = gitlab_get(config, &format!("/projects/{}", encode_path_component(&repo)))?.value;
        let id = result["id"].as_i64().filter(|id| *id > 0).ok_or("GitLab 未返回项目 ID")?;
        let url = format!("{}/{repo}", config.url.trim_end_matches('/'));
        if result["web_url"].as_str() != Some(&url) || result["path_with_namespace"].as_str() != Some(&repo) {
            return Err("GitLab 返回的项目与任务远端不一致".into());
        }
        let endpoints: Vec<_> = ["ssh_url_to_repo", "http_url_to_repo"]
            .iter()
            .filter_map(|key| clone_endpoint(result[*key].as_str()?))
            .collect();
        if ![fetch, push].iter().all(|raw| clone_endpoint(raw).is_some_and(|url| endpoints.contains(&url))) {
            return Err("任务的拉取或推送地址不属于同一个 GitLab 项目".into());
        }
        let default_branch = result["default_branch"].as_str().map(str::to_owned);
        Ok(Self { id, repo, url, default_branch })
    }

    pub(crate) fn path(&self) -> &str {
        &self.repo
    }

    fn receipt(&self, row: &Value, source: &str, target: &str) -> Result<MergeRequest, String> {
        let number = row["iid"].as_i64().filter(|iid| *iid > 0).ok_or("GitLab 未返回 MR 编号")?;
        let url = format!("{}/-/merge_requests/{number}", self.url);
        if row["source_project_id"].as_i64() != Some(self.id)
            || row["target_project_id"].as_i64() != Some(self.id)
            || row["source_branch"].as_str() != Some(source)
            || row["target_branch"].as_str() != Some(target)
            || row["web_url"].as_str() != Some(&url)
        {
            return Err("MR 的仓库、分支或链接与任务不一致，请在 GitLab 核对".into());
        }
        Ok(MergeRequest { repo: self.repo.clone(), number, url })
    }

    pub(crate) fn find(
        &self,
        config: &GitlabConfig,
        source: &str,
        target: &str,
    ) -> Result<Option<MergeRequest>, String> {
        self.find_with_state(config, source, target).map(|result| result.map(|(receipt, _)| receipt))
    }

    pub(crate) fn find_with_state(
        &self,
        config: &GitlabConfig,
        source: &str,
        target: &str,
    ) -> Result<Option<(MergeRequest, String)>, String> {
        let path = format!(
            "/projects/{}/merge_requests?scope=all&state=all&source_branch={}&per_page=100",
            self.id,
            encode_path_component(source)
        );
        let response = gitlab_get(config, &path)?;
        let rows = response.value.as_array().ok_or("GitLab 未返回 MR 列表")?;
        let mut found = None;
        for row in rows {
            if row["source_project_id"].as_i64().is_some_and(|id| id != self.id) {
                continue;
            }
            if found.is_some() {
                return Err("该任务分支关联了多个 MR，请在 GitLab 核对".into());
            }
            let receipt = self.receipt(row, source, target)?;
            found = Some((receipt, row["state"].as_str().unwrap_or_default().to_owned()));
        }
        if response.has_next_page {
            return Err("该任务分支的 MR 列表不完整，请在 GitLab 核对".into());
        }
        Ok(found)
    }

    pub(crate) fn follow_snapshot(
        &self,
        config: &GitlabConfig,
        mr: &MergeRequest,
        source: &str,
        expected_target: Option<&str>,
    ) -> Result<FollowSnapshot, String> {
        let path = format!("/projects/{}/merge_requests/{}", self.id, mr.number);
        let row = gitlab_get(config, &path)?.value;
        let target = expected_target.or_else(|| row["target_branch"].as_str()).ok_or("GitLab 未返回目标分支")?;
        if self.receipt(&row, source, target)? != *mr {
            return Err("GitLab 返回的 MR 与原任务不一致".into());
        }
        let text = |value: &Value| value.as_str().unwrap_or_default().to_owned();
        let state = text(&row["state"]);
        let head = text(&row["sha"]);
        if !matches!(state.as_str(), "opened" | "closed" | "merged")
            || !matches!(head.len(), 40 | 64) || !head.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("GitLab 未返回有效的 MR 状态或提交".into());
        }
        let notes = gitlab_get(config, &format!("{path}/notes?order_by=updated_at&sort=desc&per_page=20"))?.value;
        let notes = notes.as_array().ok_or("GitLab 未返回 MR 评论列表")?.iter()
            .filter(|row| row["system"].as_bool() == Some(false) && row["internal"].as_bool() != Some(true) && row["confidential"].as_bool() != Some(true))
            .filter_map(|row| Some(FollowNote {
                id: row["id"].as_i64()?,
                updated_at: text(&row["updated_at"]),
                body: row["body"].as_str()?.chars().take(700).collect(),
            })).collect();
        let pipeline = &row["head_pipeline"];
        let (pipeline_id, pipeline_status) = if pipeline["sha"].as_str() == Some(head.as_str()) {
            let status = pipeline["status"].as_str().unwrap_or_default();
            let status = match status {
                "created" | "waiting_for_resource" | "preparing" | "pending" | "running" | "success"
                | "failed" | "canceled" | "skipped" | "manual" | "scheduled" => status,
                _ => "",
            };
            (pipeline["id"].as_i64(), status.to_owned())
        } else { (None, String::new()) };
        Ok(FollowSnapshot { state, head, pipeline_id, pipeline_status, notes })
    }

    pub(crate) fn check_target(&self, config: &GitlabConfig, target: &str) -> Result<(), String> {
        self.branch(config, target).map(|_| ())
    }

    fn branch(&self, config: &GitlabConfig, target: &str) -> Result<Value, String> {
        let path = format!("/projects/{}/repository/branches/{}", self.id, encode_path_component(target));
        let response = gitlab_get(config, &path)?;
        if response.value["name"].as_str() != Some(target) {
            return Err("GitLab 上找不到选定的目标分支".into());
        }
        Ok(response.value)
    }

    pub(crate) fn branch_head(&self, config: &GitlabConfig, branch: &str) -> Result<String, String> {
        let row = self.branch(config, branch)?;
        row["commit"]["id"].as_str()
            .filter(|value| matches!(value.len(), 40 | 64) && value.bytes().all(|b| b.is_ascii_hexdigit()))
            .map(str::to_owned)
            .ok_or_else(|| "GitLab 未返回目标分支的提交 ID".into())
    }

    pub(crate) fn create(
        &self,
        config: &GitlabConfig,
        source: &str,
        target: &str,
        title: &str,
        notes: &str,
        base_sha: &str,
    ) -> Result<MergeRequest, String> {
        let path = format!("/projects/{}/merge_requests", self.id);
        let title = format!("Draft: {title}");
        let provenance = format!("Orbit 钉钉开发任务 · 基线提交 `{base_sha}`");
        let description = if notes.is_empty() { provenance } else { format!("{notes}\n\n{provenance}") };
        let row = gitlab_post_form(
            config,
            &path,
            &[("source_branch", source), ("target_branch", target), ("title", &title), ("description", &description)],
        )?;
        if !parse_work_item(&row.value, "pr", &self.repo).is_some_and(|item| item.draft) {
            return Err("请在 GitLab 核对新 MR 的草稿状态，再重试关联".into());
        }
        self.receipt(&row.value, source, target)
    }
}
