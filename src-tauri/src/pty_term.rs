use std::collections::HashMap;
use std::io::{Read, Write};
#[cfg(unix)]
use std::os::unix::io::AsRawFd;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
#[cfg(any(unix, windows))]
use std::time::Instant;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

fn dirs_home() -> Option<std::path::PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(std::path::PathBuf::from)
}

pub(crate) fn expand_home(path: &str) -> std::path::PathBuf {
    if path == "~" {
        if let Some(home) = dirs_home() {
            return home;
        }
    } else if let Some(rest) = path
        .strip_prefix("~/")
        .or_else(|| path.strip_prefix("~\\"))
    {
        if let Some(home) = dirs_home() {
            return home.join(rest);
        }
    }
    std::path::PathBuf::from(path)
}

fn terminate_all(pids: &[u32]) {
    #[cfg(unix)]
    for pid in pids {
        unsafe { libc::kill(-(*pid as i32), libc::SIGKILL); }
    }
    #[cfg(windows)]
    for pid in pids {
        if *pid > 1 {
            crate::windows::kill_tree(*pid);
        }
    }
    #[cfg(not(any(unix, windows)))]
    let _ = pids;
}

const DATA_EVENT: &str = "pty-data";
const EXIT_EVENT: &str = "pty-exit";
const READ_CHUNK: usize = 32 * 1024;
/// Cap how often a busy PTY hops the webview. Each `emit` is a JS eval; a
/// flood of small reads was thousands per second and froze input.
const PTY_COALESCE: Duration = Duration::from_millis(8);
#[cfg(unix)]
const KILL_ESCALATE: Duration = Duration::from_secs(1);

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct PtyData {
    id: String,
    data: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct PtyExit {
    id: String,
    code: Option<i32>,
}

struct LivePty {
    #[cfg(desktop)]
    cwd: std::path::PathBuf,
    writer: Mutex<Box<dyn Write + Send>>,
    #[cfg(unix)]
    master_fd: i32,
    #[cfg(windows)]
    master: Mutex<Box<dyn portable_pty::MasterPty + Send>>,
    pid: u32,
}

pub struct PtyHost {
    sessions: Mutex<HashMap<String, Arc<LivePty>>>,
}

impl PtyHost {
    pub fn new() -> Self {
        Self {
            sessions: Mutex::new(HashMap::new()),
        }
    }

    #[cfg(desktop)]
    pub(crate) fn working_directories(&self) -> Result<Vec<std::path::PathBuf>, String> {
        Ok(self.sessions.lock().map_err(|e| e.to_string())?.values().map(|pty| pty.cwd.clone()).collect())
    }

    fn insert(&self, id: String, live: Arc<LivePty>) -> Option<Arc<LivePty>> {
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id, live)
    }

    fn get(&self, id: &str) -> Option<Arc<LivePty>> {
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(id)
            .cloned()
    }

    fn remove(&self, id: &str) -> Option<Arc<LivePty>> {
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(id)
    }

    fn remove_if_pid(&self, id: &str, pid: u32) -> Option<Arc<LivePty>> {
        let mut sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if sessions.get(id).map(|live| live.pid) != Some(pid) {
            return None;
        }
        sessions.remove(id)
    }

    pub(crate) fn kill_all(&self) {
        let kids: Vec<Arc<LivePty>> = {
            let mut map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            map.drain().map(|(_, live)| live).collect()
        };
        let pids: Vec<u32> = kids.iter().map(|live| live.pid).collect();
        for live in kids {
            #[cfg(unix)]
            {
                hangup(live.pid);
                close_fd(live.master_fd);
            }
            #[cfg(not(unix))]
            drop(live);
        }
        // Quit and `Drop` both exit the process, so the SIGKILL has to land
        // before this returns. `terminate`'s detached escalate thread never gets
        // to run, and every shell is its own `setsid` session that outlives us.
        terminate_all(&pids);
    }
}

