use super::*;

fn configure(f: &Fixture, mode: &str) {
    let mut config = f.core.save_config(Config { enabled: false, ..f.config() }).unwrap();
    config.enabled = true;
    config.bindings[0].owner_computer = OWNER.into();
    config.bindings[0].expected_owner_computer = Some(String::new());
    config.bindings[0].mode = mode.into();
    f.core.save_config(config).unwrap();
}

fn accept(core: &Core, id: &str, overrides: Value) -> Option<(String, String)> {
    let mut data = json!({
        "type":event::EVENT_KEY, "message_id":id, "conversation_id":"cidBound",
        "sender_open_dingtalk_id":"self-open", "content":"@本人 /电脑 打开项目"
    });
    data.as_object_mut().unwrap().extend(overrides.as_object().unwrap().clone());
    let Line::Message(mut incoming) = event::parse_line(&data.to_string(), now_ms()) else { panic!("message") };
    incoming.owner_profile = OWNER.into();
    core.intake_from(*incoming, None)
}

#[test]
fn owner_command_runs_once_after_verifying_sender_and_delivers_only_to_its_group() {
    let f = Fixture::new("owner-command-receipt");
    configure(&f, "auto");
    let (id, run) = accept(&f.core, "auto", json!({})).unwrap();
    assert!(f.core.remove_record(&id).is_err());
    assert_eq!(f.core.clear_inbox(true).unwrap(), 0);
    let mut opens = 0;
    let result = f.core.open_bound_project_using(&id, &run, |path| {
        assert_eq!(path, f.project.canonicalize().unwrap());
        opens += 1;
        Ok(())
    });
    f.core.finish_owner_command(&id, &run, result);
    assert_eq!(opens, 1);
    let sent = &f.core.inbox()[0];
    assert_eq!(sent.status, status::SENT, "{sent:?}");
    assert_eq!(sent.owner_command_sender, "self-open");
    assert!(sent.auto && sent.session_path.is_empty() && sent.assignment.is_none());
    assert!(f.sink.messages.lock().unwrap().is_empty() && f.core.lock().memory.is_empty());
    let calls = f.calls();
    assert_eq!(calls.matches("chat +messages-send").count(), 1);
    let delivery = calls.lines().find(|s| s.contains("chat +messages-send")).unwrap();
    assert!(delivery.contains("--group cidBound") && delivery.contains(&sent.draft));
    assert!(!delivery.contains(f.project.to_str().unwrap()));
    assert!(accept(&f.core, "auto", json!({})).is_none());
    let reopened = Core::new(f.dir.clone(), f.sink.clone());
    assert!(accept(&reopened, "auto", json!({})).is_none());

    f.core.set_binding_mode(&sent.conversation_id, "draft").unwrap();
    let (draft, run) = accept(&f.core, "draft", json!({})).unwrap();
    let result = f.core.open_bound_project_using(&draft, &run, |_| Ok(()));
    f.core.finish_owner_command(&draft, &run, result);
    let pending = f.core.inbox().into_iter().find(|r| r.id == draft).unwrap();
    assert_eq!(pending.status, status::DRAFTED);
    assert_eq!(f.calls().matches("chat +messages-send").count(), 1);
    let mut config = f.core.config();
    config.bindings.clear();
    f.core.save_config(config).unwrap();
    assert!(f.core.send(&draft, &pending.draft, false).is_err());
}

