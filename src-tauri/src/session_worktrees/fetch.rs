//! Resolve a branch through its configured remote before allocating the checkout.
use crate::{
    channels::cli_process::run_command,
    git::{git_checked, git_cmd, git_stdout},
};
use std::{path::Path, time::Duration};

pub(super) fn fetch_branch_base(repo: &Path, revision: &str) -> Result<String, String> {
    let refname = git_stdout(
        repo,
        &[
            "rev-parse",
            "--symbolic-full-name",
            "--verify",
            "--end-of-options",
            revision,
        ],
    )
    .ok_or("请选择本地分支或远端跟踪分支来获取最新提交")?;
    let remotes = git_stdout(repo, &["remote"]).ok_or("当前仓库尚未配置远端")?;
    let (remote, source, dest) = if let Some(branch) = refname.strip_prefix("refs/heads/") {
        let upstream = git_stdout(
            repo,
            &[
                "for-each-ref",
                "--format=%(upstream:remotename)%00%(upstream:remoteref)%00%(upstream)",
                &refname,
            ],
        )
        .ok_or("无法读取分支的上游配置")?;
        let parts = upstream.split('\0').collect::<Vec<_>>();
        match parts.as_slice() {
            ["", "", ""] => (
                "origin".to_owned(),
                refname.clone(),
                format!("refs/remotes/origin/{branch}"),
            ),
            [remote, source, dest] => (
                (*remote).to_owned(),
                (*source).to_owned(),
                (*dest).to_owned(),
            ),
            _ => return Err("无法解析分支的上游配置".into()),
        }
    } else if let Some(short) = refname.strip_prefix("refs/remotes/") {
        let remote = remotes
            .lines()
            .filter(|remote| {
                short
                    .strip_prefix(remote)
                    .is_some_and(|tail| tail.starts_with('/'))
            })
            .max_by_key(|remote| remote.len())
            .ok_or("找不到跟踪分支所属的远端")?;
        (
            remote.to_owned(),
            format!("refs/heads/{}", &short[remote.len() + 1..]),
            refname.clone(),
        )
    } else {
        return Err("请选择本地分支或远端跟踪分支来获取最新提交".into());
    };

    if !remotes.lines().any(|name| name == remote)
        || !source.starts_with("refs/heads/")
        || !dest.starts_with("refs/remotes/")
    {
        return Err("找不到对应远端分支，请检查分支的上游配置".into());
    }
    git_checked(repo, &["check-ref-format", &source])?;
    git_checked(repo, &["check-ref-format", &dest])?;
    let refspec = format!("+{source}:{dest}");
    let mut command = git_cmd();
    command
        .current_dir(repo)
        .args([
            "-c",
            "credential.interactive=false",
            "fetch",
            "--no-tags",
            "--no-recurse-submodules",
            "--no-write-fetch-head",
            "--refmap=",
            "--",
            &remote,
            &refspec,
        ])
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_ASKPASS", "")
        .env("SSH_ASKPASS_REQUIRE", "never")
        .env("GCM_INTERACTIVE", "Never");
    let result = run_command(&mut command, Duration::from_secs(60))?;
    if result.timed_out {
        return Err("获取远端分支超时，请重试或使用本地版本".into());
    }
    if !result.success() {
        // Git's stderr may include an authenticated URL. Only expose the configured remote name and ref.
        return Err(format!(
            "无法获取 {remote} 上的 {source}，请检查分支、连接和 Git 凭据，或使用本地版本"
        ));
    }
    git_stdout(
        repo,
        &[
            "rev-parse",
            "--verify",
            "--end-of-options",
            &format!("{dest}^{{commit}}"),
        ],
    )
    .ok_or("无法解析获取的远端提交".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn refreshes_the_configured_upstream_and_never_advances_the_local_branch() {
        let temp = tempfile::tempdir().unwrap();
        let remote = temp.path().join("upstream repo");
        let client = temp.path().join("client");
        fs::create_dir(&remote).unwrap();
        git_checked(&remote, &["init", "-qb", "server-branch"]).unwrap();
        let commit = |message: &str| {
            git_checked(
                &remote,
                &[
                    "-c",
                    "user.name=test",
                    "-c",
                    "user.email=test@example.org",
                    "-c",
                    "commit.gpgsign=false",
                    "commit",
                    "--allow-empty",
                    "-qm",
                    message,
                ],
            )
            .unwrap()
        };
        commit("old");
        git_checked(
            temp.path(),
            &[
                "clone",
                "-q",
                remote.to_str().unwrap(),
                client.to_str().unwrap(),
            ],
        )
        .unwrap();
        git_checked(&client, &["branch", "-m", "local-branch"]).unwrap();
        let old = git_stdout(&client, &["rev-parse", "HEAD"]).unwrap();
        commit("new");
        let new = git_stdout(&remote, &["rev-parse", "HEAD"]).unwrap();
        assert_eq!(fetch_branch_base(&client, "HEAD").unwrap(), new);
        assert_eq!(
            git_stdout(&client, &["rev-parse", "HEAD"]),
            Some(old.clone())
        );
        assert!(fetch_branch_base(&client, &old).is_err());
        git_checked(&client, &["tag", "v1"]).unwrap();
        assert!(fetch_branch_base(&client, "v1").is_err());
        commit("newest");
        assert_eq!(
            fetch_branch_base(&client, "origin/server-branch").unwrap(),
            git_stdout(&remote, &["rev-parse", "HEAD"]).unwrap()
        );
    }
}