impl Drop for PtyHost {
    fn drop(&mut self) {
        self.kill_all();
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PiTerminalLaunch {
    token: String,
    resume_args: Option<Vec<String>>,
}

struct PtyLaunch {
    program: std::path::PathBuf,
    args: Vec<std::ffi::OsString>,
    resume_token: Option<String>,
}

fn checked_resume_args(args: Vec<String>) -> Result<Vec<String>, String> {
    let invalid = || "无效的 Pi 会话恢复参数".to_string();
    if args.len() > 63 || args.iter().map(String::len).sum::<usize>() > 2048
        || args.iter().any(|arg| arg.chars().any(char::is_control))
    {
        return Err(invalid());
    }
    let mut position = 0;
    for flag in ["--agent-dir", "--session-dir"] {
        if args.get(position).is_some_and(|arg| arg == flag) {
            if !args.get(position + 1).is_some_and(|arg| std::path::Path::new(arg).is_absolute()) {
                return Err(invalid());
            }
            position += 2;
        }
    }
    if !args.get(position).is_some_and(|arg| arg == "--session")
        || !args.get(position + 1).is_some_and(|id| uuid::Uuid::parse_str(id).is_ok())
    {
        return Err(invalid());
    }
    crate::pi_runtime_settings::validate_launch_arg_words(args[position + 2..].to_vec())?;
    Ok(args)
}

fn pty_launch(app: &AppHandle, cwd: &std::path::Path, pi: Option<PiTerminalLaunch>) -> Result<PtyLaunch, String> {
    let Some(pi) = pi else {
        let (shell, args) = default_shell();
        return Ok(PtyLaunch { program: shell.into(), args: args.into_iter().map(Into::into).collect(), resume_token: None });
    };
    if pi.token.len() != 64 || !pi.token.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("无效的 Pi 终端标识".into());
    }
    let runtime = crate::bridge::RuntimePaths::resolve(app, cwd)?;
    let _ = crate::mcp::ensure_mcp_auto_codemode_default(&runtime.agent_dir);
    let mut args = vec![
        runtime.resources_dir.join("pi-runtime/terminal.js").into_os_string(),
        crate::pi_runtime_settings::settings_dir()?.into_os_string(),
        cwd.as_os_str().to_owned(),
        if runtime.pi_executable { runtime.pi.clone() } else { runtime.node.clone() }.into_os_string(),
    ];
    if !runtime.pi_executable {
        args.push(runtime.pi.into_os_string());
    }
    if let Some(resume) = pi.resume_args {
        args.extend(checked_resume_args(resume)?.into_iter().map(std::ffi::OsString::from));
    } else {
        args.push("--agent-dir".into());
        args.push(runtime.agent_dir.into_os_string());
        args.extend(runtime.launch_args.into_iter().map(std::ffi::OsString::from));
    }
    Ok(PtyLaunch { program: runtime.node, args, resume_token: Some(pi.token) })
}

#[tauri::command(async)]
pub fn pty_spawn(
    app: AppHandle,
    host: State<PtyHost>,
    id: String,
    cwd: String,
    cols: u16,
    rows: u16,
    pi: Option<PiTerminalLaunch>,
) -> Result<(), String> {
    let workdir = if pi.is_some() { crate::bridge::project(&cwd)? } else { working_dir(&cwd) };
    #[cfg(desktop)]
    let _gate = crate::session_worktree_remove::checkout_lock(&workdir);
    #[cfg(desktop)]
    let _checkout = _gate.read().map_err(|e| e.to_string())?;
    let launch = pty_launch(&app, &workdir, pi)?;
    if let Some(prev) = host.remove(&id) {
        terminate(prev.pid);
        #[cfg(unix)]
        close_fd(prev.master_fd);
    }

    #[cfg(unix)]
    {
        spawn_unix(app, host, id, workdir, cols.max(2), rows.max(2), launch)
    }

    #[cfg(windows)]
    {
        spawn_windows(app, host, id, workdir, cols.max(2), rows.max(2), launch)
    }

    #[cfg(not(any(unix, windows)))]
    {
        let _ = (app, cwd, cols, rows);
        Err("Terminals are not supported on this platform.".into())
    }
}

#[tauri::command(async)]
pub fn pty_write(host: State<PtyHost>, id: String, data: String) -> Result<(), String> {
    let live = host
        .get(&id)
        .ok_or_else(|| "Terminal is not running".to_string())?;
    let mut writer = live.writer.lock().unwrap_or_else(|e| e.into_inner());
    writer
        .write_all(data.as_bytes())
        .and_then(|_| writer.flush())
        .map_err(|e| format!("Failed to write to terminal: {e}"))
}

#[tauri::command(async)]
pub fn pty_resize(host: State<PtyHost>, id: String, cols: u16, rows: u16) -> Result<(), String> {
    let live = host
        .get(&id)
        .ok_or_else(|| "Terminal is not running".to_string())?;
    #[cfg(unix)]
    {
        resize_fd(live.master_fd, cols.max(2), rows.max(2))
    }
    #[cfg(windows)]
    {
        let master = live.master.lock().unwrap_or_else(|e| e.into_inner());
        master
            .resize(portable_pty::PtySize {
                rows: rows.max(2),
                cols: cols.max(2),
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|err| format!("Failed to resize terminal: {err}"))
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (live, cols, rows);
        Err("Terminals are not supported on this platform.".into())
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PtyStatus {
    foreground: Option<String>,
}

/// Off the main thread: this forks `ps`, and the title poll calls it once a
/// second for every open terminal.
#[tauri::command(async)]
pub fn pty_status(host: State<'_, PtyHost>, id: String) -> Result<PtyStatus, String> {
    let live = host
        .get(&id)
        .ok_or_else(|| "Terminal is not running".to_string())?;
    #[cfg(unix)]
    {
        let foreground = foreground_label(live.master_fd, live.pid);
        Ok(PtyStatus { foreground })
    }
    #[cfg(not(unix))]
    {
        let _ = live;
        Ok(PtyStatus { foreground: None })
    }
}

#[tauri::command(async)]
pub fn pty_kill(host: State<PtyHost>, id: String) -> Result<(), String> {
    if let Some(live) = host.remove(&id) {
        terminate(live.pid);
        #[cfg(unix)]
        close_fd(live.master_fd);
    }
    Ok(())
}

/// Off the main thread: `kill_all` waits for the shells to die before it
/// returns, and a window close calls this while the app keeps running.
#[tauri::command(async)]
pub fn pty_kill_all(host: State<'_, PtyHost>) -> Result<(), String> {
    host.kill_all();
    Ok(())
}

#[cfg(unix)]
fn spawn_unix(
    app: AppHandle,
    host: State<PtyHost>,
    id: String,
    workdir: std::path::PathBuf,
    cols: u16,
    rows: u16,
    launch: PtyLaunch,
) -> Result<(), String> {
    use std::fs::File;
    use std::os::unix::io::FromRawFd;
    use std::os::unix::process::CommandExt;
    use std::process::Command;

    let (master, slave) = open_pty(cols, rows)?;

    let mut cmd = Command::new(&launch.program);
    cmd.args(&launch.args)
        .current_dir(&workdir)
        .stdin(dup_stdio(slave)?)
        .stdout(dup_stdio(slave)?)
        .stderr(dup_stdio(slave)?)
        .env("TERM", "xterm-256color")
        .env("COLORTERM", "truecolor")
        .env("COLORFGBG", "15;0")
        .env("TERM_PROGRAM", "Orbit")
        .env("PATH", std::env::var("PATH").unwrap_or_default());
    if let Some(home) = dirs_home() {
        cmd.env("HOME", &home);
    }
    cmd.env("PWD", &workdir);
    if let Some(token) = launch.resume_token {
        cmd.env("OSC7577_TOKEN", token);
    }

    // setsid() already creates a new session and process group. Calling
    // process_group(0) first makes the child a group leader, so setsid()
    // fails with EPERM ("Operation not permitted").
    let slave_fd = slave;
    unsafe {
        cmd.pre_exec(move || {
            if libc::setsid() < 0 {
                return Err(std::io::Error::last_os_error());
            }
            // Controlling tty is best-effort; the shell still runs without it.
            let _ = libc::ioctl(0, libc::TIOCSCTTY as _, 0);
            if slave_fd > 2 {
                libc::close(slave_fd);
            }
            Ok(())
        });
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to start {}: {e}", launch.program.display()))?;
    close_fd(slave);
    let pid = child.id();

    set_cloexec(master);
    let reader = unsafe { File::from_raw_fd(dup_fd(master)?) };
    let writer = unsafe { File::from_raw_fd(dup_fd(master)?) };

    let live = Arc::new(LivePty {
        #[cfg(desktop)]
        cwd: dunce::canonicalize(&workdir).unwrap_or(workdir),
        writer: Mutex::new(Box::new(writer)),
        master_fd: master,
        pid,
    });
    host.insert(id.clone(), live);

    let data_app = app.clone();
    let data_id = id.clone();
    thread::spawn(move || {
        let mut file = reader;
        let fd = file.as_raw_fd();
        let mut buf = vec![0_u8; READ_CHUNK];
        let mut acc = Vec::with_capacity(READ_CHUNK);
        let mut last_emit = Instant::now();
        loop {
            if acc.is_empty() {
                match file.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        acc.extend_from_slice(&buf[..n]);
                        last_emit = Instant::now();
                    }
                    Err(_) => break,
                }
            } else if pty_should_flush(acc.len(), last_emit.elapsed())
                || !wait_readable(fd, PTY_COALESCE.saturating_sub(last_emit.elapsed()))
            {
                emit_pty_data(&data_app, &data_id, &acc);
                acc.clear();
                last_emit = Instant::now();
            } else {
                match file.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => acc.extend_from_slice(&buf[..n]),
                    Err(_) => break,
                }
            }
        }
        emit_pty_data(&data_app, &data_id, &acc);
    });

    let wait_app = app;
    let wait_id = id;
    thread::spawn(move || {
        let code = child.wait().ok().and_then(|status| status.code());
        // Only announce this child. A remount/respawn reuses the id, and the
        // previous wait thread must not paint "[process exited]" on the new PTY
        // or yank the replacement out of the host map.
        let emit = if let Some(host) = wait_app.try_state::<PtyHost>() {
            if let Some(live) = host.remove_if_pid(&wait_id, pid) {
                close_fd(live.master_fd);
                true
            } else {
                false
            }
        } else {
            false
        };
        if emit {
            emit_pty_exit(&wait_app, &wait_id, code);
        }
    });

    Ok(())
}

#[cfg(windows)]
fn spawn_windows(
    app: AppHandle,
    host: State<PtyHost>,
    id: String,
    workdir: std::path::PathBuf,
    cols: u16,
    rows: u16,
    launch: PtyLaunch,
) -> Result<(), String> {
    use portable_pty::{native_pty_system, CommandBuilder, PtySize};

    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|err| format!("Failed to open terminal: {err}"))?;

    let mut cmd = CommandBuilder::new(&launch.program);
    cmd.args(&launch.args);
    cmd.cwd(&workdir);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("COLORFGBG", "15;0");
    cmd.env("TERM_PROGRAM", "Orbit");
    let registry_path = cmd.get_env("PATH").map(std::ffi::OsStr::to_os_string);
    let process_path = std::env::var_os("PATH");
    if let Some(merged_path) = merge_windows_path(registry_path.as_deref(), process_path.as_deref())
    {
        cmd.env("PATH", merged_path);
    }
    if let Some(home) = dirs_home() {
        cmd.env("HOME", &home);
        cmd.env("USERPROFILE", &home);
    }
    cmd.env("PWD", workdir.to_string_lossy().as_ref());
    if let Some(token) = launch.resume_token {
        cmd.env("OSC7577_TOKEN", token);
    }

    let mut child = crate::windows::spawn_pty(pair.slave.as_ref(), cmd)
        .map_err(|err| format!("Failed to start {}: {err}", launch.program.display()))?;
    let pid = child.process_id().unwrap_or(0);
    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|err| format!("Failed to read terminal: {err}"))?;
    let writer = pair
        .master
        .take_writer()
        .map_err(|err| format!("Failed to write to terminal: {err}"))?;

