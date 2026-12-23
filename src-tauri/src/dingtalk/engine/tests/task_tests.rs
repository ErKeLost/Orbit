use super::*;
use crate::dingtalk::development::{Task, TaskWorkspace};
use crate::git::{git_checked, git_stdout};
use crate::gitlab::GitlabConfig;
use std::fs;
use std::io::{BufReader, Read, Write};
use std::net::TcpListener;
use std::os::unix::fs::PermissionsExt;

const FETCH: &str = "git@127.0.0.1:team/chat.git";
const BASE: &str = "release/qa";

#[test]
fn retry_resolves_the_published_branch_of_the_original_repository() {
    for existing in [true, false] {
        let f = Fixture::new(if existing { "mr-retry-closed" } else { "mr-retry-new" });
        let runtime = f.dir.join("uni-agent");
        let gitlab = TcpListener::bind("127.0.0.1:0").unwrap();
        let host = format!("http://{}", gitlab.local_addr().unwrap());
        let root_url = format!("{host}/ide/host");
        let runtime_url = format!("{host}/ide/uni-agent");
        for (cwd, url) in [(&f.project, &root_url), (&runtime, &runtime_url)] {
            fs::create_dir_all(cwd).unwrap();
            git_checked(cwd, &["init"]).unwrap();
            git_checked(cwd, &["remote", "add", "origin", &format!("{url}.git")]).unwrap();
        }
        let config = serde_json::from_value::<GitlabConfig>(json!({"url":host,"token":"fixture-token"})).unwrap();
        let mut cfg = f.config();
        cfg.bindings[0].allow_auto_develop = Some(true);
        f.core.save_config(cfg).unwrap();
        let prior = claim(&f.core, incoming("original", "cidBound"));
        let prior_reply = format!("分支已推送，MR 还没建：{runtime_url}/-/merge_requests/new?merge_request%5Bsource_branch%5D=add-aaa-md\nbase 找到了，是 dev。");
        {
            let mut inner = f.core.lock();
            let row = inner.inbox.iter_mut().find(|r| r.id == prior.id).unwrap();
            row.status = status::SENT.into();
            row.reply = prior_reply;
            row.task_session = Some(crate::dingtalk::development::ProjectSession { cwd: row.cwd.clone(), session_path: "fixture-session".into() });
            row.task_branch = "feat/sandbox-srt-all".into();
            f.core.persist_inbox(&mut inner);
        }
        let mut retry = incoming("retry", "cidBound");
        retry.text = "权限那边处理好了，把刚才卡住的那一步补上。".into();
        let retry = claim(&f.core, retry);
        f.core.update_record(&retry.id, RecordPatch { expected_draft_run: Some(retry.draft_run.clone()), orbit_only: Some(true), ..Default::default() }).unwrap();
        assert!(f.core.retry_project_mr(&retry.id, &retry.draft_run, "unrelated-task", None, &[], || panic!("unexpected GitLab call")).is_err());

        gitlab.set_nonblocking(true).unwrap();
        let project_url = runtime_url.clone();
        let worker = thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(8);
            let number = if existing { 3 } else { 6 };
            let mut requests = Vec::new();
            while requests.len() < number {
                let mut socket = match gitlab.accept() {
                    Ok((socket, _)) => socket,
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock && Instant::now() < deadline => {
                        thread::sleep(Duration::from_millis(5));
                        continue;
                    }
                    Err(error) => panic!("missing mock GitLab request: {error}, {requests:?}"),
                };
                socket.set_nonblocking(false).unwrap();
                socket.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
                let mut reader = BufReader::new(&socket);
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                let mut length = 0;
                loop {
                    let mut header = String::new();
                    if reader.read_line(&mut header).unwrap() == 0 || header == "\r\n" { break; }
                    if let Some(value) = header.to_ascii_lowercase().strip_prefix("content-length:") {
                        length = value.trim().parse().unwrap();
                    }
                }
                let mut body = vec![0; length];
                reader.read_exact(&mut body).unwrap();
                let mr = json!({
                    "iid":9,"draft":true,"state":if existing {"closed"} else {"opened"},
                    "source_project_id":41,"target_project_id":41,"source_branch":"add-aaa-md",
                    "target_branch":"dev","web_url":format!("{project_url}/-/merge_requests/9")
                });
                let response = if line.starts_with("GET /api/v4/projects/ide%2Fhost ") {
                    json!({"id":31,"web_url":root_url,"path_with_namespace":"ide/host","http_url_to_repo":format!("{root_url}.git")})
                } else if line.starts_with("GET /api/v4/projects/ide%2Funi-agent ") {
                    json!({"id":41,"web_url":project_url,"path_with_namespace":"ide/uni-agent","http_url_to_repo":format!("{project_url}.git"),"default_branch":"dev"})
                } else if line.starts_with("GET /api/v4/projects/41/merge_requests?") {
                    assert!(line.contains("source_branch=add-aaa-md"));
                    if existing { json!([mr]) } else { json!([]) }
                } else if line.starts_with("GET /api/v4/projects/41/repository/branches/add-aaa-md ") {
                    json!({"name":"add-aaa-md"})
                } else if line.starts_with("GET /api/v4/projects/41/repository/branches/dev ") {
                    json!({"name":"dev","commit":{"id":"0123456789012345678901234567890123456789"}})
                } else if !existing && line.starts_with("POST /api/v4/projects/41/merge_requests ") {
                    let form = String::from_utf8(body).unwrap();
                    assert!(form.contains("source_branch=add-aaa-md") && form.contains("target_branch=dev"));
                    mr
                } else {
                    panic!("unexpected request {line}");
                }.to_string();
                requests.push(line);
                write!(socket, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}", response.len()).unwrap();
            }
            requests
        });
        let done = f.core.retry_project_mr(&retry.id, &retry.draft_run, &prior.id, Some("dev"), &[runtime.to_string_lossy().into_owned()], || Ok(config)).unwrap();
        assert_eq!(done.status, status::DRAFTED);
        assert_eq!(done.thread_id, prior.id);
        assert!(done.task_session.is_none());
        assert!(done.draft.contains(&format!("{runtime_url}/-/merge_requests/9")));
        assert!(done.draft.contains(if existing { "已关闭" } else { "已创建草稿" }));
        let requests = worker.join().unwrap();
        assert_eq!(requests.iter().filter(|line| line.starts_with("POST ")).count(), usize::from(!existing));
    }
}

struct ReservedSession(PathBuf);
impl Drop for ReservedSession {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
        if let Some(parent) = self.0.parent() {
            let _ = fs::remove_dir(parent);
        }
    }
}

fn setup(f: &Fixture) -> (Record, Task, ReservedSession) {
    let root = &f.project;
    git_checked(root, &["init", "-b", "main"]).unwrap();
    git_checked(root, &["config", "user.name", "Orbit test"]).unwrap();
    git_checked(root, &["config", "user.email", "orbit@example.invalid"]).unwrap();
    git_checked(root, &["config", "commit.gpgSign", "false"]).unwrap();
    fs::write(root.join("app.txt"), "baseline").unwrap();
    git_checked(root, &["add", "app.txt"]).unwrap();
    git_checked(root, &["commit", "-m", "base"]).unwrap();
    git_checked(root, &["remote", "add", "origin", FETCH]).unwrap();
    git_checked(root, &["update-ref", &format!("refs/remotes/origin/{BASE}"), "HEAD"]).unwrap();
    fs::write(root.join("app.txt"), "main differs").unwrap();
    git_checked(root, &["commit", "-am", "on main"]).unwrap();
    fs::write(root.join("app.txt"), "colleague's uncommitted change").unwrap();
    f.core.save_config(Config { enabled: false, memory: false, ..f.config() }).unwrap();
    f.core.intake(incoming("start", "cidBound"));
    let record = f.core.inbox().remove(0);
    // Seed the JSON shape and checkout written by the previous Orbit version.
    let base_sha = git_stdout(root, &["rev-parse", &format!("refs/remotes/origin/{BASE}")]).unwrap();
    let tree = dunce::canonicalize(&f.dir).unwrap().join("legacy-tree");
    let branch = "orbit/dingtalk-legacy";
    git_checked(root, &["worktree", "add", "-b", branch, tree.to_str().unwrap(), &base_sha]).unwrap();
    let session = crate::sessions::encoded_sessions_dir(&tree).join("orbit-11111111111111111111.jsonl");
    fs::create_dir_all(session.parent().unwrap()).unwrap();
    fs::write(&session, "legacy Pi history").unwrap();
    let task = Task { base_branch: BASE.into(), base_sha, branch: branch.into(), remote: "origin".into(), worktree: tree.to_string_lossy().into(), session_path: session.to_string_lossy().into(), remote_fingerprint: Some(crate::dingtalk::learning::hash(FETCH)), publish_project: None, publication_draft: None, mr: None };
    {
        let mut inner = f.core.lock();
        inner.inbox.iter_mut().find(|r| r.id == record.id).unwrap().dev_task = Some(task.clone());
        f.core.persist_inbox(&mut inner);
    }
    (record, task, ReservedSession(session))
}

