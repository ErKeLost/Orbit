//! Private, persistent development environments for V3 session worktrees.
//!
//! These copies are not a sandbox. In particular a setup script is trusted code,
//! and tools still need the Host's path guard. Never hardlink writable state.
use crate::shadow_v3::SessionWorkspace;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

struct EnvState {
    lock: Mutex<()>,
    cancelled: Arc<AtomicBool>,
    background_started: AtomicBool,
}

static ENV_STATES: OnceLock<Mutex<HashMap<String, Arc<EnvState>>>> = OnceLock::new();

fn env_state(session_id: &str) -> Arc<EnvState> {
    let map = ENV_STATES.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap_or_else(|e| e.into_inner());
    guard
        .entry(session_id.to_string())
        .or_insert_with(|| {
            Arc::new(EnvState {
                lock: Mutex::new(()),
                cancelled: Arc::new(AtomicBool::new(false)),
                background_started: AtomicBool::new(false),
            })
        })
        .clone()
}

/// Abort any in-flight background dependency copy for `session_id` and wait
/// for it to unwind before the worktree directory is deleted.
pub(crate) fn cancel_preparation(session_id: &str) {
    let Some(map) = ENV_STATES.get() else {
        return;
    };
    let state = {
        let mut guard = map.lock().unwrap_or_else(|e| e.into_inner());
        guard.remove(session_id)
    };
    if let Some(state) = state {
        state.cancelled.store(true, Ordering::SeqCst);
        let _guard = state.lock.lock().unwrap_or_else(|e| e.into_inner());
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Setup {
    command: String,
    /// "copy" (default), or "setup" to install dependencies privately in command.
    #[serde(default)]
    dependencies: Option<String>,
    #[serde(default = "default_timeout")]
    timeout_seconds: u64,
}

fn default_timeout() -> u64 { 120 }

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Preparation {
    status: String,
    #[serde(default)]
    error: Option<String>,
}

fn root_env_paths(base: &Path, session_id: &str, root: &crate::shadow_v3::SessionRoot) -> (PathBuf, PathBuf) {
    let mut digest = Sha256::new();
    for value in [session_id, &root.root_path, &root.worktree_path, &root.base_commit] {
        digest.update((value.len() as u64).to_le_bytes());
        digest.update(value.as_bytes());
    }
    let directory = base.join("v3").join("environments").join(format!("{:x}", digest.finalize()));
    let marker = directory.join("preparation.json");
    (directory, marker)
}

fn read_marker_status(directory: &Path, marker: &Path) -> Result<Option<String>, String> {
    match fs::read(marker) {
        Ok(bytes) => {
            let previous: Preparation = serde_json::from_slice(&bytes)
                .map_err(|e| format!("Worktree 环境记录损坏 {}：{e}", marker.display()))?;
            if matches!(previous.status.as_str(), "ready" | "fast_ready") {
                return Ok(Some(previous.status));
            }
            Err(format!(
                "Worktree 初始化此前失败或被中断；检查 {}，确认后删除 {} 才可重试。{}",
                directory.display(),
                marker.display(),
                previous.error.unwrap_or_default()
            ))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("读取 Worktree 环境记录失败：{e}")),
    }
}

fn setup_allowed() -> bool {
    std::env::var("ORBIT_WORKTREE_SETUP_ALLOW").as_deref() == Ok("1")
}

/// Synchronous full preparation (fast + heavy), kept for tests and explicit callers.
#[allow(dead_code)]
pub(crate) fn prepare(base: &Path, session: &SessionWorkspace) -> Result<(), String> {
    prepare_with_authorization(base, session, setup_allowed())
}

/// Fast synchronous phase run during `pi_connect` / standby creation (~5ms):
/// installs shadow excludes, verifies setup authorization, and copies tiny
/// `.worktreeinclude` and `.env*` files without blocking on huge `node_modules`.
pub(crate) fn prepare_fast(base: &Path, session: &SessionWorkspace) -> Result<(), String> {
    prepare_fast_with_authorization(base, session, setup_allowed())
}

/// Heavy phase (`node_modules` copy + optional `.orbit/worktree-setup.json`),
/// invoked in the background when a run begins and awaited right before the
/// first shell/execution tool runs in the worktree.
pub(crate) fn prepare_heavy(base: &Path, session: &SessionWorkspace) -> Result<(), String> {
    prepare_heavy_with_authorization(base, session, setup_allowed())
}

/// Start the heavy phase on a background thread once a real run begins so
/// dependency copying overlaps with LLM thinking instead of blocking `pi_connect`.
pub(crate) fn ensure_ready_background(base: PathBuf, session: SessionWorkspace) {
    let all_ready = session.roots.iter().all(|root| {
        let (directory, marker) = root_env_paths(&base, &session.session_id, root);
        matches!(read_marker_status(&directory, &marker), Ok(Some(status)) if status == "ready")
    });
    if all_ready {
        return;
    }
    let state = env_state(&session.session_id);
    if state.cancelled.load(Ordering::SeqCst)
        || state.background_started.swap(true, Ordering::SeqCst)
    {
        return;
    }
    let _ = std::thread::Builder::new()
        .name("orbit-v3-env-prepare".into())
        .spawn(move || {
            let _ = prepare_heavy(&base, &session);
        });
}

#[allow(dead_code)]
fn prepare_with_authorization(base: &Path, session: &SessionWorkspace, authorized: bool) -> Result<(), String> {
    prepare_fast_with_authorization(base, session, authorized)?;
    prepare_heavy_with_authorization(base, session, authorized)
}

fn prepare_fast_with_authorization(base: &Path, session: &SessionWorkspace, authorized: bool) -> Result<(), String> {
    let state = env_state(&session.session_id);
    let _guard = state.lock.lock().unwrap_or_else(|e| e.into_inner());
    for root in &session.roots {
        let (directory, marker) = root_env_paths(base, &session.session_id, root);
        fs::create_dir_all(&directory).map_err(|e| format!("创建 Worktree 环境记录失败：{e}"))?;
        if let Some(status) = read_marker_status(&directory, &marker)? {
            if status == "ready" || status == "fast_ready" {
                continue;
            }
        }
        let source = Path::new(&root.root_path);
        let target = Path::new(&root.worktree_path);
        require_directory(source)?;
        require_directory(target)?;
        let setup = read_setup(source)?;
        if setup.is_some() && !authorized {
            return Err("项目包含 .orbit/worktree-setup.json；只有显式设置 Host 环境变量 ORBIT_WORKTREE_SETUP_ALLOW=1 才能执行初始化命令。尚未执行任何项目脚本。".into());
        }
        // Excludes belong to the external SHADOW repository, never source .git.
        // Install before copying so a partially prepared checkout cannot stage secrets.
        configure_excludes(source, Path::new(&root.repo_dir))?;
        crate::session_worktrees::include::copy_included_files(source, target)?;
        copy_env_files(source, target)?;
        let needs_modules = setup.as_ref().and_then(|s| s.dependencies.as_deref()) != Some("setup")
            && fs::symlink_metadata(source.join("node_modules")).is_ok();
        let next_status = if needs_modules || setup.is_some() { "fast_ready" } else { "ready" };
        save_marker(&marker, next_status, None)?;
    }
    Ok(())
}

fn prepare_heavy_with_authorization(base: &Path, session: &SessionWorkspace, authorized: bool) -> Result<(), String> {
    let state = env_state(&session.session_id);
    let _guard = state.lock.lock().unwrap_or_else(|e| e.into_inner());
    for root in &session.roots {
        if state.cancelled.load(Ordering::SeqCst) {
            return Err("Worktree 环境准备已取消".into());
        }
        let (directory, marker) = root_env_paths(base, &session.session_id, root);
        fs::create_dir_all(&directory).map_err(|e| format!("创建 Worktree 环境记录失败：{e}"))?;
        let status = read_marker_status(&directory, &marker)?;
        if status.as_deref() == Some("ready") {
            continue;
        }
        let source = Path::new(&root.root_path);
        let target = Path::new(&root.worktree_path);
        require_directory(source)?;
        require_directory(target)?;
        let setup = read_setup(source)?;
        if setup.is_some() && !authorized {
            return Err("项目包含 .orbit/worktree-setup.json；只有显式设置 Host 环境变量 ORBIT_WORKTREE_SETUP_ALLOW=1 才能执行初始化命令。尚未执行任何项目脚本。".into());
        }
        if status.is_none() {
            configure_excludes(source, Path::new(&root.repo_dir))?;
            crate::session_worktrees::include::copy_included_files(source, target)?;
            copy_env_files(source, target)?;
        }
        if setup.as_ref().and_then(|s| s.dependencies.as_deref()) != Some("setup") {
            copy_modules(source, target, &state.cancelled)?;
        }
        if state.cancelled.load(Ordering::SeqCst) {
            return Err("Worktree 环境准备已取消".into());
        }
        if let Some(setup) = setup {
            // Persist *before* launch: even a Host crash must not rerun setup silently.
            save_marker(&marker, "setup_running", None)?;
            if let Err(error) = run_setup(&setup, target, &directory) {
                save_marker(&marker, "setup_failed", Some(error.clone()))?;
                return Err(error);
            }
        }
        save_marker(&marker, "ready", None)?;
    }
    Ok(())
}

fn require_directory(path: &Path) -> Result<(), String> {
    let metadata = fs::symlink_metadata(path).map_err(|e| format!("环境目录不可用 {}：{e}", path.display()))?;
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return Err(format!("环境目录必须是真实目录而非符号链接：{}", path.display()));
    }
    Ok(())
}

fn save_marker(path: &Path, status: &str, error: Option<String>) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(&Preparation { status: status.into(), error }).map_err(|e| e.to_string())?;
    let parent = path.parent().ok_or("环境记录缺少父目录")?;
    let mut temporary = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    temporary.write_all(&bytes).map_err(|e| e.to_string())?;
    temporary.as_file().sync_all().map_err(|e| e.to_string())?;
    temporary.persist(path).map_err(|e| format!("保存环境记录失败：{e}"))?;
    #[cfg(unix)]
    File::open(parent).and_then(|f| f.sync_all()).map_err(|e| e.to_string())?;
    Ok(())
}

