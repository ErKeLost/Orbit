//! Capture the on-disk work in a temporary Git index, then replay it against
//! the chosen base. Neither the source index nor its stash/branch is mutated.
use crate::git::{git_checked, git_cmd, git_stdout};
use std::{fs, path::Path, process::Command};

fn capture(command: &mut Command) -> Result<String, String> {
    let output = command.output().map_err(|error| error.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_owned());
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

pub(super) fn copy_local_changes(source: &Path, target: &Path) -> Result<(), String> {
    let head = git_stdout(source, &["rev-parse", "--verify", "HEAD"]).ok_or("找不到当前提交")?;
    let scratch = tempfile::tempdir().map_err(|error| error.to_string())?;
    let index = scratch.path().join("index");
    let private_git = |args: &[&str]| {
        let mut cmd = git_cmd();
        cmd.arg("-C")
            .arg(source)
            .args(args)
            .env("GIT_INDEX_FILE", &index)
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_AUTHOR_NAME", "Orbit")
            .env("GIT_AUTHOR_EMAIL", "orbit@localhost")
            .env("GIT_COMMITTER_NAME", "Orbit")
            .env("GIT_COMMITTER_EMAIL", "orbit@localhost");
        cmd
    };

    // The current index can include explicitly staged, otherwise ignored files.
    let index_path = git_stdout(
        source,
        &["rev-parse", "--path-format=absolute", "--git-path", "index"],
    )
    .ok_or("找不到 Git 索引路径")?;
    match fs::copy(index_path, &index) {
        Ok(_) => {
            // Force Git to recheck racily-clean entries against the worktree.
            let file = fs::OpenOptions::new()
                .write(true)
                .open(&index)
                .map_err(|e| e.to_string())?;
            file.set_modified(std::time::SystemTime::UNIX_EPOCH)
                .map_err(|e| e.to_string())?;
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            capture(&mut private_git(&["read-tree", &head]))?;
        }
        Err(error) => return Err(error.to_string()),
    }

    capture(&mut private_git(&["add", "-A", "--", "."]))?;
    let tree = capture(&mut private_git(&["write-tree"]))?;
    if git_stdout(source, &["rev-parse", "--verify", "HEAD"]).as_deref() != Some(head.as_str()) {
        return Err("项目在复制改动时切换了提交，请重试".into());
    }
    if git_stdout(source, &["rev-parse", &format!("{head}^{{tree}}")]).as_deref() == Some(&tree) {
        return Ok(());
    }
    let snapshot = capture(&mut private_git(&[
        "-c",
        "commit.gpgSign=false",
        "commit-tree",
        &tree,
        "-p",
        &head,
        "-m",
        "Orbit worktree snapshot",
    ]))?;
    git_checked(
        target,
        &[
            "-c",
            "rerere.enabled=false",
            "cherry-pick",
            "--no-commit",
            &snapshot,
        ],
    )
    .map_err(|error| format!("无法把当前改动应用到所选基线：{error}"))?;
    git_checked(target, &["reset", "--mixed", "--quiet", "HEAD"])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn copies_dirty_deleted_and_untracked_files_without_changing_original_index() {
        let tmp = tempfile::tempdir().unwrap();
        let source = tmp.path().join("project");
        let target = tmp.path().join("checkout");
        fs::create_dir(&source).unwrap();
        let git = |args: &[&str]| git_checked(&source, args).unwrap();
        git(&["init", "-q"]);
        fs::write(source.join(".gitignore"), "ignored*\n").unwrap();
        fs::write(source.join("file"), "base").unwrap();
        fs::write(source.join("gone"), "").unwrap();
        git(&["add", "."]);
        git(&[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@localhost",
            "-c",
            "commit.gpgSign=false",
            "commit",
            "-qm",
            "base",
        ]);
        git(&[
            "worktree",
            "add",
            "--detach",
            target.to_str().unwrap(),
            "HEAD",
        ]);

        fs::write(source.join("file"), "staged").unwrap();
        fs::write(source.join("ignored-but-staged"), "staged too").unwrap();
        git(&["add", "-f", "file", "ignored-but-staged"]);
        fs::write(source.join("file"), "working").unwrap();
        fs::remove_file(source.join("gone")).unwrap();
        fs::write(source.join("new file"), [0, 255, 0]).unwrap();
        fs::write(source.join("ignored"), "private").unwrap();
        let original_index = fs::read(source.join(".git/index")).unwrap();
        copy_local_changes(&source, &target).unwrap();
        assert_eq!(fs::read(source.join(".git/index")).unwrap(), original_index);
        assert_eq!(fs::read(target.join("file")).unwrap(), b"working");
        assert_eq!(fs::read(target.join("new file")).unwrap(), [0, 255, 0]);
        assert_eq!(
            fs::read(target.join("ignored-but-staged")).unwrap(),
            b"staged too"
        );
        assert!(!target.join("ignored").exists());
        assert!(!target.join("gone").exists());
        assert_eq!(
            git_stdout(&target, &["diff", "--cached", "--name-only"]),
            None
        );
    }
}