/// Point the fixture's remote at a local path so "fetch the latest base" fails fast and
/// offline, letting preparation fall back to the local branch like an unplugged Mac would.
fn offline(f: &Fixture) -> String {
    let root = &f.project;
    let base = git_stdout(root, &["rev-parse", "HEAD~1"]).unwrap();
    git_checked(root, &["branch", "dev", &base]).unwrap();
    git_checked(root, &["remote", "set-url", "origin", f.dir.join("offline.git").to_str().unwrap()]).unwrap();
    base
}

#[test]
fn project_task_works_in_its_own_checkout_and_preserves_legacy_work() {
    let f = Fixture::new("devtask-offline");
    let (record, task, _file) = setup(&f);
    let storage = f.dir.join("worktrees");
    let root = &f.project;
    let base = git_stdout(root, &["rev-parse", "HEAD"]).unwrap();
    let main_refs = || git_stdout(root, &["for-each-ref", "--format=%(refname):%(objectname)", "refs/heads/main", "refs/remotes"]).unwrap();
    let trees_before = git_stdout(root, &["worktree", "list", "--porcelain"]).unwrap();
    let refs_before = main_refs();
    let prepared = f.core.prepare_project_session_in(&storage, &record.id, None, &[]).unwrap();
    let _file2 = ReservedSession(PathBuf::from(&prepared.session.session_path));
    let worktree = prepared.workspaces[0].worktree.as_ref().unwrap();
    let tree = Path::new(&worktree.cwd);
    assert_eq!(prepared.workspaces.iter().map(|w| w.root.as_str()).collect::<Vec<_>>(), [record.cwd.as_str()]);
    assert_eq!(Path::new(&prepared.session.cwd), tree);
    assert!(Path::new(&worktree.tree).starts_with(dunce::canonicalize(&storage).unwrap()));
    assert_eq!(worktree.branch, format!("orbit/{}", worktree.id));
    assert_eq!(worktree.base, base);
    assert_eq!(git_stdout(tree, &["branch", "--show-current"]).unwrap(), worktree.branch);
    let common = |dir: &Path| git_stdout(dir, &["rev-parse", "--path-format=absolute", "--git-common-dir"]).unwrap();
    assert_eq!(common(tree), common(root));
    assert_eq!(prepared.workspaces[0].base_branch, "main");
    assert_eq!(git_stdout(tree, &["show", "-s", "--format=%s", "HEAD"]).unwrap(), "on main");
    assert_eq!(main_refs(), refs_before, "the owner's branches and remote refs stay put");
    assert_eq!(git_stdout(root, &["worktree", "list", "--porcelain"]).unwrap().matches("worktree ").count(), trees_before.matches("worktree ").count() + 1);
    let notes = f.core.inbox()[0].notes.clone();
    assert!(notes.iter().any(|note| note.contains("基于 main")), "{notes:?}");
    fs::write(&prepared.session.session_path, "new Pi history").unwrap();
    // Reopening reuses the same checkout, branch and Pi history.
    let core = Core::new(f.dir.clone(), f.sink.clone());
    assert_eq!(core.prepare_project_session_in(&storage, &record.id, None, &[]).unwrap(), prepared);
    assert_eq!(fs::read_to_string(&prepared.session.session_path).unwrap(), "new Pi history");
    assert_eq!(fs::read_to_string(&task.session_path).unwrap(), "legacy Pi history");
    assert_eq!(core.inbox()[0].dev_task.as_ref(), Some(&task));
    assert_eq!(fs::read_to_string(f.project.join("app.txt")).unwrap(), "colleague's uncommitted change");
    // A different set of roots is a changed project, not a second checkout.
    let other = f.dir.join("other-root");
    fs::create_dir_all(&other).unwrap();
    assert!(core.prepare_project_session_in(&storage, &record.id, None, &[other.to_string_lossy().into_owned()]).unwrap_err().contains("项目目录已变更"));
    assert!(core.prepare_project_session_in(&storage, &record.id, None, &[f.dir.join("missing").to_string_lossy().into_owned()]).unwrap_err().contains("附加目录不存在"));
    // A removed checkout comes back from its retained branch.
    git_checked(root, &["worktree", "remove", "--force", &worktree.tree.to_string_lossy()]).unwrap();
    assert!(!Path::new(&worktree.tree).exists());
    core.prepare_project_session_in(&storage, &record.id, None, &[]).unwrap();
    assert_eq!(git_stdout(tree, &["branch", "--show-current"]).unwrap(), worktree.branch);
    core.update_record(&record.id, RecordPatch { status: Some(status::IGNORED.into()), ..Default::default() }).unwrap();
    assert_eq!(core.clear_inbox(false).unwrap(), 0);
    let mut config = core.config();
    config.profile = "test-corp:other-user".into();
    core.save_config(config.clone()).unwrap();
    assert!(core.visible_inbox().is_empty());
    assert!(core.prepare_project_session_in(&storage, &record.id, None, &[]).unwrap_err().contains("当前钉钉账号"));
    config.profile.clear();
    config.bindings[0].cwd = f.dir.to_string_lossy().into_owned();
    core.save_config(config).unwrap();
    assert!(core.prepare_project_session_in(&storage, &record.id, None, &[]).unwrap_err().contains("绑定已变更"));
}

#[test]
fn an_explicit_base_uses_the_named_branch_and_rejects_an_unverified_ref() {
    let f = Fixture::new("devtask-explicit-base");
    let (_legacy, _, _file) = setup(&f);
    let storage = f.dir.join("worktrees");
    let base = offline(&f);
    let mut input = incoming("explicit-base", "cidBound");
    input.text = format!("以 {BASE} 分支为基线增加测试");
    f.core.intake(input);
    let record = f.core.inbox().into_iter().find(|row| row.message_id == "explicit-base").unwrap();
    let prepare = |branch| f.core.prepare_project_session_with_base(&storage, &record.id, None, &[], Some(branch));
    assert!(prepare("qa").unwrap_err().contains("无法从本条需求核实"));
    assert!(!storage.exists());
    let prepared = prepare(BASE).unwrap();
    let _session = ReservedSession(PathBuf::from(&prepared.session.session_path));
    let workspace = &prepared.workspaces[0];
    assert_eq!(workspace.base_branch, BASE);
    assert_eq!(workspace.worktree.as_ref().unwrap().base, base);
    assert_eq!(git_stdout(&f.project, &["branch", "--show-current"]).as_deref(), Some("main"));
}

