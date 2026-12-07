//! 群级数字员工：路由、按阶段推进、确认 / 补充 / 重试、版本与计划，都用假 dws 走通真实状态机。

use super::*;
use crate::dingtalk::employee::{Definition, File, Flow, Operation, Reference, Schedule, Scope, Stage, Worker};

fn definition() -> Definition {
    Definition {
        workers: vec![Worker { name: "协调".into(), duty: "拆分需求、汇总进度".into() }, Worker { name: "研发".into(), duty: "实现、评审".into() }],
        references: vec![
            Reference { title: "交付约定".into(), content: "MR 提到 dev".into(), ..Reference::default() },
            Reference { title: "只给 u1".into(), content: "内部口径".into(), member: "u1".into(), ..Reference::default() },
        ],
        flows: vec![
            Flow {
                name: "评审".into(),
                keywords: vec!["评审".into(), "CR".into()],
                stages: vec![
                    Stage { title: "需求梳理".into(), instruction: "列出风险和待确认项".into(), worker: "协调".into(), ..Stage::default() },
                    Stage { title: "技术评审".into(), instruction: "给出方案".into(), worker: "研发".into(), confirm: true, ..Stage::default() },
                ],
            },
            Flow { name: "发布".into(), keywords: vec!["发布".into()], stages: vec![Stage { title: "检查".into(), instruction: "查清单".into(), worker: "协调".into(), ..Stage::default() }] },
        ],
        fallback: "评审".into(),
        schedules: Vec::new(),
    }
}

fn scope(f: &Fixture) -> Scope {
    let config = f.core.config();
    let binding = &config.bindings[0];
    Scope { owner: OWNER.into(), binding_id: binding.id.clone(), conversation_id: binding.conversation_id.clone(), cwd: binding.cwd.clone() }
}

fn save(f: &Fixture, revision: u64, spec: Definition) -> u64 {
    f.core.employee(&scope(f), Operation::Save { revision, spec }).unwrap()["current"]["revision"].as_u64().unwrap()
}

fn launch(f: &Fixture, revision: u64, flow: &str, input: &str, key: &str) -> Record {
    let scope = scope(f);
    let value = f.core.employee(&scope, Operation::Launch { revision, flow: flow.into(), input: input.into(), key: key.into() }).unwrap();
    serde_json::from_value(value).unwrap()
}

fn claim(f: &Fixture, id: &str) -> Record {
    f.core.update_record(id, RecordPatch { status: Some(status::RUNNING.into()), ..RecordPatch::default() }).unwrap()
}

fn dispatch(f: &Fixture, record: &Record, revision: u64, flow: usize, stages: &[usize]) -> Result<Record, String> {
    let operation = serde_json::from_value(json!({
        "op": "dispatch", "id": record.id, "run": record.draft_run,
        "plan": {"revision": revision, "flow": flow, "stages": stages},
    })).unwrap();
    f.core.employee(&scope(f), operation).map(|value| serde_json::from_value(value).unwrap())
}

fn commit(f: &Fixture, record: &Record, cursor: usize, text: &str, question: Option<&str>) -> Record {
    let value = f.core.employee(&scope(f), Operation::Commit { id: record.id.clone(), run: record.draft_run.clone(), cursor, text: text.into(), question: question.map(str::to_owned) }).unwrap();
    serde_json::from_value(value).unwrap()
}

fn decide(f: &Fixture, record: &Record, answer: &str, reject: bool) -> Record {
    let work = record.assignment.clone().unwrap();
    let value = f.core.employee(&scope(f), Operation::Decide { id: record.id.clone(), cursor: work.cursor, answer: answer.into(), reject }).unwrap();
    serde_json::from_value(value).unwrap()
}

