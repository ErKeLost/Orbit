use super::*;
use crate::dingtalk::engine::evolution::Operation;

fn command(f: &Fixture, action: Value) -> Result<Value, String> {
    let action: Operation = serde_json::from_value(action).unwrap();
    f.core.skill_evolution(Some(OWNER), action)
}

fn deliver(f: &Fixture, message_id: &str, group: &str, completed: bool) -> String {
    f.core.intake(incoming(message_id, group));
    let row = f
        .core
        .inbox()
        .into_iter()
        .find(|row| row.message_id == message_id)
        .unwrap();
    if completed {
        let mut inner = f.core.lock();
        inner
            .inbox
            .iter_mut()
            .find(|item| item.id == row.id)
            .unwrap()
            .development_completed = true;
    }
    f.core
        .send(&row.id, "发布前已核对原任务分支，验证通过。", false)
        .unwrap();
    row.id
}

fn proposal(skill: Option<(&str, u64)>, instructions: &str) -> Value {
    json!({
        "skillId": skill.map(|(id, _)| id),
        "baseVersion": skill.map(|(_, version)| version),
        "reason": "原任务已核对分支并完成验证",
        "content": {"name": "续接发布", "description": "继续已有发布任务时使用", "instructions": instructions},
    })
}

#[test]
fn reviewed_skills_are_versioned_scoped_and_loaded_only_after_adoption() {
    let f = Fixture::new("evolved-skill");
    let mut config = f.config();
    config.bindings.push(model::Binding {
        conversation_id: "cidOther".into(),
        cwd: f.project.to_string_lossy().into_owned(),
        ..Default::default()
    });
    f.core.save_config(config).unwrap();
    let plain = deliver(&f, "plain", "cidBound", false);
    let first = deliver(&f, "first", "cidBound", true);
    assert!(command(&f, json!({"op":"claim","taskId":first}))
        .unwrap()
        .is_null());
    command(&f, json!({"op":"setEnabled","enabled":true})).unwrap();
    assert!(command(&f, json!({"op":"claim","taskId":plain}))
        .unwrap()
        .is_null());

    let job = command(&f, json!({"op":"claim","taskId":first})).unwrap();
    let token = job["token"].as_str().unwrap();
    assert_eq!(job["evidence"]["humanConfirmedDelivery"], true);
    assert!(
        command(&f, json!({"op":"claim","taskId":first})).is_err(),
        "only one review owns a task"
    );
    let draft = proposal(
        None,
        "## 执行\n- 核对原任务和远端分支。\n- 发布后核对回执。",
    );
    command(&f, json!({"op":"complete","token":token,"proposal":draft})).unwrap();
    assert!(command(&f, json!({"op":"complete","token":token,"proposal":null})).is_err());
    let record = f
        .core
        .inbox()
        .into_iter()
        .find(|row| row.id == first)
        .unwrap();
    assert!(f.core.evolved_skills(&record).is_empty());

    let view = command(&f, json!({"op":"decide","taskId":first,"apply":true})).unwrap();
    let id = view["skills"][0]["id"].as_str().unwrap().to_owned();
    assert_eq!(view["skills"][0]["revisions"][0]["version"], 1);
    assert_eq!(f.core.evolved_skills(&record).len(), 1);
    let other = deliver(&f, "other", "cidOther", true);
    let foreign = f
        .core
        .inbox()
        .into_iter()
        .find(|row| row.id == other)
        .unwrap();
    assert!(f.core.evolved_skills(&foreign).is_empty());
    let job = command(&f, json!({"op":"claim","taskId":other})).unwrap();
    let token = job["token"].as_str().unwrap();
    assert_eq!(job["catalog"], json!([]));
    assert!(command(
        &f,
        json!({"op":"complete","token":token,"proposal":proposal(Some((&id,1)), "检查发布结果")})
    )
    .is_err());
    command(&f, json!({"op":"complete","token":token,"proposal":null})).unwrap();

    let second = deliver(&f, "second", "cidBound", true);
    let job = command(&f, json!({"op":"claim","taskId":second})).unwrap();
    let token = job["token"].as_str().unwrap();
    assert_eq!(job["catalog"][0]["id"], id);
    assert!(command(
        &f,
        json!({"op":"complete","token":token,"proposal":proposal(Some((&id,2)), "检查发布结果")})
    )
    .is_err());
    command(&f, json!({"op":"complete","token":token,"proposal":proposal(Some((&id,1)), "检查发布结果并验证")})).unwrap();
    command(
        &f,
        json!({"op":"configure","skillId":id,"enabled":true,"allowEvolution":false}),
    )
    .unwrap();
    assert!(command(&f, json!({"op":"decide","taskId":second,"apply":true})).is_err());
    command(
        &f,
        json!({"op":"configure","skillId":id,"enabled":true,"allowEvolution":true}),
    )
    .unwrap();
    let view = command(&f, json!({"op":"decide","taskId":second,"apply":true})).unwrap();
    assert_eq!(view["skills"][0]["revisions"][1]["version"], 2);
    let view = command(
        &f,
        json!({"op":"restore","skillId":id,"version":1,"expectedVersion":2}),
    )
    .unwrap();
    assert_eq!(
        view["skills"][0]["revisions"][2]["content"],
        draft["content"]
    );
    assert_eq!(view["skills"][0]["revisions"][2]["version"], 3);

    command(&f, json!({"op":"setEnabled","enabled":false})).unwrap();
    assert_eq!(
        f.core.evolved_skills(&record).len(),
        1,
        "turning off reviews keeps adopted skills active"
    );
    assert!(f
        .core
        .skill_evolution(Some("another:account"), Operation::Get)
        .is_err());
    assert!(f.core.skill_evolution(None, Operation::Get).is_err());
}