#[test]
fn a_quoted_follow_up_reuses_the_original_checkout_and_waits_for_its_turn() {
    let f = Fixture::new("development-continuation");
    let (original, _, _legacy_file) = setup(&f);
    let storage = f.dir.join("worktrees");
    offline(&f);
    let mut config = f.core.config();
    config.enabled = true;
    config.bindings[0].allow_auto_develop = Some(true);
    f.core.save_config(config).unwrap();
    let original = f.core.update_record(&original.id, RecordPatch { status: Some(status::RUNNING.into()), ..Default::default() }).unwrap();
    let mark_development = |row: &Record| {
        f.core.update_record(&row.id, RecordPatch { expected_draft_run: Some(row.draft_run.clone()), orbit_only: Some(true), ..Default::default() }).unwrap();
    };
    mark_development(&original);
    let task = f.core.prepare_project_session_in(&storage, &original.id, Some(&original.draft_run), &[]).unwrap();
    let _session = ReservedSession(PathBuf::from(&task.session.session_path));
    fs::write(Path::new(&task.session.cwd).join("app.txt"), "original task's edits").unwrap();
    let checkouts = git_stdout(&f.project, &["worktree", "list", "--porcelain"]).unwrap();
    let mut other_sender = incoming("other-sender", "cidBound");
    other_sender.sender_id = "other".into();
    other_sender.quoted_message_id = original.message_id.clone();
    let other = claim(&f.core, other_sender);
    let evidence = f.core.change_review(&other.id, &other.draft_run).unwrap();
    assert!(evidence.contains(&task.workspaces[0].worktree.as_ref().unwrap().branch));
    assert!(evidence.contains("app.txt") && evidence.contains("+original task's edits"));
    assert!(!evidence.contains("colleague's uncommitted change"));
    assert_eq!(git_stdout(&f.project, &["worktree", "list", "--porcelain"]).unwrap(), checkouts);
    assert!(matches!(f.core.link_continuation(&other.id, &other.draft_run, &original.id).unwrap(), task_route::TaskRoute::Review { .. }));
    let mut quote = incoming("add-ios-coverage", "cidBound");
    quote.quoted_message_id = original.message_id.clone();
    let follow_up = claim(&f.core, quote);
    assert_eq!(f.core.link_continuation(&follow_up.id, &follow_up.draft_run, &original.id).unwrap(),
        task_route::TaskRoute::Continue { task_id: original.id.clone() });
    mark_development(&follow_up);
    let resume = || f.core.prepare_project_session_in(&storage, &follow_up.id, Some(&follow_up.draft_run), &[]);
    assert!(resume().unwrap_err().contains("正在处理另一条"));
    f.core.finish_automatic_task(&original.id, &original.draft_run, &task.session.session_path, "已修复登录", 0.9, None, Vec::new()).unwrap();
    assert_eq!(resume().unwrap(), task);
    assert_eq!(f.core.prepare_project_session_in(&storage, &follow_up.id, None, &[]).unwrap(), task);
    assert_eq!(fs::read_to_string(Path::new(&task.session.cwd).join("app.txt")).unwrap(), "original task's edits");
    assert_eq!(git_stdout(&f.project, &["worktree", "list", "--porcelain"]).unwrap(), checkouts);
    assert!(resume().unwrap_err().contains("已经开始准备"));
    let mut progress = incoming("check-progress", "cidBound");
    progress.quoted_message_id = original.message_id;
    let progress = claim(&f.core, progress);
    let work = f.core.work_ledger(&progress);
    assert_eq!(work.len(), 1);
    assert_eq!(work[0].id, follow_up.id);
    assert!(work[0].quoted);
    assert_eq!(work[0].state, "开发中");
}

#[test]
fn every_git_root_of_a_multi_root_project_gets_its_own_checkout_from_its_configured_branch() {
    let f = Fixture::new("devtask-multi-root");
    let (record, _task, _file) = setup(&f);
    let storage = f.dir.join("worktrees");
    offline(&f);
    let extra = f.dir.join("runtime");
    fs::create_dir_all(&extra).unwrap();
    git_checked(&extra, &["init", "-q", "-b", "main"]).unwrap();
    git_checked(&extra, &["config", "user.name", "Orbit test"]).unwrap();
    git_checked(&extra, &["config", "user.email", "orbit@example.invalid"]).unwrap();
    fs::write(extra.join("lib.txt"), "v1").unwrap();
    git_checked(&extra, &["add", "."]).unwrap();
    git_checked(&extra, &["commit", "-qm", "one"]).unwrap();
    git_checked(&extra, &["branch", "release/1"]).unwrap();
    fs::write(extra.join("lib.txt"), "v2").unwrap();
    git_checked(&extra, &["commit", "-aqm", "two"]).unwrap();
    let docs = f.dir.join("docs");
    fs::create_dir_all(&docs).unwrap();
    let mut config = f.core.config();
    let main_root = f.project.to_string_lossy().into_owned();
    let extra_root = extra.to_string_lossy().into_owned();
    config.bindings[0].base_branches = Some([
        (main_root.clone(), "dev".to_owned()),
        (extra_root.clone(), "release/1".to_owned()),
        ("/not/a/root".to_owned(), "bad..name".to_owned()),
    ].into_iter().collect());
    assert!(f.core.save_config(config).unwrap_err().contains("基线分支名无效"));
    let mut config = f.core.config();
    config.bindings[0].base_branches = Some([(main_root.clone(), "dev".to_owned()), (extra_root.clone(), " release/1 ".to_owned())].into_iter().collect());
    let saved = f.core.save_config(config).unwrap();
    assert_eq!(saved.bindings[0].base_branch_for(&extra_root), Some("release/1"));
    assert_eq!(saved.bindings[0].base_branch_for(&main_root), Some("dev"));
    assert_eq!(saved.bindings[0].base_branch_for("/elsewhere"), None);
    f.core.intake(incoming("second", "cidBound"));
    let second = f.core.inbox().into_iter().find(|r| r.id != record.id).unwrap();
    let _file3 = ReservedSession(PathBuf::from(&f.dir.join("unused")));
    // The bound directory is always first even when the caller repeats it among the extra roots.
    let first = f.core.prepare_project_session_in(&storage, &record.id, None, &[extra_root.clone(), main_root.clone(), String::new()]).unwrap();
    let _keep = ReservedSession(PathBuf::from(&first.session.session_path));
    let second_task = f.core.prepare_project_session_in(&storage, &second.id, None, &[docs.to_string_lossy().into_owned(), extra_root.clone()]).unwrap();
    let _keep2 = ReservedSession(PathBuf::from(&second_task.session.session_path));
    assert_eq!(first.workspaces.iter().map(|w| w.root.as_str()).collect::<Vec<_>>(), [main_root.as_str(), extra_root.as_str()]);
    assert_eq!(second_task.workspaces.iter().map(|w| w.root.clone()).collect::<Vec<_>>(), [main_root.clone(), docs.to_string_lossy().into_owned(), extra_root.clone()]);
    let (main, runtime) = (first.workspaces[0].worktree.as_ref().unwrap(), first.workspaces[1].worktree.as_ref().unwrap());
    let other_main = second_task.workspaces[0].worktree.as_ref().unwrap();
    let other_runtime = second_task.workspaces[2].worktree.as_ref().unwrap();
    assert!(Path::new(&first.session.cwd).starts_with(Path::new(&main.tree)));
    assert_eq!(Path::new(&first.session.cwd), Path::new(&main.cwd));
    assert_ne!((main.branch.as_str(), &main.tree), (other_main.branch.as_str(), &other_main.tree));
    assert_ne!((runtime.branch.as_str(), &runtime.tree), (other_runtime.branch.as_str(), &other_runtime.tree));
    assert_eq!(runtime.base, git_stdout(&extra, &["rev-parse", "release/1^{commit}"]).unwrap());
    assert_eq!((first.workspaces[0].base_branch.as_str(), first.workspaces[1].base_branch.as_str()), ("dev", "release/1"));
    assert!(second_task.workspaces[1].base_branch.is_empty());
    assert_eq!(git_stdout(Path::new(&runtime.cwd), &["branch", "--show-current"]).unwrap(), runtime.branch);
    assert_eq!(git_stdout(Path::new(&runtime.cwd), &["show", "-s", "--format=%s", "HEAD"]).unwrap(), "one");
    assert_eq!(fs::read_to_string(Path::new(&runtime.cwd).join("lib.txt")).unwrap(), "v1");
    assert_eq!(fs::read_to_string(extra.join("lib.txt")).unwrap(), "v2");
    assert!(second_task.workspaces[1].worktree.is_none(), "a directory outside Git is used as-is");
    assert_eq!(Path::new(&second_task.workspaces[1].root), docs);
    let notes = f.core.inbox().into_iter().find(|r| r.id == second.id).unwrap().notes;
    assert!(notes.iter().any(|note| note.contains("不是 Git 仓库")), "{notes:?}");
    // Two tasks on the same project write to different trees of the same repository.
    fs::write(Path::new(&main.cwd).join("app.txt"), "first task").unwrap();
    assert_eq!(fs::read_to_string(Path::new(&other_main.cwd).join("app.txt")).unwrap(), "baseline");
    assert_eq!(fs::read_to_string(f.project.join("app.txt")).unwrap(), "colleague's uncommitted change");
    assert_eq!(git_checked(&f.project, &["show", "-s", "--format=%s", &main.branch]).unwrap(), ());
    assert_eq!(f.core.inbox().into_iter().find(|r| r.id == record.id).unwrap().task_workspaces, Some(first.workspaces.clone()));
}

