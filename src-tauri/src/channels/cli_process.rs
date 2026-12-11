//! 跑一个外部 CLI 并收集输出：钉钉的 dws、抖音的 douyin-open-cli 共用。
//!
//! 两条防挂死的规矩见 [`run`]：子进程自己一个进程组、超时整组杀；读线程用 `poll`
//! 等数据，进程死后一小会儿还没 EOF 就放弃。

use serde_json::Value;
use std::io::Read;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

pub(crate) struct Output {
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
}

impl Output {
    pub(crate) fn success(&self) -> bool {
        self.code == Some(0) && !self.timed_out
    }
}

/// 运行一条命令并收集输出。stdin 接空：任何想交互的提示都会立刻失败，而不是把后台挂住。
///
/// 两条防挂死的规矩：
/// * 子进程自己一个进程组；超时就整组杀。dws 可能留下继承了管道的子进程（本地 bus），
///   只杀它自己，读管道的线程要等到那个子进程退出才见得到 EOF。
/// * 读线程用 `poll` 等数据，进程死后一小会儿还没 EOF 就放弃——不等一个不肯关管道的孙进程。
pub(crate) fn run(program: &Path, args: &[String], cwd: Option<&Path>, timeout: Duration) -> Result<Output, String> {
    let mut command = Command::new(program);
    if let Some(cwd) = cwd {
        command.current_dir(cwd);
    }
    command.args(args);
    run_command(&mut command, timeout)
}

pub(crate) fn run_command(command: &mut Command, timeout: Duration) -> Result<Output, String> {
    run_command_with_stdin(command, Stdio::null(), timeout)
}

pub(crate) fn run_command_with_stdin(command: &mut Command, stdin: Stdio, timeout: Duration) -> Result<Output, String> {
    command
        .env("NO_COLOR", "1")
        .stdin(stdin)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    crate::hide_window_console(command);
    own_process_group(command);
    let mut child = command.spawn().map_err(|error| format!("无法启动 {}：{error}", Path::new(command.get_program()).display()))?;
    let (stdout, stderr) = (child.stdout.take(), child.stderr.take());
    let (out_fd, err_fd) = (fd_of(&stdout), fd_of(&stderr));
    let (stdout, stderr) = (Collector::spawn(stdout, out_fd), Collector::spawn(stderr, err_fd));
    let deadline = Instant::now() + timeout;
    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {}
            Err(error) => return Err(error.to_string()),
        }
        if Instant::now() >= deadline {
            timed_out = true;
            kill_group(child.id());
            #[cfg(not(unix))]
            let _ = child.kill();
            break child.wait().ok();
        }
        thread::sleep(Duration::from_millis(25));
    };
    // 进程已经退出：正常情况下管道立刻 EOF。等一小会儿是为了读线程把最后一块读完。
    let drain_deadline = Instant::now() + Duration::from_secs(2);
    let (out, err) = (stdout.finish_until(drain_deadline), stderr.finish_until(drain_deadline));
    Ok(Output {
        code: status.and_then(|status| status.code()),
        stdout: String::from_utf8_lossy(&out).into_owned(),
        stderr: String::from_utf8_lossy(&err).into_owned(),
        timed_out,
    })
}

/// 子进程单独一个进程组，超时时可以整组杀。
#[cfg(unix)]
pub(crate) fn own_process_group(command: &mut Command) {
    use std::os::unix::process::CommandExt;
    command.process_group(0);
}

#[cfg(windows)]
pub(crate) fn own_process_group(command: &mut Command) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
    command.creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP);
}

#[cfg(not(any(unix, windows)))]
pub(crate) fn own_process_group(_command: &mut Command) {}

/// 杀掉整个进程组（负 pid）：dws 和它拉起来的子进程一起。
#[cfg(unix)]
fn kill_group(pid: u32) {
    // SAFETY: `kill` takes plain integers and has no memory-safety preconditions.
    unsafe {
        libc::kill(-(pid as libc::pid_t), libc::SIGKILL);
    }
    let _ = pid;
}

#[cfg(windows)]
fn kill_group(pid: u32) {
    crate::windows::kill_tree(pid);
}

#[cfg(not(any(unix, windows)))]
fn kill_group(_pid: u32) {}

#[cfg(unix)]
fn fd_of<T: std::os::unix::io::AsRawFd>(stream: &Option<T>) -> i32 {
    stream.as_ref().map(std::os::unix::io::AsRawFd::as_raw_fd).unwrap_or(-1)
}

