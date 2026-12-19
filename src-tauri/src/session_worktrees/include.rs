//! A repository can share local, ignored files with new session checkouts by
//! listing them in .worktreeinclude using Git's exclude-file syntax.
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufWriter, Seek, Write};
use std::path::{Component, Path};
use std::process::Output;

const MAX_INCLUDED_FILES: usize = 2_000;
const MAX_INCLUDED_BYTES: u64 = 256 * 1024 * 1024;

#[cfg(target_os = "macos")]
fn try_clonefile(src: &Path, dst: &Path) -> bool {
    use std::ffi::{c_char, c_int, CString};
    use std::os::unix::ffi::OsStrExt;
    const CLONE_NOFOLLOW: u32 = 0x0001;
    extern "C" {
        fn clonefile(src: *const c_char, dst: *const c_char, flags: u32) -> c_int;
    }
    let Ok(c_src) = CString::new(src.as_os_str().as_bytes()) else {
        return false;
    };
    let Ok(c_dst) = CString::new(dst.as_os_str().as_bytes()) else {
        return false;
    };
    // SAFETY: both paths are valid NUL-terminated C strings; CLONE_NOFOLLOW avoids
    // following symlinks and clonefile atomically fails with EEXIST if dst exists.
    unsafe { clonefile(c_src.as_ptr(), c_dst.as_ptr(), CLONE_NOFOLLOW) == 0 }
}

pub(super) fn copy_included_files(source: &Path, tree: &Path) -> Result<(), String> {
    copy_files(source, tree).map_err(|error| format!("复制 .worktreeinclude 文件失败：{error}"))
}

fn copy_files(source: &Path, tree: &Path) -> io::Result<()> {
    match fs::symlink_metadata(source.join(".worktreeinclude")) {
        Ok(meta) if meta.is_file() => {}
        Ok(_) => return Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e),
    }

    // Let Git interpret both sets of rules, including nested .gitignore files,
    // negations and global excludes. NUL delimiters preserve embedded newlines.
    let matched = crate::git::git_cmd()
        .current_dir(source)
        .args([
            "ls-files",
            "-z",
            "--others",
            "--ignored",
            "--exclude-from=.worktreeinclude",
        ])
        .output()?;
    check_git(&matched)?;
    if matched.stdout.is_empty() {
        return Ok(());
    }
    let mut candidates = tempfile::tempfile()?;
    {
        let mut writer = BufWriter::new(&mut candidates);
        for path in matched.stdout.split_inclusive(|&b| b == 0) {
            // A filename beginning with a colon must not be parsed as pathspec magic.
            writer.write_all(b"./")?;
            writer.write_all(path)?;
        }
        writer.flush()?;
    }
    candidates.rewind()?;
    let ignored = crate::git::git_cmd()
        .current_dir(source)
        .args(["check-ignore", "-z", "--stdin"])
        .stdin(candidates)
        .output()?;
    if ignored.status.code() == Some(1) {
        return Ok(());
    }
    check_git(&ignored)?;
    let mut copied_files = 0usize;
    let mut copied_bytes = 0u64;
    for bytes in ignored.stdout.split(|&b| b == 0).filter(|s| !s.is_empty()) {
        if copied_files >= MAX_INCLUDED_FILES || copied_bytes >= MAX_INCLUDED_BYTES {
            log::warn!(
                "[session-worktrees] .worktreeinclude copy cap reached (files={copied_files}, bytes={copied_bytes}); skipping remaining ignored files"
            );
            break;
        }
        #[cfg(unix)]
        let path = {
            use std::os::unix::ffi::OsStrExt;
            Path::new(std::ffi::OsStr::from_bytes(bytes))
        };
        #[cfg(not(unix))]
        let path = Path::new(std::str::from_utf8(bytes).map_err(io::Error::other)?);
        let added = copy_regular_file(source, tree, path.strip_prefix(".").unwrap_or(path))?;
        if let Some(size) = added {
            copied_files += 1;
            copied_bytes = copied_bytes.saturating_add(size);
        }
    }
    Ok(())
}