#[test]
fn non_git_project_accepts_only_its_agent_result_and_retains_its_confidence() {
    let f = Fixture::new("project-agent-result");
    let storage = f.dir.join("worktrees");
    f.core.save_config(f.config()).unwrap();
    f.core.intake(incoming("blue-panel", "cidBound"));
    let id = f.core.inbox()[0].id.clone();
    let claimed = f.core.update_record(&id, RecordPatch { status: Some(status::RUNNING.into()), ..Default::default() }).unwrap();
    let run = &claimed.draft_run;
    f.core.update_record(&id, RecordPatch { expected_draft_run: Some(run.clone()), orbit_only: Some(true), ..Default::default() }).unwrap();
    assert!(f.core.prepare_project_session_in(&storage, &id, Some("obsolete"), &[]).is_err());
    assert!(f.core.prepare_project_session_in(&storage, &id, Some(run), &[]).unwrap_err().contains("手动开始开发"));
    assert!(f.core.inbox()[0].task_session.is_none());
    assert!(!storage.exists(), "nothing is allocated before the group allows automatic development");
    let mut config = f.core.config();
    config.bindings[0].allow_auto_develop = Some(true);
    f.core.save_config(config).unwrap();
    let task = f.core.prepare_project_session_in(&storage, &id, Some(run), &[]).unwrap();
    let _session = ReservedSession(PathBuf::from(&task.session.session_path));
    assert_eq!(Path::new(&task.session.cwd), f.project);
    assert_eq!(task.workspaces, [TaskWorkspace { root: f.project.to_string_lossy().into_owned(), base_branch: String::new(), target_branch: None, worktree: None, reference_only: false }]);
    assert!(f.core.inbox()[0].notes.iter().any(|note| note.contains("不是 Git 仓库")));
    assert!(f.core.inbox()[0].dev_task.is_none());
    assert!(!storage.exists());
    assert!(!f.project.join(".git").exists());
    assert!(f.core.send(&id, "需要处理", false).is_err());
    let reply = "插件卡片已使用主题色，组件测试通过。";
    let finish = |file: &str, confidence| f.core.finish_automatic_task(&id, run, file, reply, confidence, Some("组件测试"), Vec::new());
    assert!(finish("wrong-session", 1.0).is_err());
    assert!(finish(&task.session.session_path, f64::NAN).is_err());
    let ready = finish(&task.session.session_path, 0.64).unwrap();
    assert_eq!((ready.draft.as_str(), ready.confidence), (reply, Some(0.64)));
    assert_eq!(ready.status, status::DRAFTED);
    assert!(!ready.orbit_only);
    assert!(f.core.send(&id, reply, true).is_err());
    assert!(!f.calls().contains("chat +messages-"));
    assert!(finish(&task.session.session_path, 1.0).is_err());
}

#[test]
fn auto_development_migrates_existing_groups_and_preserves_new_choices_across_restarts() {
    let f = Fixture::new("auto-develop-config");
    let mut legacy = serde_json::to_value(Config { enabled: false, ..f.config() }).unwrap();
    legacy["bindings"][0]["id"] = json!("existing");
    legacy["bindings"][0].as_object_mut().unwrap().remove("allowAutoDevelop");
    write_json(&f.dir.join("dingtalk.json"), &legacy).unwrap();
    let core = Core::new(f.dir.clone(), f.sink.clone());
    let mut config = core.config();
    assert_eq!(config.bindings[0].allow_auto_develop, Some(true));
    config.bindings[0].allow_auto_develop = Some(false);
    config.bindings.push(model::Binding {
        conversation_id: "another-group".into(), cwd: f.project.to_string_lossy().into_owned(), ..Default::default()
    });
    let mut saved = core.save_config(config).unwrap();
    assert_eq!(saved.bindings[1].allow_auto_develop, Some(false));
    // A client which doesn't know the setting can still edit the reply mode.
    saved.bindings[0].allow_auto_develop = None;
    saved.bindings[0].mode = model::MODE_DRAFT.into();
    core.save_config(saved).unwrap();
    let reloaded = Core::new(f.dir.clone(), f.sink.clone()).config();
    assert_eq!(reloaded.bindings[0].allow_auto_develop, Some(false));
    assert_eq!(reloaded.bindings[0].mode, model::MODE_DRAFT);
}

// Serve a GitLab project locally. The first POST takes effect but its response
// is lost. A second Orbit process must obtain the same MR through the GET.
fn mock_gitlab(task: &Task, lose_create_receipt: bool) -> (GitlabConfig, thread::JoinHandle<Vec<String>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let host = format!("http://{}", listener.local_addr().unwrap());
    let project = format!("{host}/team/chat");
    let config = serde_json::from_value(json!({"url": host, "token": "fixture-token"})).unwrap();
    let branch = task.branch.clone();
    let worker = thread::spawn(move || {
        let mut seen = Vec::new();
        let mut created = false;
        loop {
            // Git and the simulated restart run between HTTP requests.
            let deadline = Instant::now() + Duration::from_secs(30);
            let mut socket = loop {
                match listener.accept() {
                    Ok((socket, _)) => break socket,
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock && Instant::now() < deadline => {
                        thread::sleep(Duration::from_millis(3));
                    }
                    Err(error) => panic!("expected a request to the GitLab fixture: {error}"),
                }
            };
            socket.set_nonblocking(false).unwrap();
            socket.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
            let mut reader = BufReader::new(&socket);
            let mut request = String::new();
            reader.read_line(&mut request).unwrap();
            let mut length = 0;
            loop {
                let mut header = String::new();
                if reader.read_line(&mut header).unwrap() == 0 || header == "\r\n" {
                    break;
                }
                if let Some(n) = header.to_ascii_lowercase().strip_prefix("content-length:") {
                    length = n.trim().parse().unwrap();
                }
            }
            let mut body = vec![0; length];
            reader.read_exact(&mut body).unwrap();
            seen.push(format!("{} {}", request.trim(), String::from_utf8(body).unwrap()));
            let listed = request.starts_with("GET /api/v4/projects/31/merge_requests?");
            let mr = json!({"iid":17, "draft":true, "source_project_id":31, "target_project_id":31, "source_branch":branch,
                "target_branch":BASE, "web_url":format!("{project}/-/merge_requests/17")});
            let response = if listed && created {
                json!([mr])
            } else if listed {
                json!([])
            } else if request.starts_with("GET /api/v4/projects/team%2Fchat ") {
                json!({"id": 31, "web_url": project, "path_with_namespace": "team/chat", "ssh_url_to_repo": FETCH})
            } else if request.starts_with("GET /api/v4/projects/31/repository/branches/release%2Fqa ") {
                json!({"name": BASE})
            } else if request.starts_with("POST /api/v4/projects/31/merge_requests ") {
                assert!(!created, "POST repeated after a lost receipt");
                created = true;
                if lose_create_receipt { continue; }
                mr
            } else {
                panic!("unexpected request: {request}")
            };
            let body = response.to_string();
            write!(socket, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len())
                .unwrap();
            if created && (listed || !lose_create_receipt) {
                break;
            }
        }
        seen
    });
    (config, worker)
}

