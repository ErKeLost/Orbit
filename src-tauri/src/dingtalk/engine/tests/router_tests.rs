use super::*;
use crate::dingtalk::engine::session_router::{ActiveSessionSummary, IncomingRouteDecision};

#[test]
fn cross_group_router_steers_delivers_mid_turn_reply_to_origin_group_and_enforces_auth() {
    let f = Fixture::new("router-cross-group");
    let project_b = f.dir.join("project-b");
    std::fs::create_dir_all(&project_b).unwrap();
    let mut cfg = f.config();
    cfg.mode = MODE_AUTO.into();
    cfg.min_confidence = 0.7;
    cfg.router_provider = "google".into();
    cfg.router_model = "gemini-2.5-flash".into();
    cfg.router_thinking_level = "low".into();
    cfg.bindings[0].title = "研发群A".into();
    cfg.bindings.push(model::Binding {
        conversation_id: "cidOther".into(),
        title: "产品群B".into(),
        cwd: project_b.to_string_lossy().into(),
        enabled: true,
        mode: MODE_AUTO.into(),
        ..Default::default()
    });
    f.core.save_config(cfg).unwrap();

    // 1. Active running dev session in Group A (`cidBound`).
    let mut ask_a = incoming("msg-a", "cidBound");
    ask_a.text = "把分支图标改成和 HBuilder 一致".into();
    let active_a = claim(&f.core, ask_a);

    // 2. Cross-group follow-up arrives in Group B (`cidOther`).
    let mut ask_b = incoming("msg-b", "cidOther");
    ask_b.text = "那个分支图标改到哪了？".into();
    let incoming_b = claim(&f.core, ask_b);

    let active_list = vec![ActiveSessionSummary {
        record_id: active_a.id.clone(),
        kind: "develop".into(),
        group_title: "研发群A".into(),
        conversation_id: "cidBound".into(),
        binding_id: active_a.binding_id.clone(),
        cwd: active_a.cwd.clone(),
        sender: active_a.sender.clone(),
        ask: active_a.text.clone(),
        task_brief: "统一分支图标样式".into(),
        branch: "fix/unify-branch-icon".into(),
        live_progress: "正在跑单测".into(),
        elapsed_secs: 600,
    }];

    // Router receives the dedicated router model selection and returns a cross-group steer decision.
    let decision = f
        .core
        .route_incoming_session_with(&incoming_b.id, &incoming_b.draft_run, &active_list, |_cwd, _sys, payload, selection| {
            assert_eq!(selection, ("google", "gemini-2.5-flash", "low"));
            assert!(payload.contains("fix/unify-branch-icon"));
            assert!(payload.contains("那个分支图标改到哪了"));
            Ok(json!({
                "action": "steer",
                "targetRecordId": active_a.id,
                "confidence": 0.93,
                "reason": "跨群追问正在开发的分支图标任务"
            })
            .to_string())
        })
        .unwrap();
    assert_eq!(
        decision,
        IncomingRouteDecision::Steer {
            target_record_id: active_a.id.clone(),
            confidence: 0.93,
            reason: "跨群追问正在开发的分支图标任务".into(),
            ack: None,
        }
    );

    // Mark steered establishes the authorization link.
    let linked = f
        .core
        .mark_steered(&incoming_b.id, &incoming_b.draft_run, &active_a.id, "跨群追问正在开发的分支图标任务")
        .unwrap();
    assert_eq!(linked.steered_into_id, active_a.id);

    // Unauthorized session cannot send a mid-turn reply on behalf of incoming_b.
    assert!(f
        .core
        .deliver_mid_turn_reply(&incoming_b.id, "wrong-session-id", "越权回复", Some(0.95))
        .is_err());

    // Authorized session sends a mid-turn reply; it lands directly in Group B (`cidOther`), not Group A!
    let outcome = f
        .core
        .deliver_mid_turn_reply(&incoming_b.id, &active_a.id, "正在跑最后一组单测，预计 2 分钟提 MR。", Some(0.92))
        .unwrap();
    assert_eq!(outcome.delivered, "sent");
    assert_eq!(outcome.record.status, status::SENT);
    assert!(outcome.record.mid_turn_reply);
    assert_eq!(outcome.record.conversation_id, "cidOther");
    assert!(f.calls().contains("cidOther"));
}

#[test]
fn unreplied_steered_record_is_released_back_to_queue_when_target_settles() {
    let f = Fixture::new("router-release-fallback");
    f.core.save_config(f.config()).unwrap();

    let active_a = claim(&f.core, incoming("msg-a", "cidBound"));
    let incoming_b = claim(&f.core, incoming("msg-b", "cidBound"));
    f.core
        .mark_steered(&incoming_b.id, &incoming_b.draft_run, &active_a.id, "相关补充")
        .unwrap();

    let released = f
        .core
        .release_steered_fallback(&incoming_b.id, &active_a.id, "目标会话已结束且未中途回复")
        .unwrap()
        .expect("unreplied steered record must be re-queued");
    assert_eq!(released.status, status::QUEUED);
    assert!(released.steered_into_id.is_empty());
    assert!(released.notes.iter().any(|n| n.contains("未中途回复")));
}