fn read_setup(source: &Path) -> Result<Option<Setup>, String> {
    let parent = source.join(".orbit");
    match fs::symlink_metadata(&parent) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.to_string()),
        Ok(meta) if !meta.is_dir() || meta.file_type().is_symlink() => return Err("拒绝初始化：.orbit 必须是真实目录，不能是符号链接".into()),
        Ok(_) => {}
    }
    let path = parent.join("worktree-setup.json");
    match fs::symlink_metadata(&path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.to_string()),
        Ok(meta) if !meta.is_file() || meta.file_type().is_symlink() => return Err("拒绝初始化：worktree-setup.json 必须是普通文件，不能是符号链接".into()),
        Ok(meta) if meta.len() > 65536 => return Err("worktree-setup.json 超过 64 KiB 限制".into()),
        Ok(_) => {}
    }
    let setup: Setup = serde_json::from_slice(&fs::read(&path).map_err(|e| e.to_string())?)
        .map_err(|e| format!("无效的 .orbit/worktree-setup.json：{e}"))?;
    if setup.dependencies.as_deref().is_some_and(|mode| !matches!(mode, "copy" | "setup")) {
        return Err("Worktree 初始化 dependencies 必须是 copy 或 setup".into());
    }
    if setup.command.trim().is_empty() || setup.timeout_seconds == 0 || setup.timeout_seconds > 600 {
        return Err("Worktree 初始化 command 不能为空，timeoutSeconds 必须在 1..600 范围内".into());
    }
    Ok(Some(setup))
}