    let live = Arc::new(LivePty {
        #[cfg(desktop)]
        cwd: dunce::canonicalize(&workdir).unwrap_or(workdir),
        writer: Mutex::new(Box::new(writer)),
        master: Mutex::new(pair.master),
        pid,
    });
    host.insert(id.clone(), live);

    let data_app = app.clone();
    let data_id = id.clone();
    let (tx, rx) = std::sync::mpsc::sync_channel::<Vec<u8>>(32);
    thread::spawn(move || {
        let mut buf = vec![0_u8; READ_CHUNK];
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if tx.send(buf[..n].to_vec()).is_err() {
                        break;
                    }
                }
            }
        }
    });
    thread::spawn(move || {
        use std::sync::mpsc::RecvTimeoutError;
        let mut acc = Vec::with_capacity(READ_CHUNK);
        let mut last_emit = Instant::now()
            .checked_sub(PTY_COALESCE)
            .unwrap_or_else(Instant::now);
        while let Ok(chunk) = rx.recv() {
            acc.extend_from_slice(&chunk);
            while acc.len() < READ_CHUNK {
                match rx.try_recv() {
                    Ok(more) => acc.extend_from_slice(&more),
                    Err(_) => break,
                }
            }
            while !pty_should_flush(acc.len(), last_emit.elapsed()) {
                let wait = PTY_COALESCE.saturating_sub(last_emit.elapsed());
                match rx.recv_timeout(wait) {
                    Ok(more) => acc.extend_from_slice(&more),
                    Err(RecvTimeoutError::Timeout | RecvTimeoutError::Disconnected) => break,
                }
            }
            emit_pty_data(&data_app, &data_id, &acc);
            acc.clear();
            last_emit = Instant::now();
        }
    });

    let wait_app = app;
    let wait_id = id;
    thread::spawn(move || {
        let code = child.wait().ok().map(|status| status.exit_code() as i32);
        let emit = if let Some(host) = wait_app.try_state::<PtyHost>() {
            host.remove_if_pid(&wait_id, pid).is_some()
        } else {
            false
        };
        if emit {
            emit_pty_exit(&wait_app, &wait_id, code);
        }
    });

    Ok(())
}

