use super::*;
use crate::dingtalk::development::Task;
use crate::git::{git_checked, git_stdout};
use crate::gitlab::GitlabConfig;
use std::fs;
use std::io::{BufReader, Read, Write};
use std::net::TcpListener;
use std::os::unix::fs::PermissionsExt;

const FETCH: &str = "git@127.0.0.1:team/chat.git";
const BASE: &str = "release/qa";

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

#[test]
fn project_task_reopens_in_the_bound_checkout_and_preserves_legacy_work() {
    let f = Fixture::new("devtask-offline");
    let (record, task, _file) = setup(&f);
    let refs = || git_stdout(&f.project, &["for-each-ref", "--format=%(refname):%(objectname)"]);
    let trees = || git_stdout(&f.project, &["worktree", "list", "--porcelain"]);
    let before = (refs(), trees());
    let session = f.core.prepare_project_session(&record.id, None).unwrap();
    let _file2 = ReservedSession(PathBuf::from(&session.session_path));
    assert_eq!(session.cwd, record.cwd);
    assert_ne!(session.session_path, task.session_path);
    fs::write(&session.session_path, "new Pi history").unwrap();
    let core = Core::new(f.dir.clone(), f.sink.clone());
    assert_eq!(core.prepare_project_session(&record.id, None).unwrap(), session);
    assert_eq!(fs::read_to_string(&session.session_path).unwrap(), "new Pi history");
    assert_eq!(fs::read_to_string(&task.session_path).unwrap(), "legacy Pi history");
    assert_eq!(core.inbox()[0].dev_task.as_ref(), Some(&task));
    assert_eq!(fs::read_to_string(f.project.join("app.txt")).unwrap(), "colleague's uncommitted change");
    assert_eq!((refs(), trees()), before);
    core.update_record(&record.id, RecordPatch { status: Some(status::IGNORED.into()), ..Default::default() }).unwrap();
    assert_eq!(core.clear_inbox(false), 0);
    let mut config = core.config();
    config.profile = "test-corp:other-user".into();
    core.save_config(config.clone()).unwrap();
    assert!(!core.visible_inbox()[0].has_development());
    assert!(core.prepare_project_session(&record.id, None).unwrap_err().contains("当前钉钉账号"));
    config.profile.clear();
    config.bindings[0].cwd = f.dir.to_string_lossy().into_owned();
    core.save_config(config).unwrap();
    assert!(core.prepare_project_session(&record.id, None).unwrap_err().contains("绑定已变更"));
}

#[test]
fn non_git_project_accepts_only_its_agent_result_and_retains_its_confidence() {
    let f = Fixture::new("project-agent-result");
    f.core.save_config(f.config()).unwrap();
    f.core.intake(incoming("blue-panel", "cidBound"));
    let id = f.core.inbox()[0].id.clone();
    let claimed = f.core.update_record(&id, RecordPatch { status: Some(status::RUNNING.into()), ..Default::default() }).unwrap();
    let run = &claimed.draft_run;
    f.core.update_record(&id, RecordPatch { expected_draft_run: Some(run.clone()), orbit_only: Some(true), ..Default::default() }).unwrap();
    assert!(f.core.prepare_project_session(&id, Some("obsolete")).is_err());
    let task = f.core.prepare_project_session(&id, Some(run)).unwrap();
    let _session = ReservedSession(PathBuf::from(&task.session_path));
    assert_eq!(Path::new(&task.cwd), f.project);
    assert!(f.core.inbox()[0].dev_task.is_none());
    assert!(!f.dir.join("dingtalk-worktrees").exists());
    assert!(!f.project.join(".git").exists());
    assert!(f.core.send(&id, "需要处理", false).is_err());
    let reply = "插件卡片已使用主题色，组件测试通过。";
    let finish = |file: &str, confidence| f.core.finish_automatic_task(&id, run, file, reply, confidence, Some("组件测试"), Vec::new());
    assert!(finish("wrong-session", 1.0).is_err());
    assert!(finish(&task.session_path, f64::NAN).is_err());
    let ready = finish(&task.session_path, 0.64).unwrap();
    assert_eq!((ready.draft.as_str(), ready.confidence), (reply, Some(0.64)));
    assert_eq!(ready.status, status::DRAFTED);
    assert!(!ready.orbit_only);
    assert!(f.core.send(&id, reply, true).is_err());
    assert!(!f.calls().contains("chat +messages-"));
    assert!(finish(&task.session_path, 1.0).is_err());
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
        let start = Instant::now();
        let mut seen = Vec::new();
        let mut created = false;
        while start.elapsed() < Duration::from_secs(15) {
            let Ok((mut socket, _)) = listener.accept() else {
                thread::sleep(Duration::from_millis(3));
                continue;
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
