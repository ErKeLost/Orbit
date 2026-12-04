//! 核心的端到端测试：用一个假的 `dws` shell 脚本，让监听循环真的起子进程、读它的
//! stdout/stderr、写磁盘、发出命令。脚本按目录里有没有某个文件来改变行为
//! （`consume-fails`、`send-fails`……），测试里改文件就能模拟掉线、发送失败。

use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};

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
    if [ -f "$D/send-fails" ]; then echo '{"success":false,"error":{"message":"群不存在"}}'; exit 1; fi
    if [ -f "$D/send-duplicate" ]; then echo "sendPersonalMessageByServerPush error: Request is repeated with uuid 'x'" 1>&2; exit 1; fi
    echo '{"success":true,"messageId":"sent-1"}' ;;
  *"chat +chat-messages"*) cat "$D/history.json" ;;
  *"auth status"*) echo '{"success":true,"authenticated":true,"userName":"我","corpName":"测试公司"}' ;;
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
        text: "登录接口 500 了".into(),
        quoted: String::new(),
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

    let draft = format!("原因在 {cwd}/src/auth.ts，token 校验写反了。密钥 sk-abcdefghijklmnopqrstuvwx 不要外传。\n```ts\nsecret code\n```\n本机 /Users/alice/.env 也有。");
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
    assert!(send.contains("--group cidBound"), "{send}");
    assert!(send.contains("--as user"), "sent as the user, not a bot: {send}");
    assert!(send.contains("--ai-tag=false"), "a reply the user confirmed carries no AI badge by default: {send}");
    assert!(send.contains(&format!("--idempotency-key orbit-dingtalk-{id}")), "{send}");
    assert!(send.contains("--at-open-dingtalk-ids u1") && send.contains("<@u1>"), "mentions the asker: {send}");
    assert!(send.trim_end().ends_with("--yes"), "{send}");
    assert!(!send.contains("alice") && !send.contains("sk-abc"), "the guard ran before dws saw the text: {send}");

    // 已经发出的，不能再发第二遍。
    assert!(f.core.send(&id, "再发一次", false).unwrap_err().contains("已经发出"));
    assert_eq!(f.calls().matches("+messages-send").count(), 1);
}

#[cfg(unix)]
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
            let deadline = Instant::now() + Duration::from_secs(4);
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