fn working_dir(cwd: &str) -> std::path::PathBuf {
    let path = expand_home(cwd);
    if path.is_dir() {
        return path;
    }
    dirs_home().unwrap_or(path)
}

#[cfg(windows)]
fn merge_windows_path(
    registry_path: Option<&std::ffi::OsStr>,
    process_path: Option<&std::ffi::OsStr>,
) -> Option<std::ffi::OsString> {
    let mut merged: Vec<std::path::PathBuf> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    for source in [registry_path, process_path].into_iter().flatten() {
        for entry in std::env::split_paths(source) {
            if entry.as_os_str().is_empty() {
                continue;
            }
            let mut key = entry.to_string_lossy().replace('/', "\\");
            while key.len() > 3 && key.ends_with('\\') {
                key.pop();
            }
            if seen.insert(key.to_ascii_lowercase()) {
                merged.push(entry);
            }
        }
    }
    std::env::join_paths(merged).ok()
}

#[cfg(windows)]
fn default_shell_windows() -> (String, Vec<String>) {
    use std::path::PathBuf;

    let path_dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|path| std::env::split_paths(&path).collect())
        .unwrap_or_default();

    let mut pwsh_candidates: Vec<PathBuf> = path_dirs.iter().map(|d| d.join("pwsh.exe")).collect();
    if let Some(pf) = std::env::var_os("ProgramFiles") {
        pwsh_candidates.push(PathBuf::from(pf).join(r"PowerShell\7\pwsh.exe"));
    }
    if let Some(pwsh) = pwsh_candidates.into_iter().find(|p| p.is_file()) {
        return (pwsh.to_string_lossy().into_owned(), vec!["-NoLogo".into()]);
    }

    let system_root = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    let mut ps_candidates = vec![system_root.join(r"System32\WindowsPowerShell\v1.0\powershell.exe")];
    ps_candidates.extend(path_dirs.iter().map(|d| d.join("powershell.exe")));
    if let Some(ps) = ps_candidates.into_iter().find(|p| p.is_file()) {
        return (ps.to_string_lossy().into_owned(), vec!["-NoLogo".into()]);
    }

    if let Ok(comspec) = std::env::var("COMSPEC") {
        if !comspec.is_empty() {
            return (comspec, Vec::new());
        }
    }
    ("cmd.exe".into(), Vec::new())
}