#[cfg(not(unix))]
fn fd_of<T>(_stream: &Option<T>) -> i32 {
    -1
}

/// 一路输出（stdout 或 stderr）的收集器：线程在后台读，`finish_until` 最多等一会儿。
struct Collector {
    buffer: std::sync::Arc<std::sync::Mutex<Vec<u8>>>,
    done: std::sync::Arc<std::sync::atomic::AtomicBool>,
    abandoned: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

impl Collector {
    fn spawn(stream: Option<impl Read + Send + 'static>, fd: i32) -> Collector {
        let collector = Collector {
            buffer: Default::default(),
            done: Default::default(),
            abandoned: Default::default(),
        };
        let (buffer, done, abandoned) = (collector.buffer.clone(), collector.done.clone(), collector.abandoned.clone());
        if let Some(stream) = stream {
            thread::spawn(move || {
                read_until_closed(stream, fd, &buffer, &abandoned);
                done.store(true, std::sync::atomic::Ordering::SeqCst);
            });
        } else {
            done.store(true, std::sync::atomic::Ordering::SeqCst);
        }
        collector
    }

    /// 等线程读完（最多到 `deadline`），然后交出已经读到的字节；没读完的线程下次唤醒时自行退出。
    fn finish_until(self, deadline: Instant) -> Vec<u8> {
        while !self.done.load(std::sync::atomic::Ordering::SeqCst) && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(10));
        }
        self.abandoned.store(true, std::sync::atomic::Ordering::Relaxed);
        std::mem::take(&mut *self.buffer.lock().unwrap_or_else(|poisoned| poisoned.into_inner()))
    }
}