#[test]
fn mr_follow_up_reuses_the_original_task_and_sends_only_one_update() {
    use crate::gitlab::task_mr::MergeRequest;
    use std::sync::atomic::AtomicBool;

    let f = Fixture::new("mr-follow");
    let (record, task, _file) = setup(&f);
    let mut settings = f.core.config();
    settings.enabled = true;
    f.core.save_config(settings).unwrap();
    let server = TcpListener::bind("127.0.0.1:0").unwrap();
    server.set_nonblocking(true).unwrap();
    let host = format!("http://{}", server.local_addr().unwrap());
    let url = format!("{host}/team/chat/-/merge_requests/17");
    let config: GitlabConfig = serde_json::from_value(json!({"url":host,"token":"fixture-token"})).unwrap();
    {
        let mut inner = f.core.lock();
        let row = inner.inbox.iter_mut().find(|row| row.id == record.id).unwrap();
        row.status = status::SENT.into();
        row.dev_task.as_mut().unwrap().mr = Some(MergeRequest { repo: "team/chat".into(), number: 17, url: url.clone() });
    }
    let changed = Arc::new(AtomicBool::new(false));
    let checked = changed.clone();
    let branch = task.branch.clone();
    let worker = thread::spawn(move || {
        // 整套 9 个请求共用的上限；跟其它几百个测试并行时 `follow_merge_requests`
        // 两次请求之间可能超过十几秒，上限只影响真丢请求时的失败耗时。
        let deadline = Instant::now() + Duration::from_secs(60);
        for _ in 0..9 {
            let mut socket = loop {
                match server.accept() {
                    Ok((socket, _)) => break socket,
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock && Instant::now() < deadline => thread::sleep(Duration::from_millis(5)),
                    Err(error) => panic!("missing GitLab request: {error}"),
                }
            };
            socket.set_nonblocking(false).unwrap();
            socket.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
            let mut reader = BufReader::new(&socket);
            let mut request = String::new();
            reader.read_line(&mut request).unwrap();
            loop {
                let mut header = String::new();
                if reader.read_line(&mut header).unwrap() == 0 || header == "\r\n" { break; }
            }
            let head = "0123456789012345678901234567890123456789";
            let body = if request.starts_with("GET /api/v4/projects/team%2Fchat ") {
                json!({"id":31,"path_with_namespace":"team/chat","web_url":format!("{host}/team/chat"),"ssh_url_to_repo":FETCH})
            } else if request.starts_with("GET /api/v4/projects/31/merge_requests/17 ") {
                json!({"iid":17,"state":"opened","source_project_id":31,"target_project_id":31,"source_branch":branch,
                    "target_branch":BASE,"web_url":url,"sha":head,"head_pipeline":{"sha":head,"id":4,
                    "status":if checked.load(Ordering::SeqCst) { "failed" } else { "running" }}})
            } else if request.starts_with("GET /api/v4/projects/31/merge_requests/17/notes?") {
                if checked.load(Ordering::SeqCst) {
                    json!([{ "id":7,"system":false,"updated_at":"2026-01-01","body":"请检查回归测试" },
                           { "id":8,"system":false,"internal":true,"body":"keep this internal" }])
                } else {
                    json!([])
                }
            } else {
                panic!("unexpected request {request}");
            }.to_string();
            write!(socket, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
        }
    });
    let mut cursor = None;
    f.core.follow_merge_requests(&config, &mut cursor, |_, _, _, _| panic!("baseline must not run Pi"));
    assert_eq!(f.core.inbox().len(), 1);
    changed.store(true, Ordering::SeqCst);
    f.core.follow_merge_requests(&config, &mut cursor, |cwd, session, _, evidence| {
        assert_eq!(cwd, task.worktree);
        assert_eq!(session, Path::new(&task.session_path));
        assert!(evidence.contains("请检查回归测试"));
        assert!(!evidence.contains("keep this internal"));
        Ok("确认回归测试失败原因".into())
    });
    let reloaded = Core::new(f.dir.clone(), f.sink.clone());
    reloaded.follow_merge_requests(&config, &mut cursor, |_, _, _, _| panic!("unchanged MR must not run Pi"));
    worker.join().unwrap();
    let inbox = reloaded.inbox();
    let original = inbox.iter().find(|row| row.id == record.id).unwrap();
    let delivery = inbox.iter().find(|row| row.id != record.id).unwrap();
    assert!(original.mr_follow_up.as_ref().unwrap().summary.contains("确认回归测试失败原因"));
    assert_eq!(delivery.status, status::SENT);
    assert!(delivery.reply.contains("CI failed"));
    assert!(!delivery.reply.contains("请检查回归测试"));
}

#[test]
fn mr_follow_up_deduplicates_origin_and_continuation_records_sharing_the_same_mr() {
    use crate::gitlab::task_mr::MergeRequest;
    use std::sync::atomic::AtomicBool;
    let f = Fixture::new("mr-follow-up-dedup");
    let (record, task, _file) = setup(&f);
    let mut cfg = f.core.config();
    cfg.enabled = true;
    cfg.mode = MODE_AUTO.into();
    f.core.save_config(cfg).unwrap();
    let server = TcpListener::bind("127.0.0.1:0").unwrap();
    server.set_nonblocking(true).unwrap();
    let host = format!("http://{}", server.local_addr().unwrap());
    let url = format!("{host}/team/chat/-/merge_requests/17");
    let config: GitlabConfig = serde_json::from_value(json!({"url":host,"token":"fixture-token"})).unwrap();

    // 1. Original task + a continuation record (`task_origin_id`) + an independent duplicate record
    //    all pointing to the exact same MR !17 in the same group.
    let mut cont_in = incoming("cont-17", "cidBound");
    cont_in.text = "顺便自己做一遍 code review".into();
    let cont = claim(&f.core, cont_in);
    let mut extra_in = incoming("extra-17", "cidBound");
    extra_in.text = "另一个指向同一 MR 的记录".into();
    let extra = claim(&f.core, extra_in);
    {
        let mut inner = f.core.lock();
        let mr = MergeRequest { repo: "team/chat".into(), number: 17, url: url.clone() };
        for id in [&record.id, &cont.id, &extra.id] {
            let row = inner.inbox.iter_mut().find(|row| row.id == *id).unwrap();
            row.status = status::SENT.into();
            row.orbit_only = false;
            row.draft_run.clear();
            row.reply = format!("已提交 {url}");
            let mut dev = task.clone();
            dev.mr = Some(mr.clone());
            row.dev_task = Some(dev);
        }
        let cont_row = inner.inbox.iter_mut().find(|row| row.id == cont.id).unwrap();
        cont_row.task_origin_id = record.id.clone();
        f.core.persist_inbox(&mut inner);
    }

    let merged = Arc::new(AtomicBool::new(false));
    let merged_flag = merged.clone();
    let branch = task.branch.clone();
    // 2 baseline polls (record + extra; cont is shadowed by origin!) + 2 post-merge polls = 4 * 3 = 12 HTTP requests.
    let worker = thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(60);
        for _ in 0..12 {
            let mut socket = loop {
                match server.accept() {
                    Ok((socket, _)) => break socket,
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock && Instant::now() < deadline => thread::sleep(Duration::from_millis(5)),
                    Err(error) => panic!("missing GitLab request: {error}"),
                }
            };
            socket.set_nonblocking(false).unwrap();
            socket.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
            let mut reader = BufReader::new(&socket);
            let mut request = String::new();
            reader.read_line(&mut request).unwrap();
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if line.trim().is_empty() { break; }
            }
            let head = "0123456789012345678901234567890123456789";
            let state = if merged_flag.load(Ordering::SeqCst) { "merged" } else { "opened" };
            let body = if request.starts_with("GET /api/v4/projects/team%2Fchat ") {
                json!({"id":31,"path_with_namespace":"team/chat","web_url":format!("{host}/team/chat"),"ssh_url_to_repo":FETCH})
            } else if request.starts_with("GET /api/v4/projects/31/merge_requests/17 ") {
                json!({"iid":17,"state":state,"source_project_id":31,"target_project_id":31,"source_branch":branch,
                    "target_branch":BASE,"web_url":url,"sha":head,"head_pipeline":{"sha":head,"id":9,"status":"success"}})
            } else if request.starts_with("GET /api/v4/projects/31/merge_requests/17/notes?") {
                json!([])
            } else {
                panic!("unexpected request {request}");
            }.to_string();
            write!(socket, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
        }
    });

    let mut cursor = None;
    let reviews = Arc::new(AtomicUsize::new(0));
    let review_count = reviews.clone();
    // Tick 1 & 2: baseline for original and extra (cont is skipped because shadowed by origin!).
    f.core.follow_merge_requests(&config, &mut cursor, |_, _, _, _| panic!("baseline must not run Pi"));
    f.core.follow_merge_requests(&config, &mut cursor, |_, _, _, _| panic!("baseline must not run Pi"));

    // Now MR transitions to merged!
    merged.store(true, Ordering::SeqCst);
    // Tick 3: original detects merged -> runs Pi review ONCE, updates original + cont, sends ONE DingTalk notification!
    f.core.follow_merge_requests(&config, &mut cursor, |_, _, _, _| {
        review_count.fetch_add(1, Ordering::SeqCst);
        Ok("MR 已合入。".into())
    });
    // Tick 4: extra polls the same MR !17 -> sees same (conversation_id, mr_url, fingerprint) already notified ->
    // MUST NOT call Pi review again and MUST NOT send a second DingTalk notification!
    f.core.follow_merge_requests(&config, &mut cursor, |_, _, _, _| {
        panic!("duplicate MR notification must not trigger a second Pi review")
    });
    worker.join().unwrap();

    assert_eq!(reviews.load(Ordering::SeqCst), 1);
    let inbox = f.core.inbox();
    let notifications: Vec<_> = inbox.iter().filter(|r| r.text == "GitLab MR !17 有更新").collect();
    assert_eq!(notifications.len(), 1, "same MR update must only send once across origin, continuation, and sibling records");
    assert_eq!(notifications[0].status, status::SENT);
    // Both origin and continuation got synced with the merged follow-up state.
    let origin_after = inbox.iter().find(|r| r.id == record.id).unwrap();
    let cont_after = inbox.iter().find(|r| r.id == cont.id).unwrap();
    let extra_after = inbox.iter().find(|r| r.id == extra.id).unwrap();
    assert_eq!(origin_after.mr_follow_up.as_ref().unwrap().state, "merged");
    assert_eq!(cont_after.mr_follow_up.as_ref().unwrap().state, "merged");
    assert_eq!(extra_after.mr_follow_up.as_ref().unwrap().state, "merged");
}

