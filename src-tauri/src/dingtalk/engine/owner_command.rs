//! 本人从当前钉钉群打开绑定的项目目录。所有外部程序均以固定参数运行。
use super::{dws, run, Core, Duration, Inner, Path, PathBuf};
use crate::channels::cli_process::Output;
use serde::Deserialize;

const OPEN_PROJECT: &str = "/电脑 打开项目";

/// DWS 的 @本人事件可能在明文前保留一个 @昵称。
fn after_mention(text: &str) -> Option<&str> {
    let (mention, rest) = text.strip_prefix('@')?.split_once(char::is_whitespace)?;
    (!mention.is_empty() && !mention.contains('@')).then(|| rest.trim_start())
}

/// 命名空间内未识别的指令也留在本机处理，避免交给开发会话解释。
pub(in crate::dingtalk) fn is_owner_command(text: &str) -> bool {
    let mut rest = text.trim_start();
    while let Some(next) = after_mention(rest) {
        rest = next;
    }
    rest.starts_with("/电脑")
}

/// 只能对未清洗、未截断、没有转发/引用的原始事件正文授予发送人凭证。
pub(in crate::dingtalk) fn is_open_project_command(text: &str) -> bool {
    if text
        .chars()
        .any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'))
    {
        return false;
    }
    let text = text.trim();
    after_mention(text).unwrap_or(text) == OPEN_PROJECT
}

#[derive(PartialEq)]
struct Target {
    owner: String,
    sender: String,
    binding: String,
    group: String,
    directory: PathBuf,
    profile: String,
    dws_path: String,
    granted_at: Option<i64>,
}

impl Target {
    fn current(inner: &Inner, id: &str, run: &str, owner: &str) -> Result<Self, String> {
        let (record, binding) = inner.draft_scope(id).ok_or("电脑指令已结束，或群绑定已变更")?;
        if !inner.config.enabled || owner.is_empty() || record.owner_profile != owner || binding.owner_computer != owner
        {
            return Err("当前账号没有开启这个群的本人电脑指令".into());
        }
        let granted_at = inner.owner_grants.get(&binding.id).copied();
        if granted_at.is_some_and(|grant| record.created_at < grant)
            || run.is_empty()
            || record.draft_run != run
            || !record.owner_command
            || !record.orbit_only
            || record.assignment.is_some()
            || !record.quoted.is_empty()
            || !record.quoted_message_id.is_empty()
            || !is_open_project_command(&record.text)
        {
            return Err("这条消息不是当前有效的打开项目指令".into());
        }
        let sender = &record.owner_command_sender;
        if sender.is_empty()
            || sender.starts_with('-')
            || sender.chars().any(|c| c.is_whitespace() || c.is_control())
            || sender != &record.sender_id
            || (!binding.allowed_senders.is_empty() && !binding.allowed_senders.contains(sender))
        {
            return Err("这条指令没有可核验的钉钉发送人".into());
        }
        let cwd = Path::new(&binding.cwd);
        if !cwd.is_absolute() {
            return Err("请为这个群绑定本地项目的绝对路径".into());
        }
        let directory = cwd.canonicalize().map_err(|_| "找不到这个群绑定的本地项目目录")?;
        if !directory.is_dir() {
            return Err("绑定的项目路径不是目录".into());
        }
        Ok(Self {
            owner: owner.into(),
            sender: sender.clone(),
            binding: binding.id.clone(),
            group: binding.conversation_id.clone(),
            directory,
            profile: inner.config.profile.clone(),
            dws_path: inner.config.dws_path.clone(),
            granted_at,
        })
    }
}

#[derive(Deserialize)]
struct ContactReceipt {
    success: bool,
    user_id: String,
    #[serde(rename = "_mock", default)]
    simulated: bool,
}

pub(super) fn sender_is_owner(program: &Path, owner: &str, sender: &str, timeout: Duration) -> Result<bool, String> {
    // v1.0.71 的 get_user_id_by_open_dingtalk_id 协议返回 success 和 user_id。
    let args = [
        "--profile",
        owner,
        "contact",
        "user",
        "get-by-open-dingtalk-id",
        "--id",
        sender,
        "-f",
        "json",
    ]
    .map(String::from);
    let response = run(program, &args, None, timeout)?;
    let (_, user_id) = owner.split_once(':').ok_or("未取得当前组织和账号")?;
    Ok(confirmed_user(&response)? == user_id)
}