#[test]
fn group_messages_wait_for_a_model_route_and_pin_the_selected_revision() {
    let f = Fixture::new("employee-route");
    let mut config = f.config();
    config.bindings.push(model::Binding { conversation_id: "cidOther".into(), cwd: f.project.to_string_lossy().into_owned(), ..model::Binding::default() });
    f.core.save_config(config).unwrap();
    f.core.intake(incoming("m0", "cidBound"));
    let revision = save(&f, 0, definition());
    assert_eq!(revision, 1);

    let mut seen = incoming("m2", "cidBound");
    seen.text = "看看登录接口这一版有没有坑".into();
    f.core.intake(seen);
    let mut other = incoming("m3", "cidBound");
    other.text = "今天天气不错".into();
    f.core.intake(other);
    let mut foreign = incoming("m4", "cidOther");
    foreign.conversation_id = "cidOther".into();
    foreign.text = "帮忙评审一下".into();
    f.core.intake(foreign);

    let rows = f.core.inbox();
    assert_eq!(rows.len(), 4);
    let m0 = rows.iter().find(|r| r.message_id == "m0").unwrap();
    assert!(m0.assignment.is_none(), "a message that arrived before the employee existed drafts normally");
    let m2 = rows.iter().find(|r| r.message_id == "m2").unwrap();
    assert!(m2.assignment.is_none());
    let claimed = claim(&f, &m2.id);
    let choices = f.core.workflow_candidates(&claimed).unwrap().unwrap();
    assert_eq!(choices["revision"], revision);
    assert_eq!(choices["flows"][0]["name"], "评审");
    assert!(dispatch(&f, &claimed, revision + 1, 0, &[0, 1]).is_err());
    assert!(dispatch(&f, &claimed, revision, 0, &[0]).is_err());
    let m2 = dispatch(&f, &claimed, revision, 0, &[0, 1]).unwrap();
    let work = m2.assignment.clone().unwrap();
    assert_eq!(work.flow, "评审");
    assert_eq!(work.revision, 1);
    assert_eq!(work.total, 2);
    assert_eq!(m2.status, status::QUEUED);
    assert!(m2.notes.iter().any(|n| n.contains("按流程「评审」处理")));
    assert_eq!(work.trace[0].kind, "routed");
    let m3 = rows.iter().find(|r| r.message_id == "m3").unwrap();
    assert!(m3.assignment.is_none(), "an incoming message is never assigned directly");
    let m4 = rows.iter().find(|r| r.message_id == "m4").unwrap();
    assert!(m4.assignment.is_none(), "the other group has no employee definition");
}

#[test]
fn attaching_a_stage_session_preserves_the_group_session() {
    let f = Fixture::new("employee-stage-session");
    let config = f.core.save_config(f.config()).unwrap();
    f.core.set_binding_session(&config.bindings[0].id, "/sessions/group.jsonl").unwrap();
    let revision = save(&f, 0, definition());
    let task = launch(&f, revision, "评审", "评审需求", "stage-session");
    let claimed = claim(&f, &task.id);
    let attached = f.core.update_record(&task.id, RecordPatch {
        expected_draft_run: Some(claimed.draft_run),
        session_path: Some("/sessions/stage.jsonl".into()),
        ..RecordPatch::default()
    }).unwrap();

    assert_eq!(attached.session_path, "/sessions/stage.jsonl");
    assert_eq!(f.core.config().bindings[0].session_path, "/sessions/group.jsonl");
}

#[test]
fn a_group_task_skips_inapplicable_initial_stages_and_waits_before_the_first_applicable_stage() {
    let f = Fixture::new("employee-initial-stage");
    f.core.save_config(f.config()).unwrap();
    let mut spec = definition();
    spec.flows[0].stages[0].when = "iOS".into();
    save(&f, 0, spec);
    let mut message = incoming("m1", "cidBound");
    message.text = "评审 Android".into();
    f.core.intake(message);
    let row = f.core.inbox().remove(0);
    let claimed = claim(&f, &row.id);
    let task = dispatch(&f, &claimed, 1, 0, &[1]).unwrap();
    let work = task.assignment.as_ref().unwrap();
    assert_eq!((task.status.as_str(), work.cursor, work.waiting.as_str()), (status::NEEDS_YOU, 1, "confirm"));
    assert!(work.history.is_empty());
    assert!(f.core.update_record(&task.id, RecordPatch { status: Some(status::RUNNING.into()), ..RecordPatch::default() }).is_err());
    let resumed = decide(&f, &task, "", false);
    assert_eq!(resumed.status, status::QUEUED);
    let claimed = claim(&f, &task.id);
    let done = commit(&f, &claimed, 1, "已完成 Android 评审", None);
    assert_eq!(done.assignment.unwrap().history.len(), 1);
}