#[test]
fn gitlab_accepts_the_draft_and_returns_its_project_iid() {
    use crate::gitlab::task_mr::Repository;
    let f = Fixture::new("devtask-receipt");
    let (_record, task, _file) = setup(&f);
    let (config, server) = mock_gitlab(&task, false);
    let repo = Repository::for_checkout(&config, task.worktree.as_str()).unwrap();
    assert!(repo.url.ends_with("/team/chat"));
    let receipt = repo.create(&config, &task.branch, BASE, "QA fix", "", &task.base_sha).unwrap();
    assert_eq!((receipt.repo.as_str(), receipt.number), ("team/chat", 17));
    assert!(receipt.url.ends_with("/team/chat/-/merge_requests/17"));
    assert_eq!(server.join().unwrap().len(), 2);
}

#[test]
fn real_push_and_lost_gitlab_response_recover_one_draft_mr_after_restart() {
    let f = Fixture::new("devtask-publish");
    let (record, task, _file) = setup(&f);
    let tree = Path::new(&task.worktree);
    let bare = f.dir.join("review.git");
    git_checked(&f.dir, &["init", "--bare", bare.to_str().unwrap()]).unwrap();
    let ssh = f.dir.join("test-ssh");
    fs::write(&ssh, "#!/bin/sh\nexec git receive-pack \"$(dirname \"$0\")/review.git\"\n").unwrap();
    fs::set_permissions(&ssh, fs::Permissions::from_mode(0o755)).unwrap();
    git_checked(tree, &["config", "core.sshCommand", &format!("'{}'", ssh.display())]).unwrap();
    git_checked(tree, &["config", "ssh.variant", "ssh"]).unwrap();
    fs::write(tree.join("app.txt"), "verified fix").unwrap();
    git_checked(tree, &["commit", "-am", "fix"]).unwrap();
    fs::write(tree.join("scratch.txt"), "uncommitted scratch").unwrap();
    let sha = task.publish_head(&record.cwd).unwrap();
    git_checked(tree, &["switch", "--detach"]).unwrap();
    assert!(task.publish_head(&record.cwd).is_err());
    git_checked(tree, &["switch", &task.branch]).unwrap();
    let (config, server) = mock_gitlab(&task, true);
    let title = "Repair spinner";
    let notes = "Plugin build 147, spinner regression passed";
    let publish = |core: &Core| core.publish_task(&record.id, title, notes, || Ok(config.clone()));
    git_checked(tree, &["remote", "set-url", "--push", "origin", "ssh://git@127.0.0.1:9999/team/chat.git"]).unwrap();
    assert!(publish(&f.core).unwrap_err().contains("同一个 GitLab 项目"));
    git_checked(tree, &["remote", "set-url", "--push", "origin", FETCH]).unwrap();
    assert!(publish(&f.core).is_err(), "no receipt for the first POST");
    assert_eq!(
        git_stdout(&bare, &["rev-parse", &format!("refs/heads/{}", task.branch)]).as_deref(),
        Some(sha.as_str())
    );
    assert!(git_stdout(&bare, &["ls-tree", "--name-only", &sha, "scratch.txt"]).is_none());
    let core = Core::new(f.dir.clone(), f.sink.clone());
    let pending = core.inbox()[0].dev_task.clone().unwrap().publication_draft.unwrap();
    assert_eq!(pending.title, title);
    assert_eq!(pending.description, notes);
    let recovered = publish(&core).unwrap();
    assert_eq!(recovered.mr.as_ref().unwrap().number, 17);
    let requests = server.join().unwrap();
    let creates: Vec<_> = requests.iter().filter(|r| r.starts_with("POST ")).collect();
    assert_eq!(creates.len(), 1);
    let form = creates[0].split_once("HTTP/1.1 ").unwrap().1;
    let fields: HashMap<String, String> =
        tauri::Url::parse(&format!("http://localhost/?{form}")).unwrap().query_pairs().into_owned().collect();
    assert_eq!(fields["title"], "Draft: Repair spinner");
    assert_eq!(fields["source_branch"], task.branch);
    assert_eq!(fields["target_branch"], BASE);
    assert!(fields["description"].contains(&task.base_sha));
    assert!(!fields["description"].contains(&record.text));
    assert!(fields["description"].starts_with(notes));
    assert_eq!(publish(&core).unwrap(), recovered, "saved receipt needs no HTTP");
    assert_eq!(fs::read_to_string(f.project.join("app.txt")).unwrap(), "colleague's uncommitted change");
}

#[test]
fn multi_task_dispatch_creates_parallel_and_stacked_children_and_rolls_up_progress() {
    let f = Fixture::new("multi-dispatch");
    let mut config = f.config();
    config.bindings[0].allow_auto_develop = Some(true);
    f.core.save_config(config).unwrap();
    f.core.intake(incoming("multi-req", "cidBound"));
    let parent = f.core.inbox()[0].clone();
    let claimed = f.core.update_record(&parent.id, RecordPatch { status: Some(status::RUNNING.into()), ..Default::default() }).unwrap();
    // `dispatch_multi_tasks` claims the parent with its draft run, which only
    // holds for a task that has been taken into Orbit (`orbit_only`).
    f.core.update_record(&parent.id, RecordPatch { expected_draft_run: Some(claimed.draft_run.clone()), orbit_only: Some(true), ..Default::default() }).unwrap();

    let children = f.core.dispatch_multi_tasks(
        &parent.id,
        &claimed.draft_run,
        vec![
            tasks::SubTaskSpec {
                title: "修复登录接口".into(),
                prompt: "修复 token 过期判断".into(),
                source_branch: None,
                target_branch: Some("dev".into()),
                roots: vec![],
                depends_on: None,
            },
            tasks::SubTaskSpec {
                title: "前端错误提示".into(),
                prompt: "基于登录接口修复更新文案".into(),
                source_branch: None,
                target_branch: Some("dev".into()),
                roots: vec![],
                depends_on: Some(0),
            },
        ],
        "收到，已拆分为 2 个子任务。",
        0.9,
    ).unwrap();
    assert_eq!(children.len(), 2);
    assert_eq!(children[0].parent_id, parent.id);
    assert_eq!(children[1].depends_on_id, children[0].id);

    // Stacked child 1 must NOT be claimed before upstream child 0 finishes.
    let first_claim = f.core.claim_frontend(&[], &[]).unwrap().expect("child 0 claimed");
    assert_eq!(first_claim.id, children[0].id);
    assert!(f.core.claim_frontend(&[], &[]).unwrap().is_none(), "dependent child waits for upstream");

    // Finish child 0 -> child 1 becomes claimable and parent notes record progress rollup.
    f.core.update_record(&first_claim.id, RecordPatch { expected_draft_run: Some(first_claim.draft_run.clone()), orbit_only: Some(true), ..Default::default() }).unwrap();
    let storage = f.dir.join("worktrees");
    let prepared = f.core.prepare_project_session_in(&storage, &first_claim.id, Some(&first_claim.draft_run), &[]).unwrap();
    let _session = ReservedSession(PathBuf::from(&prepared.session.session_path));
    f.core.finish_automatic_task(
        &first_claim.id,
        &first_claim.draft_run,
        &prepared.session.session_path,
        "登录接口已修完并通过单测。",
        0.9,
        Some("单测通过"),
        vec![],
    ).unwrap();

    let second_claim = f.core.claim_frontend(&[], &[]).unwrap().expect("dependent child unblocked");
    assert_eq!(second_claim.id, children[1].id);
    let updated_parent = f.core.inbox().into_iter().find(|r| r.id == parent.id).unwrap();
    assert_eq!(updated_parent.sub_task_ids.len(), 2);
    assert!(updated_parent.notes.iter().any(|n| n.contains("子任务进展")));
}

