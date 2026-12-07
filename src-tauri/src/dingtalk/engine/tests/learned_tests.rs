use super::*;

const METHOD: &str = "面板报错后转圈时，按同一会话核对 error 和 idle 事件顺序";
const LINE: &str = "Wait for the idle event before clearing the spinner.";
const ANSWER: &str = "请提供本次复现的插件构建号。";

fn sample(root: &Path, method: &str) -> learning::Candidate {
    learning::Candidate { method: method.into(), sources: vec![learning::Witness {
        root: root.to_string_lossy().into_owned(), path: "events.md".into(), line: 2, text: LINE.into(),
    }] }
}

fn configure(f: &Fixture) -> PathBuf {
    let kernel = f.dir.join("uni-agent");
    let other = f.dir.join("plugin-tests");
    std::fs::create_dir_all(&kernel).unwrap();
    std::fs::create_dir_all(&other).unwrap();
    std::fs::write(kernel.join("events.md"), format!("# Events\n{LINE}\n")).unwrap();
    let mut config = Config { enabled: false, context_messages: 0, ..f.config() };
    config.bindings.push(model::Binding { conversation_id: "group-b".into(), cwd: other.to_string_lossy().into_owned(), ..Default::default() });
    f.core.save_config(config).unwrap();
    kernel
}

fn qa(id: &str, group: &str) -> Incoming {
    let mut message = incoming(id, group);
    message.text = format!("{METHOD}？");
    message
}

fn finish(core: &Arc<Core>, item: Incoming, root: &Path, candidate: learning::Candidate) -> Record {
    let row = claim(core, item);
    let session = format!("/synthetic-dingtalk-sessions/{}.jsonl", row.id);
    core.update_record(&row.id, RecordPatch { session_path: Some(session.clone()), ..Default::default() }).unwrap();
    core.finish_draft(&row.id, RecordPatch {
        session_path: Some(session), status: Some(status::DRAFTED.into()), draft: Some(ANSWER.into()),
        confidence: Some(0.93), needs_human: Some(false), ..Default::default()
    }, candidate, &[root.to_string_lossy().into_owned()]).unwrap()
}

#[test]
fn an_automatic_dingtalk_send_learns_once_and_only_returns_verified_destination_evidence() {
    let f = Fixture::new("auto-lesson-scope");
    let repo = configure(&f);
    let roots = vec![repo.to_string_lossy().into_owned()];
    let method = format!("{METHOD}，群内专用备注");
    let mut first = qa("first", "cidBound");
    first.text += "甲群私有问题";
    let row = finish(&f.core, first, &repo, sample(&repo, &method));
    assert!(row.pending_lesson.is_some());
    assert!(f.core.lock().memory.is_empty());
    let core = Core::new(f.dir.clone(), f.sink.clone()); // Restart between capture and delivery.
    assert!(core.send(&row.id, ANSWER, true).unwrap().learned_method);
    assert!(core.send(&row.id, ANSWER, true).is_err());
    assert_eq!(core.lock().memory.len(), 1);
    let core = Core::new(f.dir.clone(), f.sink.clone());
    let same = claim(&core, qa("same", "cidBound"));
    let other = claim(&core, qa("other", "group-b"));
    let recall = |id: &str| core.recall_for_draft_with_roots(id, &roots);
    assert_eq!(recall(&same.id).lessons[0].method.as_deref(), Some(method.as_str()));
    assert!(core.recall_for_draft(&other.id).lessons.is_empty(), "target did not attach this repo");
    let cross_group = recall(&other.id);
    assert_eq!(cross_group.lessons[0].sources, [format!("uni-agent/events.md:2 · {LINE}")]);
    let wire = serde_json::to_string(&cross_group).unwrap();
    for private in ["甲群私有问题", "群内专用备注", ANSWER, &row.id, "cidBound", &roots[0]] {
        assert!(!wire.contains(private), "cross-group data: {wire}");
    }
    let mut foreign = qa("other-user", "group-b");
    let previous = core.config();
    foreign.owner_profile = "test-corp:other-user".into();
    core.save_config(Config { profile: foreign.owner_profile.clone(), ..previous.clone() }).unwrap();
    assert!(recall(&claim(&core, foreign).id).lessons.is_empty());
    core.save_config(previous).unwrap();
    core.lock().config.learn_from_drafts = false;
    assert!(recall(&same.id).lessons.is_empty());
    core.lock().config.learn_from_drafts = true;
    std::fs::write(repo.join("events.md"), format!("# New rules\n{LINE}\n")).unwrap();
    let stale = recall(&same.id);
    assert!(stale.lessons.is_empty() && stale.replies.is_empty() && stale.facts.is_empty(), "changed file, same cited line");
    std::fs::write(repo.join("events.md"), format!("# Events\n{LINE}\n")).unwrap();
    assert!(core.learned_method(&row.id, false).unwrap().unwrap().contains(METHOD));
    core.learned_method(&row.id, true).unwrap();
    assert!(recall(&same.id).lessons.is_empty());
    let reopened = Core::new(f.dir.clone(), f.sink.clone());
    assert!(reopened.learned_method(&row.id, false).unwrap().is_none());
}