#[test]
fn manual_send_works_on_orbit_only_needs_you_and_partial_dev_finish_preserves_editable_draft() {
    let f = Fixture::new("manual-send-orbit-only");
    let mut cfg = f.config();
    cfg.mode = MODE_AUTO.into();
    cfg.min_confidence = 0.6;
    f.core.save_config(cfg).unwrap();

    // 1. An orbit_only + needs_you record refuses auto-send, but allows explicit manual send (`auto = false`).
    let rec = claim(&f.core, incoming("stuck-1", "cidBound"));
    f.core
        .update_record(
            &rec.id,
            RecordPatch {
                expected_draft_run: Some(rec.draft_run.clone()),
                status: Some(status::NEEDS_YOU.into()),
                orbit_only: Some(true),
                needs_human: Some(true),
                draft: Some(String::new()),
                error: Some("MR: !744 已完成\nagent 没有给出有效的把握值，不会自动发送".into()),
                ..Default::default()
            },
        )
        .unwrap();
    assert!(f.core.send(&rec.id, "MR: !744 已完成", true).is_err());
    let sent = f.core.send(&rec.id, "MR: !744 已完成", false).unwrap();
    assert_eq!(sent.status, status::SENT);
    assert!(!sent.orbit_only);
    assert!(!sent.needs_human);

    // 2. finish_automatic_task_with_lesson with missing confidence keeps draft editable (orbit_only = false, status = needs_you).
    let dev = claim(&f.core, incoming("dev-typo", "cidBound"));
    {
        let mut inner = f.core.lock();
        let row = inner.inbox.iter_mut().find(|r| r.id == dev.id).unwrap();
        row.orbit_only = true;
        row.task_session = Some(crate::dingtalk::development::ProjectSession {
            cwd: row.cwd.clone(),
            session_path: "/sessions/dev-typo.jsonl".into(),
        });
        f.core.persist_inbox(&mut inner);
    }
    let needs_manual = f
        .core
        .finish_automatic_task_with_lesson(
            &dev.id,
            &dev.draft_run,
            "/sessions/dev-typo.jsonl",
            "MR: !744 已完成并全部通过单测",
            None,
            true,
            Some("agent 没有给出有效的把握值，不会自动发送"),
            None,
            vec![],
            None,
            &[],
            vec!["/tmp/demo.mp4".into()],
        )
        .unwrap();
    assert_eq!(needs_manual.status, status::NEEDS_YOU);
    assert!(!needs_manual.orbit_only);
    assert!(needs_manual.needs_human);
    assert_eq!(needs_manual.draft, "MR: !744 已完成并全部通过单测");
    assert_eq!(needs_manual.pending_attachments, vec!["/tmp/demo.mp4"]);
    assert!(needs_manual.error.contains("把握值"));
    assert!(f.core.send(&dev.id, &needs_manual.draft, true).is_err());
    let manual_sent = f.core.send(&dev.id, &needs_manual.draft, false).unwrap();
    assert_eq!(manual_sent.status, status::SENT);
}