#[test]
fn a_model_can_skip_all_optional_stages_for_group_manual_and_scheduled_tasks() {
    let f = Fixture::new("employee-no-stages");
    f.core.save_config(f.config()).unwrap();
    let mut spec = definition();
    spec.flows[1].stages[0].when = "iOS".into();
    spec.schedules.push(Schedule { id: "发布检查".into(), flow: "发布".into(), input: "Android".into(), enabled: true,
        start_at: now_ms() - 1_000, interval_minutes: 60, ..Schedule::default() });
    let revision = save(&f, 0, spec);
    let mut message = incoming("m1", "cidBound");
    message.text = "发布 Android".into();
    f.core.intake(message);
    launch(&f, revision, "发布", "Android", "manual");
    assert_eq!(f.core.employee_tick().unwrap(), 1);
    assert_eq!(f.core.employee_tick().unwrap(), 0);
    let rows = f.core.inbox();
    assert_eq!(rows.len(), 3);
    for task in rows {
        let flow = if task.assignment.is_some() { 0 } else { 1 };
        let claimed = claim(&f, &task.id);
        let task = dispatch(&f, &claimed, revision, flow, &[]).unwrap();
        let work = task.assignment.as_ref().unwrap();
        assert_eq!(task.status, status::IGNORED);
        assert!(work.finished && work.history.is_empty());
        assert_eq!(work.trace.last().unwrap().kind, "skipped");
        assert!(f.core.employee(&scope(&f), Operation::Retry { id: task.id.clone() }).is_err());
        assert!(f.core.send(&task.id, "跳过", false).is_err());
    }
    assert_eq!(f.sink.messages.lock().unwrap().len(), 3, "only the routing turns are queued");
}