#[test]
fn a_task_id_without_a_delivery_receipt_stays_out_of_memory_and_cannot_auto_retry() {
    let f = Fixture::new("unconfirmed-task");
    let repo = configure(&f);
    let row = finish(&f.core, qa("first", "cidBound"), &repo, sample(&repo, METHOD));
    f.flag("send-unconfirmed", true);
    assert!(f.core.send(&row.id, ANSWER, true).unwrap_err().contains("原群"));
    let core = Core::new(f.dir.clone(), f.sink.clone());
    assert!(core.lock().memory.is_empty());
    let record = &core.inbox()[0];
    assert!(record.delivery_uncertain && record.reply_message_id.is_empty());
    assert!(!record.learned_method);
    core.update_record(&row.id, RecordPatch { status: Some(status::DRAFTED.into()), ..Default::default() }).unwrap();
    assert!(core.send(&row.id, ANSWER, true).unwrap_err().contains("待核对"));
    assert_eq!(f.calls().matches("+messages-send").count(), 1);
}

#[test]
fn delivery_edits_scope_and_corrections_control_promotion() {
    let f = Fixture::new("auto-lesson-retry");
    let repo = configure(&f);
    let row = finish(&f.core, qa("first", "cidBound"), &repo, sample(&repo, METHOD));
    f.flag("send-fails", true);
    assert!(f.core.send(&row.id, ANSWER, true).is_err());
    assert!(f.core.lock().memory.is_empty());
    f.flag("send-fails", false);
    assert!(f.core.send(&row.id, ANSWER, false).unwrap().learned_method);
    let mut correction = qa("corrected", "cidBound");
    correction.quoted_message_id = row.message_id;
    let follow = finish(&f.core, correction, &repo, sample(&repo, METHOD));
    assert!(!follow.thread_id.is_empty());
    let changed = f.core.send(&follow.id, "更正：此版本请核对结束事件来源。", false).unwrap();
    assert!(!changed.learned_method);
    let ledger = &f.core.lock().memory.clone();
    assert!(ledger[0].lesson_retired && !ledger[0].reusable());
    assert!(ledger[1].edited && ledger[1].lesson.is_none());
    f.core.intake(Incoming { owner_profile: String::new(), ..qa("legacy", "cidBound") });
    let no_owner = f.core.inbox().into_iter().find(|r| r.message_id == "legacy").unwrap();
    assert!(f.core.update_record(&no_owner.id, RecordPatch { status: Some(status::RUNNING.into()), ..Default::default() }).is_err());
    assert!(no_owner.pending_lesson.is_none());
    let row = finish(&f.core, qa("rebound", "cidBound"), &repo, sample(&repo, METHOD));
    f.core.lock().config.bindings[0].cwd = f.dir.to_string_lossy().into_owned();
    assert!(f.core.send(&row.id, ANSWER, true).is_err());
    assert!(!f.core.send(&row.id, ANSWER, false).unwrap().learned_method);
}