#[test]
fn hindsight_sync_recall_and_fallback_are_scoped_to_the_group_and_project() {
    let f = Fixture::new("scoped-memory");
    let (client, requests) = mock_hindsight(vec![
        (200, json!({"success": true})),
        (200, json!({"success": true})),
        (200, json!({"results": [
            {"text": "Wrong group", "document_id": "other-group"},
            {"text": "Previous project", "context": "orbit-dingtalk:old-project"},
            {"text": "Unapproved", "document_id": "auto"},
            {"text": "No local source", "document_id": "unknown"},
            {"text": "Current answer", "context": "orbit-dingtalk:own"}
        ]})),
        (503, json!({"detail": "not ready"})),
        (200, json!({"results": [{"text": "Other group's approved answer", "document_id": "other-group"}]})),
        (200, json!({"success": true})),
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
    };
    {
        let mut inner = core.lock();
        inner.config.bindings = ["cidBound", "cidOther"].into_iter().map(|group| model::Binding {
            id: format!("binding-{group}"), conversation_id: group.into(), cwd: cwd.clone(), hindsight: true,
            ..model::Binding::default()
        }).collect();
        inner.memory = vec![
            evidence("own", &cwd, "cidBound", false), evidence("auto", &cwd, "cidBound", true),
            evidence("other-group", &cwd, "cidOther", false), evidence("old-project", &old_cwd, "cidBound", false),
        ];
    }
    core.sync_hindsight_batch().unwrap();
    core.sync_hindsight_batch().unwrap();
    // Even a bad response and incorrect index IDs can't bypass the local source check.
    let own_bank = hindsight::bank_id(&cwd, "cidBound");
    core.lock().hindsight_index.get_mut(&own_bank).unwrap()
        .extend(["other-group", "old-project", "auto"].into_iter().map(str::to_string));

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
    assert_eq!(fallback.replies.len(), 2);
    assert!(fallback.replies.iter().all(|hit| hit.entry.belongs_to(&cwd, "cidBound")));

    let other = core.recall_for_draft(&claim("other-query", "cidOther"));
    assert_eq!(other.facts.iter().map(|f| f.source_id.as_str()).collect::<Vec<_>>(), ["other-group"]);

    // Rebinding invalidates an in-flight question in the old scope. A new question can only see the new project.
    core.lock().config.bindings[0].cwd = old_cwd.clone();
    let stale = core.recall_for_draft(&id);
    assert!(stale.facts.is_empty() && stale.replies.is_empty());
    core.sync_hindsight_batch().unwrap();
    let moved_id = claim("moved-query", "cidBound");
    let rebound = core.recall_for_draft(&moved_id);
    assert_eq!(rebound.facts.iter().map(|fact| fact.source_id.as_str()).collect::<Vec<_>>(), ["old-project"]);

    core.lock().config.bindings[0].hindsight = false;
    let local_only = core.recall_for_draft(&moved_id);
    assert_eq!(local_only.replies.iter().map(|hit| hit.entry.id.as_str()).collect::<Vec<_>>(), ["old-project"]);

    let requests = requests.join().unwrap();
    let other_bank = hindsight::bank_id(&cwd, "cidOther");
    let moved_bank = hindsight::bank_id(&old_cwd, "cidBound");
    let endpoint = |bank: &str, suffix: &str| format!("POST /v1/default/banks/{bank}/memories{suffix} HTTP/1.1");
    assert_eq!(requests[0].0, endpoint(&own_bank, ""));
    assert_eq!(requests[1].0, endpoint(&other_bank, ""));
    assert_eq!(requests[0].1["items"].as_array().unwrap().len(), 1);
    assert_eq!(requests[0].1["items"][0]["document_id"], "own");
    assert_eq!(requests[1].1["items"].as_array().unwrap().len(), 1);
    assert_eq!(requests[1].1["items"][0]["document_id"], "other-group");
    assert_eq!(requests[2].0, endpoint(&own_bank, "/recall"));
    assert_eq!(requests[3].0, endpoint(&own_bank, "/recall"));
    assert_eq!(requests[4].0, endpoint(&other_bank, "/recall"));
    assert_eq!(requests[5].0, endpoint(&moved_bank, ""));
    assert_eq!(requests[5].1["items"].as_array().unwrap().len(), 1);
    assert_eq!(requests[5].1["items"][0]["document_id"], "old-project");
    assert_eq!(requests[6].0, endpoint(&moved_bank, "/recall"));
}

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
    let patch = |confidence: Option<f64>, needs_human: bool| RecordPatch { confidence, needs_human: Some(needs_human), ..RecordPatch::default() };

    // 没有把握 / 把握不足 / agent 说要你本人处理：都不自动发。
    assert!(f.core.send(&ids[0], "答复", true).unwrap_err().contains("把握不足"));
    f.core.update_record(&ids[0], patch(Some(0.4), false)).unwrap();
    assert!(f.core.send(&ids[0], "答复", true).unwrap_err().contains("把握不足"));
    f.core.update_record(&ids[0], patch(Some(0.95), true)).unwrap();
    assert!(f.core.send(&ids[0], "答复", true).unwrap_err().contains("本人处理"));
    assert!(f.calls().is_empty() || !f.calls().contains("+messages-send"));

    // 把握够、不需要人：发出去，而且自动发的带 AI 角标（没有 --ai-tag=false）。
    f.core.update_record(&ids[1], patch(Some(0.95), false)).unwrap();
    let sent = f.core.send(&ids[1], "已确认，是 token 校验写反了。", true).unwrap();
    assert!(sent.auto && sent.status == status::SENT);
    let send = f.calls().lines().find(|l| l.contains("chat +messages-send")).unwrap().to_string();
    assert!(!send.contains("--ai-tag=false"), "automatic replies say they are automatic: {send}");

    // 每小时上限：到了就不再自动发，退回草稿等人。
    f.core.update_record(&ids[2], patch(Some(0.95), false)).unwrap();
    assert!(f.core.send(&ids[2], "第二条", true).unwrap_err().contains("上限"));
    // 人工确认不受自动上限限制。
    assert!(f.core.send(&ids[2], "第二条", false).is_ok());

    // 群的详情开关即时影响 Rust 的发送判断。
    f.core.set_binding_mode("cidBound", model::MODE_DRAFT).unwrap();
    f.core.update_record(&ids[3], patch(Some(0.99), false)).unwrap();
    assert!(f.core.send(&ids[3], "第三条", true).unwrap_err().contains("没有开启自动"));
    f.core.set_binding_mode("cidBound", model::MODE_AUTO).unwrap();
    // 重新打开直接发送后，只有自动回复限额会拦下这条。
    assert!(f.core.send(&ids[3], "第三条", true).unwrap_err().contains("上限"));
}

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
    std::fs::create_dir(f.dir.join("dingtalk.json.tmp")).unwrap();
    assert!(f.core.set_binding_mode("cidBound", model::MODE_AUTO).is_err());
    assert_eq!(f.core.config(), expected);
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
    f.core.save_config(Config { enabled: false, ..f.config() }).unwrap();
    f.core.start_login().unwrap();
    wait_until("login finished", 10, || f.core.lock().login.state == "ok");
    assert!(f.calls().contains("auth login"));
    assert!(f.core.start_login().is_ok(), "can log in again after it finished");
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