#[test]
fn a_task_walks_its_stages_waits_for_confirmation_and_only_sends_when_finished() {
    let f = Fixture::new("employee-flow");
    f.core.save_config(Config { mode: MODE_AUTO.into(), ..f.config() }).unwrap();
    let revision = save(&f, 0, definition());
    let task = launch(&f, revision, "评审", "评审登录接口的需求", "manual-1");
    assert_eq!(task.status, status::QUEUED);
    assert_eq!(task.assignment.as_ref().unwrap().source, "手动发起");
    assert!(f.core.employee(&scope(&f), Operation::Launch { revision, flow: "评审".into(), input: "x".into(), key: "manual-1".into() }).is_err(), "the same key cannot launch twice");

    // 普通的收件箱 patch 不能把流程任务写成已起草。
    let claimed = claim(&f, &task.id);
    assert!(f.core.update_record(&task.id, RecordPatch { expected_draft_run: Some(claimed.draft_run.clone()), status: Some(status::DRAFTED.into()), draft: Some("越权".into()), ..RecordPatch::default() }).is_err());
    assert!(f.core.send(&task.id, "提前发", false).is_err());

    let next = f.core.employee(&scope(&f), Operation::Next { id: task.id.clone(), run: claimed.draft_run.clone() }).unwrap();
    assert_eq!(next["stage"]["title"], "需求梳理");
    assert_eq!(next["worker"]["name"], "协调");
    assert_eq!(next["references"].as_array().unwrap().len(), 1, "member-only references stay hidden from a manual launch");
    assert_eq!(next["input"], "评审登录接口的需求");

    let waiting = commit(&f, &claimed, 0, "三条风险：账号、幂等、回滚", None);
    assert_eq!(waiting.status, status::NEEDS_YOU);
    assert!(waiting.orbit_only && waiting.needs_human);
    assert_eq!(waiting.assignment.as_ref().unwrap().waiting, "confirm");
    assert_eq!(waiting.draft, "三条风险：账号、幂等、回滚");
    assert_eq!(waiting.assignment.as_ref().unwrap().history.len(), 1);
    assert!(waiting.error.contains("技术评审"));
    assert!(f.core.update_record(&task.id, RecordPatch { status: Some(status::RUNNING.into()), ..RecordPatch::default() }).is_err(), "a waiting task cannot be claimed");
    assert!(f.core.send(&task.id, "半成品", false).unwrap_err().contains("走完"));

    let resumed = decide(&f, &waiting, "", false);
    assert_eq!(resumed.status, status::QUEUED);
    assert!(resumed.assignment.as_ref().unwrap().waiting.is_empty());
    let claimed = claim(&f, &task.id);
    let next = f.core.employee(&scope(&f), Operation::Next { id: task.id.clone(), run: claimed.draft_run.clone() }).unwrap();
    assert_eq!(next["cursor"], 1);
    assert_eq!(next["worker"]["name"], "研发");
    assert_eq!(next["history"].as_array().unwrap().len(), 1);
    assert!(f.core.employee(&scope(&f), Operation::Commit { id: task.id.clone(), run: claimed.draft_run.clone(), cursor: 0, text: "过期游标".into(), question: None }).is_err());

    let done = commit(&f, &claimed, 1, "方案：幂等键 + 回滚脚本", None);
    let work = done.assignment.as_ref().unwrap();
    assert!(work.finished);
    assert_eq!(work.history.len(), 2);
    assert_eq!(done.status, status::DRAFTED);
    assert!(!done.orbit_only && !done.needs_human);
    assert_eq!(done.draft, "方案：幂等键 + 回滚脚本");
    assert!(work.trace.iter().any(|t| t.kind == "finished"));
    assert!(f.core.send(&task.id, &done.draft, true).is_err(), "the group is in auto mode, but a flow result still needs a person");
    let sent = f.core.send(&task.id, &done.draft, false).unwrap();
    assert_eq!(sent.status, status::SENT);
    assert!(!sent.reply.is_empty());
}

#[test]
fn a_stage_can_ask_for_input_and_the_answer_reruns_it() {
    let f = Fixture::new("employee-input");
    f.core.save_config(f.config()).unwrap();
    let revision = save(&f, 0, definition());
    let task = launch(&f, revision, "发布", "准备发布检查", "k");
    let claimed = claim(&f, &task.id);
    let waiting = commit(&f, &claimed, 0, "", Some("哪个分支？"));
    assert_eq!(waiting.status, status::NEEDS_YOU);
    assert_eq!(waiting.assignment.as_ref().unwrap().waiting, "input");
    assert_eq!(waiting.draft, "哪个分支？");
    assert!(f.core.employee(&scope(&f), Operation::Decide { id: waiting.id.clone(), cursor: 0, answer: String::new(), reject: false }).is_err(), "an answer is required");
    let resumed = decide(&f, &waiting, "release 分支", false);
    assert_eq!(resumed.status, status::QUEUED);
    let history = &resumed.assignment.as_ref().unwrap().history;
    assert_eq!(history.len(), 1);
    assert_eq!(history[0].author, "本人补充");
    assert_eq!(history[0].text, "release 分支");
    let claimed = claim(&f, &task.id);
    let next = f.core.employee(&scope(&f), Operation::Next { id: task.id.clone(), run: claimed.draft_run.clone() }).unwrap();
    assert_eq!(next["cursor"], 0, "the same stage runs again with the answer attached");
    let done = commit(&f, &claimed, 0, "检查完成：release 分支清单通过", None);
    assert!(done.assignment.as_ref().unwrap().finished);
}