fn default_shell() -> (String, Vec<String>) {
    #[cfg(windows)]
    {
        default_shell_windows()
    }
    #[cfg(not(windows))]
    {
        let shell = std::env::var("SHELL")
            .ok()
            .filter(|shell| !shell.is_empty())
            .unwrap_or_else(|| {
                if cfg!(target_os = "macos") {
                    "/bin/zsh".into()
                } else {
                    "/bin/bash".into()
                }
            });
        let args = login_args(&shell)
            .iter()
            .map(|arg| (*arg).to_string())
            .collect();
        (shell, args)
    }
}

#[cfg(not(windows))]
fn login_args(shell: &str) -> &'static [&'static str] {
    match std::path::Path::new(shell)
        .file_stem()
        .and_then(|name| name.to_str())
        .unwrap_or(shell)
    {
        "zsh" | "bash" | "sh" | "fish" => &["-l"],
        _ => &[],
    }
}

/// The hangup a closing shell expects, without `terminate`'s escalation.
#[cfg(unix)]
fn hangup(pid: u32) {
    if pid == 0 || pid == 1 {
        return;
    }
    let ipid = pid as i32;
    unsafe {
        libc::kill(ipid, libc::SIGHUP);
        libc::kill(-ipid, libc::SIGHUP);
    }
}