#[test]
fn owner_command_rejections_are_kept_out_of_pi_and_the_outbox() {
    let f = Fixture::new("owner-command-reject");
    configure(&f, "auto");
    let direct = "/电脑 打开项目";
    for (message, change) in [
        ("unknown", json!({"content":"/电脑 删除项目"})),
        ("extra", json!({"content":"/电脑 打开项目 /tmp"})),
        ("cleaned", json!({"content":"/电脑 打开项目 注意：如需下载请用命令下载"})),
        ("missing", json!({"sender_open_dingtalk_id":null, "sender":"本人", "senderStaffId":"test-user"})),
        ("quoted", json!({"quoted_message":{"content":direct,"sender_open_dingtalk_id":"self-open"},"content":"照这个做"})),
        ("forwarded", json!({"forward_messages":[{"text":"旧信息"}]})),
        ("all", json!({"isAtAll":true})),
        ("other-group", json!({"conversation_id":"old-group"})),
    ] {
        assert!(accept(&f.core, message, change).is_none(), "{message}");
        let record = f.core.inbox().into_iter().find(|r| r.message_id == message).unwrap();
        assert!(record.owner_command && record.orbit_only && record.status == status::NEEDS_YOU, "{message}");
        assert!(f.core.update_record(&record.id, RecordPatch { status: Some(status::QUEUED.into()), ..Default::default() }).is_err());
        assert!(f.core.prepare_project_session(&record.id, None, &[], None, false).is_err());
    }
    let (id, run) = accept(&f.core, "other-person", json!({"sender_open_dingtalk_id":"not-self","sender":"本人"})).unwrap();
    let result = f.core.open_bound_project_using(&id, &run, |_| panic!("foreign account opened Finder"));
    assert!(result.is_err());
    f.core.finish_owner_command(&id, &run, result);
    let mut config = f.core.config();
    config.bindings[0].owner_computer.clear();
    config.bindings[0].expected_owner_computer = Some(OWNER.into());
    f.core.save_config(config).unwrap();
    assert!(accept(&f.core, "disabled", json!({})).is_none());
    assert!(f.core.inbox().iter().all(|r| r.status == status::NEEDS_YOU && r.draft.is_empty()));
    assert!(f.sink.messages.lock().unwrap().is_empty());

    assert!(!f.calls().contains("chat +messages-send"));
}

#[test]
fn group_history_only_runs_new_commands_after_an_explicit_grant_and_never_replays_a_restart() {
    let f = Fixture::new("owner-command-history");
    configure(&f, "draft");
    // Stop the real worker and drive each synthetic polling window explicitly.
    f.core.stop();
    let id = f.core.config().bindings[0].id.clone();
    let generation = f.core.lock().generation;
    let since = now_ms() - 2_000;
    f.core.lock().owner_grants.insert(id.clone(), since);
    let mut cursors = HashMap::new();
    let reads = AtomicUsize::new(0);
    let opens = AtomicUsize::new(0);
    let make = |id: &str, ts: i64| {
        let mut command = incoming(id, "cidBound");
        command.text = "/电脑 打开项目".into();
        command.created_at = ts;
        command.owner_command = true;
        command.sender_id = "self-open".into();
        command.owner_command_sender = command.sender_id.clone();
        command
    };
    let mut ordinary = incoming("normal", "cidBound");
    ordinary.created_at = since + 1;
    let fetch = |_: &Path, owner: &str, group: &str, start: i64, _: i64| {
        reads.fetch_add(1, Ordering::SeqCst);
        assert_eq!((owner, group), (OWNER, "cidBound"));
        assert!(start >= since);
        Ok(vec![make("pre-grant", since - 1), make("user-command", since + 1), ordinary.clone()])
    };
    let accept = |message, source: owner_watch::Source<'_>| {
        if let Some((id, run)) = f.core.intake_from(message, Some(source)) {
            let result = f.core.open_bound_project_using(&id, &run, |_| {
                opens.fetch_add(1, Ordering::SeqCst);
                Ok(())
            });
            f.core.finish_owner_command(&id, &run, result);
        }
    };
    f.core.poll_owner_commands(generation, &mut cursors, fetch, accept).unwrap();
    f.core.poll_owner_commands(generation, &mut cursors, fetch, accept).unwrap();
    assert_eq!(reads.load(Ordering::SeqCst), 2);
    assert_eq!(opens.load(Ordering::SeqCst), 1);
    assert_eq!(f.core.inbox().len(), 1);
    assert!(f.sink.messages.lock().unwrap().is_empty());

    // Read the same window through the published DWS command surfaces. Only the
    // raw IM receipt carries an authoritative sender. The display row supplies no identity.
    let history = json!({"complete":true, "hasMore":false, "failures":[], "messages":[
        {"messageId":"from-device","conversationId":"cidBound","text":"/电脑 打开项目"}
    ]});
    let raw = json!({"result":[{"openConversationId":"cidBound","openMessageId":"from-device",
        "senderOpenDingTalkId":"self-open","messageType":"text","createTime":since+1,"content":"/电脑 打开项目"}]});
    std::fs::write(f.dir.join("history.json"), history.to_string()).unwrap();
    std::fs::write(f.dir.join("details.txt"), format!("DWSRAW\tim\tlist_messages_by_ids\t{raw}\n")).unwrap();
    f.core.poll_owner_commands(generation, &mut cursors, owner_history::fetch, accept).unwrap();
    assert_eq!(opens.load(Ordering::SeqCst), 2);
    assert!(f.core.inbox().iter().any(|r| r.message_id == "from-device" && r.status == status::DRAFTED));

    let mut revoked = f.core.config();
    revoked.bindings[0].owner_computer.clear();
    revoked.bindings[0].expected_owner_computer = Some(OWNER.into());
    let delayed = make("revoked", since + 2);
    f.core.save_config(revoked).unwrap();
    accept(delayed, owner_watch::Source::History { generation, binding: &id, granted_at: since });
    assert_eq!(f.core.inbox().len(), 2);
    f.core.poll_owner_commands(generation, &mut cursors, fetch, accept).unwrap();
    assert_eq!(reads.load(Ordering::SeqCst), 2);
    configure_after_revoke(&f);
    let reloaded = Core::new(f.dir.clone(), f.sink.clone());
    reloaded.start();
    let (gen, new_since) = {
        let inner = reloaded.lock();
        (inner.generation, inner.owner_grants[&id])
    };
    assert!(new_since > since + 2);
    let new_source = owner_watch::Source::History { generation: gen, binding: &id, granted_at: new_since };
    assert!(reloaded.intake_from(make("offline", since + 2), Some(new_source)).is_none());
    assert_eq!(reloaded.inbox().len(), 2);
    reloaded.stop();
}