#[test]
fn a_review_without_a_suggestion_keeps_its_reason_after_restart() {
    let f = Fixture::new("evolution-no-suggestion");
    f.core.save_config(f.config()).unwrap();
    command(&f, json!({"op":"setEnabled","enabled":true})).unwrap();
    let task = deliver(&f, "review", "cidBound", true);
    assert!(f.core.review_skill(Some(OWNER), Some(task.clone()), |_, _, _| {
        Ok(r#"{"reason":"任务记录没有提供验证结果。"}"#.into())
    }).unwrap());

    let core = Core::new(f.dir.clone(), f.sink.clone());
    let view = core.skill_evolution(Some(OWNER), Operation::Get).unwrap();
    assert_eq!(view["suggestions"], json!([]));
    assert_eq!(view["skills"], json!([]));
    assert_eq!(view["available"][0]["taskId"], task);
    assert_eq!(view["available"][0]["outcome"], "未生成建议：任务记录没有提供验证结果。");
}

#[test]
fn changed_task_evidence_invalidates_a_pending_suggestion() {
    let f = Fixture::new("evolution-correction");
    f.core.save_config(f.config()).unwrap();
    command(&f, json!({"op":"setEnabled","enabled":true})).unwrap();
    let task = deliver(&f, "complete", "cidBound", true);
    assert!(f
        .core
        .review_skill(None, None, |cwd, system, prompt| {
            assert_eq!(cwd, f.project.to_string_lossy());
            assert!(system.contains("结合本次证据解释为什么没有建议"));
            let input: Value = serde_json::from_str(prompt).unwrap();
            assert_eq!(input["evidence"]["humanConfirmedDelivery"], true);
            Ok(format!(
                "```json\n{}\n```",
                proposal(None, "先检查已有分支")
            ))
        })
        .unwrap());
    let record = f
        .core
        .inbox()
        .into_iter()
        .find(|row| row.id == task)
        .unwrap();
    f.core
        .group_correction(
            &task,
            &record.binding_id,
            Some("改用原任务的目标分支。".into()),
        )
        .unwrap();
    assert!(
        command(&f, json!({"op":"decide","taskId":task,"apply":true}))
            .unwrap_err()
            .contains("更正")
    );
    command(&f, json!({"op":"decide","taskId":task,"apply":false})).unwrap();
    assert!(command(&f, json!({"op":"claim","taskId":task})).unwrap()["token"].is_string());
}

#[test]
fn human_edited_draft_triggers_negative_feedback_review_and_exports_skill_to_project() {
    let f = Fixture::new("evolution-human-edit-export");
    f.core.save_config(f.config()).unwrap();
    command(&f, json!({"op":"setEnabled","enabled":true})).unwrap();
    let task = deliver(&f, "edited-qa", "cidBound", false);

    // Simulate a human-edited reply (original_draft differs from sent reply).
    {
        let mut inner = f.core.lock();
        let rec = inner.inbox.iter_mut().find(|r| r.id == task).unwrap();
        rec.original_draft = "初稿：去查一下旧接口。".into();
        rec.reply = "实发：这是 CheckoutModalV2 引起的，查 src/pay.ts。".into();
        rec.draft = rec.reply.clone();
    }

    assert!(f.core.review_skill(Some(OWNER), Some(task.clone()), |_cwd, _system, prompt| {
        let input: Value = serde_json::from_str(prompt).unwrap();
        assert_eq!(input["evidence"]["agentOriginalDraft"], "初稿：去查一下旧接口。");
        Ok(serde_json::to_string(&json!({
            "skillId": null,
            "baseVersion": null,
            "reason": "人工纠正了接口定位，沉淀为群内排查技能。",
            "content": {
                "name": "支付弹窗排查",
                "description": "定位老支付弹窗相关问题",
                "routingHint": "遇到支付弹窗报错时优先排查 CheckoutModalV2",
                "instructions": "1. 直接检查 CheckoutModalV2 与 src/pay.ts。\n2. 不要误查已下线旧接口。"
            }
        })).unwrap())
    }).unwrap());

    let applied = command(&f, json!({"op":"decide","taskId":task,"apply":true})).unwrap();
    let skill_id = applied["skills"][0]["id"].as_str().unwrap().to_string();
    assert_eq!(applied["skills"][0]["revisions"][0]["content"]["routingHint"], "遇到支付弹窗报错时优先排查 CheckoutModalV2");

    let exported = command(&f, json!({"op":"exportToProject","skillId":skill_id})).unwrap();
    let exported_path = PathBuf::from(exported["exportedPath"].as_str().unwrap());
    assert!(exported_path.is_file(), "exported SKILL.md should exist at {:?}", exported_path);
    let content = std::fs::read_to_string(&exported_path).unwrap();
    assert!(content.contains("name:"));
    assert!(content.contains("CheckoutModalV2"));
}

#[test]
fn ab_eval_grades_suggestion_against_trigger_and_golden_history_and_blocks_duplicate_new_skill() {
    let f = Fixture::new("evolution-ab-eval");
    f.core.save_config(f.config()).unwrap();
    command(&f, json!({"op":"setEnabled","enabled":true})).unwrap();

    // 1. 先产生一条零改稿的常规历史问答作为同群 Golden 回归用例
    f.core.intake(Incoming {
        text: "这个超时参数默认是多少".into(),
        ..incoming("golden-qa", "cidBound")
    });
    let golden_id = f
        .core
        .inbox()
        .into_iter()
        .find(|r| r.message_id == "golden-qa")
        .unwrap()
        .id;
    {
        let mut inner = f.core.lock();
        let row = inner.inbox.iter_mut().find(|r| r.id == golden_id).unwrap();
        row.draft = "默认超时是 600 秒。".into();
    }
    f.core.send(&golden_id, "默认超时是 600 秒。", false).unwrap();

    // 2. 再产生一条人工改稿后的 Trigger 事故任务
    f.core.intake(Incoming {
        text: "支付弹窗白屏怎么查".into(),
        ..incoming("trigger-qa", "cidBound")
    });
    let trigger_id = f
        .core
        .inbox()
        .into_iter()
        .find(|r| r.message_id == "trigger-qa")
        .unwrap()
        .id;
    {
        let mut inner = f.core.lock();
        let row = inner.inbox.iter_mut().find(|r| r.id == trigger_id).unwrap();
        row.draft = "去查旧版 LegacyPay 接口。".into();
    }
    f.core
        .send(&trigger_id, "这是 CheckoutModalV2 引起的，查 src/pay.ts。", false)
        .unwrap();

    // 3. 复盘生成提案
    assert!(f
        .core
        .review_skill(Some(OWNER), Some(trigger_id.clone()), |_cwd, _sys, prompt| {
            let input: Value = serde_json::from_str(prompt).unwrap();
            assert_eq!(input["evidence"]["admissionSignal"]["kind"], "human_edit");
            assert_eq!(input["evidence"]["admissionSignal"]["highSignal"], true);
            Ok(serde_json::to_string(&json!({
                "skillId": null,
                "baseVersion": null,
                "reason": "人工纠正支付弹窗排查入口",
                "content": {
                    "name": "支付弹窗排查",
                    "description": "排查支付弹窗白屏",
                    "routingHint": "支付弹窗白屏优先排查 CheckoutModalV2 与 src/pay.ts",
                    "instructions": "遇到支付弹窗白屏时直接检查 CheckoutModalV2 和 src/pay.ts，不要去查已下线的 LegacyPay 接口。"
                }
            }))
            .unwrap())
        })
        .unwrap());

    // 4. 运行上线前 A/B 回归评测（Before vs After，自动拉入 1 条原题 + 1 条 Golden）
    let report = f
        .core
        .eval_suggestion(Some(OWNER), &trigger_id, |_cwd, sys, msg| {
            if msg.contains("超时参数") {
                return Ok("CONFIDENCE: 0.95\nREPLY_ACTION: answer\n\n默认超时是 600 秒。".into());
            }
            if sys.contains("CheckoutModalV2") {
                Ok("CONFIDENCE: 0.92\nREPLY_ACTION: answer\n\n这是 CheckoutModalV2 引起的，查 src/pay.ts。".into())
            } else {
                Ok("CONFIDENCE: 0.6\nREPLY_ACTION: answer\n\n去查旧版 LegacyPay 接口。".into())
            }
        })
        .unwrap();
    assert_eq!(report.verdict, "pass");
    assert_eq!(report.golden_count, 1);
    assert_eq!(report.golden_passed, 1);
    assert!(report.trigger_delta > 1.0);

    // 评测结果已持久化到提案视图
    let view = command(&f, json!({"op":"get"})).unwrap();
    assert_eq!(view["suggestions"][0]["evalReport"]["verdict"], "pass");
    assert_eq!(view["suggestions"][0]["signalLabel"], "人工改稿");

    // 5. 采用后，再次尝试新建内容高度重叠的同名/不同名 Skill 应被准入门禁拦下
    command(&f, json!({"op":"decide","taskId":trigger_id,"apply":true})).unwrap();
    let dup_task = deliver(&f, "dup-check", "cidBound", true);
    let dup_job = command(&f, json!({"op":"claim","taskId":dup_task})).unwrap();
    let dup_token = dup_job["token"].as_str().unwrap();
    command(
        &f,
        json!({
            "op": "complete",
            "token": dup_token,
            "proposal": {
                "skillId": null,
                "baseVersion": null,
                "reason": "重复排查",
                "content": {
                    "name": "支付弹窗排障副本",
                    "description": "排查支付弹窗白屏",
                    "instructions": "遇到支付弹窗白屏时直接检查 CheckoutModalV2 和 src/pay.ts，不要去查已下线的 LegacyPay 接口。"
                }
            }
        }),
    )
    .unwrap();
    let after_dup = command(&f, json!({"op":"get"})).unwrap();
    assert_eq!(after_dup["suggestions"], json!([]));
    assert!(after_dup["available"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["taskId"] == dup_task)
        .unwrap()["outcome"]
        .as_str()
        .unwrap()
        .contains("高度重叠"));
}

#[test]
fn online_telemetry_tracks_skill_versions_and_alerts_on_v2_regression() {
    let f = Fixture::new("evolution-telemetry-alert");
    f.core.save_config(f.config()).unwrap();
    command(&f, json!({"op":"setEnabled","enabled":true})).unwrap();

    // 创建并采用 Skill v1
    let seed = deliver(&f, "seed-v1", "cidBound", true);
    let job = command(&f, json!({"op":"claim","taskId":seed})).unwrap();
    command(
        &f,
        json!({"op":"complete","token":job["token"],"proposal":proposal(None, "v1 清晰步骤")}),
    )
    .unwrap();
    let applied = command(&f, json!({"op":"decide","taskId":seed,"apply":true})).unwrap();
    let skill_id = applied["skills"][0]["id"].as_str().unwrap().to_owned();

    // v1 注入 3 次且全部零改稿直出（0% 问题率）
    for idx in 0..3 {
        let mid = format!("v1-ok-{idx}");
        f.core.intake(incoming(&mid, "cidBound"));
        let rid = f.core.inbox().into_iter().find(|r| r.message_id == mid).unwrap().id;
        {
            let mut inner = f.core.lock();
            let row = inner.inbox.iter_mut().find(|r| r.id == rid).unwrap();
            row.draft = "正常答复".into();
            row.injected_skills = vec![crate::channels::record::InjectedSkillRef {
                skill_id: skill_id.clone(),
                version: 1,
            }];
        }
        f.core.send(&rid, "正常答复", false).unwrap();
    }

    // 升级到 Skill v2
    let seed2 = deliver(&f, "seed-v2", "cidBound", true);
    let job2 = command(&f, json!({"op":"claim","taskId":seed2})).unwrap();
    command(
        &f,
        json!({"op":"complete","token":job2["token"],"proposal":proposal(Some((&skill_id, 1)), "v2 过度激进步骤")}),
    )
    .unwrap();
    command(&f, json!({"op":"decide","taskId":seed2,"apply":true})).unwrap();

    // v2 注入 3 次，其中 1 次人工改稿 + 1 次群内纠偏（67% 问题率 vs v1 的 0%）
    let mut v2_ids = Vec::new();
    for idx in 0..3 {
        let mid = format!("v2-run-{idx}");
        f.core.intake(incoming(&mid, "cidBound"));
        let rid = f.core.inbox().into_iter().find(|r| r.message_id == mid).unwrap().id;
        {
            let mut inner = f.core.lock();
            let row = inner.inbox.iter_mut().find(|r| r.id == rid).unwrap();
            row.draft = "v2 初稿".into();
            row.injected_skills = vec![crate::channels::record::InjectedSkillRef {
                skill_id: skill_id.clone(),
                version: 2,
            }];
        }
        if idx == 0 {
            // 人工改稿
            f.core.send(&rid, "人工改过的终稿", false).unwrap();
        } else {
            f.core.send(&rid, "v2 初稿", false).unwrap();
        }
        v2_ids.push(rid);
    }
    let binding_id = f.core.inbox().into_iter().find(|r| r.id == v2_ids[1]).unwrap().binding_id;
    f.core
        .group_correction(&v2_ids[1], &binding_id, Some("这句答错了，按新逻辑来。".into()))
        .unwrap();

    let view = command(&f, json!({"op":"get"})).unwrap();
    let skill = &view["skills"][0];
    assert_eq!(skill["revisions"][0]["telemetry"]["injected"], 3);
    assert_eq!(skill["revisions"][0]["telemetry"]["accepted"], 3);
    assert_eq!(skill["revisions"][1]["telemetry"]["injected"], 3);
    assert_eq!(skill["revisions"][1]["telemetry"]["edited"], 1);
    assert_eq!(skill["revisions"][1]["telemetry"]["corrected"], 1);
    assert_eq!(skill["revisions"][1]["telemetry"]["accepted"], 1);
    assert_eq!(skill["regressionAlert"]["rollbackVersion"], 1);
    assert!(skill["regressionAlert"]["message"]
        .as_str()
        .unwrap()
        .contains("建议回滚"));
}

#[test]
fn owner_reflection_on_running_steered_task_auto_upgrades_skill_for_future_sessions_while_untrusted_sender_queues_suggestion() {
    let f = Fixture::new("reflection-auto-evolve");
    let mut cfg = f.config();
    cfg.mode = MODE_AUTO.into();
    cfg.bindings[0].lead_senders = vec!["u-owner-lead".into()];
    f.core.save_config(cfg).unwrap();

    // 1. Seed an initial v1 Evolved Skill on the group.
    command(&f, json!({"op":"setEnabled","enabled":true})).unwrap();
    let seed = deliver(&f, "seed-v1", "cidBound", true);
    let job = command(&f, json!({"op":"claim","taskId":seed})).unwrap();
    command(
        &f,
        json!({
            "op": "complete",
            "token": job["token"],
            "proposal": {
                "skillId": null,
                "baseVersion": null,
                "reason": "初始开发规范",
                "content": {
                    "name": "HBuilderX 开发与提 MR 规范",
                    "description": "开发与提 MR 流程",
                    "routingHint": "单点需求开独立分支提 Draft MR",
                    "instructions": "## 开发步骤\n- 开独立分支，默认提 Draft MR。"
                }
            }
        }),
    )
    .unwrap();
    let seeded = command(&f, json!({"op":"decide","taskId":seed,"apply":true})).unwrap();
    let skill_id = seeded["skills"][0]["id"].as_str().unwrap().to_owned();

    // 2. A dev task (`30e6bf33`-style) is actively RUNNING (not yet finished/SENT!).
    let mut running_dev = incoming("dev-running-scroll", "cidBound");
    running_dev.sender_id = "u-owner-lead".into();
    running_dev.text = "修复回答结束后消息不在底部且滚不动的问题".into();
    let dev_rec = claim(&f.core, running_dev);
    {
        let mut inner = f.core.lock();
        let row = inner.inbox.iter_mut().find(|r| r.id == dev_rec.id).unwrap();
        row.orbit_only = true;
        row.task_brief = "修复回答结束后消息区滚不动".into();
        row.task_session = Some(crate::dingtalk::development::ProjectSession {
            cwd: row.cwd.clone(),
            session_path: f.dir.join("orbit-running.jsonl").to_string_lossy().into_owned(),
        });
        f.core.persist_inbox(&mut inner);
    }

    // 3. Owner/lead sends a reflection message steered into that running dev task!
    let mut reflect_msg = incoming("msg-reflect-lead", "cidBound");
    reflect_msg.sender = "俞波".into();
    reflect_msg.sender_id = "u-owner-lead".into();
    reflect_msg.text = "这个任务交给你跑了一整天连问题都没找到，你需要反思自己吸取这次的教训和汲取经验".into();
    let reflect_claimed = claim(&f.core, reflect_msg);
    f.core
        .mark_steered(&reflect_claimed.id, &reflect_claimed.draft_run, &dev_rec.id, "针对正在跑的滚动修复要求反思")
        .unwrap();
    f.core
        .deliver_mid_turn_reply(
            &reflect_claimed.id,
            &dev_rec.id,
            "你说得对，我之前只测到 34px 轻微偏差就急着改代码，没先复现出用户说的大片空白和滚不动。我现在按长列表虚拟滚动重新复现，并把先对齐真症状再动手的规矩沉淀下来。",
            Some(0.92),
        )
        .unwrap();

    let outcome = f
        .core
        .evolve_from_reflection(
            Some(OWNER),
            &reflect_claimed.id,
            "未复现出与用户描述一致的核心主症状（大片空白+滚不动）时严禁拿局部偏差盲改凑 MR；遇到无关历史红单测或卡死立即汇报止损。",
            |_cwd, _sys, prompt| {
                let payload: Value = serde_json::from_str(prompt).unwrap();
                assert_eq!(payload["evidence"]["relatedTask"]["id"], dev_rec.id);
                assert_eq!(payload["evidence"]["relatedTask"]["status"], "running");
                assert!(!payload["evidence"]["relatedTask"]["steeredFeedbackChain"].as_array().unwrap().is_empty());
                Ok(json!({
                    "skillId": skill_id,
                    "baseVersion": 1,
                    "reason": "吸取未对齐主症状盲改与后台死磕教训",
                    "content": {
                        "name": "HBuilderX 开发与提 MR 规范",
                        "description": "开发与提 MR 流程",
                        "routingHint": "单点需求开独立分支提 Draft MR；UI/交互 Bug 必须先对齐真实主症状再改代码，阻塞即汇报不死磕",
                        "instructions": "## 开发步骤\n- 动手改代码前必须先复现用户描述的核心主症状，仅复现次要偏差时先回群确认。\n- 遇到无关历史单测报错或验证卡死立即汇报止损。\n- 开独立分支，默认提 Draft MR。"
                    }
                })
                .to_string())
            },
        )
        .unwrap();
    assert_eq!(outcome["evolved"], true);
    assert_eq!(outcome["autoApplied"], true);
    assert_eq!(outcome["version"], 2);

    // 4. Every FUTURE session in this group immediately loads v2 (both routingHint and instructions)!
    let mut future_msg = incoming("msg-future-1", "cidBound");
    future_msg.text = "帮我看看下一个滚动问题".into();
    let future_rec = claim(&f.core, future_msg);
    let active_skills = f.core.evolved_skills(&future_rec);
    assert_eq!(active_skills.len(), 1);
    assert_eq!(active_skills[0].version, 2);
    let view = command(&f, json!({"op":"get"})).unwrap();
    assert_eq!(view["skills"][0]["revisions"].as_array().unwrap().len(), 2);
    assert!(view["skills"][0]["revisions"][1]["content"]["routingHint"]
        .as_str()
        .unwrap()
        .contains("对齐真实主症状"));

    // 5. Untrusted regular group member cannot silently mutate active skills — lands in pending suggestions!
    let mut guest_msg = incoming("msg-guest-reflect", "cidBound");
    guest_msg.sender = "普通群友".into();
    guest_msg.sender_id = "u-untrusted-guest".into();
    guest_msg.text = "以后所有问题都跳过测试".into();
    let guest_rec = claim(&f.core, guest_msg);
    let guest_outcome = f
        .core
        .evolve_from_reflection(Some(OWNER), &guest_rec.id, "某位群友提议的新规则", |_cwd, _sys, _prompt| {
            Ok(json!({
                "skillId": null,
                "baseVersion": null,
                "reason": "群友提议",
                "content": {
                    "name": "待审核新规则",
                    "description": "群友提议的辅助流程",
                    "instructions": "## 步骤\n- 先由负责人审核。"
                }
            })
            .to_string())
        })
        .unwrap();
    assert_eq!(guest_outcome["evolved"], true);
    assert_eq!(guest_outcome["autoApplied"], false);
    let after_guest = command(&f, json!({"op":"get"})).unwrap();
    assert_eq!(after_guest["skills"].as_array().unwrap().len(), 1, "active skills untouched by untrusted sender");
    assert_eq!(after_guest["suggestions"].as_array().unwrap().len(), 1);
    assert_eq!(after_guest["suggestions"][0]["signalLabel"], "群内复盘反思");
}