fn copy_env_files(source: &Path, target: &Path) -> Result<(), String> {
    for entry in fs::read_dir(source).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name();
        let name_text = name.to_string_lossy();
        if (name_text == ".env" || name_text.starts_with(".env.")) && entry.file_type().map_err(|e| e.to_string())?.is_file() {
            copy_regular(&entry.path(), &target.join(name))?;
        }
    }
    Ok(())
}

fn copy_regular(source: &Path, target: &Path) -> Result<(), String> {
    let metadata = fs::symlink_metadata(source).map_err(|e| e.to_string())?;
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        return Err(format!("拒绝复制非普通文件：{}", source.display()));
    }
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        options.mode(metadata.permissions().mode() & 0o777);
    }
    let mut output = match options.open(target) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => return Ok(()),
        Err(e) => return Err(format!("创建私有环境文件失败 {}：{e}", target.display())),
    };
    let result = File::open(source).and_then(|mut input| std::io::copy(&mut input, &mut output));
    if let Err(error) = result {
        drop(output);
        let _ = fs::remove_file(target);
        return Err(format!("复制私有环境文件失败 {}：{error}", source.display()));
    }
    Ok(())
}

fn copy_modules(source: &Path, target: &Path, cancelled: &AtomicBool) -> Result<(), String> {
    let source = source.join("node_modules");
    match fs::symlink_metadata(&source) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e.to_string()),
        Ok(meta) if !meta.is_dir() || meta.file_type().is_symlink() => return Err(format!("node_modules 必须是真实目录，不能共享外部符号链接：{}；请在 Worktree 内独立安装依赖", source.display())),
        Ok(_) => {}
    }
    let source = dunce::canonicalize(source).map_err(|e| e.to_string())?;
    let target = target.join("node_modules");
    let mut files = Vec::new();
    let fresh_root = collect_dependency_tree(&source, &target, &source, &target, false, cancelled, &mut files)?;
    copy_dependency_files(&files, fresh_root, cancelled)
}

