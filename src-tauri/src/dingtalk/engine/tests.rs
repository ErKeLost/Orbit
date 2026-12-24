//! 核心的端到端测试：用一个假的 `dws` shell 脚本，让监听循环真的起子进程、读它的
//! stdout/stderr、写磁盘、发出命令。脚本按目录里有没有某个文件来改变行为
//! （`consume-fails`、`send-fails`……），测试里改文件就能模拟掉线、发送失败。

use super::*;
#[cfg(unix)]
mod employee_tests;
// 夹具是一段 bash 写的假 `dws`，Windows 跑不起来；这一组连同下面标了 `cfg(unix)` 的用例都靠它。
#[cfg(unix)]
mod evolution_tests;
#[cfg(unix)]
mod owner_command_tests;
#[cfg(unix)]
mod learned_tests;
#[cfg(unix)]
mod router_tests;
#[cfg(unix)]
mod task_tests;
use std::sync::atomic::{AtomicUsize, Ordering};

pub(super) const OWNER: &str = "test-corp:test-user";

#[derive(Default)]
struct TestSink {
    messages: Mutex<Vec<Record>>,
    changes: AtomicUsize,
}

impl Sink for TestSink {
    fn changed(&self) {
        self.changes.fetch_add(1, Ordering::SeqCst);
    }

    fn message(&self, record: &Record) {
        self.messages.lock().unwrap().push(record.clone());
    }
}

const FAKE_DWS: &str = r#"#!/bin/bash
# bash 而不是 sh：macOS 的 /bin/sh 在 sleep 循环的间隙收到 SIGTERM 时有竞态，会丢掉 trap。
D="__DIR__"
# 每次调用记成一行：参数里的换行拍平，这样测试可以按行找一次调用。
{ printf '%s\n' "$@" | tr '\n\r' '  '; echo; } >> "$D/calls.log"
case "$*" in
  *"event consume"*)
    if [ -f "$D/consume-fails" ]; then echo "Error: unauthorized, 请先登录" 1>&2; exit 1; fi
    trap 'echo term > "$D/terminated"; exit 0' TERM
    echo "[event] ready" 1>&2
    if [ -f "$D/events.ndjson" ]; then cat "$D/events.ndjson"; fi
    while true; do sleep 0.05; done ;;
  *"event status"*) echo "Subscriptions: 1" ;;
  *"chat +messages-send"*|*"chat +messages-reply"*)
    if [ -f "$D/hold-send" ] && [ ! -f "$D/send-started" ]; then touch "$D/send-started"; while [ -f "$D/hold-send" ]; do sleep 0.03; done; fi
    if [ -f "$D/send-fails" ]; then echo '{"success":false,"error":{"message":"群不存在"}}'; exit 1; fi
    if [ -f "$D/send-duplicate" ]; then echo "sendPersonalMessageByServerPush error: Request is repeated with uuid 'x'" 1>&2; exit 1; fi
    if [ -f "$D/send-unconfirmed" ]; then echo '{"success":true,"result":{"openTaskId":"task-only"}}'; exit 0; fi
    while [ $# -gt 1 ]; do
      case "$1" in --group) group="$2";; --idempotency-key) key="$2";; esac
      shift
    done
    printf '{"deliveryStatus":"delivered","conversationId":"%s","idempotencyKey":"%s","openMessageId":"sent-1"}\n' "$group" "$key" ;;
  *"chat +chat-messages"*) cat "$D/history.json" ;;
  *"chat message list-by-ids"*) cat "$D/details.txt" >&2; echo '{}' ;;
  *"contact user get-by-open-dingtalk-id --id self-open"*) echo '{"success":true,"user_id":"test-user"}' ;;
  *"contact user get-by-open-dingtalk-id"*) echo '{"success":true,"user_id":"someone-else"}' ;;
  *"--profile test-corp:other-user auth status"*) echo '{"success":true,"authenticated":true,"corp_id":"test-corp","user_id":"other-user","userName":"我","corpName":"测试公司"}' ;;
  *"chat +my-groups"*) echo '{"groups":[{"conversationId":"cid","name":"group"}]}' ;;
  *"auth status"*)
    if [ -f "$D/auth-unknown" ]; then echo '{"authenticated":true}'; exit 0; fi
    echo '{"success":true,"authenticated":true,"corp_id":"test-corp","user_id":"test-user","userName":"我","corpName":"测试公司"}' ;;
  *"auth logout"*) echo '{"success":true}' ;;
  *"auth login"*) echo "login ok" ;;
  version) echo "Version:        v9.9.9" ;;
  *) echo "unexpected: $*" 1>&2; exit 9 ;;
esac
"#;

struct Fixture {
    dir: PathBuf,
    project: PathBuf,
    sink: Arc<TestSink>,
    core: Arc<Core>,
}