#[test]
fn a_failed_stage_can_be_retried_and_a_rejection_ends_the_task() {
    let f = Fixture::new("employee-retry");
    f.core.save_config(f.config()).unwrap();
    let revision = save(&f, 0, definition());
    let task = launch(&f, revision, "评审", "评审支付回调", "k");
    let claimed = claim(&f, &task.id);
    // 网页端的超时 / 中止路径：带 run 的失败 patch 是允许的。
    let failed = f.core.update_record(&task.id, RecordPatch { expected_draft_run: Some(claimed.draft_run.clone()), status: Some(status::NEEDS_YOU.into()), orbit_only: Some(true), needs_human: Some(true), error: Some("agent 在 600 秒内没有答完".into()), ..RecordPatch::default() }).unwrap();
    assert!(failed.error.contains("没有答完"));
    assert!(f.core.employee(&scope(&f), Operation::Retry { id: task.id.clone() }).is_ok());
    let queued = f.core.inbox().remove(0);
    assert_eq!(queued.status, status::QUEUED);
    assert!(queued.error.is_empty() && !queued.orbit_only);
    assert!(f.core.employee(&scope(&f), Operation::Retry { id: task.id.clone() }).is_err(), "nothing to retry while queued");

    let claimed = claim(&f, &task.id);
    let waiting = commit(&f, &claimed, 0, "风险清单", None);
    let rejected = decide(&f, &waiting, "", true);
    assert_eq!(rejected.status, status::IGNORED);
    assert!(rejected.assignment.as_ref().unwrap().finished);
    assert!(f.core.send(&task.id, "拒绝后的内容", false).is_err());
}

#[test]
fn definitions_are_versioned_allow_shared_route_hints_and_reject_stale_saves() {
    let f = Fixture::new("employee-versions");
    f.core.save_config(f.config()).unwrap();
    let mut shared_hint = definition();
    shared_hint.flows[1].keywords.push("评审".into());
    let first = save(&f, 0, shared_hint);
    assert!(f.core.employee(&scope(&f), Operation::Save { revision: 0, spec: definition() }).unwrap_err().contains("已被修改"));
    let mut changed = definition();
    changed.fallback = "发布".into();
    let second = save(&f, first, changed.clone());
    let view = f.core.employee(&scope(&f), Operation::Get).unwrap();
    assert_eq!(view["current"]["spec"]["fallback"], "发布");
    assert_eq!(view["history"].as_array().unwrap().len(), 1);
    let restored = f.core.employee(&scope(&f), Operation::Restore { revision: second, version: first }).unwrap();
    assert_eq!(restored["current"]["revision"], 3);
    assert_eq!(restored["current"]["spec"]["fallback"], "评审");
    assert!(f.core.employee(&scope(&f), Operation::Restore { revision: 3, version: 99 }).is_err());

    // 钉住旧版本的任务按旧规则继续；被清理的版本明确拒绝。
    let other = definition();
    let third = save(&f, 3, other);
    let task = launch(&f, third, "评审", "评审需求", "k");
    let claimed = claim(&f, &task.id);
    let done = commit(&f, &claimed, 0, "梳理完成", None);
    assert_eq!(done.assignment.as_ref().unwrap().cursor, 1);
    assert!(done.assignment.as_ref().unwrap().waiting == "confirm");
    let mut trimmed = definition();
    trimmed.fallback = "发布".into();
    save(&f, 4, trimmed);
    let mut file = f.core.employee_file(OWNER, &scope(&f).binding_id);
    file.history.clear();
    f.core.write_employee(&file).unwrap();
    let error = f.core.employee(&scope(&f), Operation::Decide { id: task.id.clone(), cursor: 1, answer: String::new(), reject: false }).unwrap_err();
    assert!(error.contains("已被清理"), "{error}");
}