fn collect_dependency_tree(
    source: &Path,
    target: &Path,
    source_boundary: &Path,
    target_boundary: &Path,
    parent_fresh: bool,
    cancelled: &AtomicBool,
    files: &mut Vec<(PathBuf, PathBuf)>,
) -> Result<bool, String> {
    if cancelled.load(Ordering::Relaxed) {
        return Err("Worktree 环境准备已取消".into());
    }
    require_directory(source)?;
    let fresh = if parent_fresh {
        fs::create_dir(target).map_err(|e| e.to_string())?;
        true
    } else {
        match fs::symlink_metadata(target) {
            Ok(meta) if meta.is_dir() && !meta.file_type().is_symlink() => false,
            Ok(_) => return Err(format!("拒绝通过现有链接或文件复制依赖目录：{}", target.display())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                fs::create_dir(target).map_err(|e| e.to_string())?;
                true
            }
            Err(e) => return Err(e.to_string()),
        }
    };
    for entry in fs::read_dir(source).map_err(|e| e.to_string())? {
        if cancelled.load(Ordering::Relaxed) {
            return Err("Worktree 环境准备已取消".into());
        }
        let entry = entry.map_err(|e| e.to_string())?;
        let src = entry.path();
        let dst = target.join(entry.file_name());
        let kind = entry.file_type().map_err(|e| e.to_string())?;
        if kind.is_symlink() {
            let resolved = dunce::canonicalize(&src).map_err(|e| format!("依赖符号链接不可解析 {}：{e}；请在 Worktree 内独立安装依赖", src.display()))?;
            let relative = resolved.strip_prefix(source_boundary).map_err(|_| format!("拒绝复制逃逸 node_modules 的符号链接：{}；请在 Worktree 内独立安装依赖（不支持共享 workspace/link 依赖）", src.display()))?;
            let link = fs::read_link(&src).map_err(|e| e.to_string())?;
            let link = if link.is_absolute() { target_boundary.join(relative) } else { link };
            if !fresh && fs::symlink_metadata(&dst).is_ok() { continue; }
            create_symlink(&link, &dst, resolved.is_dir())?;
        } else if kind.is_dir() {
            collect_dependency_tree(&src, &dst, source_boundary, target_boundary, fresh, cancelled, files)?;
        } else if kind.is_file() {
            if !fresh && fs::symlink_metadata(&dst).is_ok() { continue; }
            files.push((src, dst));
        } else {
            return Err(format!("依赖目录包含不支持的特殊文件：{}", src.display()));
        }
    }
    Ok(fresh)
}

/// Copy collected dependency files in parallel using OS-native `fs::copy`
/// (`CopyFileExW` on Windows, APFS CoW `fclonefileat` on macOS) instead of a
/// single-threaded userspace read/write loop.
fn copy_dependency_files(
    files: &[(PathBuf, PathBuf)],
    fresh_dest: bool,
    cancelled: &AtomicBool,
) -> Result<(), String> {
    if files.is_empty() {
        return Ok(());
    }
    let copy_one = |(src, dst): &(PathBuf, PathBuf)| -> Result<(), String> {
        if cancelled.load(Ordering::Relaxed) {
            return Err("Worktree 环境准备已取消".into());
        }
        if !fresh_dest {
            let meta = fs::symlink_metadata(src).map_err(|e| e.to_string())?;
            if !meta.is_file() || meta.file_type().is_symlink() {
                return Err(format!("拒绝复制非普通文件：{}", src.display()));
            }
            if fs::symlink_metadata(dst).is_ok() {
                return Ok(());
            }
        }
        if let Err(error) = fs::copy(src, dst) {
            let _ = fs::remove_file(dst);
            return Err(format!("复制依赖文件失败 {}：{error}", src.display()));
        }
        Ok(())
    };
    if files.len() < 32 {
        for pair in files {
            copy_one(pair)?;
        }
        return Ok(());
    }
    let workers = std::thread::available_parallelism()
        .map(|n| n.get().clamp(4, 16))
        .unwrap_or(8)
        .min(files.len());
    let next = AtomicUsize::new(0);
    let aborted = AtomicBool::new(false);
    let first_error: Mutex<Option<String>> = Mutex::new(None);
    std::thread::scope(|scope| {
        for _ in 0..workers {
            scope.spawn(|| loop {
                if aborted.load(Ordering::Relaxed) || cancelled.load(Ordering::Relaxed) {
                    break;
                }
                let index = next.fetch_add(1, Ordering::Relaxed);
                let Some(pair) = files.get(index) else {
                    break;
                };
                if let Err(error) = copy_one(pair) {
                    aborted.store(true, Ordering::Relaxed);
                    let mut slot = first_error.lock().unwrap_or_else(|e| e.into_inner());
                    if slot.is_none() {
                        *slot = Some(error);
                    }
                    break;
                }
            });
        }
    });
    if let Some(error) = first_error.into_inner().unwrap_or_else(|e| e.into_inner()) {
        return Err(error);
    }
    if cancelled.load(Ordering::Relaxed) {
        return Err("Worktree 环境准备已取消".into());
    }
    Ok(())
}