#[test]
fn renamed_checkouts_require_one_current_root_for_every_source() {
    let f = Fixture::new("renamed-checkouts");
    let repo = configure(&f);
    let row = finish(&f.core, qa("first", "cidBound"), &repo, sample(&repo, METHOD));
    f.core.send(&row.id, ANSWER, true).unwrap();
    let other = claim(&f.core, qa("different-checkout", "group-b"));
    let copy = |name: &str| {
        let path = f.dir.join(name);
        std::fs::create_dir(&path).unwrap();
        std::fs::copy(repo.join("events.md"), path.join("events.md")).unwrap();
        path.to_str().unwrap().to_owned()
    };
    let checkout = copy("release-worktree");
    let duplicate = copy("other-worktree");
    let recall = |roots: &[String]| f.core.recall_for_draft_with_roots(&other.id, roots).lessons;
    let hits = recall(std::slice::from_ref(&checkout));
    assert_eq!(hits.len(), 1);
    assert!(hits[0].method.is_none());
    assert_eq!(hits[0].sources, [format!("release-worktree/events.md:2 · {LINE}")]);
    assert!(recall(&[checkout.clone(), duplicate]).is_empty(), "the relative path exists in two renamed worktrees");
    std::fs::write(repo.join("events.md"), format!("# Changed version\n{LINE}\n")).unwrap();
    assert!(recall(&[repo.to_string_lossy().into_owned(), checkout.clone()]).is_empty(), "a stale named checkout cannot silently fall back to its copy");
    std::fs::write(Path::new(&checkout).join("events.md"), format!("# Changed version\n{LINE}\n")).unwrap();
    assert!(recall(&[checkout]).is_empty());
}

#[test]
fn exact_read_witnesses_and_current_workspace_are_required() {
    let f = Fixture::new("auto-lesson-witness");
    let repo = configure(&f);
    let home = f.project.to_str().unwrap();
    let extra = vec![repo.to_string_lossy().into_owned()];
    let capture = |candidate| learning::Lesson::capture(candidate, ANSWER, home, &extra);
    let mut wrong = sample(&repo, METHOD);
    wrong.sources[0].text = "hallucinated line".into();
    assert!(capture(wrong).is_none());
    let mut two = sample(&repo, METHOD);
    two.sources.extend(sample(&repo, METHOD).sources);
    two.sources[1].line = 99;
    assert!(capture(two).is_none(), "all sources are required");
    assert!(learning::Lesson::capture(sample(&repo, METHOD), ANSWER, home, &[]).is_none());
    for path in ["../uni-agent/events.md", ".git/config", "/etc/passwd", "secrets.json"] {
        let mut bad = sample(&repo, METHOD);
        bad.sources[0].path = path.into();
        assert!(capture(bad).is_none());
    }
    #[cfg(unix)] {
        std::os::unix::fs::symlink(repo.join("events.md"), f.project.join("elsewhere.md")).unwrap();
        let mut link = sample(&f.project, METHOD);
        link.sources[0].path = "elsewhere.md".into();
        assert!(capture(link).is_none());
    }
    let row = claim(&f.core, qa("foreign-channel", "cidBound"));
    f.core.lock().inbox.iter_mut().find(|r| r.id == row.id).unwrap().source = "douyin".into();
    assert!(f.core.finish_draft(&row.id, Default::default(), sample(&repo, METHOD), &extra).is_err());
    assert!(f.core.recall_for_draft_with_roots("ordinary-pi-session", &extra).lessons.is_empty());
    assert!(f.core.recall_for_draft_with_roots(&row.id, &extra).context.is_empty());
}

#[test]
fn project_index_retries_retired_documents_even_after_an_uncertain_write() {
    let f = Fixture::new("auto-lesson-index");
    let repo = configure(&f);
    let row = finish(&f.core, qa("source", "cidBound"), &repo, sample(&repo, METHOD));
    f.core.send(&row.id, ANSWER, true).unwrap();
    let (client, requests) = mock_hindsight(vec![(200, json!({})), (503, json!({}))]);
    let core = Core::with_hindsight(f.dir.clone(), f.sink.clone(), client);
    core.lock().config.bindings[0].hindsight = true;
    assert!(core.sync_hindsight_batch(OWNER).is_err());
    let requests = requests.join().unwrap();
    let doc = &requests[1].1["items"][0];
    assert!(doc["content"].as_str().unwrap().contains(METHOD));
    assert!(doc["content"].as_str().unwrap().contains("uni-agent/events.md:2"));
    assert_eq!(doc["metadata"]["sent_automatically"], "true");
    assert!(!doc.to_string().contains(ANSWER));
    let (client, requests) = mock_hindsight(vec![(200, json!({}))]);
    let core = Core::with_hindsight(f.dir.clone(), f.sink.clone(), client);
    let guard = core.hindsight_io.lock().unwrap();
    core.learned_method(&row.id, true).unwrap();
    assert!(core.sync_hindsight_batch(OWNER).unwrap());
    assert!(!core.sync_hindsight_batch(OWNER).unwrap());
    assert!(requests.join().unwrap()[0].0.contains(&format!("/documents/{} ", row.id)));
    drop(guard);
}