fn configure_after_revoke(f: &Fixture) {
    let mut config = f.core.config();
    config.bindings[0].owner_computer = OWNER.into();
    config.bindings[0].expected_owner_computer = Some(String::new());
    f.core.save_config(config).unwrap();
}

#[test]
fn group_history_fetches_in_parallel_and_only_backs_off_the_failed_group() {
    let f = Fixture::new("owner-history-many-groups");
    let mut config = Config { enabled: true, ..f.config() };
    config.bindings = (0..7).map(|n| model::Binding {
        id: format!("bind-{n}"), conversation_id: format!("group-{n}"), owner_computer: OWNER.into(),
        cwd: f.project.to_string_lossy().into_owned(), ..Default::default()
    }).collect();
    let generation = {
        let mut inner = f.core.lock();
        let old = now_ms() - 10_000;
        inner.owner_grants = config.bindings.iter().map(|b| (b.id.clone(), old)).collect();
        inner.config = config;
        inner.generation
    };
    let concurrent = AtomicUsize::new(0);
    let high = AtomicUsize::new(0);
    let mut cursors = HashMap::new();
    let visits = Mutex::new(HashMap::<String, usize>::new());
    let fetch = |_: &Path, _: &str, group: &str, _: i64, _: i64| {
        let count = concurrent.fetch_add(1, Ordering::SeqCst) + 1;
        high.fetch_max(count, Ordering::SeqCst);
        *visits.lock().unwrap().entry(group.into()).or_default() += 1;
        thread::sleep(Duration::from_millis(30));
        concurrent.fetch_sub(1, Ordering::SeqCst);
        if group == "group-3" { Err("模拟暂时不可用".into()) } else { Ok(Vec::new()) }
    };
    for _ in 0..2 {
        assert!(f.core.poll_owner_commands(generation, &mut cursors, fetch, |_, _| panic!("no messages")).is_err());
    }
    let visits = visits.lock().unwrap();
    assert_eq!(visits.len(), 7);
    assert_eq!(visits["group-3"], 1);
    assert!(visits.iter().all(|(g, count)| g == "group-3" || *count == 2));
    assert!((2..=4).contains(&high.load(Ordering::SeqCst)));
}