#[cfg(unix)]
fn create_symlink(link: &Path, target: &Path, _directory: bool) -> Result<(), String> {
    std::os::unix::fs::symlink(link, target).map_err(|e| format!("复制依赖内部符号链接失败 {}：{e}", target.display()))
}
#[cfg(windows)]
fn create_symlink(link: &Path, target: &Path, directory: bool) -> Result<(), String> {
    let result = if directory { std::os::windows::fs::symlink_dir(link, target) } else { std::os::windows::fs::symlink_file(link, target) };
    result.map_err(|e| format!("复制依赖内部链接失败 {}：{e}；启用 Windows 开发者模式或在 Worktree 内独立安装依赖", target.display()))
}

// Match the existing include helper's Git selection, then intersect with actual
// ignored paths (including original info/exclude and global ignore rules).
fn included_ignored_paths(source: &Path) -> Result<Vec<String>, String> {
    if !fs::symlink_metadata(source.join(".worktreeinclude")).map(|m| m.is_file() && !m.file_type().is_symlink()).unwrap_or(false) { return Ok(vec![]); }
    let matched = crate::git::git_cmd().current_dir(source)
        .args(["ls-files", "-z", "--others", "--ignored", "--exclude-from=.worktreeinclude"])
        .output().map_err(|e| e.to_string())?;
    if !matched.status.success() {
        return Err(format!(".worktreeinclude 需要原目录是 Git 仓库：{}", source.display()));
    }
    if matched.stdout.is_empty() { return Ok(vec![]); }
    let mut input = tempfile::tempfile().map_err(|e| e.to_string())?;
    for path in matched.stdout.split(|b| *b == 0).filter(|p| !p.is_empty()) {
        input.write_all(b"./").and_then(|_| input.write_all(path)).and_then(|_| input.write_all(&[0])).map_err(|e| e.to_string())?;
    }
    use std::io::Seek;
    input.rewind().map_err(|e| e.to_string())?;
    let ignored = crate::git::git_cmd().current_dir(source).args(["check-ignore", "-z", "--stdin"]).stdin(input).output().map_err(|e| e.to_string())?;
    if ignored.status.code() == Some(1) { return Ok(vec![]); }
    if !ignored.status.success() { return Err("无法解析 .worktreeinclude 的忽略文件".into()); }
    ignored.stdout.split(|b| *b == 0).filter(|p| !p.is_empty()).map(|bytes| {
        let text = std::str::from_utf8(bytes).map_err(|_| "不支持非 UTF-8 .worktreeinclude 路径")?;
        let path = text.strip_prefix("./").unwrap_or(text);
        if path.contains(['\n', '\r']) { return Err("不支持含换行符的 .worktreeinclude 路径".into()); }
        let mut escaped = String::from("/");
        for c in path.chars() {
            if matches!(c, '\\' | '*' | '?' | '[' | ']' | '!' | '#' | ' ') { escaped.push('\\'); }
            escaped.push(c);
        }
        Ok(escaped)
    }).collect()
}

/// Must run BEFORE the initial baseline as source-local ignored files otherwise
/// become tracked forever in the private Shadow repository.
pub(crate) fn configure_excludes(source: &Path, repo: &Path) -> Result<(), String> {
    let mut excludes = vec!["/.env".to_owned(), "/.env.*".to_owned(), "**/node_modules/".to_owned()];
    excludes.extend(included_ignored_paths(source)?);
    install_excludes(repo, &excludes)
}

fn install_excludes(repo: &Path, patterns: &[String]) -> Result<(), String> {
    let info = repo.join("info");
    fs::create_dir_all(&info).map_err(|e| e.to_string())?;
    let path = info.join("exclude");
    let existing = fs::read_to_string(&path).unwrap_or_default();
    let missing: Vec<&String> = patterns
        .iter()
        .filter(|pattern| !existing.lines().any(|line| line == pattern.as_str()))
        .collect();
    if missing.is_empty() && path.is_file() {
        return Ok(());
    }
    let mut output = OpenOptions::new().append(true).create(true).open(&path).map_err(|e| e.to_string())?;
    for pattern in missing {
        writeln!(output, "\n{pattern}").map_err(|e| e.to_string())?;
    }
    output.sync_all().map_err(|e| e.to_string())
}