fn terminate(pid: u32) {
    if pid == 0 || pid == 1 {
        return;
    }
    #[cfg(unix)]
    {
        let ipid = pid as i32;
        unsafe {
            libc::kill(ipid, libc::SIGHUP);
            libc::kill(-ipid, libc::SIGHUP);
            libc::kill(ipid, libc::SIGTERM);
            libc::kill(-ipid, libc::SIGTERM);
        }
        thread::spawn(move || {
            thread::sleep(KILL_ESCALATE);
            unsafe {
                libc::kill(ipid, libc::SIGKILL);
                libc::kill(-ipid, libc::SIGKILL);
            }
        });
    }
    #[cfg(windows)]
    {
        crate::windows::kill_tree(pid);
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = pid;
    }
}

#[cfg(unix)]
fn open_pty(cols: u16, rows: u16) -> Result<(i32, i32), String> {
    let master = unsafe { libc::posix_openpt(libc::O_RDWR | libc::O_NOCTTY) };
    if master < 0 {
        return Err(os_err("Failed to open terminal"));
    }
    if unsafe { libc::grantpt(master) } != 0 || unsafe { libc::unlockpt(master) } != 0 {
        close_fd(master);
        return Err(os_err("Failed to unlock terminal"));
    }
    let name = slave_name(master).inspect_err(|_| {
        close_fd(master);
    })?;
    let slave = unsafe { libc::open(name.as_ptr(), libc::O_RDWR | libc::O_NOCTTY) };
    if slave < 0 {
        close_fd(master);
        return Err(os_err("Failed to open terminal slave"));
    }
    if let Err(err) = resize_fd(master, cols, rows) {
        close_fd(master);
        close_fd(slave);
        return Err(err);
    }
    Ok((master, slave))
}

#[cfg(unix)]
fn slave_name(master: i32) -> Result<std::ffi::CString, String> {
    #[cfg(any(target_os = "linux", target_os = "android"))]
    {
        let mut buf = vec![0 as libc::c_char; 64];
        let ret = unsafe { libc::ptsname_r(master, buf.as_mut_ptr(), buf.len()) };
        if ret != 0 {
            return Err(os_err("Failed to resolve terminal name"));
        }
        let last = buf.len() - 1;
        buf[last] = 0;
        Ok(unsafe { std::ffi::CStr::from_ptr(buf.as_ptr()) }.to_owned())
    }

    #[cfg(not(any(target_os = "linux", target_os = "android")))]
    {
        let ptr = unsafe { libc::ptsname(master) };
        if ptr.is_null() {
            return Err(os_err("Failed to resolve terminal name"));
        }
        Ok(unsafe { std::ffi::CStr::from_ptr(ptr) }.to_owned())
    }
}