#[test]
fn a_confirmed_send_recovers_the_lesson_after_a_failed_ledger_write_without_sending_again() {
    let f = Fixture::new("lesson-ledger-write");
    let repo = configure(&f);
    let row = finish(&f.core, qa("source", "cidBound"), &repo, sample(&repo, METHOD));
    // Fail only the ledger rename path. The inbox can still record the delivery receipt.
    let blocker = f.dir.join("dingtalk-memory.json.tmp");
    std::fs::create_dir(&blocker).unwrap();
    f.core.send(&row.id, ANSWER, true).unwrap();
    assert!(f.core.inbox()[0].pending_lesson.is_some());
    std::fs::remove_dir(blocker).unwrap();
    let again = Core::new(f.dir.clone(), f.sink.clone());
    assert!(again.inbox()[0].pending_lesson.is_none());
    assert!(again.learned_method(&row.id, false).unwrap().unwrap().contains(METHOD));
    assert_eq!(f.calls().matches("+messages-send").count(), 1);
    again.learned_method(&row.id, true).unwrap();
    let again = Core::new(f.dir.clone(), f.sink.clone());
    assert!(again.learned_method(&row.id, false).unwrap().is_none());
    assert_eq!(again.clear_memory().unwrap(), 1);
    let again = Core::new(f.dir.clone(), f.sink.clone());
    assert!(again.lock().memory.is_empty());
}

#[test]
#[ignore = "uses the configured local Hindsight daemon and a disposable synthetic project bank"]
fn live_project_looks_up_a_learned_method_then_withdraws_it() {
    let f = Fixture::new("live-grounded-lesson");
    let repo = configure(&f);
    let roots = vec![repo.to_string_lossy().into_owned()];
    let bank = hindsight::bank_id(OWNER, f.project.to_str().unwrap(), "cidBound");
    struct Cleanup<'a>(&'a hindsight::Client, &'a str);
    impl Drop for Cleanup<'_> { fn drop(&mut self) { let _ = self.0.delete_bank(self.1); } }
    let _cleanup = Cleanup(&f.core.hindsight, &bank);
    // Drive I/O in this thread so the test observes each retain, lookup and delete acknowledgement.
    let _sync = f.core.hindsight_io.lock().unwrap();
    f.core.lock().config.bindings[0].hindsight = true;
    let row = finish(&f.core, qa("source", "cidBound"), &repo, sample(&repo, METHOD));
    assert!(f.core.send(&row.id, ANSWER, true).unwrap().learned_method);
    assert!(f.core.sync_hindsight_batch(OWNER).unwrap());
    let hit = f.core.hindsight.recall(&bank, hindsight::BankKind::Project, METHOD).unwrap();
    assert!(hit.lesson_ids(f.core.lock().hindsight_index.get(&bank)).contains(row.id.as_str()));
    let next = claim(&f.core, qa("next", "cidBound"));
    let result = f.core.recall_for_draft_with_roots(&next.id, &roots);
    assert_eq!(result.lessons[0].method.as_deref(), Some(METHOD));
    assert!(result.facts.is_empty() && result.replies.is_empty());
    f.core.learned_method(&row.id, true).unwrap();
    assert!(f.core.sync_hindsight_batch(OWNER).unwrap());
    let hit = f.core.hindsight.recall(&bank, hindsight::BankKind::Project, METHOD).unwrap();
    assert!(hit.lesson_ids(f.core.lock().hindsight_index.get(&bank)).is_empty());
}
