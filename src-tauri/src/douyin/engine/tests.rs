//! 核心的端到端测试：用一个假的 `douyin-open-cli` 脚本，让轮询真的起子进程、读它的
//! 输出、写磁盘、发出事件。脚本按目录里有没有某个文件改变行为（`logged-in`、
//! `reply-fails`……），测试里改文件就能模拟登录、发送失败。

use super::*;
use crate::channels::MODE_DRAFT;

#[derive(Default)]
struct TestSink {
    messages: Mutex<Vec<Record>>,
    changes: std::sync::atomic::AtomicUsize,
}

impl Sink for TestSink {
    fn changed(&self) {
        self.changes.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    }

    fn message(&self, record: &Record) {
        self.messages.lock().unwrap().push(record.clone());
    }
}

const FAKE_CLI: &str = r#"#!/bin/bash
# bash 而不是 sh：macOS 的 /bin/sh 在 sleep 循环的间隙收到 SIGTERM 时有竞态。
D="__DIR__"
{ printf '%s\n' "$@" | tr '\n\r' '  '; echo; } >> "$D/calls.log"
case "$*" in
  "--version") echo "douyin-open-cli version 9.9.9" ;;
  "auth status"*)
    if [ -f "$D/logged-in" ]; then echo '{"ok":true,"data":{"logged_in":true,"credential_status":"valid","open_id":"ou-me","missing_scopes":[]}}';
    else echo '{"ok":true,"data":{"logged_in":false,"credential_status":"credentials_missing","missing_scopes":["douyin_comment_write"]}}'; fi ;;
  "auth login --begin")
    printf 'png' > "$D/qr.png"
    echo "{\"ok\":true,\"data\":{\"qr_image_path\":\"$D/qr.png\",\"verification_url\":\"https://v.example\",\"retry_after_seconds\":1,\"login_expires_at\":$(( ($(date +%s) + 120) * 1000 ))}}" ;;
  "auth login --complete")
    if [ -f "$D/login-confirmed" ]; then touch "$D/logged-in"; echo '{"ok":true,"data":{"logged_in":true}}';
    else echo '{"ok":true,"data":{"status":"pending"}}'; fi ;;
  "auth logout") rm -f "$D/logged-in"; echo '{"ok":true,"data":{}}' ;;
  "video list --count "*|[[:space:]]*"video list --count "*)
    if [ -f "$D/videos.json" ]; then cat "$D/videos.json"; else echo '{"ok":false,"error":{"code":"AUTH_REQUIRED","message":"请先登录","retryable":false}}'; exit 1; fi ;;
  "video text --video-id "*) echo '{"ok":true,"data":{"high_quality_text":"大家好，这是一条关于登录接口的视频"}}' ;;
  *"comment reply-list"*) echo '{"ok":true,"data":{"Comments":[{"CommentId":"5","Text":"我之前的回复","CreateTime":1796400000,"User":{"Nickname":"我"},"IsAuthor":true}]}}' ;;
  "comment list --video-id "*)
    id=""; prev=""; for a in "$@"; do [ "$prev" = "--video-id" ] && id="$a"; prev="$a"; done
    if [ -f "$D/comments-$id.json" ]; then cat "$D/comments-$id.json"; else echo '{"ok":true,"data":{"Comments":[]}}'; fi ;;
  "comment reply --video-id "*)
    if [ -f "$D/reply-fails" ]; then echo '{"ok":false,"error":{"code":"PERMISSION_DENIED","message":"没有回复权限","retryable":false,"log_id":"log-1"}}'; exit 1; fi
    if [ -f "$D/reply-unknown" ]; then echo '{"ok":false,"data":{"write_outcome":"WRITE_OUTCOME_UNKNOWN"},"error":{"code":"TIMEOUT","message":"上游超时"}}'; exit 1; fi
    echo '{"ok":true,"data":{"comment_id":"new"}}' ;;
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
        let dir = std::env::temp_dir().join(format!("orbit-douyin-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let project = dir.join("project");
        std::fs::create_dir_all(&project).unwrap();
        let script = dir.join("fake-cli");
        std::fs::write(&script, FAKE_CLI.replace("__DIR__", &dir.to_string_lossy())).unwrap();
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
            cli_path: self.dir.join("fake-cli").to_string_lossy().into_owned(),
            workspace: self.project.to_string_lossy().into_owned(),
            ..Config::default()
        }
    }

    fn write(&self, name: &str, body: &str) {
        std::fs::write(self.dir.join(name), body).unwrap();
    }

    fn flag(&self, name: &str, on: bool) {
        let path = self.dir.join(name);
        if on {
            std::fs::write(path, "").unwrap();
        } else {
            let _ = std::fs::remove_file(path);
        }
    }

    fn calls(&self) -> String {
        std::fs::read_to_string(self.dir.join("calls.log")).unwrap_or_default()
    }

    fn state(&self) -> String {
        self.core.lock().poller.state.clone()
    }

    fn seed_videos(&self) {
        self.write(
            "videos.json",
            r#"{"ok":true,"data":{"ItemList":[{"ItemId":7300000000000000001,"Title":"登录接口排障","CreateTime":1796400000},{"ItemId":7300000000000000002,"Title":"第二条"}]}}"#,
        );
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

fn comments_body(comments: &[(&str, &str, &str, bool, &str)]) -> String {
    let items: Vec<String> = comments
        .iter()
        .map(|(id, text, nick, is_author, parent)| {
            format!(r#"{{"CommentId":"{id}","Text":"{text}","CreateTime":{},"User":{{"Nickname":"{nick}"}},"IsAuthor":{is_author},"ReplyId":"{parent}"}}"#, crate::channels::now_ms() / 1000)
        })
        .collect();
    format!(r#"{{"ok":true,"data":{{"Comments":[{}]}}}}"#, items.join(","))
}

#[cfg(unix)]
#[test]
fn polling_turns_comments_into_inbox_records_and_announces_them() {
    let f = Fixture::new("poll");
    f.core.save_config(Config { enabled: false, ..f.config() }).unwrap();
    f.seed_videos();
    f.write("comments-7300000000000000001.json", &comments_body(&[("11", "这是怎么实现的？", "小王", false, ""), ("12", "我自己的评论", "我", true, ""), ("13", "回复的回复", "小李", false, "11"), ("14", "求教程", "小张", false, "")]));
    f.write("comments-7300000000000000002.json", &comments_body(&[("21", "第二条的评论", "小赵", false, "")]));

    let announced = f.core.poll_now().unwrap();
    assert_eq!(announced, 3, "own comments and replies-to-replies are left alone");
    wait_until("sink got the records", 5, || f.sink.messages.lock().unwrap().len() == 3);

    let mut inbox = f.core.inbox();
    inbox.sort_by(|a, b| a.message_id.cmp(&b.message_id));
    assert_eq!(inbox.len(), 3);
    let first = &inbox[0];
    assert_eq!((first.message_id.as_str(), first.conversation_id.as_str()), ("11", "7300000000000000001"));
    assert_eq!((first.sender.as_str(), first.text.as_str()), ("小王", "这是怎么实现的？"));
    assert_eq!(first.title, "登录接口排障", "the video title is learned from video list");
    assert_eq!(first.status, status::QUEUED);
    assert_eq!(first.cwd, f.project.to_string_lossy(), "an unbound video drafts in the workspace");
    assert_eq!(first.binding_id, "video:7300000000000000001");
    assert_eq!(first.source, SOURCE_DOUYIN);
    assert!(first.created_at > 0);
    assert_eq!(f.state(), "idle");
    assert!(f.calls().contains("comment list --video-id 7300000000000000001 --page-size 20 --page-token 0"), "{}", f.calls());

    // 再拉一次：同一条评论不会重复入箱。
    assert_eq!(f.core.poll_now().unwrap(), 0);
    assert_eq!(f.core.inbox().len(), 3);
}

#[cfg(unix)]
#[test]
fn bound_videos_use_their_project_and_each_video_has_its_own_rate_limit() {
    let f = Fixture::new("bound");
    let mut config = Config { enabled: false, ..f.config() };
    config.max_runs_per_hour = 1;
    config.bindings = vec![model::VideoBinding { item_id: "7300000000000000001".into(), title: "旧标题".into(), cwd: "/tmp".into(), ..model::VideoBinding::default() }];
    f.core.save_config(config).unwrap();
    f.seed_videos();
    f.write("comments-7300000000000000001.json", &comments_body(&[("11", "一", "甲", false, ""), ("12", "二", "乙", false, "")]));
    f.write("comments-7300000000000000002.json", &comments_body(&[("21", "三", "丙", false, "")]));
    f.core.poll_now().unwrap();

    let by = |id: &str| f.core.inbox().into_iter().find(|r| r.message_id == id).unwrap_or_else(|| panic!("no record {id}"));
    let bound = by("11");
    assert_eq!(bound.cwd, "/tmp", "a bound video drafts in its project");
    assert_eq!(bound.binding_id, f.core.config().bindings[0].id);
    assert_eq!(bound.title, "登录接口排障", "the poller's title wins over a stale one in the record");
    let limited = by("12");
    assert_eq!(limited.status, status::IGNORED);
    assert!(limited.notes[0].contains("超过 1 次"));
    assert_eq!(by("21").status, status::QUEUED, "the limit is per video");
    assert_eq!(f.sink.messages.lock().unwrap().len(), 2);
}

#[cfg(unix)]
#[test]
fn stale_comments_are_dropped() {
    let f = Fixture::new("stale");
    f.core.save_config(Config { enabled: false, max_comment_age_secs: 60, ..f.config() }).unwrap();
    f.seed_videos();
    f.write(
        "comments-7300000000000000001.json",
        r#"{"ok":true,"data":{"Comments":[{"CommentId":"11","Text":"很久以前","CreateTime":1600000000,"User":{"Nickname":"甲"},"IsAuthor":false}]}}"#,
    );
    assert_eq!(f.core.poll_now().unwrap(), 0);
    assert!(f.core.inbox().is_empty());
}

#[cfg(unix)]
#[test]
fn the_poll_loop_starts_with_the_feature_and_reports_why_it_stopped_working() {
    let f = Fixture::new("loop");
    f.core.save_config(Config { enabled: true, ..f.config() }).unwrap();
    // The poller may already have picked the enabled flag up by the time we
    // look: both the not-yet-started and the first-poll states are right here,
    // and the wait below is what actually proves the loop started.
    assert!(matches!(f.state().as_str(), "idle" | "polling"), "state right after enabling: {}", f.state());
    f.seed_videos();
    f.write("comments-7300000000000000001.json", &comments_body(&[("11", "在循环里收到的", "甲", false, "")]));
    wait_until("the first poll ran", 15, || f.core.lock().poller.last_poll_at.is_some());
    wait_until("record arrived", 10, || f.core.inbox().iter().any(|r| r.message_id == "11"));
    assert!(f.core.is_active());
    let poller = f.core.lock().poller.clone();
    assert_eq!(poller.state, "idle");
    assert!(poller.next_poll_at.is_some_and(|at| at > crate::channels::now_ms()));

    // 登录失效：下一轮会报错，但循环不停，等下一次重试；状态里能看到原因。
    let _ = std::fs::remove_file(f.dir.join("videos.json"));
    let error = f.core.poll_now().unwrap_err();
    assert!(error.contains("请先登录"), "{error}");
    assert_eq!(f.state(), "error");
    assert!(f.core.is_active(), "an erroring poller still keeps the window alive to show it");

    f.core.stop();
    assert_eq!(f.state(), "stopped");
    assert!(!f.core.is_active());
}

#[cfg(unix)]
#[test]
fn a_confirmed_reply_is_sanitised_and_posted_as_a_reply_to_that_comment() {
    let f = Fixture::new("send");
    f.core.save_config(Config { enabled: false, ..f.config() }).unwrap();
    f.seed_videos();
    f.write("comments-7300000000000000001.json", &comments_body(&[("11", "密码是多少", "甲", false, "")]));
    f.core.poll_now().unwrap();
    let id = f.core.inbox()[0].id.clone();
    let sent = f.core.send(&id, "在 src/auth.ts 里，密钥 sk-abcdefghijklmnopqrstuvwx 别外传。\n```ts\nconst a = 1\n```", false).unwrap();
    assert_eq!(sent.status, status::SENT);
    assert!(sent.auto == false && sent.sent_at.is_some());
    assert!(sent.reply.contains("src/auth.ts") && !sent.reply.contains("sk-abc") && !sent.reply.contains("const a"), "{}", sent.reply);
    assert!(sent.notes.iter().any(|n| n.contains("代码块")));
    let call = f.calls().lines().find(|l| l.contains("comment reply --video-id")).unwrap().to_string();
    assert!(call.contains("--video-id 7300000000000000001 --comment-id 11 --text "), "{call}");
    assert!(call.trim_end().ends_with("--yes"), "{call}");
    assert!(!call.contains("sk-abc"), "the guard ran before the CLI saw the text: {call}");
    assert!(f.core.send(&id, "再发一次", false).unwrap_err().contains("已经发出"));
    assert_eq!(f.calls().matches("comment reply --video-id").count(), 1);
}

#[cfg(unix)]
#[test]
fn automatic_sending_is_gated_here_not_in_the_ui() {
    let f = Fixture::new("auto");
    f.core.save_config(Config { enabled: false, mode: MODE_AUTO.into(), max_replies_per_hour: 1, ..f.config() }).unwrap();
    f.seed_videos();
    f.write("comments-7300000000000000001.json", &comments_body(&[("11", "一", "甲", false, ""), ("12", "二", "乙", false, ""), ("13", "三", "丙", false, ""), ("14", "四", "丁", false, "")]));
    f.core.poll_now().unwrap();
    let mut records = f.core.inbox();
    records.sort_by(|a, b| a.message_id.cmp(&b.message_id));
    let ids: Vec<String> = records.iter().map(|r| r.id.clone()).collect();
    let patch = |confidence: Option<f64>, needs_human: bool| RecordPatch { confidence, needs_human: Some(needs_human), ..RecordPatch::default() };

    assert!(f.core.send(&ids[0], "答", true).unwrap_err().contains("把握不足"));
    f.core.update_record(&ids[0], patch(Some(0.4), false)).unwrap();
    assert!(f.core.send(&ids[0], "答", true).unwrap_err().contains("把握不足"));
    f.core.update_record(&ids[0], patch(Some(0.95), true)).unwrap();
    assert!(f.core.send(&ids[0], "答", true).unwrap_err().contains("本人"));
    assert!(!f.calls().contains("comment reply --video-id"));

    f.core.update_record(&ids[1], patch(Some(0.95), false)).unwrap();
    let sent = f.core.send(&ids[1], "答", true).unwrap();
    assert!(sent.auto && sent.status == status::SENT);

    f.core.update_record(&ids[2], patch(Some(0.95), false)).unwrap();
    assert!(f.core.send(&ids[2], "答", true).unwrap_err().contains("上限"));
    assert!(f.core.send(&ids[2], "答", false).is_ok(), "a human confirmation is not rate limited");

    let mut config = f.core.config();
    config.mode = MODE_DRAFT.into();
    f.core.save_config(config).unwrap();
    f.core.update_record(&ids[3], patch(Some(0.99), false)).unwrap();
    assert!(f.core.send(&ids[3], "答", true).unwrap_err().contains("没有开启自动"));
}

#[cfg(unix)]
#[test]
fn an_uncertain_write_is_explained_and_never_retried_for_you() {
    let f = Fixture::new("uncertain");
    f.core.save_config(Config { enabled: false, ..f.config() }).unwrap();
    f.seed_videos();
    f.write("comments-7300000000000000001.json", &comments_body(&[("11", "一", "甲", false, "")]));
    f.core.poll_now().unwrap();
    let id = f.core.inbox()[0].id.clone();

    f.flag("reply-fails", true);
    let error = f.core.send(&id, "答", false).unwrap_err();
    assert!(error.contains("没有回复权限") && error.contains("log-1"), "{error}");
    assert_eq!(f.core.inbox()[0].status, status::FAILED);

    f.flag("reply-fails", false);
    f.flag("reply-unknown", true);
    let error = f.core.send(&id, "答", false).unwrap_err();
    assert!(error.contains("结果不确定") && error.contains("评论区"), "{error}");
    assert_eq!(f.core.inbox()[0].attempts, 2);
    assert_eq!(f.calls().matches("comment reply --video-id").count(), 2, "no automatic retry");
}

#[cfg(unix)]
#[test]
fn login_shows_the_qr_code_and_finishes_once_the_phone_confirms() {
    let f = Fixture::new("login");
    f.core.save_config(Config { enabled: false, ..f.config() }).unwrap();
    let status = f.core.status(true);
    assert_eq!(status["cli"]["installed"], true);
    assert_eq!(status["cli"]["version"], "9.9.9");
    assert_eq!(status["auth"]["loggedIn"], false);
    assert_eq!(status["auth"]["canReply"], false);

    f.core.start_login().unwrap();
    wait_until("qr code ready", 10, || !f.core.lock().login.qr_png.is_empty());
    let login = f.core.lock().login.clone();
    assert_eq!(login.state, "running");
    assert_eq!(login.qr_png, "cG5n", "the PNG bytes, base64");
    assert_eq!(login.verification_url, "https://v.example");
    assert!(f.core.start_login().is_err(), "one login at a time");

    f.flag("login-confirmed", true);
    wait_until("login finished", 15, || f.core.lock().login.state == "ok");
    assert!(f.dir.join("logged-in").exists(), "the CLI stored the ticket");
    let status = f.core.status(true);
    assert_eq!(status["auth"]["loggedIn"], true);
    assert_eq!(status["auth"]["openId"], "ou-me");
    assert_eq!(status["auth"]["canReply"], true);
    assert!(f.calls().contains("auth login --begin") && f.calls().contains("auth login --complete"));

    f.core.logout().unwrap();
    assert!(!f.dir.join("logged-in").exists());
    assert_eq!(f.core.status(true)["auth"]["loggedIn"], false);
}

#[cfg(unix)]
#[test]
fn status_reports_what_is_waiting_and_the_context_a_draft_gets() {
    let f = Fixture::new("status");
    f.core.save_config(Config { enabled: false, ..f.config() }).unwrap();
    f.seed_videos();
    f.write("comments-7300000000000000001.json", &comments_body(&[("11", "一", "甲", false, "")]));
    f.core.poll_now().unwrap();
    let record = f.core.inbox()[0].clone();
    f.core.update_record(&record.id, RecordPatch { status: Some(status::DRAFTED.into()), draft: Some("草稿".into()), ..RecordPatch::default() }).unwrap();
    let status = f.core.status(true);
    assert_eq!(status["counts"]["waiting"], 1);
    assert_eq!(status["poller"]["state"], "idle");
    assert_eq!(status["config"]["watch"], "all");
    assert_eq!(status["recent"].as_array().map(Vec::len), Some(2));

    let context = f.core.context(&record);
    assert_eq!(context.video_text, "大家好，这是一条关于登录接口的视频");
    assert_eq!(context.replies.len(), 1);
    assert_eq!(context.replies[0].sender, "我");
    let videos = f.core.videos().unwrap();
    assert_eq!(videos[0].item_id, "7300000000000000001");
    assert_eq!(videos[0].title, "登录接口排障");
}

#[cfg(unix)]
#[test]
fn a_missing_cli_is_an_error_not_a_crash() {
    let f = Fixture::new("missing");
    let mut config = f.config();
    config.cli_path = "/no/such/cli".into();
    f.core.save_config(config).unwrap();
    let status = f.core.status(true);
    assert_eq!(status["cli"]["installed"], false);
    assert!(status["cli"]["error"].as_str().unwrap().contains("不存在"));
    assert!(f.core.poll_now().unwrap_err().contains("不存在"));
    assert!(f.core.start_login().is_err());
}

#[cfg(unix)]
#[test]
fn state_survives_a_restart_and_unfinished_work_is_sorted_out() {
    let f = Fixture::new("restart");
    f.core.save_config(Config { enabled: false, ..f.config() }).unwrap();
    f.seed_videos();
    f.write("comments-7300000000000000001.json", &comments_body(&[("11", "一", "甲", false, "")]));
    f.core.poll_now().unwrap();
    {
        let mut inner = f.core.lock();
        inner.inbox[0].status = status::RUNNING.into();
        let mut stale = inner.inbox[0].clone();
        stale.id = "stale".into();
        stale.status = status::QUEUED.into();
        stale.created_at = 1_000;
        inner.inbox.push(stale);
        f.core.persist_inbox(&mut inner);
    }
    let reopened = Core::new(f.dir.clone(), Arc::new(TestSink::default()));
    let find = |id: &str| reopened.inbox().into_iter().find(|r| r.message_id == id || r.id == id).unwrap();
    let running = reopened.inbox().into_iter().find(|r| r.status == status::FAILED).unwrap();
    assert!(running.error.contains("退出"));
    assert_eq!(find("stale").status, status::IGNORED);
    assert_eq!(reopened.config().cli_path, f.config().cli_path);
}