#[cfg(unix)]
fn resize_fd(fd: i32, cols: u16, rows: u16) -> Result<(), String> {
    let size = libc::winsize {
        ws_row: rows,
        ws_col: cols,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    if unsafe { libc::ioctl(fd, libc::TIOCSWINSZ, &size) } != 0 {
        return Err(os_err("Failed to resize terminal"));
    }
    Ok(())
}

#[cfg(unix)]
fn dup_fd(fd: i32) -> Result<i32, String> {
    let next = unsafe { libc::dup(fd) };
    if next < 0 {
        return Err(os_err("Failed to duplicate terminal"));
    }
    Ok(next)
}

#[cfg(unix)]
fn dup_stdio(fd: i32) -> Result<std::process::Stdio, String> {
    use std::os::unix::io::FromRawFd;
    let next = dup_fd(fd)?;
    Ok(unsafe { std::process::Stdio::from_raw_fd(next) })
}

#[cfg(unix)]
fn set_cloexec(fd: i32) {
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFD);
        if flags >= 0 {
            libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC);
        }
    }
}

#[cfg(unix)]
fn close_fd(fd: i32) {
    if fd >= 0 {
        unsafe {
            libc::close(fd);
        }
    }
}

#[cfg(unix)]
fn os_err(ctx: &str) -> String {
    format!("{ctx}: {}", std::io::Error::last_os_error())
}

fn emit_pty_data(app: &AppHandle, id: &str, bytes: &[u8]) {
    if bytes.is_empty() {
        return;
    }
    let data = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, bytes);
    let _ = app.emit(
        DATA_EVENT,
        PtyData {
            id: id.to_string(),
            data: data.clone(),
        },
    );
    // The desktop window is not the only surface that shows a terminal: a paired
    // phone runs the same dock, and its own event bus never sees the emit above.
    crate::remote::publish_terminal(
        app,
        serde_json::json!({"type":"pty.event","id":id,"data":data}),
    );
}

/// Announce a finished child to both surfaces.
///
/// One helper rather than two emits at each call site: the phone's terminal is
/// only correct if the local and remote copies of this can never diverge.
fn emit_pty_exit(app: &AppHandle, id: &str, code: Option<i32>) {
    let _ = app.emit(EXIT_EVENT, PtyExit { id: id.to_string(), code });
    crate::remote::publish_terminal(
        app,
        serde_json::json!({"type":"pty.exit","id":id,"code":code}),
    );
}

#[cfg(any(unix, windows))]
fn pty_should_flush(buffered: usize, since: Duration) -> bool {
    buffered >= READ_CHUNK || since >= PTY_COALESCE
}

#[cfg(unix)]
fn wait_readable(fd: i32, timeout: Duration) -> bool {
    if timeout.is_zero() {
        return false;
    }
    let mut pollfd = libc::pollfd {
        fd,
        events: libc::POLLIN,
        revents: 0,
    };
    let ms = timeout.as_millis().min(i32::MAX as u128) as i32;
    unsafe { libc::poll(&mut pollfd, 1, ms) > 0 }
}

#[cfg(unix)]
fn foreground_label(master_fd: i32, shell_pid: u32) -> Option<String> {
    let mut pgrp: libc::pid_t = 0;
    if unsafe { libc::ioctl(master_fd, libc::TIOCGPGRP, &mut pgrp) } != 0 {
        return None;
    }
    let pid = pgrp;
    if pid <= 0 {
        return None;
    }
    let label = process_label(pid)?;
    if pid == shell_pid as i32 || is_shell_name(&label) {
        return None;
    }
    Some(label)
}

#[cfg(unix)]
fn process_label(pid: i32) -> Option<String> {
    use std::process::Command;
    let output = Command::new("ps")
        .args(["-p", &pid.to_string(), "-o", "args="])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let raw = String::from_utf8_lossy(&output.stdout);
    let args = raw.trim();
    if args.is_empty() {
        return None;
    }
    command_label(args)
}