impl Fixture {
    fn new(name: &str) -> Fixture {
        let dir = std::env::temp_dir().join(format!("orbit-dingtalk-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let project = dir.join("project");
        std::fs::create_dir_all(&project).unwrap();
        let script = dir.join("fake-dws");
        std::fs::write(&script, FAKE_DWS.replace("__DIR__", &dir.to_string_lossy())).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let sink = Arc::new(TestSink::default());
        let core = Core::new(dir.clone(), sink.clone());
        Fixture { dir, project, sink, core }
    }

    fn config(&self) -> Config {
        Config {
            enabled: true,
            dws_path: self.dir.join("fake-dws").to_string_lossy().into_owned(),
            bindings: vec![model::Binding {
                conversation_id: "cidBound".into(),
                title: "后端组".into(),
                cwd: self.project.to_string_lossy().into_owned(),
                ..model::Binding::default()
            }],
            ..Config::default()
        }
    }

    fn calls(&self) -> String {
        std::fs::read_to_string(self.dir.join("calls.log")).unwrap_or_default()
    }

    fn flag(&self, name: &str, on: bool) {
        let path = self.dir.join(name);
        if on {
            std::fs::write(path, "").unwrap();
        } else {
            let _ = std::fs::remove_file(path);
        }
    }

    fn state(&self) -> String {
        self.core.lock().listener.state.clone()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.core.stop();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn wait_until(what: &str, seconds: u64, mut condition: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(seconds);
    while Instant::now() < deadline {
        if condition() {
            return;
        }
        thread::sleep(Duration::from_millis(40));
    }
    panic!("timed out waiting for: {what}");
}

fn event_line(message_id: &str, conversation: &str, sender_id: &str, text: &str, age_ms: i64) -> String {
    json!({
        "type": "user_im_message_receive_at",
        "event_id": format!("evt-{message_id}"),
        "message_id": message_id,
        "conversation_id": conversation,
        "sender": "张三",
        "sender_open_dingtalk_id": sender_id,
        "content": text,
        "event_time": now_ms() - age_ms,
    })
    .to_string()
}

fn incoming(message_id: &str, conversation: &str) -> Incoming {
    Incoming {
        event_id: format!("evt-{message_id}"),
        message_id: message_id.into(),
        conversation_id: conversation.into(),
        title: String::new(),
        sender: "张三".into(),
        sender_id: "u1".into(),
        owner_command: false,
        owner_command_sender: String::new(),
        text: "登录接口 500 了".into(),
        quoted: String::new(),
        quoted_message_id: String::new(),
        owner_profile: OWNER.into(),
        created_at: now_ms(),
        at_all: false,
    }
}

#[cfg(unix)]
#[test]
fn the_listener_turns_events_into_inbox_records_and_announces_only_what_needs_a_session() {
    let f = Fixture::new("listen");
    let mut config = f.config();
    config.bindings[0].allowed_senders = vec!["u1".into()];
    let mut disabled = model::Binding { conversation_id: "cidOff".into(), cwd: f.project.to_string_lossy().into_owned(), ..model::Binding::default() };
    disabled.enabled = false;
    config.bindings.push(disabled);
    let lines = [
        event_line("m1", "cidBound", "u1", "登录接口 500 了怎么回事", 1_000),
        event_line("m1", "cidBound", "u1", "登录接口 500 了怎么回事", 1_000), // 重放：同一条消息
        event_line("m2", "cidStranger", "u1", "有人吗", 1_000),              // 没绑定的群
        event_line("m3", "cidBound", "u1", "很久以前的消息", 3_600_000),        // 太旧
        event_line("m4", "cidBound", "u9", "不在名单里的人", 1_000),            // 发送人不在名单
        event_line("m5", "cidOff", "u1", "停用的群", 1_000),                   // 绑定被停用
        "[not json]".to_string(),
    ];
    std::fs::write(f.dir.join("events.ndjson"), lines.join("\n") + "\n").unwrap();

    f.core.save_config(config).unwrap();
    wait_until("three records in the inbox", 15, || f.core.inbox().len() >= 3);
    thread::sleep(Duration::from_millis(300)); // 让后面的行也处理完，确认它们不产生记录

    let inbox = f.core.inbox();
    assert_eq!(inbox.len(), 3, "replay, stale and disabled-group events leave no record: {inbox:#?}");
    let by_message = |id: &str| inbox.iter().find(|r| r.message_id == id).unwrap_or_else(|| panic!("no record for {id}"));
    let queued = by_message("m1");
    assert_eq!(queued.status, status::QUEUED);
    assert_eq!(queued.cwd, f.project.to_string_lossy());
    assert!(!queued.binding_id.is_empty());
    assert_eq!(queued.title, "后端组");
    assert_eq!(by_message("m2").status, status::UNBOUND);
    assert_eq!(by_message("m4").status, status::IGNORED);
    assert!(by_message("m4").notes[0].contains("允许名单"));

    let announced = f.sink.messages.lock().unwrap().clone();
    assert_eq!(announced.len(), 1, "only the queued message is handed to the webview");
    assert_eq!(announced[0].message_id, "m1");

    assert_eq!(f.state(), "online");
    assert!(f.core.is_active());
    let listener = f.core.lock().listener.clone();
    assert!(listener.pid.is_some() && listener.last_event_at.is_some());
    assert!(f.calls().contains("event consume user_im_message_receive_at --flatten -f ndjson"), "calls: {}", f.calls());
}

#[cfg(unix)]
#[test]
fn host_claim_is_exclusive_and_persisted_across_restart() {
    let f = Fixture::new("host-claim");
    let mut config = f.config();
    config.host_drafts = true;
    config.bindings[0].allow_auto_develop = Some(false);
    f.core.save_config(config).unwrap();
    f.core.lock().host_dispatch = true;
    f.core.intake(incoming("host-1", "cidBound"));
    let queued = f.core.visible_inbox().pop().unwrap();
    assert!(f.core.claim_frontend(&[], &[]).unwrap().is_none());

    let claim = || RecordPatch { status: Some(status::RUNNING.into()), ..Default::default() };
    assert!(f.core.update_record(&queued.id, claim()).is_err());
    let claimed = f.core.apply_record(&queued.id, claim(), None, true).unwrap();
    assert!(claimed.host_run);
    f.core.intake(incoming("host-2", "cidBound"));
    let next = f.core.inbox().into_iter().find(|row| row.message_id == "host-2").unwrap();
    assert!(f.core.apply_record(&next.id, claim(), None, true).is_err());
    assert!(f.core.apply_record(&queued.id, claim(), None, true).is_err());

    let reloaded = Core::new(f.dir.clone(), f.sink.clone());
    let recovered = reloaded.inbox().into_iter().find(|row| row.id == queued.id).unwrap();
    assert_eq!(recovered.status, status::QUEUED);
    assert!(recovered.draft_run.is_empty());
    assert!(!recovered.host_run);
}

#[cfg(unix)]
#[test]
fn stopping_asks_dws_to_exit_and_leaves_no_listener_behind() {
    let f = Fixture::new("stop");
    f.core.save_config(f.config()).unwrap();
    wait_until("online", 10, || f.state() == "online");
    f.core.stop();
    assert_eq!(f.state(), "stopped");
    assert!(!f.core.is_active());
    assert!(f.dir.join("terminated").exists(), "dws got SIGTERM and could unsubscribe, instead of being killed outright");
}

#[cfg(unix)]
#[test]
fn turning_the_feature_off_stops_the_listener() {
    let f = Fixture::new("toggle");
    f.core.save_config(f.config()).unwrap();
    wait_until("online", 10, || f.state() == "online");
    let mut off = f.config();
    off.enabled = false;
    f.core.save_config(off).unwrap();
    assert_eq!(f.state(), "stopped");
    assert!(f.dir.join("terminated").exists());
}

#[cfg(unix)]
#[test]
fn a_dying_listener_reports_why_backs_off_and_recovers() {
    let f = Fixture::new("backoff");
    f.flag("consume-fails", true);
    f.core.save_config(f.config()).unwrap();
    wait_until("error state", 10, || f.state() == "error");
    let listener = f.core.lock().listener.clone();
    assert!(listener.error.contains("unauthorized") || listener.error.contains("登录"), "the reason is surfaced: {}", listener.error);
    assert_eq!(listener.retry_in, Some(1), "first retry is quick");
    assert!(f.core.is_active() == false, "a dead listener does not keep the window alive");

    // 登录好了：下一次重试就连上。
    f.flag("consume-fails", false);
    wait_until("recovery", 15, || f.state() == "online");
    assert_eq!(f.core.lock().listener.error, "");
}

#[cfg(unix)]
#[test]
fn a_missing_dws_is_an_error_state_not_a_crash() {
    let f = Fixture::new("missing");
    let mut config = f.config();
    config.dws_path = "/no/such/dws".into();
    f.core.save_config(config).unwrap();
    wait_until("error state", 10, || f.state() == "error");
    assert!(f.core.lock().listener.error.contains("不存在"));
}

#[cfg(unix)]
#[test]
fn a_confirmed_reply_is_sanitised_and_sent_as_the_user_exactly_once() {
    let f = Fixture::new("send");
    f.core.save_config(Config { enabled: false, ..f.config() }).unwrap();
    f.core.intake(incoming("m1", "cidBound"));
    let id = f.core.inbox()[0].id.clone();
    let cwd = f.project.to_string_lossy().into_owned();

    let draft = format!("## 结果\n\n原因在 {cwd}/src/auth.ts，token 校验写反了。密钥 sk-abcdefghijklmnopqrstuvwx 不要外传。\n\n| 项目 | 状态 |\n| --- | --- |\n| 检查 | **通过** |\n\n```ts\nsecret code\n```\n本机 /Users/alice/.env 也有。");
    let sent = f.core.send(&id, &draft, false).unwrap();
    assert_eq!(sent.status, status::SENT);
    assert!(sent.sent_at.is_some());
    assert!(!sent.auto);
    assert!(sent.reply.contains("src/auth.ts"), "project paths become relative: {}", sent.reply);
    for leaked in ["sk-abcdefghij", "secret code", "alice", &cwd] {
        assert!(!sent.reply.contains(leaked), "leaked {leaked:?}: {}", sent.reply);
    }
    assert!(sent.notes.iter().any(|n| n.contains("密钥")) && sent.notes.iter().any(|n| n.contains("代码块")), "notes: {:?}", sent.notes);
    assert_eq!(sent.draft, draft, "what the agent wrote is kept as it was");

    let calls = f.calls();
    let send = calls.lines().find(|l| l.contains("chat +messages-send")).expect("dws was asked to send");
    assert!(send.contains("--markdown=") && send.contains("## 结果") && send.contains("| 检查 | **通过** |"), "{send}");
    assert!(send.contains("--group cidBound"), "{send}");
    assert!(send.contains("--as user"), "sent as the user, not a bot: {send}");
    assert!(send.contains("--ai-tag=false"), "a reply the user confirmed carries no AI badge by default: {send}");
    assert!(send.contains(&format!("--idempotency-key orbit-dingtalk-{id}")), "{send}");
    assert!(send.contains("--at-open-dingtalk-ids u1") && send.contains("<@u1>"), "mentions the asker: {send}");
    assert!(send.contains("--wait-delivery"));
    assert!(send.trim_end().ends_with("--yes"), "{send}");
    assert!(!send.contains("alice") && !send.contains("sk-abc"), "the guard ran before dws saw the text: {send}");

    // 已经发出的，不能再发第二遍。
    assert!(f.core.send(&id, "再发一次", false).unwrap_err().contains("已经发出"));
    assert_eq!(f.calls().matches("+messages-send").count(), 1);
}

#[cfg(unix)]
#[test]
fn a_sent_reply_joins_the_project_memory_and_remembers_whether_you_edited_it() {
    let f = Fixture::new("memory");
    f.core.save_config(Config { enabled: false, ..f.config() }).unwrap();
    let cwd = f.project.to_string_lossy().into_owned();

    // 第一条：你改了 agent 的原稿再发。
    f.core.intake(incoming("m1", "cidBound"));
    let first = f.core.inbox().into_iter().find(|r| r.message_id == "m1").unwrap().id;
    f.core
        .update_record(&first, RecordPatch { status: Some(status::DRAFTED.into()), draft: Some("原稿：看 auth.ts".into()), confidence: Some(0.8), ..RecordPatch::default() })
        .unwrap();
    f.core.send(&first, "改过了：是 src/auth.ts:42 校验写反了", false).unwrap();

    // 第二条：原稿直接发。
    let mut second = incoming("m2", "cidBound");
    second.text = "分包大小超限".into();
    f.core.intake(second);
    let second = f.core.inbox().into_iter().find(|r| r.message_id == "m2").unwrap().id;
    f.core
        .update_record(&second, RecordPatch { status: Some(status::DRAFTED.into()), draft: Some("主包 2M，图片挪到分包".into()), confidence: Some(0.9), ..RecordPatch::default() })
        .unwrap();
    f.core.send(&second, "主包 2M，图片挪到分包", false).unwrap();

    let hits = f.core.recall("登录接口 500", &cwd, "cidBound", 5);
    assert_eq!(hits.len(), 1, "{hits:?}");
    assert!(hits[0].entry.edited, "the draft you sent differs from what the agent wrote");
    assert_eq!(hits[0].entry.question, "登录接口 500 了");
    assert!(hits[0].entry.answer.starts_with("改过了"), "{}", hits[0].entry.answer);
    assert!(!hits[0].entry.answer.contains(&cwd), "the answer is what went out, after the guard");
    assert_eq!(hits[0].entry.confidence, Some(0.8));

    let hits = f.core.recall("分包", &cwd, "cidBound", 5);
    assert_eq!(hits.len(), 1);
    assert!(!hits[0].entry.edited && !hits[0].entry.auto);

    // 落盘了：重开还在。
    let again = Core::new(f.dir.clone(), f.sink.clone());
    assert_eq!(again.recall("分包", &cwd, "cidBound", 5).len(), 1);

    // 关掉记忆：既不查也不记。
    f.core.save_config(Config { enabled: false, memory: false, ..f.config() }).unwrap();
    assert!(f.core.recall("分包", &cwd, "cidBound", 5).is_empty());
    let mut third = incoming("m3", "cidBound");
    third.text = "编译报错".into();
    f.core.intake(third);
    let third = f.core.inbox().into_iter().find(|r| r.message_id == "m3").unwrap().id;
    f.core.send(&third, "看 vite.config", false).unwrap();
    assert_eq!(f.core.lock().memory.len(), 2, "nothing recorded while memory is off");

    // 清空。
    assert_eq!(f.core.clear_memory().unwrap(), 2);
    assert!(f.core.recall("分包", &cwd, "cidBound", 5).is_empty());
    assert!(f.sink.changes.load(Ordering::SeqCst) >= 1);
}

fn mock_hindsight(responses: Vec<(u16, Value)>) -> (hindsight::Client, thread::JoinHandle<Vec<(String, Value)>>) {
    use std::io::{Read, Write};
    use std::net::TcpListener;

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = thread::spawn(move || {
        responses.into_iter().map(|(code, response)| {
            let deadline = Instant::now() + Duration::from_secs(30);
            let mut stream = loop {
                match listener.accept() {
                    Ok((stream, _)) => break stream,
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock && Instant::now() < deadline => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(e) => panic!("expected a request to the Hindsight fixture: {e}"),
                }
            };
            stream.set_nonblocking(false).unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            let mut reader = BufReader::new(&mut stream);
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            let request = line.trim_end().to_string();
            let mut length = 0;
            loop {
                line.clear();
                if reader.read_line(&mut line).unwrap() == 0 || line == "\r\n" { break; }
                if let Some((name, value)) = line.split_once(':') {
                    if name.eq_ignore_ascii_case("content-length") { length = value.trim().parse().unwrap(); }
                }
            }
            let mut body = vec![0; length];
            reader.read_exact(&mut body).unwrap();
            let response = response.to_string();
            write!(stream, "HTTP/1.1 {code} Test\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}", response.len()).unwrap();
            (request, serde_json::from_slice(&body).unwrap_or(Value::Null))
        }).collect()
    });
    (hindsight::Client::new(format!("http://{addr}")), handle)
}

#[cfg(unix)]
#[test]
fn hindsight_sync_recall_and_fallback_are_scoped_to_the_group_and_project() {
    let f = Fixture::new("scoped-memory");
    let (client, requests) = mock_hindsight(vec![
        (200, json!({})), (200, json!({"success": true})),
        (200, json!({})), (200, json!({"success": true})),
        (200, json!({"results": [
            {"text": "Wrong group", "document_id": "other-group"},
            {"text": "Previous project", "context": "orbit-dingtalk:old-project"},
            {"text": "Unapproved", "document_id": "auto"},
            {"text": "No local source", "document_id": "unknown"},
            {"text": "Current answer", "context": "orbit-dingtalk:own"}
        ]})),
        (503, json!({"detail": "not ready"})),
        (200, json!({"results": [{"text": "Other group's approved answer", "document_id": "other-group"}]})),
        (200, json!({})), (200, json!({"success": true})),
        (200, json!({"results": [
            {"text": "Former scope", "document_id": "own"},
            {"text": "New scope", "document_id": "old-project"}
        ]})),
    ]);
    let core = Core::with_hindsight(f.dir.clone(), f.sink.clone(), client);
    let cwd = f.project.to_string_lossy().into_owned();
    let old_project = f.dir.join("previous");
    std::fs::create_dir(&old_project).unwrap();
    let old_cwd = old_project.to_string_lossy().into_owned();
    let question = "登录接口 500 了";
    let evidence = |id: &str, path: &str, group: &str, auto: bool| memory::Entry {
        id: id.into(), cwd: path.into(), conversation_id: group.into(), title: String::new(), sender: String::new(),
        question: question.into(), quoted: String::new(), answer: format!("Approved reply {id}"),
        edited: id == "own", confidence: None, auto, sent_at: now_ms(),
        owner_profile: OWNER.into(),
        ..memory::Entry::default()
    };
    {
        let mut inner = core.lock();
        inner.config.dws_path = f.config().dws_path;
        inner.config.context_messages = 0;
        inner.config.bindings = ["cidBound", "cidOther"].into_iter().map(|group| model::Binding {
            id: format!("binding-{group}"), conversation_id: group.into(), cwd: cwd.clone(), hindsight: true,
            ..model::Binding::default()
        }).collect();
        inner.memory = vec![
            evidence("own", &cwd, "cidBound", false), evidence("auto", &cwd, "cidBound", true),
            evidence("other-group", &cwd, "cidOther", false), evidence("old-project", &old_cwd, "cidBound", false),
        ];
    }
    // Drive the writes explicitly, including the rebind between two reads.
    let _sync = core.hindsight_io.lock().unwrap();
    core.sync_hindsight_batch(OWNER).unwrap();
    core.sync_hindsight_batch(OWNER).unwrap();
    // Even a bad response and incorrect index IDs can't bypass the local source check.
    let own_bank = hindsight::bank_id(OWNER, &cwd, "cidBound");
    if let hindsight::BankIndex::Project(ids) = core.lock().hindsight_index.get_mut(&own_bank).unwrap() {
        ids.indexed.extend(["other-group", "old-project", "auto"].into_iter().map(str::to_string));
    }

    let claim = |id: &str, group: &str| {
        core.intake(incoming(id, group));
        let record = core.inbox().into_iter().find(|r| r.message_id == id).unwrap();
        core.update_record(&record.id, RecordPatch { status: Some(status::RUNNING.into()), ..Default::default() }).unwrap().id
    };
    let id = claim("own-query", "cidBound");
    let semantic = core.recall_for_draft(&id);
    assert!(semantic.replies.is_empty());
    assert_eq!(semantic.facts.len(), 1, "{:?}", semantic.facts);
    assert_eq!(semantic.facts[0].source_id, "own");
    assert_eq!(semantic.facts[0].text, "Current answer");
    assert!(semantic.facts[0].edited);

    let fallback = core.recall_for_draft(&id);
    assert!(fallback.facts.is_empty());
    assert_eq!(fallback.replies.iter().map(|hit| hit.entry.id.as_str()).collect::<Vec<_>>(), ["own"]);

    let other = core.recall_for_draft(&claim("other-query", "cidOther"));
    assert_eq!(other.facts.iter().map(|f| f.source_id.as_str()).collect::<Vec<_>>(), ["other-group"]);

    // Rebinding invalidates an in-flight question in the old scope. A new question can only see the new project.
    core.lock().config.bindings[0].cwd = old_cwd.clone();
    let stale = core.recall_for_draft(&id);
    assert!(stale.facts.is_empty() && stale.replies.is_empty());
    core.sync_hindsight_batch(OWNER).unwrap();
    let moved_id = claim("moved-query", "cidBound");
    let rebound = core.recall_for_draft(&moved_id);
    assert_eq!(rebound.facts.iter().map(|fact| fact.source_id.as_str()).collect::<Vec<_>>(), ["old-project"]);

    core.lock().config.bindings[0].hindsight = false;
    let local_only = core.recall_for_draft(&moved_id);
    assert_eq!(local_only.replies.iter().map(|hit| hit.entry.id.as_str()).collect::<Vec<_>>(), ["old-project"]);

    let requests = requests.join().unwrap();
    let other_bank = hindsight::bank_id(OWNER, &cwd, "cidOther");
    let moved_bank = hindsight::bank_id(OWNER, &old_cwd, "cidBound");
    let endpoint = |bank: &str, suffix: &str| format!("POST /v1/default/banks/{bank}/memories{suffix} HTTP/1.1");
    for (i, bank, id) in [(0, &own_bank, "own"), (2, &other_bank, "other-group"), (7, &moved_bank, "old-project")] {
        assert_eq!(requests[i].0, format!("PUT /v1/default/banks/{bank} HTTP/1.1"));
        assert!(requests[i].1["retain_mission"].as_str().unwrap().contains("Preserve uncertainty"));
        assert_eq!(requests[i + 1].0, endpoint(bank, ""));
        assert_eq!(requests[i + 1].1["items"].as_array().unwrap().len(), 1);
        assert_eq!(requests[i + 1].1["items"][0]["document_id"], id);
    }
    assert_eq!(requests[4].0, endpoint(&own_bank, "/recall"));
    assert_eq!(requests[5].0, endpoint(&own_bank, "/recall"));
    assert_eq!(requests[6].0, endpoint(&other_bank, "/recall"));
    assert_eq!(requests[9].0, endpoint(&moved_bank, "/recall"));
}

#[cfg(unix)]
#[test]
fn persona_follows_the_verified_owner_across_group_drafts() {
    use crate::dingtalk::persona::Persona;
    let f = Fixture::new("persona");
    let mut cfg = f.config();
    cfg.memory = false;
    cfg.context_messages = 0;
    cfg.context_before = 0;
    cfg.context_after = 0;
    cfg.context_recall = 0;
    cfg.bindings.push(model::Binding { conversation_id: "cidOther".into(), cwd: f.project.to_string_lossy().into_owned(), ..Default::default() });
    f.core.save_config(cfg).unwrap();
    let update = Persona { reply_style: "  先写结论  ".into(), ..Default::default() };
    let saved = f.core.persona(OWNER, Some(update.clone())).unwrap();
    assert_eq!(saved.reply_style, "先写结论");
    assert_eq!(saved.revision, 1);
    assert!(f.core.persona(OWNER, Some(update)).is_err());
    assert!(f.core.persona("test-corp:other-user", None).is_err());
    for (idx, cid) in ["cidBound", "cidOther"].iter().enumerate() {
        let record = claim(&f.core, incoming(&format!("persona-{idx}"), cid));
        assert_eq!(f.core.recall_for_draft(&record.id).persona, Some(saved.clone()));
    }
    let mut foreign = incoming("foreign-persona", "cidOther");
    foreign.owner_profile = "test-corp:other-user".into();
    let own_config = f.core.config();
    f.core.save_config(Config { profile: foreign.owner_profile.clone(), ..own_config.clone() }).unwrap();
    assert!(f.core.recall_for_draft(&claim(&f.core, foreign).id).persona.is_none());
    f.core.save_config(own_config).unwrap();
    let reopened = Core::new(f.dir.clone(), f.sink.clone());
    assert_eq!(reopened.persona(OWNER, None).unwrap(), saved);
    let empty = reopened.persona(OWNER, Some(Persona { revision: saved.revision, ..Default::default() })).unwrap();
    assert!(empty.is_empty());
    assert_eq!(empty.revision, 2);
}

#[cfg(unix)]
#[test]
fn computer_grants_require_an_explicit_current_owner_edit_for_the_original_binding() {
    let f = Fixture::new("computer-grants");
    let mut base = f.config();
    base.enabled = false;
    let base = f.core.save_config(base).unwrap();
    let mut enable = base.clone();
    enable.bindings[0].expected_owner_computer = Some(String::new());
    enable.bindings[0].owner_computer = "org:someone-else".into();
    assert!(f.core.save_config(enable.clone()).is_err());
    enable.bindings[0].owner_computer = OWNER.into();
    let mut granted = f.core.save_config(enable).unwrap();
    assert_eq!(granted.bindings[0].owner_computer, OWNER);
    assert!(granted.bindings[0].expected_owner_computer.is_none());
    // A client saving unrelated settings may not even know the grant exists.
    assert_eq!(f.core.save_config(base.clone()).unwrap().bindings[0].owner_computer, OWNER);
    let mut revoked = granted.clone();
    revoked.bindings[0].expected_owner_computer = Some(OWNER.into());
    revoked.bindings[0].owner_computer.clear();
    let mut stale = revoked.clone();
    assert!(f.core.save_config(revoked).unwrap().bindings[0].owner_computer.is_empty());
    stale.bindings[0].owner_computer = OWNER.into();
    assert!(f.core.save_config(stale).is_err());
    granted.bindings[0].expected_owner_computer = Some(String::new());
    let mut moved = f.core.save_config(granted).unwrap();
    moved.bindings[0].cwd = f.dir.to_string_lossy().into_owned();
    assert!(f.core.save_config(moved).unwrap().bindings[0].owner_computer.is_empty());
}

fn claim(core: &Arc<Core>, message: Incoming) -> Record {
    let (message_id, owner) = (message.message_id.clone(), message.owner_profile.clone());
    core.intake(message);
    let record = core.inbox().into_iter().find(|r| r.message_id == message_id && r.owner_profile == owner).unwrap();
    core.update_record(&record.id, RecordPatch { status: Some(status::RUNNING.into()), ..Default::default() }).unwrap()
}

/// 让对 `path` 的原子写盘失败一次：`write_json` 先写 `.<name>.<pid>.<seq>.tmp` 再 rename，
/// 临时文件名不可预测，所以改为把目标换成空目录——rename 到已存在的目录在任何平台
/// 都失败。守卫 drop 时恢复原文件（如果原来有的话）。
struct BlockedWrite {
    path: PathBuf,
    kept: PathBuf,
    had_file: bool,
}

fn block_next_write(path: &Path) -> BlockedWrite {
    let kept = path.with_extension("blocked-keep");
    let had_file = std::fs::rename(path, &kept).is_ok();
    std::fs::create_dir(path).unwrap();
    BlockedWrite { path: path.to_path_buf(), kept, had_file }
}

impl Drop for BlockedWrite {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir(&self.path);
        if self.had_file {
            let _ = std::fs::rename(&self.kept, &self.path);
        }
    }
}

#[cfg(unix)]
#[test]
fn quotes_reconnect_original_requests_and_sibling_updates_even_after_clearing_the_inbox() {
    let f = Fixture::new("threads");
    f.core.save_config(Config { enabled: false, ..f.config() }).unwrap();
    let request = claim(&f.core, incoming("original", "cidBound"));
    let sent = f.core.send(&request.id, "登录接口由 auth.ts 校验 token", false).unwrap();
    assert_eq!(sent.reply_message_id, "sent-1");
    assert_eq!(f.core.clear_inbox(false).unwrap(), 1);

    let mut update = incoming("update", "cidBound");
    update.quoted_message_id = sent.reply_message_id;
    update.text = "复测安卓仍返回 500".into();
    let update = claim(&f.core, update);
    assert_eq!(update.thread_id, request.id);
    f.core.send(&update.id, "安卓需要检查 token 编码", false).unwrap();

    let mut followup = incoming("followup", "cidBound");
    followup.quoted_message_id = "original".into();
    followup.text = "这个呢".into();
    let next = claim(&f.core, followup.clone());
    let result = f.core.recall_for_draft(&next.id);
    assert_eq!(result.thread.iter().map(|turn| turn.text.as_str()).collect::<Vec<_>>(), ["登录接口 500 了", "复测安卓仍返回 500"]);
    assert_eq!(result.thread[1].reply, "安卓需要检查 token 编码");
    // 引用链是主上下文；群聊最近几条照样带（在群里就该知道刚才发生了什么），但不翻历史问答。
    assert!(result.replies.is_empty());
    assert!(f.calls().contains("+chat-messages"), "quoted follow-ups still get the latest group lines");

    followup.owner_profile = "test-corp:other-user".into();
    f.core.save_config(Config { profile: followup.owner_profile.clone(), ..f.core.config() }).unwrap();
    let different_account = claim(&f.core, followup);
    assert!(different_account.thread_id.is_empty());
    assert!(f.core.recall_for_draft(&different_account.id).thread.is_empty());
}

#[cfg(unix)]
#[test]
fn switching_accounts_hides_old_drafts_and_restricts_actions_to_the_current_owner() {
    let f = Fixture::new("inbox-account-scope");
    f.core.save_config(Config { enabled: false, ..f.config() }).unwrap();
    let old = claim(&f.core, incoming("original", "cidBound"));
    f.core.update_record(&old.id, RecordPatch {
        status: Some(status::DRAFTED.into()), draft: Some("owner A draft".into()),
        session_path: Some("/sessions/owner-a.jsonl".into()), ..Default::default()
    }).unwrap();
    let mut legacy = old.clone();
    legacy.id = "legacy".into();
    legacy.owner_profile.clear();
    legacy.session_path = "/sessions/legacy.jsonl".into();
    f.core.lock().inbox.push(legacy.clone());
    assert!(f.core.visible_inbox().iter().any(|r| r.id == old.id && !r.session_path.is_empty()));
    let next_owner = "test-corp:other-user";
    f.core.save_config(Config { profile: next_owner.into(), ..f.core.config() }).unwrap();
    let visible = f.core.visible_inbox();
    assert_eq!(visible.len(), 1);
    assert_eq!(visible[0].id, legacy.id);
    assert!(visible[0].session_path.is_empty() && visible[0].draft_run.is_empty());
    assert_eq!(f.core.status(false)["counts"]["waiting"], 0);
    for id in [&legacy.id, &old.id] {
        assert!(f.core.send(id, "stale action", false).is_err());
        assert!(f.core.update_record(id, RecordPatch { status: Some(status::IGNORED.into()), ..Default::default() }).is_err());
        assert!(f.core.remove_record(id).is_err());
    }
    assert!(!f.calls().contains("chat +messages-send"));
    let current = claim(&f.core, Incoming { owner_profile: next_owner.into(), ..incoming("current", "cidBound") });
    assert!(f.core.send(&current.id, "current owner's reply", false).is_ok());
    assert_eq!(f.core.clear_inbox(true).unwrap(), 1);
    assert_eq!(f.core.inbox().len(), 2);
}

#[cfg(unix)]
#[test]
fn reviewed_answers_are_resolved_in_work_chat_current_quotes_and_historical_quotes() {
    let f = Fixture::new("reviewed-context");
    f.core.save_config(Config { enabled: false, ..f.config() }).unwrap();
    let id = f.core.config().bindings[0].id.clone();
    let request = claim(&f.core, incoming("original", "cidBound"));
    let sent = f.core.send(&request.id, "legacy release complete", false).unwrap();
    f.core.set_binding_session(&id, "/sessions/draft.jsonl").unwrap();
    {
        let mut inner = f.core.lock();
        inner.inbox.iter_mut().find(|r| r.id == sent.id).unwrap().task_session = Some(super::super::development::ProjectSession {
            cwd: sent.cwd.clone(), session_path: "/sessions/work.jsonl".into(),
        });
        // A platform ID from another scope must never be treated as the owner's own reply here.
        for (owner, group, cwd) in [("another-user", "cidBound", sent.cwd.as_str()), (OWNER, "other", sent.cwd.as_str()), (OWNER, "cidBound", "/other")] {
            let mut foreign = inner.memory[0].clone();
            foreign.reply_message_id = "foreign".into();
            foreign.owner_profile = owner.into();
            foreign.conversation_id = group.into();
            foreign.cwd = cwd.into();
            foreign.group_correction = Some(memory::GroupCorrection { text: "foreign review".into(), ..Default::default() });
            inner.memory.push(foreign);
        }
    }
    std::fs::write(f.dir.join("history.json"), json!({"messages":[
        {"open_message_id":sent.reply_message_id, "senderName":"张三", "content":sent.reply},
        {"messageId":"foreign", "senderName":"其他人", "content":"独立消息"}
    ]}).to_string()).unwrap();
    let mut follow = incoming("follow", "cidBound");
    follow.quoted_message_id = sent.reply_message_id.clone();
    follow.quoted = sent.reply.clone();
    let follow = claim(&f.core, follow);
    for correction in ["awaiting QA", ""] {
        f.core.group_correction(&request.id, &id, Some(correction.into())).unwrap();
        let result = f.core.recall_for_draft(&follow.id);
        let expected = draft_context::review_notice(correction);
        assert_eq!(result.quoted, expected);
        assert_eq!(result.context[0].text, expected);
        assert_eq!(result.work[0].reply, expected);
        assert!(result.thread[0].reply.is_empty());
        assert_eq!(result.thread[0].correction.as_deref(), Some(correction));
        assert!(result.history_reviews.iter().any(|note| note.contains(&expected) && note.contains(&sent.text)));
        assert_eq!(result.context[1].sender, "其他人");
        assert_eq!(result.context[1].text, "独立消息");
        assert!(!serde_json::to_string(&result).unwrap().contains("legacy release complete"));
        assert!(!serde_json::to_string(&result).unwrap().contains("foreign review"));
    }

    // A later, confirmed answer can still quote the retired one in its ledger entry.
    let confirmation = f.core.send(&follow.id, "请核实发布进度", false).unwrap();
    f.core.clear_inbox(false).unwrap();
    let query = claim(&f.core, incoming("separate", "cidBound"));
    let result = f.core.recall_for_draft(&query.id);
    let recalled = result.replies.iter().find(|hit| hit.entry.id == confirmation.id).unwrap();
    assert_eq!(recalled.entry.quoted, draft_context::review_notice(""));
    assert!(result.history_reviews.iter().any(|note| note.contains("本人已停用")));
    assert_eq!(f.core.lock().memory.iter().find(|entry| entry.id == confirmation.id).unwrap().quoted, sent.reply,
        "the original ledger and sent conversation remain available for auditing");
}

#[cfg(unix)]
#[test]
fn group_corrections_replace_recall_and_retire_stale_semantic_documents() {
    let f = Fixture::new("group-correction");
    let (client, requests) = mock_hindsight(vec![
        (200, json!({})), (200, json!({"success": true})), // original
        (200, json!({})), // delete original
        (200, json!({})), (200, json!({"success": true})), // correction
        (200, json!({})), // retire correction
    ]);
    let core = Core::with_hindsight(f.dir.clone(), f.sink.clone(), client);
    let _sync = core.hindsight_io.lock().unwrap();
    let mut config = Config { enabled: false, ..f.config() };
    config.bindings[0].hindsight = true;
    core.save_config(config).unwrap();
    let id = &core.config().bindings[0].id;
    let request = claim(&core, incoming("question", "cidBound"));
    let sent = core.send(&request.id, "用旧流程", false).unwrap();
    assert!(core.sync_hindsight_batch(OWNER).unwrap());
    assert!(core.group_correction(&request.id, "another-binding", Some("other".into())).is_err());
    let correct = "请先核对客户端版本";
    core.group_correction(&request.id, id, Some(correct.into())).unwrap();
    let doc = core.lock().memory[0].project_document().to_owned();
    core.group_correction(&request.id, id, Some(correct.into())).unwrap();
    assert_eq!(doc, core.lock().memory[0].project_document(), "retry preserves the version");
    let entry = core.lock().memory[0].clone();
    assert_eq!(entry.answer, "用旧流程");
    assert_eq!(entry.group_answer(), correct);
    assert!(entry.personal_note.is_empty());
    let scope = memory::Scope::from(&sent);
    let bank = hindsight::bank_id(OWNER, scope.cwd, scope.group);
    let hits = |doc: &str| serde_json::from_value::<hindsight::RecallResponse>(json!({"results":[{
        "document_id": doc, "text":"stale rendering", "type":"world", "scores":{"semantic":0.99}
    }]})).unwrap();
    let facts = |doc: &str| {
        let inner = core.lock();
        hits(doc).project_facts(scope, &inner.memory, inner.hindsight_index.get(&bank), &[], "future")
    };
    assert!(facts(&request.id).is_empty(), "obsolete server content is rejected before purge");
    assert!(core.sync_hindsight_batch(OWNER).unwrap());
    assert!(core.sync_hindsight_batch(OWNER).unwrap());
    assert_eq!(facts(&doc)[0].text, correct);
    let recalled = core.recall(&entry.question, &entry.cwd, "cidBound", 3);
    assert_eq!(recalled[0].entry.group_answer(), correct);
    assert!(core.recall(&entry.question, &entry.cwd, "other-group", 3).is_empty());
    let mut quoted = incoming("follow", "cidBound");
    quoted.quoted_message_id = sent.reply_message_id.clone();
    let follow = claim(&core, quoted);
    let ledger = [entry];
    assert_eq!(draft_context::turns(&follow, &core.inbox(), &ledger, &draft_context::ReviewedReplies::new(&follow, &ledger, true))[0].correction.as_deref(), Some(correct));
    core.group_correction(&request.id, id, Some(String::new())).unwrap();
    assert!(facts(&doc).is_empty());
    assert!(core.recall(&request.text, scope.cwd, scope.group, 3).is_empty());
    assert!(core.sync_hindsight_batch(OWNER).unwrap());
    let calls = requests.join().unwrap();
    assert!(calls[2].0.contains(&format!("/documents/{}", request.id)));
    assert_eq!(calls[4].1["items"][0]["document_id"], doc);
    assert!(calls[5].0.contains(&format!("/documents/{doc}")));
    let reopened = Core::new(f.dir.clone(), f.sink.clone());
    assert_eq!(reopened.group_correction(&request.id, id, None).unwrap().as_deref(), Some(""));
    reopened.save_config(Config { profile: "test-corp:other-user".into(), ..reopened.config() }).unwrap();
    assert!(reopened.group_correction(&request.id, id, Some("跨账号".into())).is_err());
}

#[cfg(unix)]
#[test]
fn confirmed_personal_notes_follow_the_account_to_a_different_group_and_project() {
    let f = Fixture::new("personal-memory");
    let other_project = f.dir.join("other-project");
    std::fs::create_dir(&other_project).unwrap();
    let mut config = Config { enabled: false, context_messages: 0, ..f.config() };
    config.bindings.push(model::Binding { cwd: other_project.to_string_lossy().into_owned(), conversation_id: "cidOther".into(), ..Default::default() });
    f.core.save_config(config).unwrap();
    let request = claim(&f.core, incoming("original", "cidBound"));
    f.core.send(&request.id, "本群的具体部署口径", false).unwrap();
    let note = "登录接口 500 时先核对客户端版本，再检查 token 校验";
    assert_eq!(f.core.personal_note(&request.id, Some(note.into())).unwrap(), note);

    let reopened = Core::new(f.dir.clone(), f.sink.clone());
    assert_eq!(reopened.personal_note(&request.id, None).unwrap(), note);
    let new_request = claim(&reopened, incoming("other-group", "cidOther"));
    let result = reopened.recall_for_draft(&new_request.id);
    assert_eq!(result.personal, [note]);
    assert!(result.thread.is_empty() && result.replies.is_empty() && result.facts.is_empty());

    let config = Config { profile: "test-corp:other-user".into(), ..reopened.config() };
    reopened.save_config(config).unwrap();
    let mut other = incoming("other-group", "cidOther");
    other.owner_profile = "test-corp:other-user".into();
    let other = claim(&reopened, other);
    assert!(reopened.recall_for_draft(&other.id).personal.is_empty());
    assert!(reopened.personal_note(&request.id, None).is_err());
    assert!(reopened.personal_note(&request.id, Some("覆盖成别人的经验".into())).is_err());
}

#[cfg(unix)]
#[test]
fn semantic_personal_memory_follows_its_owner_and_rejects_stale_or_unrelated_hits() {
    let f = Fixture::new("personal-versions");
    let initial = "先核对复现平台和构建号，再对照对应版本的需求文档";
    let updated = "真机复测时同时记录编译器和运行基座版本";
    let candidate = |note: &str, score: f64| json!({
        "text": "server paraphrase", "document_id": "source", "type": "world",
        "metadata": { "revision": hindsight::personal_revision(note) }, "scores": { "final": 1.0, "semantic": score }
    });
    let response = |hit| (200, json!({"results": [hit]}));
    let (client, requests) = mock_hindsight(vec![
        (200, json!({})), (200, json!({"success": true})),
        response(candidate(initial, 0.91)), response(candidate(initial, 0.69)), response(candidate(initial, 0.99)),
        (200, json!({})), (200, json!({"success": true})),
        response(candidate(initial, 0.99)), response(candidate(updated, 0.95)),
        (503, json!({})), response(candidate(updated, 0.95)), (200, json!({})),
    ]);
    let core = Core::with_hindsight(f.dir.clone(), f.sink.clone(), client);
    let _sync = core.hindsight_io.lock().unwrap();
    let config = Config { enabled: false, context_messages: 0, hindsight_personal: true, ..f.config() };
    core.save_config(config).unwrap();
    core.lock().memory.push(memory::Entry {
        id: "source".into(), owner_profile: OWNER.into(), cwd: "/other-project".into(), conversation_id: "other-group".into(),
        question: "private group question".into(), answer: "private project answer".into(), ..Default::default()
    });
    core.personal_note("source", Some(initial.into())).unwrap();
    core.sync_hindsight_personal(OWNER).unwrap();
    let mut message = incoming("different-words", "cidBound");
    message.text = "QA 发来视频，我要先问什么？".into();
    let question = claim(&core, message.clone());
    assert!(memory::recall_personal(&question.text, OWNER, &core.lock().memory).is_empty());
    let result = core.recall_for_draft(&question.id);
    assert_eq!(result.personal, [initial]);
    assert!(result.replies.is_empty() && result.facts.is_empty());
    assert!(core.recall_for_draft(&question.id).personal.is_empty(), "weak first place with a perfect RRF rank");

    let previous = core.config();
    message.owner_profile = "test-corp:other-user".into();
    core.save_config(Config { profile: message.owner_profile.clone(), ..previous.clone() }).unwrap();
    let other = claim(&core, message);
    assert!(core.recall_for_draft(&other.id).personal.is_empty());
    core.save_config(previous).unwrap();
    core.personal_note("source", Some(updated.into())).unwrap();
    assert!(core.recall_for_draft(&question.id).personal.is_empty(), "local edit wins before replacement is indexed");
    core.sync_hindsight_personal(OWNER).unwrap();
    assert!(core.recall_for_draft(&question.id).personal.is_empty(), "late response with the old revision");
    assert_eq!(core.recall_for_draft(&question.id).personal, [updated]);
    let mut keyword = incoming("fallback", "cidBound");
    keyword.text = updated.into();
    let keyword = claim(&core, keyword);
    assert_eq!(core.recall_for_draft(&keyword.id).personal, [updated], "503 uses the current local note");
    core.personal_note("source", Some(String::new())).unwrap();
    assert!(core.recall_for_draft(&question.id).personal.is_empty(), "revoked locally before remote deletion");
    core.lock().config.hindsight_personal = false;
    core.sync_hindsight_personal(OWNER).unwrap();

    let requests = requests.join().unwrap();
    let bank = hindsight::personal_bank_id(OWNER);
    assert!(requests.iter().all(|(url, _)| url.contains(&bank)));
    for (i, note) in [(0, initial), (5, updated)] {
        assert_eq!(requests[i].1["retain_extraction_mode"], "chunks");
        let item = &requests[i + 1].1["items"][0];
        assert_eq!(item["content"], note);
        assert_eq!(item["document_id"], "source");
        assert_eq!(item["metadata"]["revision"], hindsight::personal_revision(note));
        assert_eq!(item["update_mode"], "replace");
        for private in [OWNER, "other-group", "/other-project", "private group question", "private project answer"] {
            assert!(!item.to_string().contains(private));
        }
    }
    assert_eq!(requests[2].1["tags_match"], "all_strict");
    assert!(requests.last().unwrap().0.starts_with(&format!("DELETE /v1/default/banks/{bank}/documents/source ")));
}

#[test]
fn reverting_a_note_after_a_lost_replacement_ack_reindexes_the_original() {
    let f = Fixture::new("revert-personal-revision");
    let (client, requests) = mock_hindsight(vec![
        (200, json!({})), (200, json!({"success":true})),
        (200, json!({})), (503, json!({})),
        (200, json!({})), (200, json!({"success":true})),
    ]);
    let core = Core::with_hindsight(f.dir.clone(), f.sink.clone(), client);
    let initial = "复测时先对照客户端构建号";
    core.lock().config.hindsight_personal = true;
    core.lock().memory.push(memory::Entry {
        id: "procedure".into(), owner_profile: OWNER.into(), personal_note: initial.into(), ..Default::default()
    });
    core.sync_hindsight_personal(OWNER).unwrap();
    core.lock().memory[0].personal_note = "复测前记录运行基座的版本".into();
    assert!(core.sync_hindsight_personal(OWNER).is_err());
    core.lock().memory[0].personal_note = initial.into();
    core.sync_hindsight_personal(OWNER).unwrap();
    assert_eq!(requests.join().unwrap()[5].1["items"][0]["content"], initial);
}

#[test]
fn one_sync_request_backfills_all_opted_in_project_batches() {
    let f = Fixture::new("backfill-project-batches");
    let (client, requests) = mock_hindsight(vec![
        (200, json!({})), (200, json!({"success":true})),
        (200, json!({})), (200, json!({"success":true})),
    ]);
    let core = Core::with_hindsight(f.dir.clone(), f.sink.clone(), client);
    let count = hindsight::SYNC_BATCH + 2;
    {
        let mut inner = core.lock();
        inner.config = f.config();
        inner.config.bindings[0].hindsight = true;
        inner.memory = (0..count).map(|i| memory::Entry {
            id: format!("sample-{i}"), owner_profile: OWNER.into(), cwd: f.project.to_string_lossy().into_owned(),
            conversation_id: "cidBound".into(), question: "移动端怎样复测？".into(), answer: "记录基座构建号".into(), ..Default::default()
        }).collect();
    }
    core.schedule_hindsight_sync(OWNER);
    wait_until("all opted-in batches have finished", 6, || !core.lock().hindsight_syncing);
    let requests = requests.join().unwrap();
    assert_eq!(requests[1].1["items"].as_array().unwrap().len(), hindsight::SYNC_BATCH);
    assert_eq!(requests[3].1["items"].as_array().unwrap().len(), 2);
    assert_eq!(core.lock().hindsight_index.values().map(hindsight::BankIndex::indexed_count).sum::<usize>(), count);
}

#[test]
fn unacknowledged_personal_writes_remain_removable_after_restart() {
    let f = Fixture::new("pending-personal-retain");
    let (client, requests) = mock_hindsight(vec![(200, json!({})), (503, json!({}))]);
    let core = Core::with_hindsight(f.dir.clone(), f.sink.clone(), client);
    core.lock().config.hindsight_personal = true;
    core.lock().memory.push(memory::Entry {
        id: "unconfirmed-write".into(), owner_profile: OWNER.into(), personal_note: "记录复现的目标平台".into(), ..Default::default()
    });
    assert!(core.sync_hindsight_personal(OWNER).is_err());
    requests.join().unwrap();
    let bank = hindsight::personal_bank_id(OWNER);
    let persisted: Value = read_json(&f.dir.join(HINDSIGHT_INDEX_FILE));
    assert_eq!(persisted[&bank], json!({"unconfirmed-write": null}));
    // Simulate revocation before the next launch. The ledger and the switch now contain their defaults.
    let (client, cleanup) = mock_hindsight(vec![(404, json!({}))]);
    let reopened = Core::with_hindsight(f.dir.clone(), f.sink.clone(), client);
    reopened.sync_hindsight_personal(OWNER).unwrap();
    assert!(cleanup.join().unwrap()[0].0.starts_with(&format!("DELETE /v1/default/banks/{bank}/documents/unconfirmed-write ")));
    assert_eq!(read_json::<Value>(&f.dir.join(HINDSIGHT_INDEX_FILE))[&bank], json!({}));
}

#[cfg(unix)]
#[test]
fn standalone_messages_always_get_the_latest_group_lines_plus_relevant_older_ones_and_contentless_ones_skip_lookups() {
    let f = Fixture::new("recent-context");
    f.core.save_config(Config { enabled: false, ..f.config() }).unwrap();
    std::fs::write(f.dir.join("history.json"), json!({"messages": [
        {"messageId": "current", "content": "登录接口 500 了"},
        {"messageId": "dark", "content": "暗色主题下按钮看不清"},
        {"messageId": "coffee", "content": "今天下午去喝咖啡"},
        {"messageId": "ack", "content": "好的谢谢"},
        {"messageId": "login", "content": "登录接口返回 500，安卓可复现"},
    ]}).to_string()).unwrap();
    // 没有文字的来话（只有表情 / 标点）也带最近几条：值不值得回由后面 agent 判断，这里不靠词表拦。
    let mut bare = incoming("bare", "cidBound");
    bare.text = "<@test-user> 👍👍".into();
    let bare = claim(&f.core, bare);
    let bare_result = f.core.recall_for_draft(&bare.id);
    assert_eq!(bare_result.context.len(), 5, "latest lines come along even for a contentless @ (the fixture's own 'current' line included: it is not this record)");
    assert!(bare_result.replies.is_empty() && bare_result.thread.is_empty(), "but nothing is looked up in memory");

    // 全在「最近几条」里（默认 10），按时间排，不标 ▶。这条 @ 自己那行按 id 排除；别的记录的 @ 在记录里就是普通群聊。
    // 这个假 dws 不带时间戳，顺序就是文件里的顺序。
    let request = claim(&f.core, incoming("current", "cidBound"));
    let result = f.core.recall_for_draft(&request.id);
    assert_eq!(result.context.iter().map(|line| line.text.as_str()).collect::<Vec<_>>(), ["暗色主题下按钮看不清", "今天下午去喝咖啡", "好的谢谢", "登录接口返回 500，安卓可复现"]);
    let mut theme = incoming("theme", "cidBound");
    theme.text = "暗色主题的按钮为什么看不清".into();
    let theme = claim(&f.core, theme);
    let result = f.core.recall_for_draft(&theme.id);
    assert_eq!(result.context.iter().map(|line| line.text.as_str()).collect::<Vec<_>>(), ["登录接口 500 了", "暗色主题下按钮看不清", "今天下午去喝咖啡", "好的谢谢", "登录接口返回 500，安卓可复现"]);
    assert!(result.context.iter().all(|line| !line.highlight), "nothing is marked as a semantic hit when everything is already in the latest window");
    // 把「最近几条」缩到 2（前后关掉）：更早的几条只有和 @ 用词重叠的那条会被召回，命中的那行标 ▶，并各带前后一句。
    f.core.save_config(Config { enabled: false, context_messages: 2, context_before: 0, context_after: 0, ..f.config() }).unwrap();
    let mut theme = incoming("theme2", "cidBound");
    theme.text = "暗色主题的按钮为什么看不清".into();
    let theme = claim(&f.core, theme);
    let result = f.core.recall_for_draft(&theme.id);
    let texts: Vec<(&str, bool)> = result.context.iter().map(|line| (line.text.as_str(), line.highlight)).collect();
    assert_eq!(texts, [("登录接口 500 了", false), ("暗色主题下按钮看不清", true), ("今天下午去喝咖啡", false), ("好的谢谢", false), ("登录接口返回 500，安卓可复现", false)]);
    assert!(f.calls().contains("--profile test-corp:test-user chat +chat-messages"));
}

#[cfg(unix)]
#[test]
fn queued_messages_from_a_newly_bound_group_use_its_authoritative_scope() {
    let f = Fixture::new("bound-memory");
    f.core.intake(incoming("unbound", "cidBound"));
    let id = f.core.inbox()[0].id.clone();
    let queue = || RecordPatch { status: Some(status::QUEUED.into()), ..Default::default() };
    assert!(f.core.update_record(&id, queue()).is_err());
    let config = f.core.save_config(Config { enabled: false, ..f.config() }).unwrap();
    let record = f.core.update_record(&id, queue()).unwrap();
    assert_eq!(record.binding_id, config.bindings[0].id);
    assert_eq!(record.cwd, config.bindings[0].cwd);
}

#[cfg(unix)]
#[test]
fn an_empty_reply_after_filtering_is_refused_not_sent() {
    let f = Fixture::new("empty");
    f.core.save_config(Config { enabled: false, ..f.config() }).unwrap();
    f.core.intake(incoming("m1", "cidBound"));
    let id = f.core.inbox()[0].id.clone();
    assert!(f.core.send(&id, "```\nonly code\n```", false).unwrap_err().contains("只有代码"), "a reply that was nothing but code is not sent as a bare placeholder");
    assert!(!f.calls().contains("+messages-send"));
}

#[cfg(unix)]
#[test]
fn automatic_sending_has_its_own_gates_enforced_here_not_in_the_ui() {
    let f = Fixture::new("auto");
    let mut config = f.config();
    config.enabled = false;
    config.max_replies_per_hour = 1;
    f.core.save_config(config).unwrap();
    for n in 1..=4 {
        f.core.intake(incoming(&format!("m{n}"), "cidBound"));
    }
    let ids: Vec<String> = {
        let mut records = f.core.inbox();
        records.sort_by(|a, b| a.message_id.cmp(&b.message_id));
        records.into_iter().map(|r| r.id).collect()
    };
    let patch = |confidence: Option<f64>, needs_human: bool, text: &str| RecordPatch { status: Some(status::DRAFTED.into()), draft: Some(text.into()), confidence, needs_human: Some(needs_human), ..Default::default() };

    // 没有把握 / 把握不足 / agent 说要你本人处理：都不自动发。
    assert!(f.core.send(&ids[0], "答复", true).unwrap_err().contains("把握不足"));
    f.core.update_record(&ids[0], patch(Some(0.64), false, "答复")).unwrap();
    assert!(f.core.send(&ids[0], "答复", true).unwrap_err().contains("把握不足"));
    f.core.update_record(&ids[0], patch(Some(0.95), true, "答复")).unwrap();
    assert!(f.core.send(&ids[0], "答复", true).unwrap_err().contains("本人处理"));
    assert!(f.calls().is_empty() || !f.calls().contains("+messages-send"));

    // 把握够、不需要人：发出去，而且自动发的带 AI 角标（没有 --ai-tag=false）。
    f.core.update_record(&ids[1], patch(Some(0.65), false, "已确认，是 token 校验写反了。")).unwrap();
    assert!(f.core.send(&ids[1], "另一份草稿", true).unwrap_err().contains("原草稿"));
    let sent = f.core.send(&ids[1], "已确认，是 token 校验写反了。", true).unwrap();
    assert!(sent.auto && sent.status == status::SENT);
    let send = f.calls().lines().find(|l| l.contains("chat +messages-send")).unwrap().to_string();
    assert!(!send.contains("--ai-tag=false"), "automatic replies say they are automatic: {send}");

    // 每小时上限：到了就不再自动发，退回草稿等人。
    f.core.update_record(&ids[2], patch(Some(0.95), false, "第二条")).unwrap();
    assert!(f.core.send(&ids[2], "第二条", true).unwrap_err().contains("上限"));
    // 人工确认不受自动上限限制。
    assert!(f.core.send(&ids[2], "第二条", false).is_ok());

    // 群的详情开关即时影响 Rust 的发送判断。
    f.core.set_binding_mode("cidBound", model::MODE_DRAFT).unwrap();
    f.core.update_record(&ids[3], patch(Some(0.99), false, "第三条")).unwrap();
    assert!(f.core.send(&ids[3], "第三条", true).unwrap_err().contains("没有开启自动"));
    f.core.set_binding_mode("cidBound", model::MODE_AUTO).unwrap();
    // 重新打开直接发送后，只有自动回复限额会拦下这条。
    assert!(f.core.send(&ids[3], "第三条", true).unwrap_err().contains("上限"));
}

#[cfg(unix)]
#[test]
fn group_sessions_stay_with_their_group_and_authenticated_account() {
    let f = Fixture::new("owned-group-session");
    let mut config = Config { enabled: false, ..f.config() };
    config.bindings.push(model::Binding { conversation_id: "cidOther".into(), cwd: f.project.to_string_lossy().into_owned(), ..Default::default() });
    let config = f.core.save_config(config).unwrap();
    let first = &config.bindings[0].id;
    let second = &config.bindings[1].id;
    let session = "/sessions/group-a.jsonl";
    f.core.set_binding_session(first, session).unwrap();
    assert_eq!(f.core.status(true)["config"]["bindings"][0]["sessionPath"], session);
    assert!(f.core.set_binding_session(second, session).is_err());
    f.core.intake(incoming("old", "cidBound"));
    let id = f.core.inbox()[0].id.clone();
    f.core.save_config(Config { profile: "test-corp:other-user".into(), ..f.core.config() }).unwrap();
    assert_eq!(f.core.status(true)["config"]["bindings"][0]["sessionPath"], "");
    assert!(f.core.set_binding_session(first, session).is_err());
    assert!(f.core.update_record(&id, RecordPatch { status: Some(status::RUNNING.into()), ..Default::default() }).is_err());
}

#[test]
fn personal_semantic_setting_survives_restart_and_only_takes_effect_after_a_successful_save() {
    let f = Fixture::new("personal-semantic-setting");
    let config = f.core.save_config(Config { enabled: false, ..f.config() }).unwrap();
    let enabled = Config { hindsight_personal: true, ..config.clone() };
    f.core.save_config(enabled.clone()).unwrap();
    let reopened = Core::new(f.dir.clone(), f.sink.clone());
    assert_eq!(reopened.config(), enabled);
    assert!(!enabled.bindings[0].hindsight);
    let blocked = block_next_write(&f.dir.join("dingtalk.json"));
    assert!(reopened.save_config(config).is_err());
    assert_eq!(reopened.config(), enabled);
    drop(blocked);
    assert_eq!(read_json::<Config>(&f.dir.join("dingtalk.json")), enabled);
}

#[cfg(unix)]
#[test]
fn changing_a_group_reply_mode_writes_only_that_group_and_keeps_state_on_write_error() {
    let f = Fixture::new("group-mode");
    let mut config = Config { enabled: false, ..f.config() };
    config.bindings.push(model::Binding {
        conversation_id: "cidOther".into(),
        cwd: f.project.to_string_lossy().into_owned(),
        ..model::Binding::default()
    });
    let config = f.core.save_config(config).unwrap();
    f.core.set_binding_session(&config.bindings[0].id, "/tmp/current-session.jsonl").unwrap();
    let before = f.core.config();
    let updated = f.core.set_binding_mode("cidBound", model::MODE_DRAFT).unwrap();
    assert_eq!(updated.mode, model::MODE_DRAFT);
    let mut expected = before.clone();
    expected.bindings[0].mode = model::MODE_DRAFT.into();
    assert_eq!(f.core.config(), expected);
    let reopened = Core::new(f.dir.clone(), f.sink.clone());
    assert_eq!(reopened.config(), expected);

    assert!(f.core.set_binding_mode("missing-group", model::MODE_AUTO).is_err());
    assert!(f.core.set_binding_mode("cidBound", "unknown").is_err());
    let blocked = block_next_write(&f.dir.join("dingtalk.json"));
    assert!(f.core.set_binding_mode("cidBound", model::MODE_AUTO).is_err());
    assert_eq!(f.core.config(), expected);
    drop(blocked);
}

#[cfg(unix)]
#[test]
fn a_failed_send_is_recorded_and_the_retry_uses_a_fresh_idempotency_key() {
    let f = Fixture::new("retry");
    f.core.save_config(Config { enabled: false, ..f.config() }).unwrap();
    f.core.intake(incoming("m1", "cidBound"));
    let id = f.core.inbox()[0].id.clone();

    f.flag("send-fails", true);
    let error = f.core.send(&id, "答复", false).unwrap_err();
    assert!(error.contains("群不存在"), "dws's own sentence is shown: {error}");
    let record = f.core.inbox().into_iter().find(|r| r.id == id).unwrap();
    assert_eq!(record.status, status::FAILED);
    assert_eq!(record.attempts, 1);
    assert!(record.error.contains("群不存在"));

    f.flag("send-fails", false);
    assert_eq!(f.core.send(&id, "答复", false).unwrap().status, status::SENT);
    let calls = f.calls();
    assert!(calls.contains(&format!("--idempotency-key orbit-dingtalk-{id} ")) || calls.contains(&format!("--idempotency-key orbit-dingtalk-{id}\n")) || calls.contains(&format!("orbit-dingtalk-{id} --")));
    assert!(calls.contains(&format!("orbit-dingtalk-{id}-r2")), "DingTalk rejects a reused key, so a retry gets a new one: {calls}");
}

#[cfg(unix)]
#[test]
fn a_duplicate_key_rejection_is_explained_as_possibly_already_delivered() {
    let f = Fixture::new("dup");
    f.core.save_config(Config { enabled: false, ..f.config() }).unwrap();
    f.core.intake(incoming("m1", "cidBound"));
    let id = f.core.inbox()[0].id.clone();
    f.flag("send-duplicate", true);
    let error = f.core.send(&id, "答复", false).unwrap_err();
    assert!(error.contains("可能已经发出"), "{error}");
}

#[cfg(unix)]
#[test]
fn a_group_with_no_project_cannot_be_replied_to() {
    let f = Fixture::new("unbound-send");
    f.core.save_config(Config { enabled: false, ..f.config() }).unwrap();
    f.core.intake(incoming("m9", "cidStranger"));
    let id = f.core.inbox()[0].id.clone();
    assert!(f.core.send(&id, "答复", false).unwrap_err().contains("没有绑定"));
}

#[cfg(unix)]
#[test]
fn group_history_is_fetched_for_context_without_the_triggering_message() {
    let f = Fixture::new("context");
    f.core.save_config(Config { enabled: false, ..f.config() }).unwrap();
    std::fs::write(
        f.dir.join("history.json"),
        r#"{"messages":[
            {"messageId":"m3","senderName":"王五","text":"@我 看下","createTime":"2027-01-15 08:03:00"},
            {"messageId":"m2","senderName":"李四","text":"线上报 500","createTime":"2027-01-15 08:02:00"},
            {"messageId":"m1","senderName":"张三","text":"早上好","createTime":"2027-01-15 08:01:00"}]}"#,
    )
    .unwrap();
    let context = f.core.context("cidBound", 5, "m3").unwrap();
    assert_eq!(context.iter().map(|m| m.sender.as_str()).collect::<Vec<_>>(), ["张三", "李四"]);
    assert!(f.calls().contains("chat +chat-messages --group cidBound --limit 6 -f json"), "{}", f.calls());
    assert!(f.core.context("cidBound", 0, "").unwrap().is_empty(), "0 means do not fetch");
}

#[cfg(unix)]
#[test]
fn an_at_everyone_message_is_kept_for_you_but_not_drafted() {
    let f = Fixture::new("at-all");
    f.core.save_config(Config { enabled: false, ..f.config() }).unwrap();
    let mut broadcast = incoming("m1", "cidBound");
    broadcast.at_all = true;
    f.core.intake(broadcast);
    let record = &f.core.inbox()[0];
    assert_eq!(record.status, status::NEEDS_YOU);
    assert!(record.needs_human && record.notes[0].contains("所有人"));
    assert!(f.sink.messages.lock().unwrap().is_empty(), "no session is opened for a broadcast");
}

#[cfg(unix)]
#[test]
fn a_busy_group_is_rate_limited_by_runs_per_hour() {
    let f = Fixture::new("runs");
    let mut config = f.config();
    config.enabled = false;
    config.max_runs_per_hour = 2;
    f.core.save_config(config).unwrap();
    for n in 1..=4 {
        f.core.intake(incoming(&format!("m{n}"), "cidBound"));
    }
    let statuses: Vec<String> = {
        let mut records = f.core.inbox();
        records.sort_by(|a, b| a.message_id.cmp(&b.message_id));
        records.into_iter().map(|r| r.status).collect()
    };
    assert_eq!(statuses, [status::QUEUED, status::QUEUED, status::IGNORED, status::IGNORED]);
    assert_eq!(f.sink.messages.lock().unwrap().len(), 2, "a spammed @ does not burn tokens past the cap");
}

#[cfg(unix)]
#[test]
fn state_survives_a_restart_and_unfinished_work_is_sorted_out() {
    let f = Fixture::new("restart");
    let mut config = f.config();
    config.enabled = false;
    f.core.save_config(config).unwrap();
    f.core.intake(incoming("fresh", "cidBound"));
    let binding_id = f.core.config().bindings[0].id.clone();
    f.core.set_binding_session(&binding_id, "/sessions/group.jsonl").unwrap();
    {
        let mut inner = f.core.lock();
        let mut running = inner.inbox[0].clone();
        running.id = "running".into();
        running.event_key = "running".into();
        running.status = status::RUNNING.into();
        let mut stale = inner.inbox[0].clone();
        stale.id = "stale".into();
        stale.event_key = "stale".into();
        stale.status = status::QUEUED.into();
        stale.created_at = now_ms() - 3_600_000;
        inner.inbox.push(running);
        inner.inbox.push(stale);
        f.core.persist_inbox(&mut inner);
    }

    let reopened = Core::new(f.dir.clone(), Arc::new(TestSink::default()));
    assert_eq!(reopened.config().bindings[0].session_path, "/sessions/group.jsonl", "the group keeps its session");
    let find = |id: &str| reopened.inbox().into_iter().find(|r| r.id == id).unwrap();
    assert_eq!(find("running").status, status::FAILED, "work cut short by the exit is a failure, not stuck forever");
    assert!(find("running").error.contains("退出"));
    assert_eq!(find("stale").status, status::IGNORED, "too old to answer after a restart");
    let fresh = reopened.inbox().into_iter().find(|r| r.message_id == "fresh").unwrap();
    assert_eq!(fresh.status, status::QUEUED, "a fresh one waits for the webview to pick it up");
}

#[cfg(unix)]
#[test]
fn an_invalid_config_is_refused_and_changes_nothing() {
    let f = Fixture::new("invalid");
    f.core.save_config(Config { enabled: false, ..f.config() }).unwrap();
    let mut bad = f.config();
    bad.bindings[0].cwd = "/no/such/project".into();
    assert!(f.core.save_config(bad).is_err());
    assert_eq!(f.core.config().bindings[0].cwd, f.project.to_string_lossy(), "the stored config is untouched");
    assert_eq!(f.state(), "stopped");
}

#[cfg(unix)]
#[test]
fn status_reports_dws_login_listener_and_what_is_waiting() {
    let f = Fixture::new("status");
    f.core.save_config(Config { enabled: false, ..f.config() }).unwrap();
    f.core.intake(incoming("m1", "cidBound"));
    f.core.intake(incoming("m2", "cidStranger"));
    let id = f.core.inbox().into_iter().find(|r| r.message_id == "m1").unwrap().id;
    f.core.update_record(&id, RecordPatch { status: Some(status::DRAFTED.into()), draft: Some("草稿".into()), ..RecordPatch::default() }).unwrap();

    let value = f.core.status(true);
    assert_eq!(value["dws"]["installed"], true);
    assert_eq!(value["dws"]["version"], "v9.9.9");
    assert_eq!(value["auth"]["authenticated"], true);
    assert_eq!(value["auth"]["who"], "我 · 测试公司");
    assert_eq!(value["listener"]["state"], "stopped");
    assert_eq!(value["counts"]["waiting"], 1);
    assert_eq!(value["counts"]["unbound"], 1);
    assert_eq!(value["config"]["bindings"][0]["conversationId"], "cidBound");

    let missing = {
        let mut config = f.core.config();
        config.dws_path = "/no/such/dws".into();
        f.core.save_config(config).unwrap();
        f.core.status(true)
    };
    assert_eq!(missing["dws"]["installed"], false);
    assert!(missing["dws"]["error"].as_str().unwrap().contains("不存在"));
}

#[cfg(unix)]
#[test]
fn login_runs_dws_auth_login_and_reports_the_outcome() {
    let f = Fixture::new("login");
    f.core.save_config(Config { enabled: false, profile: "corp-alias".into(), ..f.config() }).unwrap();
    f.core.start_login().unwrap();
    wait_until("login finished", 10, || f.core.lock().login.state == "ok");
    assert!(f.calls().contains("--profile corp-alias auth login"));
    assert!(f.core.start_login().is_ok(), "can log in again after it finished");
}

#[cfg(unix)]
#[test]
fn concurrent_sends_reserve_the_hourly_slot_and_protect_the_receipt() {
    let f = Fixture::new("auto-reserve");
    f.core.save_config(Config { enabled: false, max_replies_per_hour: 1, ..f.config() }).unwrap();
    let ready = |id| {
        let row = claim(&f.core, incoming(id, "cidBound"));
        f.core.update_record(&row.id, RecordPatch { status: Some(status::DRAFTED.into()), draft: Some("答复".into()), confidence: Some(0.9), ..Default::default() }).unwrap().id
    };
    let first = ready("m1");
    let other = ready("m2");
    let core = f.core.clone();
    let id = first.clone();
    f.flag("hold-send", true);
    let sending = thread::spawn(move || core.send(&id, "答复", true));
    wait_until("send started", 5, || f.dir.join("send-started").exists());
    let reserved = f.core.send(&other, "答复", true);
    let remove = f.core.remove_record(&first);
    let ignore = f.core.update_record(&first, RecordPatch { status: Some(status::IGNORED.into()), ..Default::default() });
    let cleared = f.core.clear_inbox(true).unwrap();
    f.flag("hold-send", false);
    let sent = sending.join().unwrap().unwrap();
    assert!(reserved.unwrap_err().contains("上限"));
    assert!(remove.is_err() && ignore.is_err());
    assert_eq!(cleared, 1);
    assert_eq!(sent.status, status::SENT);
    assert_eq!(f.calls().matches("+messages-send").count(), 1);
    f.core.clear_inbox(true).unwrap();
    let reopened = Core::new(f.dir.clone(), f.sink.clone());
    for replay in ["m1", &sent.reply_message_id] { reopened.intake(incoming(replay, "cidBound")); }
    assert!(reopened.inbox().is_empty(), "a replay and our own echo are recognized from the ledger after restart");
}

#[cfg(unix)]
#[test]
fn clearing_the_inbox_with_memory_off_preserves_hourly_limits_after_restart() {
    let f = Fixture::new("hourly-window");
    f.core.save_config(Config { enabled: false, memory: false, max_runs_per_hour: 2, max_replies_per_hour: 1, ..f.config() }).unwrap();
    let ready = |core: &Arc<Core>, id: &str| {
        let row = claim(core, incoming(id, "cidBound"));
        core.update_record(&row.id, RecordPatch { status: Some(status::DRAFTED.into()), draft: Some("答复".into()), confidence: Some(0.9), ..Default::default() }).unwrap().id
    };
    let row = ready(&f.core, "first");
    f.core.send(&row, "答复", true).unwrap();
    assert_eq!(f.core.clear_inbox(true).unwrap(), 1);
    let reopened = Core::new(f.dir.clone(), f.sink.clone());
    let next = ready(&reopened, "next");
    assert!(reopened.send(&next, "答复", true).unwrap_err().contains("上限"));
    reopened.intake(incoming("third", "cidBound"));
    assert_eq!(reopened.inbox().iter().find(|r| r.message_id == "third").unwrap().status, status::IGNORED);
    let mut state = reopened.lock();
    let binding = state.config.bindings[0].id.clone();
    state.rates.expire(now_ms() + rates::HOUR_MS + 1);
    assert_eq!(state.rates.runs(&binding, now_ms()) + state.rates.sent(&binding, now_ms()), 0);
    assert!(state.memory.is_empty());
}

#[cfg(unix)]
#[test]
fn ignoring_and_reclaiming_a_record_invalidates_the_previous_worker() {
    let f = Fixture::new("ignore-old-run");
    f.core.save_config(Config { enabled: false, ..f.config() }).unwrap();
    let old = claim(&f.core, incoming("m1", "cidBound"));
    let patch = |state: &str| RecordPatch { status: Some(state.into()), ..Default::default() };
    let stale = |state| RecordPatch { expected_draft_run: Some(old.draft_run.clone()), ..patch(state) };
    assert!(f.core.update_record(&old.id, patch(status::RUNNING)).is_err());
    f.core.update_record(&old.id, patch(status::IGNORED)).unwrap();
    assert!(f.core.update_record(&old.id, stale(status::DRAFTED)).is_err());
    assert!(f.core.update_record(&old.id, stale(status::FAILED)).is_err());
    f.core.update_record(&old.id, patch(status::QUEUED)).unwrap();
    let new = f.core.update_record(&old.id, patch(status::RUNNING)).unwrap();
    assert_ne!(old.draft_run, new.draft_run);
    assert!(f.core.update_record(&old.id, stale(status::DRAFTED)).is_err());
    let attach = |run: &str| RecordPatch { expected_draft_run: Some(run.into()), session_path: Some("/sessions/current".into()), ..Default::default() };
    assert!(f.core.update_record(&old.id, attach(&old.draft_run)).is_err());
    f.core.update_record(&new.id, attach(&new.draft_run)).unwrap();
    assert_eq!(f.core.config().bindings[0].session_path, "/sessions/current");
    assert!(f.core.update_record(&new.id, patch(status::SENT)).is_err());
    assert!(!f.calls().contains("+messages-send"));
}

#[cfg(unix)]
#[test]
fn account_selection_applies_to_groups_logout_and_listener_startup() {
    let f = Fixture::new("exact-owner");
    f.core.save_config(Config { enabled: false, profile: "corp-alias".into(), ..f.config() }).unwrap();
    assert!(f.core.groups(Some("different:account")).is_err());
    assert!(f.core.groups(Some(OWNER)).is_ok());
    assert!(f.core.logout(Some("test-corp:other-user")).is_err());
    f.core.logout(Some(OWNER)).unwrap();
    let calls = f.calls();
    assert!(calls.contains("--profile test-corp:test-user chat +my-groups"));
    assert!(calls.contains("--profile test-corp:test-user auth logout --yes"));
    f.flag("auth-unknown", true);
    assert!(f.core.logout(None).is_err());
    f.core.save_config(Config { enabled: true, ..f.core.config() }).unwrap();
    wait_until("unattributed login", 5, || f.state() == "error");
    assert_eq!(f.calls().matches("auth logout").count(), 1);
    assert!(!f.calls().contains("event consume"));
}

#[test]
fn restart_backoff_grows_then_caps() {
    assert_eq!((1..=9).map(backoff_seconds).collect::<Vec<_>>(), [1, 2, 4, 8, 16, 32, 60, 60, 60]);
}

#[test]
fn the_error_line_picks_the_most_recent_sentence_that_looks_like_a_failure() {
    assert_eq!(error_line("starting\nWarn: slow\nError: token expired\nretrying\n").as_deref(), Some("Error: token expired"));
    assert_eq!(error_line("all good\nnothing wrong"), None);
}

#[test]
fn a_zero_exit_with_success_false_is_still_a_failure() {
    assert!(stdout_reports_failure(r#"{"success":false,"error":{"message":"x"}}"#));
    assert!(!stdout_reports_failure(r#"{"success":true}"#));
    assert!(!stdout_reports_failure("ok"));
}

#[cfg(unix)]
#[test]
fn the_agent_decides_what_is_worth_answering_and_remembering() {
    let f = Fixture::new("agent-judged");
    f.core.save_config(f.config()).unwrap();
    f.core.status(true);
    // 来话不再靠词表拦：一句「收到」也进队列，由起草会话判断；agent 判为 ignore 就记为已忽略、不发。
    let mut ack = incoming("j1", "cidBound");
    ack.text = "@我 收到".into();
    f.core.intake(ack);
    assert_eq!(f.core.inbox()[0].status, status::QUEUED);
    let id = f.core.inbox()[0].id.clone();
    let ignored = f.core.update_record(&id, RecordPatch { status: Some(status::IGNORED.into()), memory_worth: Some(false), notes: Some(vec!["agent 判断不用回复：只是确认".into()]), ..Default::default() }).unwrap();
    assert_eq!(ignored.status, status::IGNORED);
    assert_eq!(ignored.memory_worth, Some(false));
    assert!(f.core.send(&id, "不客气", true).unwrap_err().contains("已忽略"));

    // agent 说值得记（或没说）的照常进账本；说不记的不进。
    let mut q = incoming("m1", "cidBound");
    q.text = "登录接口 500 了怎么回事".into();
    f.core.intake(q);
    let m1 = f.core.inbox().iter().find(|r| r.message_id == "m1").unwrap().id.clone();
    f.core.update_record(&m1, RecordPatch { status: Some(status::DRAFTED.into()), draft: Some("是校验写反了".into()), confidence: Some(0.9), memory_worth: Some(true), ..Default::default() }).unwrap();
    f.core.send(&m1, "是校验写反了", false).unwrap();
    assert!(f.core.lock().memory.iter().any(|e| e.id == m1), "worth keeping: in the ledger");
    let mut g = incoming("m2", "cidBound");
    g.text = "你好".into();
    f.core.intake(g);
    let m2 = f.core.inbox().iter().find(|r| r.message_id == "m2").unwrap().id.clone();
    f.core.update_record(&m2, RecordPatch { status: Some(status::DRAFTED.into()), draft: Some("你好，有什么可以帮你".into()), confidence: Some(0.9), memory_worth: Some(false), ..Default::default() }).unwrap();
    f.core.send(&m2, "你好，有什么可以帮你", false).unwrap();
    assert!(!f.core.lock().memory.iter().any(|e| e.id == m2), "the agent said skip: not in the ledger");

    // 整理：agent 列出要删的 id，账本按范围删，别的群 / 账号的不动。
    let binding_id = f.core.lock().config.bindings[0].id.clone();
    let entries = f.core.memory_entries(&binding_id).unwrap();
    assert_eq!(entries.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(), [m1.as_str()]);
    assert_eq!(f.core.forget_memory(&binding_id, &[m1.clone(), "not-here".into()]).unwrap(), 1);
    assert!(f.core.memory_entries(&binding_id).unwrap().is_empty());
}

#[cfg(unix)]
#[test]
fn a_self_mention_is_answered_like_any_other_but_never_echoes_back() {
    let f = Fixture::new("self-mention");
    f.core.save_config(Config { enabled: false, ..f.config() }).unwrap();
    // 登录态缓存下来：登录人叫「我」。
    f.core.status(true);
    let mut own = incoming("m1", "cidBound");
    own.sender = "我".into();
    own.sender_id = "me".into();
    f.core.intake(own);
    assert_eq!(f.core.inbox().len(), 1, "your own @ is processed like anyone else's");
    let id = f.core.inbox()[0].id.clone();

    let sent = f.core.send(&id, "收到", false).unwrap();
    assert_eq!(sent.status, status::SENT);
    assert!(sent.notes.iter().any(|note| note.contains("没有 @ 回去")), "{:?}", sent.notes);
    let call = f.calls().lines().find(|line| line.contains("chat +messages-send")).unwrap().to_string();
    assert!(!call.contains("--at-open-dingtalk-ids") && !call.contains("<@me>"), "the reply does not mention you back: {call}");

    // 我们发出去的那条（id sent-1）要是又触发了 @ 事件，按消息 id 跳过。
    let mut echo = incoming("sent-1", "cidBound");
    echo.sender = "我".into();
    echo.text = "<@me> 收到".into();
    f.core.intake(echo);
    assert_eq!(f.core.inbox().len(), 1, "the echo of our own reply is not a new request");
    // 别人的 @ 照常处理，且回复时 @ 对方。
    let other_id = {
        let mut other = incoming("m2", "cidBound");
        other.sender = "张三".into();
        f.core.intake(other);
        f.core.inbox().into_iter().find(|record| record.message_id == "m2").unwrap().id
    };
    f.core.send(&other_id, "答复", false).unwrap();
    let call = f.calls().lines().filter(|line| line.contains("chat +messages-send")).last().unwrap().to_string();
    assert!(call.contains("--at-open-dingtalk-ids u1") && call.contains("<@u1>"), "{call}");
}

#[cfg(unix)]
#[test]
fn attachments_are_sent_as_their_own_file_messages_after_the_text() {
    let f = Fixture::new("attach");
    f.core.save_config(Config { enabled: false, ..f.config() }).unwrap();
    f.core.intake(incoming("m1", "cidBound"));
    let id = f.core.inbox()[0].id.clone();
    f.core.send(&id, "报告在附件里", false).unwrap();

    let report = f.project.join("报告.pdf");
    std::fs::write(&report, b"%PDF-1.7 fixture").unwrap();
    let sent = f.core.send_files(&id, &[report.to_string_lossy().into_owned()]).unwrap();
    assert_eq!(sent.attachments, vec!["报告.pdf".to_string()]);
    assert!(sent.notes.iter().any(|note| note.contains("已发送附件：报告.pdf")), "notes: {:?}", sent.notes);
    assert_eq!(sent.reply, "报告在附件里", "the text reply is untouched");

    let calls = f.calls();
    let file_call = calls
        .lines()
        .find(|line| line.contains("+messages-send") && line.contains("--msg-type file"))
        .expect("dws was asked to send a file");
    assert!(file_call.contains("--file=报告.pdf"), "only the name: dws rejects paths outside its cwd: {file_call}");
    assert!(!file_call.contains(&*f.project.to_string_lossy()), "no absolute path reaches dws: {file_call}");
    assert!(file_call.contains("--group cidBound") && file_call.contains("--as user"), "{file_call}");
    assert!(file_call.contains(&format!("--idempotency-key orbit-dingtalk-{id}-file1")), "{file_call}");
    assert!(!file_call.contains("--wait-delivery"), "files have no delivery receipt: {file_call}");
    // 文件消息与正文互斥：文本那条不能把文件塞进去，附件也不能重复发一遍正文。
    assert_eq!(calls.matches("--msg-type file").count(), 1);
    assert_eq!(calls.matches("--markdown=").count(), 1);
}

#[cfg(unix)]
#[test]
fn an_attachment_that_cannot_be_shared_is_refused_before_dws_sees_it() {
    let f = Fixture::new("attach-reject");
    f.core.save_config(Config { enabled: false, ..f.config() }).unwrap();
    f.core.intake(incoming("m1", "cidBound"));
    let id = f.core.inbox()[0].id.clone();
    f.core.send(&id, "先把正文发出去", false).unwrap();

    assert!(f.core.send_files(&id, &[]).unwrap_err().contains("没有选择附件"));
    assert!(f.core.send_files(&id, &["/no/such/report.pdf".into()]).unwrap_err().contains("附件不可读"));
    let directory = f.project.join("folder");
    std::fs::create_dir_all(&directory).unwrap();
    assert!(f.core.send_files(&id, &[directory.to_string_lossy().into_owned()]).unwrap_err().contains("不是可以发送的文件"));

    let many = (1..=6)
        .map(|index| {
            let path = f.project.join(format!("part-{index}.txt"));
            std::fs::write(&path, b"x").unwrap();
            path.to_string_lossy().into_owned()
        })
        .collect::<Vec<_>>();
    assert!(f.core.send_files(&id, &many).unwrap_err().contains("最多附带 5 个附件"));
    assert!(!f.calls().contains("--msg-type file"), "nothing was sent: {}", f.calls());

    // 群里发不出去时记下失败，但不假装成功。
    std::fs::write(f.project.join("ok.txt"), b"hello").unwrap();
    f.flag("send-fails", true);
    let error = f.core.send_files(&id, &[f.project.join("ok.txt").to_string_lossy().into_owned()]).unwrap_err();
    assert!(error.contains("附件发送失败"), "{error}");
    let record = f.core.inbox()[0].clone();
    assert!(record.attachments.is_empty(), "nothing was delivered: {record:#?}");
    assert!(record.error.contains("附件发送失败"), "{}", record.error);
}

#[cfg(unix)]
#[test]
fn progress_ack_sends_once_preserves_running_status_respects_mode_and_allows_final_delivery() {
    let f = Fixture::new("progress-ack");
    let mut cfg = f.config();
    cfg.enabled = true;
    cfg.mode = "draft".into();
    cfg.bindings[0].allow_auto_develop = Some(false);
    cfg = f.core.save_config(cfg).unwrap();

    f.core.intake(incoming("ack-1", "cidBound"));
    let claimed = f.core.claim_frontend(&[], &[]).unwrap().expect("claimed");
    let run = claimed.draft_run.clone();
    assert_eq!(claimed.status, status::RUNNING);

    // 1. In manual-confirm (draft) mode, progress ack is silently skipped and dws send is never called.
    assert!(!f.core.send_progress_ack(&claimed.id, "收到，正在处理").unwrap());
    assert!(!f.calls().contains("orbit-dingtalk-ack-"), "draft mode must never auto-send ack: {}", f.calls());

    // 2. In auto mode, an orbit_only dev task with allow_auto_develop=false must NOT promise work started.
    cfg.mode = MODE_AUTO.into();
    f.core.save_config(cfg.clone()).unwrap();
    f.core.update_record(&claimed.id, RecordPatch { expected_draft_run: Some(run.clone()), orbit_only: Some(true), ..Default::default() }).unwrap();
    assert!(!f.core.send_progress_ack(&claimed.id, "收到，已开单").unwrap());
    assert!(!f.calls().contains("orbit-dingtalk-ack-"), "disabled allow_auto_develop must not send dev ack: {}", f.calls());

    // 3. With auto mode + allow_auto_develop=true, progress ack sends ONCE with independent idempotency key,
    //    preserves RUNNING status & draft_run, records self_sent, and blocks a second duplicate ack.
    cfg.bindings[0].allow_auto_develop = Some(true);
    f.core.save_config(cfg).unwrap();
    assert!(f.core.send_progress_ack(&claimed.id, "你说得对，!750 漏了录屏，我这就回到原工作树补录并更新 MR。").unwrap());
    let after_ack = f.core.inbox().into_iter().find(|r| r.id == claimed.id).unwrap();
    assert_eq!(after_ack.status, status::RUNNING, "ack must be non-terminal");
    assert_eq!(after_ack.draft_run, run, "ack must preserve active draft_run");
    assert!(after_ack.ack_sent);
    assert!(after_ack.notes.iter().any(|n| n.contains("已同步发出受理回执")));
    assert!(f.calls().contains(&format!("orbit-dingtalk-ack-{}", claimed.id)));

    // Calling send_progress_ack a second time on the same record is strictly a no-op (at-most-once).
    assert!(!f.core.send_progress_ack(&claimed.id, "重复回执").unwrap());
    assert_eq!(f.calls().matches(&format!("orbit-dingtalk-ack-{}", claimed.id)).count(), 1);

    // 4. Final delivery later succeeds normally with its own idempotency key and transitions to SENT.
    f.core.update_record(&claimed.id, RecordPatch {
        expected_draft_run: Some(run),
        status: Some(status::DRAFTED.into()),
        orbit_only: Some(false),
        needs_human: Some(false),
        confidence: Some(0.92),
        draft: Some("录屏已补齐并更新到 MR !750。".into()),
        ..Default::default()
    }).unwrap();
    let final_sent = f.core.send(&claimed.id, "录屏已补齐并更新到 MR !750。", true).unwrap();
    assert_eq!(final_sent.status, status::SENT);
    assert!(f.calls().contains(&format!("orbit-dingtalk-{}", claimed.id)));

    // 5. Child subtasks of multi_dispatch (parent_id non-empty) never emit individual acks.
    f.core.intake(incoming("ack-child", "cidBound"));
    let child = f.core.claim_frontend(&[], &[]).unwrap().expect("claimed child");
    {
        let mut inner = f.core.lock();
        let row = inner.inbox.iter_mut().find(|r| r.id == child.id).unwrap();
        row.parent_id = claimed.id.clone();
    }
    assert!(!f.core.send_progress_ack(&child.id, "子任务不该重复发回执").unwrap());
}

#[cfg(unix)]
#[test]
fn media_attachments_route_images_inline_videos_and_audio_natively_and_block_sensitive_agent_paths() {
    let f = Fixture::new("media-pipeline");
    let mut cfg = f.config();
    cfg.enabled = true;
    cfg.mode = MODE_AUTO.into();
    f.core.save_config(cfg).unwrap();
    f.core.intake(incoming("media-1", "cidBound"));
    let id = f.core.inbox()[0].id.clone();
    f.core.send(&id, "请看截图和录屏", false).unwrap();

    let shot = f.project.join("after.png");
    let video = f.project.join("demo.mp4");
    let audio = f.project.join("voice.mp3");
    let doc = f.project.join("report.pdf");
    std::fs::write(&shot, b"\x89PNG\r\n\x1a\npng").unwrap();
    std::fs::write(&video, b"\x00\x00\x00\x18ftypmp42").unwrap();
    std::fs::write(&audio, b"ID3audio").unwrap();
    std::fs::write(&doc, b"%PDF-1.7").unwrap();

    let sent = f
        .core
        .send_files(
            &id,
            &[
                shot.to_string_lossy().into_owned(),
                video.to_string_lossy().into_owned(),
                audio.to_string_lossy().into_owned(),
                doc.to_string_lossy().into_owned(),
            ],
        )
        .unwrap();
    assert_eq!(sent.attachments, vec!["after.png", "demo.mp4", "voice.mp3", "report.pdf"]);

    let calls = f.calls();
    assert!(calls.contains("--markdown=![after](<after.png>)"), "images send as inline markdown previews: {calls}");
    assert!(calls.contains("--msg-type video --file=demo.mp4"), "videos send with --msg-type video: {calls}");
    assert!(calls.contains("--msg-type audio --file=voice.mp3"), "audio sends with --msg-type audio: {calls}");
    assert!(calls.contains("--msg-type file --file=report.pdf"), "documents send with --msg-type file: {calls}");
    assert!(calls.contains(&format!("--idempotency-key orbit-dingtalk-{id}-file4")));

    // Agent automated upload: relative path inside project succeeds and increments idempotency offset cleanly!
    let rel_dir = f.project.join("shots");
    std::fs::create_dir_all(&rel_dir).unwrap();
    std::fs::write(rel_dir.join("switch.mp4"), b"\x00\x00\x00\x18ftypmp42").unwrap();
    let after_agent = f
        .core
        .send_agent_files(&id, &["shots/switch.mp4".into()], &[])
        .unwrap();
    assert_eq!(after_agent.attachments.last().map(String::as_str), Some("switch.mp4"));
    assert!(f.calls().contains(&format!("--idempotency-key orbit-dingtalk-{id}-file5")));

    // Agent automated upload MUST hard-block sensitive files (.env, .pem, .git/config) and out-of-workspace files.
    let env_file = f.project.join(".env");
    std::fs::write(&env_file, b"SECRET=1").unwrap();
    let err_env = f
        .core
        .send_agent_files(&id, &[env_file.to_string_lossy().into_owned()], &[])
        .unwrap_err();
    assert!(err_env.contains("安全策略禁止"), "{err_env}");

    let key_file = f.project.join("prod.pem");
    std::fs::write(&key_file, b"-----BEGIN PRIVATE KEY-----").unwrap();
    let err_key = f
        .core
        .send_agent_files(&id, &[key_file.to_string_lossy().into_owned()], &[])
        .unwrap_err();
    assert!(err_key.contains("安全策略禁止"), "{err_key}");

    // Mid-turn reply with media files in auto mode delivers text + video cleanly!
    f.core.intake(incoming("media-target", "cidBound"));
    let target = f.core.claim_frontend(&[], &[]).unwrap().unwrap();
    f.core.intake(incoming("media-steer", "cidBound"));
    let steered = f.core.claim_frontend(&[], &[]).unwrap().unwrap();
    f.core.mark_steered(&steered.id, &steered.draft_run, &target.id, "追要录屏").unwrap();
    let mid = f
        .core
        .deliver_mid_turn_reply_with_files(
            &steered.id,
            &target.id,
            "刚录完视频，先发你看下：",
            Some(0.95),
            &["shots/switch.mp4".into()],
            &[],
        )
        .unwrap();
    assert_eq!(mid.delivered, "sent");
    assert_eq!(mid.sent_files, 1);
    assert_eq!(mid.record.attachments, vec!["switch.mp4"]);
    assert!(mid.record.pending_attachments.is_empty());
}