/// 一直读到 EOF，边读边写入共享缓冲区；`abandoned` 置位后不再等（进程已经死了，管道被孙进程攥着也不丢已读输出）。
#[cfg(unix)]
fn read_until_closed(
    mut stream: impl Read,
    fd: i32,
    buffer: &std::sync::Mutex<Vec<u8>>,
    abandoned: &std::sync::atomic::AtomicBool,
) {
    use std::sync::atomic::Ordering;
    let mut scratch = [0u8; 16 * 1024];
    loop {
        if fd >= 0 {
            let mut poller = libc::pollfd { fd, events: libc::POLLIN, revents: 0 };
            // SAFETY: `poll` only reads the struct we just filled in.
            let ready = unsafe { libc::poll(&mut poller, 1, 200) };
            if ready < 0 {
                let errno = std::io::Error::last_os_error().raw_os_error();
                if errno == Some(libc::EINTR) {
                    continue;
                }
                break;
            }
            if ready == 0 {
                if abandoned.load(Ordering::Relaxed) {
                    break;
                }
                continue;
            }
            if poller.revents & libc::POLLIN == 0 {
                break;
            }
        } else if abandoned.load(Ordering::Relaxed) {
            break;
        }
        match stream.read(&mut scratch) {
            Ok(0) => break,
            Ok(n) => {
                buffer
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .extend_from_slice(&scratch[..n]);
            }
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
        if abandoned.load(Ordering::Relaxed) {
            break;
        }
    }
}

#[cfg(not(unix))]
fn read_until_closed(
    mut stream: impl Read,
    _fd: i32,
    buffer: &std::sync::Mutex<Vec<u8>>,
    abandoned: &std::sync::atomic::AtomicBool,
) {
    use std::sync::atomic::Ordering;
    let mut scratch = [0u8; 16 * 1024];
    while !abandoned.load(Ordering::Relaxed) {
        match stream.read(&mut scratch) {
            Ok(0) => break,
            Ok(n) => {
                buffer
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .extend_from_slice(&scratch[..n]);
            }
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
}

/// 把一次失败的输出变成一句人能照着做的话：JSON 里的 error.message 最准，其次 stderr
/// 最后一行，再不行就报退出码。
pub(crate) fn describe_failure(output: &Output) -> String {
    if output.timed_out {
        return "dws 命令执行超时".into();
    }
    if let Some(start) = output.stdout.find('{') {
        let candidate = &output.stdout[start..];
        if let Ok(value) = serde_json::from_str::<Value>(candidate.trim())
            .or_else(|_| candidate.rfind('}').and_then(|end| serde_json::from_str::<Value>(&candidate[..=end]).ok()).ok_or(()))
        {
            if let Some(message) = json_error_message(&value) {
                return message;
            }
        }
    }
    let last_line = |text: &str| text.lines().map(str::trim).rfind(|line| !line.is_empty()).map(|line| line.chars().take(300).collect::<String>());
    if let Some(line) = last_line(&output.stderr) {
        return line;
    }
    if let Some(line) = last_line(&output.stdout) {
        return line;
    }
    match output.code {
        Some(code) => format!("dws 以退出码 {code} 结束，没有说明原因"),
        None => "dws 没有正常结束".into(),
    }
}

/// `{"success":false,"error":{"message":…}}`，以及 `error` 是字符串、`message` 在顶层的写法。
fn json_error_message(value: &Value) -> Option<String> {
    let object = value.as_object()?;
    let candidates = [
        object.get("error").and_then(|error| match error {
            Value::String(text) => Some(text.clone()),
            Value::Object(error) => error.get("message").or_else(|| error.get("msg")).and_then(Value::as_str).map(str::to_string),
            _ => None,
        }),
        object.get("message").and_then(Value::as_str).map(str::to_string),
        object.get("msg").and_then(Value::as_str).map(str::to_string),
    ];
    candidates.into_iter().flatten().map(|text| text.trim().to_string()).find(|text| !text.is_empty())
}


/// 文本里第一个 JSON 对象（前后可以有日志行）。
pub(crate) fn loose_object(text: &str) -> Option<Value> {
    let start = text.find('{')?;
    let candidate = &text[start..];
    if let Ok(value @ Value::Object(_)) = serde_json::from_str::<Value>(candidate.trim()) {
        return Some(value);
    }
    let end = candidate.rfind('}')?;
    match serde_json::from_str::<Value>(&candidate[..=end]).ok()? {
        value @ Value::Object(_) => Some(value),
        _ => None,
    }
}


#[cfg(unix)]
fn signal_terminate(pid: u32) -> bool {
    // SAFETY: `kill` takes plain integers and has no memory-safety preconditions.
    unsafe { libc::kill(pid as libc::pid_t, libc::SIGTERM) == 0 }
}

#[cfg(windows)]
fn signal_terminate(pid: u32) -> bool {
    crate::windows::send_ctrl_break(pid)
}

#[cfg(not(any(unix, windows)))]
fn signal_terminate(_pid: u32) -> bool {
    false
}

/// 优雅停一个 dws 进程：先关 stdin、发终止信号，让它自己退订；超过宽限期才整组强杀。
pub(crate) fn terminate(child: &mut Child, grace: Duration) {
    drop(child.stdin.take());
    if child.try_wait().ok().flatten().is_some() {
        return;
    }
    let signaled = signal_terminate(child.id());
    #[cfg(windows)]
    let grace = if signaled {
        grace
    } else {
        grace.min(Duration::from_millis(600))
    };
    #[cfg(not(windows))]
    let _ = signaled;
    let deadline = Instant::now() + grace;
    while Instant::now() < deadline {
        if child.try_wait().ok().flatten().is_some() {
            return;
        }
        thread::sleep(Duration::from_millis(30));
    }
    #[cfg(windows)]
    crate::windows::kill_tree(child.id());
    let _ = child.kill();
    let _ = child.wait();
}


#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::path::PathBuf;
    #[test]
    fn failures_surface_the_sentence_a_person_can_act_on() {
        let json = Output { code: Some(1), stdout: r#"{"success":false,"error":{"message":"群不存在"}}"#.into(), stderr: String::new(), timed_out: false };
        assert_eq!(describe_failure(&json), "群不存在");
        let plain = Output { code: Some(2), stdout: String::new(), stderr: "warn\nboom: 没有权限\n".into(), timed_out: false };
        assert!(describe_failure(&plain).contains("没有权限"));
        let timeout = Output { code: None, stdout: String::new(), stderr: String::new(), timed_out: true };
        assert_eq!(describe_failure(&timeout), "dws 命令执行超时");
        let silent = Output { code: Some(7), stdout: String::new(), stderr: String::new(), timed_out: false };
        assert!(describe_failure(&silent).contains('7'));
    }

    #[test]
    fn collector_preserves_bytes_already_read_when_a_grandchild_holds_the_pipe_open() {
        struct HangingPipe {
            sent: bool,
            release: std::sync::mpsc::Receiver<()>,
        }
        impl Read for HangingPipe {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                if !self.sent {
                    self.sent = true;
                    let data = b"{\"ok\":true}\n";
                    buf[..data.len()].copy_from_slice(data);
                    return Ok(data.len());
                }
                let _ = self.release.recv();
                Ok(0)
            }
        }
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        let collector = Collector::spawn(Some(HangingPipe { sent: false, release: rx }), -1);
        thread::sleep(Duration::from_millis(40));
        let collected = collector.finish_until(Instant::now() + Duration::from_millis(60));
        assert_eq!(collected, b"{\"ok\":true}\n");
        drop(tx);
    }

    #[cfg(unix)]
    fn script(name: &str, body: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("orbit-dws-script-{}-{name}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("tool.sh");
        // bash 而不是 sh：macOS 的 /bin/sh（bash 3.2 的 POSIX 模式）在 sleep 循环的间隙收到
        // SIGTERM 时有竞态，会丢掉 trap；这里要验证的是我们发对了信号，不是 shell 的毛病。
        std::fs::write(&path, format!("#!/bin/bash\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }
    #[cfg(unix)]
    #[test]
    fn run_collects_both_streams_and_the_exit_code() {
        let path = script("collect", r#"echo out-line; echo err-line 1>&2; exit 3"#);
        let output = run(&path, &[], None, Duration::from_secs(5)).unwrap();
        assert_eq!(output.code, Some(3));
        assert_eq!(output.stdout.trim(), "out-line");
        assert_eq!(output.stderr.trim(), "err-line");
        assert!(!output.success());
    }
    #[cfg(unix)]
    #[test]
    fn run_gives_up_on_a_command_that_hangs() {
        let path = script("hang", "sleep 30");
        let started = Instant::now();
        let output = run(&path, &[], None, Duration::from_millis(300)).unwrap();
        assert!(output.timed_out);
        assert!(started.elapsed() < Duration::from_secs(5));
    }
    #[cfg(unix)]
    #[test]
    fn run_never_waits_for_input() {
        // stdin 是空的：想读它的命令拿到 EOF，而不是把后台挂住。
        let path = script("stdin", "read line; echo \"got:[$line]\"");
        let output = run(&path, &[], None, Duration::from_secs(5)).unwrap();
        assert_eq!(output.stdout.trim(), "got:[]");
    }

    /// 等脚本写出「已启动」标记：刚编译完时机器很忙，固定 sleep 不能保证 bash 已经跑到了 trap 那行。
    #[cfg(unix)]
    fn wait_started(started: &Path) {
        let deadline = Instant::now() + Duration::from_secs(15);
        while !started.exists() {
            assert!(Instant::now() < deadline, "the stub never started");
            thread::sleep(Duration::from_millis(20));
        }
    }
    #[cfg(unix)]
    fn stub(name: &str, started: &Path, body: &str) -> PathBuf {
        std::fs::write(started, "").unwrap();
        let _ = std::fs::remove_file(started);
        script(name, &format!("echo started > {}\n{body}", started.display()))
    }
    #[cfg(unix)]
    #[test]
    fn terminate_lets_the_process_clean_up_before_it_is_forced() {
        let base = std::env::temp_dir().join(format!("orbit-dws-term-{}", std::process::id()));
        let (marker, started) = (base.with_extension("bye"), base.with_extension("started"));
        let _ = std::fs::remove_file(&marker);
        let path = stub("term", &started, &format!("trap 'echo bye > {}; exit 0' TERM\nwhile true; do sleep 0.05; done", marker.display()));
        let mut child = Command::new(&path).stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap();
        wait_started(&started);
        terminate(&mut child, Duration::from_secs(3));
        assert_eq!(child.try_wait().unwrap().map(|s| s.code()), Some(Some(0)), "it exited by itself");
        assert_eq!(std::fs::read_to_string(&marker).unwrap().trim(), "bye", "it was asked to stop, not killed outright");
        let _ = std::fs::remove_file(&marker);
    }
    #[cfg(unix)]
    #[test]
    fn terminate_force_kills_a_process_that_ignores_the_request() {
        let started = std::env::temp_dir().join(format!("orbit-dws-stubborn-{}.started", std::process::id()));
        let path = stub("stubborn", &started, "trap '' TERM\nwhile true; do sleep 0.05; done");
        let mut child = Command::new(&path).stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap();
        wait_started(&started);
        let started_at = Instant::now();
        terminate(&mut child, Duration::from_millis(400));
        let status = child.try_wait().unwrap().expect("the process is gone");
        assert!(!status.success(), "a process that ignores SIGTERM is killed in the end");
        assert!(started_at.elapsed() < Duration::from_secs(5), "the grace period is honoured, then it is forced");
    }
}