fn confirmed_user(response: &Output) -> Result<String, String> {
    let receipt = serde_json::from_str::<ContactReceipt>(&response.stdout)
        .ok()
        .filter(|r| response.success() && r.success && !r.simulated && !r.user_id.is_empty())
        .ok_or("通讯录未返回可核验的发送人身份")?;
    Ok(receipt.user_id)
}

fn verify_sender(program: &Path, owner: &str, sender: &str) -> Result<(), String> {
    if !sender_is_owner(program, owner, sender, Duration::from_secs(15))? {
        return Err("只有当前登录的钉钉账号本人可以打开项目".into());
    }
    Ok(())
}

#[cfg(any(target_os = "macos", test))]
fn finder_command(directory: &Path) -> std::process::Command {
    use std::process::{Command, Stdio};
    let mut command = Command::new("/usr/bin/open");
    command
        .args(["-a", "Finder"])
        .arg(directory)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    command
}

impl Core {
    #[cfg(test)]
    pub(super) fn open_bound_project_using(
        &self,
        id: &str,
        run: &str,
        opener: impl FnOnce(&Path) -> Result<(), String>,
    ) -> Result<(), String> {
        self.open_bound_project_with(id, run, verify_sender, opener)
    }

    pub(super) fn open_bound_project(&self, id: &str, run: &str) -> Result<(), String> {
        #[cfg(target_os = "macos")]
        {
            let mut child = self.open_bound_project_with(id, run, verify_sender, |path| {
                finder_command(path).spawn().map_err(|_| "启动 Finder 失败".into())
            })?;
            // open 默认在递交请求后退出，等待退出状态时已释放收件箱锁。
            if child.wait().is_ok_and(|status| status.success()) {
                Ok(())
            } else {
                Err("Finder 未能打开群绑定的项目目录".into())
            }
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (id, run);
            Err("打开项目指令目前仅支持 macOS Finder".into())
        }
    }