fn check_git(output: &Output) -> io::Result<()> {
    if !output.status.success() {
        return Err(io::Error::other(
            String::from_utf8_lossy(&output.stderr).trim(),
        ));
    }
    Ok(())
}

fn copy_regular_file(source: &Path, tree: &Path, relative: &Path) -> io::Result<Option<u64>> {
    let mut src = source.to_owned();
    let mut dst = tree.to_owned();
    let mut components = relative.components().peekable();
    while let Some(component) = components.next() {
        let Component::Normal(name) = component else {
            return Err(io::Error::other("无效的 Git 相对路径"));
        };
        src.push(name);
        dst.push(name);
        let meta = match fs::symlink_metadata(&src) {
            Ok(meta) => meta,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e),
        };
        if components.peek().is_some() {
            if !meta.is_dir() {
                return Ok(None);
            }
            match fs::symlink_metadata(&dst) {
                Ok(meta) if meta.is_dir() => {}
                Ok(_) => return Ok(None),
                Err(e) if e.kind() == io::ErrorKind::NotFound => fs::create_dir(&dst)?,
                Err(e) => return Err(e),
            }
        } else if meta.is_file() {
            if fs::symlink_metadata(&dst).is_ok() {
                return Ok(None);
            }
            #[cfg(target_os = "macos")]
            if try_clonefile(&src, &dst) {
                return Ok(Some(meta.len()));
            }
            let mut input = File::open(&src)?;
            let mut options = OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
                options.mode(meta.permissions().mode() & 0o777);
            }
            let mut output = match options.open(&dst) {
                Ok(output) => output,
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => return Ok(None),
                Err(e) => return Err(e),
            };
            io::copy(&mut input, &mut output)?;
            return Ok(Some(meta.len()));
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn copies_only_included_ignored_files_and_preserves_destination() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        let tree = tmp.path().join("target");
        fs::create_dir_all(repo.join("config")).unwrap();
        fs::create_dir_all(&tree).unwrap();
        let git = |args: &[&str]| {
            let result = crate::git::git_cmd()
                .current_dir(&repo)
                .args(args)
                .output()
                .unwrap();
            check_git(&result).unwrap();
        };
        git(&["init", "-q"]);
        fs::write(repo.join(".gitignore"), ".env*\nconfig/\n*.ignored\n").unwrap();
        fs::write(
            repo.join(".worktreeinclude"),
            ".env*\n!.env.private\nconfig/*\ntracked\nloose\n",
        )
        .unwrap();
        for file in [
            ".env",
            ".env.private",
            "config/test.local",
            "tracked",
            "loose",
            "other.ignored",
        ] {
            fs::write(repo.join(file), file).unwrap();
        }
        git(&["add", "tracked"]);
        fs::write(tree.join(".env"), "from selected branch").unwrap();
        copy_included_files(&repo, &tree).unwrap();
        assert_eq!(
            fs::read_to_string(tree.join("config/test.local")).unwrap(),
            "config/test.local"
        );
        assert_eq!(
            fs::read_to_string(tree.join(".env")).unwrap(),
            "from selected branch"
        );
        for name in [".env.private", "tracked", "loose", "other.ignored"] {
            assert!(!tree.join(name).exists(), "{name}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn skips_symlinks_in_source_or_destination() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::tempdir().unwrap();
        let source = tmp.path().join("source");
        let tree = tmp.path().join("tree");
        let external = tmp.path().join("outside");
        fs::create_dir_all(source.join("config")).unwrap();
        fs::create_dir_all(&tree).unwrap();
        fs::create_dir_all(&external).unwrap();
        fs::write(source.join("config/app"), "local").unwrap();
        fs::write(external.join("private"), "private").unwrap();
        symlink(&external, tree.join("config")).unwrap();
        symlink(external.join("private"), source.join("link")).unwrap();
        copy_regular_file(&source, &tree, Path::new("config/app")).unwrap();
        copy_regular_file(&source, &tree, Path::new("link")).unwrap();
        assert!(!external.join("app").exists());
        assert!(!tree.join("link").exists());
    }
}