#[test]
fn colloquial_release_alias_resolves_against_real_repo_branches_and_relabel_syncs_compliant_branch() {
    let f = Fixture::new("branching-2");
    let storage = f.dir.join("worktrees");
    git_checked(&f.project, &["init", "-b", "dev"]).unwrap();
    git_checked(&f.project, &["config", "user.name", "Orbit"]).unwrap();
    git_checked(&f.project, &["config", "user.email", "orbit@example.com"]).unwrap();
    fs::write(f.project.join("app.txt"), "v1").unwrap();
    git_checked(&f.project, &["add", "."]).unwrap();
    git_checked(&f.project, &["commit", "-m", "init"]).unwrap();
    git_checked(&f.project, &["branch", "release/4.35"]).unwrap();

    let repo_branches = vec!["dev".to_string(), "release/4.35".to_string()];
    let mut rec = Record::default();
    rec.text = "按 4.35 那个分支修一下".into();
    assert!(tasks::is_requested_base_with_context(&rec, "release/4.35", &[], &repo_branches));
    rec.text = "以 release/qa 分支为基线".into();
    assert!(!tasks::is_requested_base_with_context(&rec, "qa", &[], &repo_branches));

    let mut config = f.config();
    config.bindings[0].allow_auto_develop = Some(true);
    f.core.save_config(config).unwrap();
    f.core.intake(incoming("relabel-req", "cidBound"));
    let row = f.core.inbox()[0].clone();
    let claimed = f.core.update_record(&row.id, RecordPatch { status: Some(status::RUNNING.into()), ..Default::default() }).unwrap();
    // 开发会话只能开在被 Orbit 接手（`orbit_only`）的任务上。
    f.core.update_record(&row.id, RecordPatch { expected_draft_run: Some(claimed.draft_run.clone()), orbit_only: Some(true), ..Default::default() }).unwrap();
    let prepared = f.core.prepare_project_session_in(&storage, &row.id, Some(&claimed.draft_run), &[]).unwrap();
    let _session = ReservedSession(PathBuf::from(&prepared.session.session_path));

    // Reject protected branch rename, accept compliant team branch rename.
    let root = f.project.to_string_lossy().into_owned();
    assert!(f.core.relabel_task_branch(&row.id, Some(&claimed.draft_run), &root, "dev").is_err());
    let updated = f.core.relabel_task_branch(&row.id, Some(&claimed.draft_run), &root, "fix/login-timeout").unwrap();
    assert_eq!(updated[0].worktree.as_ref().unwrap().branch, "fix/login-timeout");
    let latest = f.core.inbox().into_iter().find(|r| r.id == row.id).unwrap();
    assert_eq!(latest.task_branch, "fix/login-timeout");
}

#[test]
fn trusted_owner_fact_accepts_base_branch_without_release_cue_and_conflict_emits_branch_prompt() {
    let f = Fixture::new("base-branch-architectural-flow");
    let storage = f.dir.join("worktrees");
    git_checked(&f.project, &["init", "-b", "main"]).unwrap();
    git_checked(&f.project, &["config", "user.name", "Orbit"]).unwrap();
    git_checked(&f.project, &["config", "user.email", "orbit@example.com"]).unwrap();
    fs::write(f.project.join("app.txt"), "main").unwrap();
    git_checked(&f.project, &["add", "."]).unwrap();
    git_checked(&f.project, &["commit", "-m", "main"]).unwrap();
    git_checked(&f.project, &["branch", "dev"]).unwrap();
    git_checked(&f.project, &["branch", "release/qa"]).unwrap();

    let mut config = f.config();
    config.bindings[0].allow_auto_develop = Some(true);
    let saved = f.core.save_config(config).unwrap();
    let binding_id = saved.bindings[0].id.clone();

    // Owner records L2 fact: daily fixes go to `dev` (repo default is `main`).
    f.core.upsert_team_fact(
        &binding_id,
        facts::FactUpsert {
            category: facts::FactCategory::ReleaseBranch,
            key: "v1 线上主线".into(),
            value: "日常修复默认基于 origin/dev 切出并提向 dev".into(),
            branch: Some("dev".into()),
            project_wide: true,
            ttl_days: Some(0),
        },
        None,
    ).unwrap();

    // 1. Casual follow-up without any "发版" keyword MUST succeed cleanly on `dev` and preserve `task_brief`.
    let mut casual = incoming("casual-1", "cidBound");
    casual.text = "@俞波[图片]我说的这个".into();
    f.core.intake(casual);
    let rec = f.core.inbox().into_iter().find(|r| r.message_id == "casual-1").unwrap();
    let claimed = f.core.update_record(&rec.id, RecordPatch { status: Some(status::RUNNING.into()), ..Default::default() }).unwrap();
    let updated = f.core.update_record(&rec.id, RecordPatch {
        expected_draft_run: Some(claimed.draft_run.clone()),
        orbit_only: Some(true),
        requested_base_branch: Some("dev".into()),
        task_brief: Some("调整 MessageItem.vue 用户气泡与发送时间戳间距".into()),
        ..Default::default()
    }).unwrap();
    assert_eq!(updated.status, status::RUNNING);
    assert_eq!(updated.requested_base_branch.as_deref(), Some("dev"));
    assert_eq!(updated.task_brief, "调整 MessageItem.vue 用户气泡与发送时间戳间距");
    let prepared = f.core.prepare_project_session_inner(&storage, &rec.id, Some(&claimed.draft_run), &[], Some("dev"), false).unwrap();
    let _session = ReservedSession(PathBuf::from(&prepared.session.session_path));
    assert_eq!(prepared.workspaces[0].base_branch, "dev");

    // 2. Conflicting truncated branch ("release/qa" in text vs "qa" proposed) pauses into NEEDS_YOU with structured 1-click candidates.
    let mut conflict = incoming("conflict-1", "cidBound");
    conflict.text = "以 release/qa 分支为基线修复样式".into();
    f.core.intake(conflict);
    let rec2 = f.core.inbox().into_iter().find(|r| r.message_id == "conflict-1").unwrap();
    let claimed2 = f.core.update_record(&rec2.id, RecordPatch { status: Some(status::RUNNING.into()), ..Default::default() }).unwrap();
    let paused = f.core.update_record(&rec2.id, RecordPatch {
        expected_draft_run: Some(claimed2.draft_run.clone()),
        orbit_only: Some(true),
        requested_base_branch: Some("qa".into()),
        ..Default::default()
    }).unwrap();
    assert_eq!(paused.status, status::NEEDS_YOU);
    assert!(paused.error.contains("无法从本条需求核实"));
    let prompt = paused.base_branch_prompt.as_ref().expect("branch confirmation prompt");
    assert_eq!(prompt.requested, "qa");
    assert_eq!(prompt.default_branch.as_deref(), Some("dev"));
    assert!(prompt.candidates.contains(&"release/qa".to_string()));
    assert!(prompt.candidates.contains(&"dev".to_string()));

    // 3. Failed dispatch appears in `draft_context::work()` for subsequent messages, AND re-queueing captures `last_error`.
    let mut followup = incoming("followup-1", "cidBound");
    followup.text = "你一个单子也没开啊？".into();
    f.core.intake(followup);
    let rec3 = f.core.inbox().into_iter().find(|r| r.message_id == "followup-1").unwrap();
    let work_items = draft_context::work(&rec3, &f.core.inbox(), None);
    let failed_item = work_items.iter().find(|item| item.id == rec2.id).expect("failed dispatch visible in work ledger");
    assert_eq!(failed_item.state, "开单失败（未执行）");
    assert!(failed_item.reply.contains("未开单"));

    // Owner clicking confirmed branch opens the worktree directly and clears prompt + error.
    let manual = f.core.prepare_project_session_inner(&storage, &rec2.id, None, &[], Some("release/qa"), true).unwrap();
    let _session2 = ReservedSession(PathBuf::from(&manual.session.session_path));
    assert_eq!(manual.workspaces[0].base_branch, "release/qa");
    let after_manual = f.core.inbox().into_iter().find(|r| r.id == rec2.id).unwrap();
    assert!(after_manual.base_branch_prompt.is_none());
    assert!(after_manual.error.is_empty());

    // Re-queueing a failed record preserves `last_error` in draft recall so the long-lived session knows no task was opened.
    let mut retry_rec = incoming("retry-1", "cidBound");
    retry_rec.text = "再试一次".into();
    f.core.intake(retry_rec);
    let rec4 = f.core.inbox().into_iter().find(|r| r.message_id == "retry-1").unwrap();
    let c4 = f.core.update_record(&rec4.id, RecordPatch { status: Some(status::RUNNING.into()), ..Default::default() }).unwrap();
    f.core.update_record(&rec4.id, RecordPatch {
        expected_draft_run: Some(c4.draft_run),
        orbit_only: Some(true),
        status: Some(status::NEEDS_YOU.into()),
        error: Some("权限校验未通过".into()),
        ..Default::default()
    }).unwrap();
    f.core.update_record(&rec4.id, RecordPatch {
        status: Some(status::QUEUED.into()),
        error: Some(String::new()),
        ..Default::default()
    }).unwrap();
    let c4_retry = f.core.update_record(&rec4.id, RecordPatch { status: Some(status::RUNNING.into()), ..Default::default() }).unwrap();
    assert_eq!(c4_retry.last_error, "权限校验未通过");
    let recalled = f.core.recall_for_draft_with_roots(&rec4.id, &[]);
    assert_eq!(recalled.last_error, "权限校验未通过");
}