    #[cfg(any(target_os = "macos", test))]
    fn open_bound_project_with<T>(
        &self,
        id: &str,
        run: &str,
        verify: impl FnOnce(&Path, &str, &str) -> Result<(), String>,
        open: impl FnOnce(&Path) -> Result<T, String>,
    ) -> Result<T, String> {
        let target = {
            let (inner, owner) = self.verified_owner()?;
            Target::current(&inner, id, run, &owner)?
        };
        let dws = dws::resolve(&target.dws_path, &self.dir)?;
        verify(&dws.path, &target.owner, &target.sender)?;
        // 通讯录查询期间可能登出、解除授权、切换绑定，或旧轮已结束。
        let (inner, owner) = self.verified_owner()?;
        if Target::current(&inner, id, run, &owner)? != target {
            return Err("群绑定、登录账号或这轮指令已变更".into());
        }
        open(&target.directory)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dingtalk::model::{status, Binding, Record};

    #[test]
    fn accepts_only_the_exact_single_line_action() {
        for text in [OPEN_PROJECT, " @我 /电脑 打开项目 ", "@张三\u{a0}/电脑 打开项目"] {
            assert!(is_owner_command(text) && is_open_project_command(text));
        }
        for text in [
            "/电脑",
            "/电脑 打开项目 /tmp",
            "/电脑 打开项目\n",
            "/电脑 打开项目 && pwd",
            "@我 /电脑 打开项目\n下载",
            "@我 @同事 /电脑 打开项目",
            "/电脑\t打开项目",
        ] {
            assert!(is_owner_command(text), "{text:?}");
            assert!(!is_open_project_command(text), "{text:?}");
        }
        assert!(!is_owner_command("请解释 /电脑 打开项目"));
    }

    fn authorized(directory: &Path) -> Inner {
        let mut inner = Inner::default();
        inner.config.enabled = true;
        let binding = Binding {
            id: "binding".into(),
            conversation_id: "group".into(),
            cwd: directory.to_str().unwrap().into(),
            owner_computer: "corp:self".into(),
            ..Default::default()
        };
        let record = Record {
            id: "row".into(),
            owner_profile: binding.owner_computer.clone(),
            binding_id: binding.id.clone(),
            conversation_id: binding.conversation_id.clone(),
            cwd: binding.cwd.clone(),
            status: status::RUNNING.into(),
            owner_command: true,
            orbit_only: true,
            owner_command_sender: "open-self".into(),
            sender_id: "open-self".into(),
            text: OPEN_PROJECT.into(),
            draft_run: "turn".into(),
            ..Default::default()
        };
        inner.config.bindings.push(binding);
        inner.inbox.push(record);
        inner
    }

    #[test]
    fn enforces_run_group_project_account_and_trusted_sender() {
        let project = tempfile::tempdir().unwrap();
        let inner = authorized(project.path());
        assert_eq!(
            Target::current(&inner, "row", "turn", "corp:self").unwrap().directory,
            project.path().canonicalize().unwrap()
        );
        assert!(Target::current(&inner, "row", "old", "corp:self").is_err());
        assert!(Target::current(&inner, "row", "turn", "other:self").is_err());
        let mutations: &[fn(&mut Inner)] = &[
            |i| i.config.enabled = false,
            |i| i.config.bindings[0].enabled = false,
            |i| i.config.bindings[0].owner_computer.clear(),
            |i| i.config.bindings[0].allowed_senders.push("else".into()),
            |i| i.inbox[0].owner_command_sender.clear(),
            |i| i.inbox[0].sender_id = "unrelated".into(),
            |i| i.inbox[0].owner_command = false,
            |i| i.inbox[0].orbit_only = false,
            |i| i.inbox[0].status = status::DRAFTED.into(),
            |i| i.inbox[0].binding_id = "old".into(),
            |i| i.inbox[0].source = "douyin".into(),
            |i| i.inbox[0].quoted_message_id = "another".into(),
            |i| i.config.bindings[0].conversation_id = "another".into(),
            |i| i.config.bindings[0].cwd = "/".into(),
            |i| {
                i.inbox[0].cwd = ".".into();
                i.config.bindings[0].cwd = ".".into();
            },
        ];
        for mutate in mutations {
            let mut inner = authorized(project.path());
            mutate(&mut inner);
            assert!(Target::current(&inner, "row", "turn", "corp:self").is_err());
        }
    }

    #[test]
    fn passes_the_bound_directory_as_one_literal_finder_argument() {
        use std::ffi::OsStr;
        let directory = Path::new("/path/project ; $(unexpected)");
        let command = finder_command(directory);
        assert_eq!(command.get_program(), OsStr::new("/usr/bin/open"));
        assert_eq!(
            command.get_args().collect::<Vec<_>>(),
            [OsStr::new("-a"), OsStr::new("Finder"), directory.as_os_str()]
        );
    }

    #[test]
    fn verifies_the_successful_current_org_contact_receipt() {
        let mut response = Output {
            code: Some(0),
            stdout: String::new(),
            stderr: String::new(),
            timed_out: false,
        };
        for body in [
            r#"{"success":true,"user_id":"other","nick":"self"}"#,
            r#"{"success":false,"user_id":"self"}"#,
            r#"{"success":true,"result":[{"user_id":"self"}]}"#,
            r#"{"success":true,"user_id":"self","_mock":true}"#,
            r#"{"success":true,"user_id":"self","user_id":"other"}"#,
            "self",
            "",
        ] {
            response.stdout = body.into();
            assert!(!confirmed_user(&response).is_ok_and(|id| id == "self"), "{body}");
        }
        response.stdout = r#"{"success":true,"user_id":"self"}"#.into();
        assert_eq!(confirmed_user(&response).unwrap(), "self");
        response.timed_out = true;
        assert!(confirmed_user(&response).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn revocation_while_the_contact_lookup_runs_blocks_finder() {
        use std::os::unix::fs::PermissionsExt;
        use std::sync::Arc;

        struct Silent;
        impl super::super::Sink for Silent {
            fn changed(&self) {}
            fn message(&self, _: &Record) {}
        }
        let directory = tempfile::tempdir().unwrap();
        let program = directory.path().join("dws");
        std::fs::write(
            &program,
            "#!/bin/sh\necho '{\"authenticated\":true,\"corp_id\":\"corp\",\"user_id\":\"self\"}'\n",
        )
        .unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o700)).unwrap();
        let core = Core::new(directory.path().to_owned(), Arc::new(Silent));
        let mut inner = authorized(directory.path());
        inner.config.dws_path = program.to_str().unwrap().into();
        *core.lock() = inner;
        let result: Result<(), _> = core.open_bound_project_with(
            "row",
            "turn",
            |_, _, _| {
                core.lock().config.bindings[0].owner_computer.clear();
                Ok(())
            },
            |_| panic!("revoked owner control reached Finder"),
        );
        assert!(result.is_err());
    }
}