#[cfg(unix)]
fn command_label(args: &str) -> Option<String> {
    let parts: Vec<&str> = args.split_whitespace().collect();
    if parts.is_empty() {
        return None;
    }
    let exe = parts[0];
    let base = std::path::Path::new(exe)
        .file_name()
        .and_then(|name| name.to_str())?;
    if is_interpreter(base) {
        for part in parts.iter().skip(1) {
            if part.starts_with('-') {
                continue;
            }
            let name = std::path::Path::new(part)
                .file_name()
                .and_then(|name| name.to_str())?;
            if !name.starts_with('-') {
                return Some(name.to_string());
            }
        }
    }
    Some(base.to_string())
}

#[cfg(unix)]
fn is_interpreter(name: &str) -> bool {
    matches!(
        name,
        "node" | "nodejs" | "python" | "python3" | "ruby" | "deno" | "bun"
    )
}

#[cfg(unix)]
fn is_shell_name(name: &str) -> bool {
    matches!(
        name,
        "zsh" | "bash" | "sh" | "fish" | "nu" | "dash" | "ksh" | "tcsh" | "zsh5"
    )
}

#[cfg(all(test, unix))]
mod label_tests {
    use super::*;

    #[test]
    fn command_label_prefers_cli_over_interpreter() {
        assert_eq!(
            command_label("node /usr/local/bin/npm run build"),
            Some("npm".into())
        );
        assert_eq!(command_label("cargo build"), Some("cargo".into()));
    }

    #[test]
    fn shell_names_are_ignored() {
        assert!(is_shell_name("zsh"));
        assert!(!is_shell_name("npm"));
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn login_args_for_common_shells() {
        assert_eq!(login_args("/bin/zsh"), &["-l"]);
        assert_eq!(login_args("/bin/bash"), &["-l"]);
        assert_eq!(login_args("/usr/bin/fish"), &["-l"]);
        assert_eq!(login_args("/usr/local/bin/nu"), &[] as &[&str]);
    }

    #[test]
    fn pty_flush_waits_for_a_full_chunk_or_the_coalesce_window() {
        assert!(!pty_should_flush(1, Duration::from_millis(1)));
        assert!(pty_should_flush(READ_CHUNK, Duration::from_millis(1)));
        assert!(pty_should_flush(1, PTY_COALESCE));
    }

    #[test]
    fn remove_if_pid_ignores_a_replaced_session() {
        let host = PtyHost::new();
        host.insert(
            "term".into(),
            Arc::new(LivePty {
                #[cfg(desktop)]
                cwd: "/tmp".into(),
                writer: Mutex::new(Box::new(std::io::sink())),
                master_fd: -1,
                pid: 42,
            }),
        );
        assert!(host.remove_if_pid("term", 7).is_none());
        assert!(host.get("term").is_some());
        assert!(host.remove_if_pid("term", 42).is_some());
        assert!(host.get("term").is_none());
    }
}

#[cfg(test)]
mod cross_platform_tests {
    use super::*;

    #[test]
    fn expand_home_supports_forward_and_backslash_tilde() {
        if let Some(home) = dirs_home() {
            assert_eq!(expand_home("~"), home);
            assert_eq!(expand_home("~/workspace"), home.join("workspace"));
            assert_eq!(expand_home(r"~\workspace"), home.join("workspace"));
        }
        assert_eq!(expand_home("relative/dir"), std::path::PathBuf::from("relative/dir"));
    }

    // PATH 以 `;` 分隔、盘符带 `:`，这两点只有 Windows 的 `join_paths` / `split_paths`
    // 认；在别的平台上连夹具都拼不出来，所以只在 Windows 上跑。
    #[cfg(windows)]
    #[test]
    fn merge_windows_path_preserves_registry_and_process_entries_without_duplicates() {
        use std::ffi::OsStr;

        let reg = std::env::join_paths([r"C:\Windows\System32", r"C:\Program Files\Git\cmd"]).unwrap();
        let proc_p = std::env::join_paths([
            r"c:\windows\system32\",
            r"D:\custom\dev-tools",
        ])
        .unwrap();
        let merged = merge_windows_path(Some(OsStr::new(&reg)), Some(OsStr::new(&proc_p))).unwrap();
        let entries: Vec<String> = std::env::split_paths(&merged)
            .map(|p| p.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            entries,
            vec![
                r"C:\Windows\System32",
                r"C:\Program Files\Git\cmd",
                r"D:\custom\dev-tools",
            ]
        );
    }
}