#[test]
fn multi_root_attached_worktrees_skip_ghost_sessions_support_lazy_roots_and_prune_when_untouched() {
    let f = Fixture::new("devtask-lazy-prune");
    let (record, _task, _file) = setup(&f);
    let storage = f.dir.join("worktrees");
    offline(&f);
    let extra = f.dir.join("uni-agent");
    fs::create_dir_all(&extra).unwrap();
    git_checked(&extra, &["init", "-q", "-b", "main"]).unwrap();
    git_checked(&extra, &["config", "user.name", "Orbit test"]).unwrap();
    git_checked(&extra, &["config", "user.email", "orbit@example.invalid"]).unwrap();
    fs::write(extra.join("lib.txt"), "v1").unwrap();
    git_checked(&extra, &["add", "."]).unwrap();
    git_checked(&extra, &["commit", "-qm", "init"]).unwrap();

    let mut config = f.core.config();
    config.enabled = true;
    config.bindings[0].allow_auto_develop = Some(true);
    f.core.save_config(config).unwrap();

    let main_root = f.project.to_string_lossy().into_owned();
    let extra_root = extra.to_string_lossy().into_owned();
    let extra_trees_before = git_stdout(&extra, &["worktree", "list", "--porcelain"]).unwrap();

    // 1. Lazy target_roots=["project"] only creates a worktree on the main repo; extra repo stays reference_only with zero worktrees.
    let main_name = f.project.file_name().unwrap().to_string_lossy().into_owned();
    f.core.update_record(&record.id, RecordPatch {
        target_roots: Some(vec![main_name]),
        ..Default::default()
    }).unwrap();
    let lazy = f.core.prepare_project_session_in(&storage, &record.id, None, &[extra_root.clone()]).unwrap();
    let _keep_lazy = ReservedSession(PathBuf::from(&lazy.session.session_path));
    assert_eq!(lazy.workspaces.len(), 2);
    assert!(lazy.workspaces[0].worktree.is_some());
    assert!(!lazy.workspaces[0].worktree.as_ref().unwrap().attached);
    assert!(lazy.workspaces[1].worktree.is_none());
    assert!(lazy.workspaces[1].reference_only);
    assert_eq!(lazy.workspaces[1].root, extra_root);
    assert_eq!(
        git_stdout(&extra, &["worktree", "list", "--porcelain"]).unwrap(),
        extra_trees_before,
        "reference_only extra repo must not create a worktree or branch",
    );

    // 2. Without target_roots, auxiliary extra worktree is marked attached (no ghost session file) and auto-pruned on finish if untouched.
    f.core.intake(incoming("all-roots-untouched", "cidBound"));
    let rec2 = f.core.inbox().into_iter().find(|r| r.message_id == "all-roots-untouched").unwrap();
    let claimed2 = f.core.update_record(&rec2.id, RecordPatch { status: Some(status::RUNNING.into()), ..Default::default() }).unwrap();
    f.core.update_record(&rec2.id, RecordPatch {
        expected_draft_run: Some(claimed2.draft_run.clone()),
        orbit_only: Some(true),
        ..Default::default()
    }).unwrap();
    let prepared2 = f.core.prepare_project_session_in(&storage, &rec2.id, Some(&claimed2.draft_run), &[extra_root.clone()]).unwrap();
    let _keep2 = ReservedSession(PathBuf::from(&prepared2.session.session_path));
    let extra_wt2 = prepared2.workspaces[1].worktree.as_ref().expect("extra worktree created");
    assert!(extra_wt2.attached, "auxiliary worktree must be marked attached");
    assert!(extra_wt2.session_path.as_os_str().is_empty(), "auxiliary worktree must not create an empty ghost .jsonl");
    assert!(extra_wt2.tree.exists());

    // Finish task without modifying extra worktree -> automatically pruned.
    let finished2 = f.core.finish_automatic_task(&rec2.id, &claimed2.draft_run, &prepared2.session.session_path, "已修复主仓", 0.9, None, Vec::new()).unwrap();
    assert!(!extra_wt2.tree.exists(), "untouched auxiliary worktree must be auto-pruned on finish");
    assert!(finished2.task_workspaces.as_ref().unwrap()[1].worktree.is_none());
    assert!(finished2.task_workspaces.as_ref().unwrap()[1].reference_only);
    assert_eq!(git_stdout(&extra, &["worktree", "list", "--porcelain"]).unwrap(), extra_trees_before);

    // 3. If the auxiliary worktree WAS modified, finish must keep it intact.
    f.core.intake(incoming("all-roots-modified", "cidBound"));
    let rec3 = f.core.inbox().into_iter().find(|r| r.message_id == "all-roots-modified").unwrap();
    let claimed3 = f.core.update_record(&rec3.id, RecordPatch { status: Some(status::RUNNING.into()), ..Default::default() }).unwrap();
    f.core.update_record(&rec3.id, RecordPatch {
        expected_draft_run: Some(claimed3.draft_run.clone()),
        orbit_only: Some(true),
        ..Default::default()
    }).unwrap();
    let prepared3 = f.core.prepare_project_session_in(&storage, &rec3.id, Some(&claimed3.draft_run), &[extra_root.clone()]).unwrap();
    let _keep3 = ReservedSession(PathBuf::from(&prepared3.session.session_path));
    let extra_wt3 = prepared3.workspaces[1].worktree.as_ref().expect("extra worktree created");
    fs::write(extra_wt3.cwd.join("lib.txt"), "changed").unwrap();
    let finished3 = f.core.finish_automatic_task(&rec3.id, &claimed3.draft_run, &prepared3.session.session_path, "双仓联调修复", 0.9, None, Vec::new()).unwrap();
    assert!(extra_wt3.tree.exists(), "modified auxiliary worktree must be preserved");
    assert!(finished3.task_workspaces.as_ref().unwrap()[1].worktree.is_some());
    assert_eq!(main_root, prepared3.workspaces[0].root);
}