#[test]
fn concurrent_multi_group_stress_routes_multiple_steers_into_draft_and_dev_sessions_without_blocking() {
    let f = Fixture::new("router-multi-session-stress");
    let project_b = f.dir.join("project-b");
    std::fs::create_dir_all(&project_b).unwrap();
    let mut cfg = f.config();
    cfg.mode = MODE_AUTO.into();
    cfg.min_confidence = 0.7;
    cfg.bindings[0].title = "研发群A".into();
    cfg.bindings.push(model::Binding {
        conversation_id: "cidDraftGroup".into(),
        title: "审批确认群B".into(),
        cwd: project_b.to_string_lossy().into(),
        enabled: true,
        mode: model::MODE_DRAFT.into(),
        ..Default::default()
    });
    f.core.save_config(cfg).unwrap();

    // 1. Two running sessions in the SAME group A: one developing, one drafting!
    let mut dev_in = incoming("dev-1", "cidBound");
    dev_in.text = "把分支图标改成实心的".into();
    let dev_rec = claim(&f.core, dev_in);

    let mut draft_in = incoming("draft-1", "cidBound");
    draft_in.text = "分析 chat 区域 markdown 怎么渲染的".into();
    let draft_rec = claim(&f.core, draft_in);

    // 2. Three new messages arrive concurrently across BOTH groups (no busy lock blocking them!).
    let mut follow_dev = incoming("follow-dev", "cidBound");
    follow_dev.text = "顺便把 hover 背景也统一一下".into();
    let follow_dev = claim(&f.core, follow_dev);

    let mut follow_draft = incoming("follow-draft", "cidBound");
    follow_draft.text = "重点看看数学公式 KaTeX 部分".into();
    let follow_draft = claim(&f.core, follow_draft);

    let mut cross_group_draft_mode = incoming("cross-group-b", "cidDraftGroup");
    cross_group_draft_mode.text = "分支图标那单进展咋样了？".into();
    let cross_group_draft_mode = claim(&f.core, cross_group_draft_mode);

    let active_list = vec![
        ActiveSessionSummary {
            record_id: dev_rec.id.clone(),
            kind: "develop".into(),
            group_title: "研发群A".into(),
            conversation_id: "cidBound".into(),
            binding_id: dev_rec.binding_id.clone(),
            cwd: dev_rec.cwd.clone(),
            sender: dev_rec.sender.clone(),
            ask: dev_rec.text.clone(),
            task_brief: "统一分支图标".into(),
            branch: "fix/unify-branch-icon".into(),
            live_progress: "正在跑单测".into(),
            elapsed_secs: 900,
        },
        ActiveSessionSummary {
            record_id: draft_rec.id.clone(),
            kind: "draft".into(),
            group_title: "研发群A".into(),
            conversation_id: "cidBound".into(),
            binding_id: draft_rec.binding_id.clone(),
            cwd: draft_rec.cwd.clone(),
            sender: draft_rec.sender.clone(),
            ask: draft_rec.text.clone(),
            task_brief: String::new(),
            branch: String::new(),
            live_progress: "正在读取 Markdown.tsx".into(),
            elapsed_secs: 25,
        },
    ];

    // Route all 3 messages: follow_dev -> dev_rec, follow_draft -> draft_rec, cross_group_draft_mode -> dev_rec!
    for (rec, expected_target) in [
        (&follow_dev, &dev_rec.id),
        (&follow_draft, &draft_rec.id),
        (&cross_group_draft_mode, &dev_rec.id),
    ] {
        let decision = f
            .core
            .route_incoming_session_with(&rec.id, &rec.draft_run, &active_list, |_cwd, _sys, payload, _sel| {
                assert!(payload.contains(&dev_rec.id) && payload.contains(&draft_rec.id));
                Ok(json!({
                    "action": "steer",
                    "targetRecordId": expected_target,
                    "confidence": 0.92,
                    "reason": "命中对应运行中会话"
                })
                .to_string())
            })
            .unwrap();
        assert_eq!(
            decision,
            IncomingRouteDecision::Steer {
                target_record_id: expected_target.clone(),
                confidence: 0.92,
                reason: "命中对应运行中会话".into(),
                ack: None,
            }
        );
        f.core
            .mark_steered(&rec.id, &rec.draft_run, expected_target, "命中对应运行中会话")
            .unwrap();
    }

    // Lease expiration check: steered records whose target is still RUNNING must NEVER be prematurely expired!
    {
        let mut inner = f.core.lock();
        let old = now_ms() - 3_600_000;
        for row in &mut inner.inbox {
            if row.id == follow_dev.id || row.id == follow_draft.id {
                row.claimed_at = Some(old);
            }
        }
        assert!(
            !f.core.recover_expired_leases(&mut inner, now_ms()),
            "steered records linked to active running sessions must stay protected from lease timeout"
        );
    }

    // Cross-session authorization: draft_rec CANNOT reply for follow_dev, and dev_rec CANNOT reply for follow_draft!
    assert!(f.core.deliver_mid_turn_reply(&follow_dev.id, &draft_rec.id, "串台回复", Some(0.95)).is_err());
    assert!(f.core.deliver_mid_turn_reply(&follow_draft.id, &dev_rec.id, "串台回复", Some(0.95)).is_err());

    // Valid mid-turn replies:
    // - follow_dev (Group A, auto mode) -> SENT directly!
    let r1 = f.core.deliver_mid_turn_reply(&follow_dev.id, &dev_rec.id, "收到，已顺便把 hover 背景一起统一。", Some(0.93)).unwrap();
    assert_eq!(r1.delivered, "sent");
    assert_eq!(r1.record.status, status::SENT);

    // - follow_draft (Group A, auto mode) -> SENT directly from the running draft session!
    let r2 = f.core.deliver_mid_turn_reply(&follow_draft.id, &draft_rec.id, "收到，已经把 KaTeX 渲染链路一起分析进去。", Some(0.91)).unwrap();
    assert_eq!(r2.delivered, "sent");
    assert_eq!(r2.record.status, status::SENT);

    // - cross_group_draft_mode (Group B, draft mode!) -> respects Group B's draft-only mode and holds as DRAFTED!
    let r3 = f.core.deliver_mid_turn_reply(&cross_group_draft_mode.id, &dev_rec.id, "图标分支单测刚过，马上提 MR。", Some(0.95)).unwrap();
    assert_eq!(r3.delivered, "drafted");
    assert_eq!(r3.record.status, status::DRAFTED);
    assert!(r3.record.mid_turn_reply);
    assert_eq!(r3.record.conversation_id, "cidDraftGroup");
}