#[test]
fn a_saved_schedule_and_queued_task_cannot_follow_a_replaced_binding() {
    let f = Fixture::new("employee-immutable-binding");
    let config = f.core.save_config(f.config()).unwrap();
    let mut spec = definition();
    spec.schedules.push(Schedule { id: "review".into(), flow: "评审".into(), input: "巡检".into(), enabled: true,
        interval_minutes: 60, start_at: now_ms() - 1_000, ..Default::default() });
    let revision = save(&f, 0, spec);
    let task = launch(&f, revision, "评审", "看代码", "before-move");
    let mut moved = config.clone();
    moved.bindings[0].conversation_id = "cidOther".into();
    assert!(f.core.save_config(moved.clone()).is_err());
    assert_eq!(f.core.config(), config);

    let next = tempfile::tempdir().unwrap();
    let mut updated = config.clone();
    updated.bindings[0].cwd = next.path().to_string_lossy().into_owned();
    let updated = f.core.save_config(updated).unwrap();
    assert_ne!(updated.bindings[0].id, config.bindings[0].id);
    assert!(f.core.update_record(&task.id, RecordPatch { status: Some(status::RUNNING.into()), ..Default::default() }).is_err());
    assert_eq!(f.core.employee_tick().unwrap(), 0);

    f.core.save_config(Config { bindings: vec![], ..updated }).unwrap();
    let reopened = Core::new(f.dir.clone(), f.sink.clone());
    assert!(reopened.save_config(moved.clone()).is_err());
    moved.bindings[0].id.clear();
    let replacement = reopened.save_config(moved).unwrap();
    assert_ne!(replacement.bindings[0].id, config.bindings[0].id);
    assert_eq!(reopened.employee_tick().unwrap(), 0);
}

#[test]
fn schedules_launch_once_per_slot_and_only_for_the_logged_in_account() {
    let f = Fixture::new("employee-schedule");
    f.core.save_config(f.config()).unwrap();
    let mut spec = definition();
    let start = now_ms() - 7_200_000;
    spec.schedules.push(Schedule { id: "日报".into(), flow: "发布".into(), input: "每日巡检并汇总".into(), enabled: true, start_at: start, interval_minutes: 60, ..Schedule::default() });
    save(&f, 0, spec);
    assert_eq!(f.core.employee_tick().unwrap(), 1);
    assert_eq!(f.core.employee_tick().unwrap(), 0, "the same slot is not launched twice");
    let rows = f.core.inbox();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].assignment.as_ref().unwrap().source, "定时计划");
    assert_eq!(rows[0].text, "每日巡检并汇总");
    assert_eq!(rows[0].assignment.as_ref().unwrap().flow, "发布");
    assert!(rows[0].event_key.starts_with("employee:日报:"));
    assert_eq!(rows[0].sender, "定时计划");

    // 另一个账号的计划文件：不是当前登录账号，不发起。
    let mut foreign = File { owner: "other-corp:other-user".into(), binding_id: scope(&f).binding_id, ..File::default() };
    foreign.current.spec.schedules.push(Schedule { id: "x".into(), flow: "发布".into(), input: "不该跑".into(), enabled: true, start_at: start, interval_minutes: 60, ..Schedule::default() });
    f.core.write_employee(&foreign).unwrap();
    assert_eq!(f.core.employee_tick().unwrap(), 0);
    assert_eq!(f.core.inbox().len(), 1);
}

#[test]
fn stale_queued_flow_tasks_survive_a_restart() {
    let f = Fixture::new("employee-restart");
    f.core.save_config(f.config()).unwrap();
    let revision = save(&f, 0, definition());
    let task = launch(&f, revision, "评审", "评审需求", "k");
    {
        let mut inner = f.core.lock();
        let row = inner.inbox.iter_mut().find(|r| r.id == task.id).unwrap();
        row.created_at = now_ms() - 3_600_000;
        f.core.persist_inbox(&mut inner);
    }
    let reopened = Core::new(f.dir.clone(), f.sink.clone());
    let row = reopened.inbox().remove(0);
    assert_eq!(row.status, status::QUEUED, "a multi-stage task is not dropped because the first message is old");
}