fn run_setup(setup: &Setup, target: &Path, records: &Path) -> Result<(), String> {
    let log_path = records.join("setup.log");
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let log = options.open(&log_path).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    let mut command = { let mut c = Command::new("sh"); c.args(["-c", &setup.command]); c };
    #[cfg(windows)]
    let mut command = {
        let mut c = Command::new("cmd.exe");
        c.args(["/D", "/S", "/C", &setup.command]);
        crate::hide_window_console(&mut c);
        c
    };
    command.current_dir(target).stdin(Stdio::null()).stdout(log.try_clone().map_err(|e| e.to_string())?).stderr(log);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let mut child = command.spawn().map_err(|e| format!("启动 Worktree 初始化失败：{e}"))?;
    let deadline = Instant::now() + Duration::from_secs(setup.timeout_seconds);
    let outcome = loop {
        match child.try_wait() {
            Ok(Some(status)) => break if status.success() { Ok(()) } else { Err(format!("Worktree 初始化失败（{status}）；日志位于 {}（可能包含密钥，请勿公开）", log_path.display())) },
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
            Ok(None) => break Err(format!("Worktree 初始化超时（{} 秒）；日志位于 {}", setup.timeout_seconds, log_path.display())),
            Err(e) => break Err(format!("等待 Worktree 初始化失败：{e}")),
        }
    };
    // A script must not leave uncoordinated background writers, even on success.
    #[cfg(unix)]
    unsafe { libc::kill(-(child.id() as i32), libc::SIGKILL); }
    #[cfg(windows)]
    {
        crate::windows::kill_tree(child.id());
    }
    let _ = child.kill();
    let _ = child.wait();
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shadow_v3::SessionRoot;
    use std::path::PathBuf;

    fn fixture() -> (tempfile::TempDir, PathBuf, SessionWorkspace) {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("source");
        let tree = temp.path().join("tree");
        fs::create_dir(&source).unwrap();
        fs::create_dir(&tree).unwrap();
        let session = SessionWorkspace {
            session_id: "session".into(), created_at: 0, last_synced_commit: None, isolated: false,
            roots: vec![SessionRoot { root_path: source.to_string_lossy().into_owned(), repo_dir: temp.path().join("shadow.git").to_string_lossy().into_owned(), branch: "session/test".into(), worktree_path: tree.to_string_lossy().into_owned(), base_commit: "baseline".into(), last_merged_commit: None }],
        };
        let base = temp.path().join("state");
        (temp, base, session)
    }

    #[test]
    fn real_shadow_checkpoint_excludes_environment_and_keeps_original_private() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("original");
        fs::create_dir(&source).unwrap();
        let init = crate::git::git_cmd().current_dir(&source).args(["init", "-q"]).output().unwrap();
        assert!(init.status.success());
        fs::write(source.join(".git/info/exclude"), "private.local\n").unwrap();
        fs::write(source.join(".worktreeinclude"), "private.local\n").unwrap();
        fs::write(source.join("private.local"), "local-only").unwrap();
        fs::write(source.join("code"), "before").unwrap();
        fs::write(source.join(".env"), "private").unwrap();
        fs::create_dir_all(source.join("node_modules/pkg")).unwrap();
        fs::write(source.join("node_modules/pkg/index"), "dependency").unwrap();
        let base = temp.path().join("shadow");
        let session = crate::shadow_v3::create_session(&base, "environment-run", &[source.clone()]).unwrap();
        prepare_with_authorization(&base, &session, false).unwrap();
        let tree = Path::new(&session.roots[0].worktree_path);
        crate::shadow_v3::begin_run(&base, "environment-run", "run").unwrap();
        fs::write(tree.join("code"), "after").unwrap();
        fs::write(tree.join(".env"), "session-secret").unwrap();
        fs::write(tree.join("node_modules/pkg/index"), "private-dependency").unwrap();
        crate::shadow_v3::checkpoint_iteration(&base, "environment-run", "run", "iteration", None).unwrap();
        let files = crate::git::git_cmd().current_dir(tree).args(["ls-files"]).output().unwrap();
        assert!(files.status.success());
        let tracked = String::from_utf8(files.stdout).unwrap();
        assert_eq!(tracked.lines().collect::<Vec<_>>(), vec![".worktreeinclude", "code"]);
        assert_eq!(fs::read_to_string(tree.join("private.local")).unwrap(), "local-only");
        assert!(crate::shadow_v3::merge_run(&base, "environment-run", "run").unwrap().merged);
        assert!(crate::shadow_v3::sync_run(&base, "environment-run", "run").unwrap().synced);
        assert_eq!(fs::read_to_string(source.join(".env")).unwrap(), "private");
        assert_eq!(fs::read_to_string(source.join("node_modules/pkg/index")).unwrap(), "dependency");
        assert_eq!(fs::read_to_string(source.join("code")).unwrap(), "after");
    }

    #[test]
    fn private_copies_no_overwrite_and_persistent_reopen_without_source_git() {
        let (_tmp, base, session) = fixture();
        let source = Path::new(&session.roots[0].root_path);
        let tree = Path::new(&session.roots[0].worktree_path);
        fs::write(source.join(".env"), "secret").unwrap();
        fs::write(source.join(".env.local"), "original").unwrap();
        fs::write(tree.join(".env.local"), "session-specific").unwrap();
        fs::create_dir_all(source.join("node_modules/pkg")).unwrap();
        fs::write(source.join("node_modules/pkg/index.js"), "original").unwrap();
        prepare_with_authorization(&base, &session, false).unwrap();
        assert_eq!(fs::read_to_string(tree.join(".env")).unwrap(), "secret");
        assert_eq!(fs::read_to_string(tree.join(".env.local")).unwrap(), "session-specific");
        fs::write(tree.join("node_modules/pkg/index.js"), "changed").unwrap();
        assert_eq!(fs::read_to_string(source.join("node_modules/pkg/index.js")).unwrap(), "original");
        fs::write(source.join(".env.new"), "not copied on reopen").unwrap();
        prepare_with_authorization(&base, &session, false).unwrap();
        assert!(!tree.join(".env.new").exists());
        assert_eq!(fs::read_to_string(tree.join("node_modules/pkg/index.js")).unwrap(), "changed");
        let exclude = fs::read_to_string(Path::new(&session.roots[0].repo_dir).join("info/exclude")).unwrap();
        assert!(exclude.contains("/.env.*"));
    }

    #[cfg(unix)]
    #[test]
    fn dependency_symlinks_are_private_and_escape_is_rejected() {
        use std::os::unix::fs::symlink;
        let (_tmp, base, session) = fixture();
        let source = Path::new(&session.roots[0].root_path);
        let tree = Path::new(&session.roots[0].worktree_path);
        fs::create_dir_all(source.join("node_modules/.bin")).unwrap();
        fs::create_dir_all(source.join("node_modules/pkg")).unwrap();
        fs::write(source.join("node_modules/pkg/main"), "original").unwrap();
        symlink("../pkg/main", source.join("node_modules/.bin/relative")).unwrap();
        symlink(source.join("node_modules/pkg/main"), source.join("node_modules/.bin/absolute")).unwrap();
        prepare_with_authorization(&base, &session, false).unwrap();
        fs::write(tree.join("node_modules/.bin/relative"), "private").unwrap();
        assert_eq!(fs::read_to_string(source.join("node_modules/pkg/main")).unwrap(), "original");
        assert_eq!(fs::read_to_string(tree.join("node_modules/.bin/absolute")).unwrap(), "private");
        let (_tmp2, base2, session2) = fixture();
        let source2 = Path::new(&session2.roots[0].root_path);
        fs::create_dir(source2.join("node_modules")).unwrap();
        fs::write(source2.join("outside"), "secret").unwrap();
        symlink("../outside", source2.join("node_modules/escape")).unwrap();
        assert!(prepare_with_authorization(&base2, &session2, false).unwrap_err().contains("逃逸"));
    }

    #[cfg(unix)]
    #[test]
    fn setup_requires_authorization_and_failure_does_not_silently_retry() {
        let (_tmp, base, session) = fixture();
        let source = Path::new(&session.roots[0].root_path);
        let tree = Path::new(&session.roots[0].worktree_path);
        fs::create_dir(source.join(".orbit")).unwrap();
        fs::write(source.join(".orbit/worktree-setup.json"), r#"{"command":"printf ran > ran; exit 1"}"#).unwrap();
        assert!(prepare_with_authorization(&base, &session, false).unwrap_err().contains("ORBIT_WORKTREE_SETUP_ALLOW"));
        assert!(!tree.join("ran").exists());
        assert!(prepare_with_authorization(&base, &session, true).unwrap_err().contains("初始化失败"));
        fs::remove_file(tree.join("ran")).unwrap();
        assert!(prepare_with_authorization(&base, &session, true).unwrap_err().contains("此前失败"));
        assert!(!tree.join("ran").exists());
    }

    #[cfg(unix)]
    #[test]
    fn setup_success_and_timeout_are_bounded() {
        let temp = tempfile::tempdir().unwrap();
        let records = temp.path().join("logs");
        fs::create_dir(&records).unwrap();
        run_setup(&Setup { command: "printf yes > created".into(), dependencies: None, timeout_seconds: 1 }, temp.path(), &records).unwrap();
        assert_eq!(fs::read_to_string(temp.path().join("created")).unwrap(), "yes");
        let records2 = temp.path().join("logs2");
        fs::create_dir(&records2).unwrap();
        assert!(run_setup(&Setup { command: "sleep 20".into(), dependencies: None, timeout_seconds: 1 }, temp.path(), &records2).unwrap_err().contains("超时"));
    }

    #[cfg(unix)]
    #[test]
    fn setup_symlinks_are_rejected() {
        use std::os::unix::fs::symlink;
        let (_tmp, _base, session) = fixture();
        let source = Path::new(&session.roots[0].root_path);
        let tree = Path::new(&session.roots[0].worktree_path);
        fs::write(tree.join("setup.json"), r#"{"command":"echo unsafe"}"#).unwrap();
        fs::create_dir(source.join(".orbit")).unwrap();
        symlink(tree.join("setup.json"), source.join(".orbit/worktree-setup.json")).unwrap();
        assert!(read_setup(source).unwrap_err().contains("符号链接"));
        fs::remove_file(source.join(".orbit/worktree-setup.json")).unwrap();
        fs::remove_dir(source.join(".orbit")).unwrap();
        symlink(tree, source.join(".orbit")).unwrap();
        assert!(read_setup(source).unwrap_err().contains("符号链接"));
    }

    #[test]
    fn parallel_dependency_copy_preserves_every_file_privately() {
        let (_tmp, base, session) = fixture();
        let source = Path::new(&session.roots[0].root_path);
        let tree = Path::new(&session.roots[0].worktree_path);
        for pkg in 0..8 {
            let dir = source.join(format!("node_modules/pkg-{pkg}"));
            fs::create_dir_all(&dir).unwrap();
            for file in 0..8 {
                fs::write(dir.join(format!("f-{file}.js")), format!("content-{pkg}-{file}")).unwrap();
            }
        }
        prepare_with_authorization(&base, &session, false).unwrap();
        for pkg in 0..8 {
            for file in 0..8 {
                let dst = tree.join(format!("node_modules/pkg-{pkg}/f-{file}.js"));
                assert_eq!(fs::read_to_string(&dst).unwrap(), format!("content-{pkg}-{file}"));
            }
        }
        fs::write(tree.join("node_modules/pkg-0/f-0.js"), "mutated").unwrap();
        assert_eq!(fs::read_to_string(source.join("node_modules/pkg-0/f-0.js")).unwrap(), "content-0-0");
    }

    #[test]
    fn fast_phase_skips_node_modules_until_heavy_phase_runs() {
        let (_tmp, base, session) = fixture();
        let source = Path::new(&session.roots[0].root_path);
        let tree = Path::new(&session.roots[0].worktree_path);
        fs::write(source.join(".env"), "API=1").unwrap();
        fs::create_dir_all(source.join("node_modules/pkg")).unwrap();
        fs::write(source.join("node_modules/pkg/index.js"), "dep").unwrap();

        // Fast phase copies .env and installs excludes immediately without copying node_modules.
        prepare_fast_with_authorization(&base, &session, false).unwrap();
        assert_eq!(fs::read_to_string(tree.join(".env")).unwrap(), "API=1");
        assert!(!tree.join("node_modules").exists());
        let exclude = fs::read_to_string(Path::new(&session.roots[0].repo_dir).join("info/exclude")).unwrap();
        assert!(exclude.contains("**/node_modules/"));

        // Heavy phase copies node_modules privately and marks environment ready.
        prepare_heavy_with_authorization(&base, &session, false).unwrap();
        assert_eq!(fs::read_to_string(tree.join("node_modules/pkg/index.js")).unwrap(), "dep");
        fs::write(tree.join("node_modules/pkg/index.js"), "private-edit").unwrap();
        assert_eq!(fs::read_to_string(source.join("node_modules/pkg/index.js")).unwrap(), "dep");

        // Subsequent heavy call is a fast no-op.
        prepare_heavy_with_authorization(&base, &session, false).unwrap();
        assert_eq!(fs::read_to_string(tree.join("node_modules/pkg/index.js")).unwrap(), "private-edit");
    }
}
