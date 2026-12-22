//! 员工定义与流程任务的命令：读写定义（带版本）、发起任务、按阶段推进、等人确认 / 补充、重试、
//! 到点触发计划。推进只经过这里：普通的收件箱 patch 不能把流程任务写成「已起草」或「已发送」。

use super::*;
use crate::dingtalk::employee::{self, Assignment, Definition, File, Operation, Revision, Scope, StageResult};

fn enter_stage(record: &mut Record, work: &mut Assignment, flow: &employee::Flow, cursor: usize, now: i64) {
    let stage = &flow.stages[cursor];
    work.cursor = cursor;
    record.orbit_only = stage.confirm;
    record.needs_human = stage.confirm;
    if stage.confirm {
        work.waiting = "confirm".into();
        record.status = status::NEEDS_YOU.into();
        record.draft = work.history.last().map(|r| r.text.clone()).unwrap_or_default();
        record.error = format!("阶段「{}」开始前需要你确认", stage.title);
        work.note(now, "wait_confirm", format!("等你确认后进入阶段「{}」", stage.title));
    } else {
        record.status = status::QUEUED.into();
        record.draft.clear();
        record.error.clear();
        work.note(now, "stage_queued", format!("阶段「{}」· {}", stage.title, stage.worker));
    }
}

fn advance(record: &mut Record, work: &mut Assignment, flow: &employee::Flow, from: usize, now: i64) {
    if work.stages.is_none() && flow.stages.iter().skip(from).any(|stage| !stage.when.is_empty()) {
        work.planning_from = Some(from);
        record.status = status::QUEUED.into();
        record.orbit_only = false;
        record.needs_human = false;
        record.draft.clear();
        record.error.clear();
        work.note(now, "planning", "等待 agent 判断适用阶段");
    } else if let Some(cursor) = (from..flow.stages.len()).find(|i| work.stages.as_ref().is_none_or(|plan| plan.contains(i))) {
        enter_stage(record, work, flow, cursor, now);
    } else if let Some(last) = work.history.last() {
        record.status = status::DRAFTED.into();
        record.orbit_only = false;
        record.needs_human = false;
        record.confidence = work.auto_send.then_some(1.0);
        record.draft = last.text.clone();
        record.error.clear();
        work.finished = true;
        work.note(
            now,
            "finished",
            if work.auto_send { "流程完成，准备自动发送" } else { "流程完成，等你确认后发送" },
        );
    } else {
        let reason = "agent 判断没有适用阶段，已跳过流程";
        work.finished = true;
        work.note(now, "skipped", reason);
        record.status = status::IGNORED.into();
        record.notes.push(reason.into());
    }
}

fn start_flow(record: &mut Record, flow: &employee::Flow, revision: u64, source: &str, stages: Option<Vec<usize>>, now: i64) {
    let mut work = Assignment::new(flow, revision, source, now);
    work.stages = stages;
    record.notes.push(format!("按流程「{}」处理（{} 个阶段）", flow.name, work.total));
    advance(record, &mut work, flow, 0, now);
    record.assignment = Some(work);
}

impl Core {
    pub(super) fn employee_file(&self, owner: &str, binding_id: &str) -> File {
        read_json(&File::path(&self.dir, owner, binding_id))
    }

    pub(super) fn write_employee(&self, file: &File) -> Result<(), String> {
        let dir = self.dir.join("dingtalk-employees");
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        write_json(&File::path(&self.dir, &file.owner, &file.binding_id), file)
    }

    fn scoped_binding(inner: &Inner, scope: &Scope) -> Result<model::Binding, String> {
        inner.config
            .binding(&scope.binding_id)
            .filter(|b| b.enabled && b.conversation_id == scope.conversation_id && b.cwd == scope.cwd)
            .cloned()
            .ok_or_else(|| "群或项目绑定已变更".to_string())
    }

    pub(super) fn workflow_candidates(&self, record: &Record) -> Result<Option<Value>, String> {
        let file = self.employee_file(&record.owner_profile, &record.binding_id);
        let describe = |flow: &employee::Flow, index: usize, from: usize| {
            json!({
                "index": index, "name": flow.name, "hints": flow.keywords,
                "stages": flow.stages.iter().enumerate().skip(from).map(|(i, stage)| {
                    json!({"index": i, "title": stage.title, "condition": stage.when})
                }).collect::<Vec<_>>(),
            })
        };
        if let Some(work) = &record.assignment {
            let Some(from) = work.planning_from else { return Ok(None) };
            let (_, flow) = Self::pinned(&file, work)?;
            return Ok(Some(json!({"revision": work.revision, "required": true, "flows": [describe(&flow, 0, from)]})));
        }
        let current = &file.current;
        if current.spec.flows.is_empty() || record.owner_command {
            return Ok(None);
        }
        let flows: Vec<_> = current.spec.flows.iter().enumerate().map(|(i, flow)| describe(flow, i, 0)).collect();
        Ok(Some(json!({"revision": current.revision, "fallback": current.spec.fallback, "flows": flows})))
    }

    /// 一件任务用它发起时钉住的版本；那个版本已被清理就明确拒绝，不悄悄换规则。
    fn pinned(file: &File, work: &Assignment) -> Result<(Definition, employee::Flow), String> {
        let spec = if file.current.revision == work.revision {
            file.current.spec.clone()
        } else {
            file.history.iter().find(|r| r.revision == work.revision).map(|r| r.spec.clone()).ok_or("这件任务使用的员工定义版本已被清理，无法继续；请重新发起")?
        };
        let flow = spec.flow(&work.flow).cloned().ok_or("这件任务的流程已不存在")?;
        Ok((spec, flow))
    }

    #[allow(clippy::too_many_arguments, reason = "one launch record: scope, revision, flow, input, dedupe key, source and send mode")]
    fn launch(&self, scope: &Scope, revision: u64, flow: &str, input: &str, key: &str, source: &str, auto_send: bool) -> Result<Record, String> {
        let record = {
            let mut inner = self.lock();
            let binding = Self::scoped_binding(&inner, scope)?;
            if input.trim().is_empty() || input.chars().count() > 8000 {
                return Err("请填写 1 到 8000 字的任务输入".into());
            }
            let event_key = format!("employee:{key}");
            if inner.inbox.iter().any(|r| r.event_key == event_key) {
                return Err("这个任务已经发起过".into());
            }
            let file = self.employee_file(&scope.owner, &scope.binding_id);
            let spec = if file.current.revision == revision {
                file.current.spec.clone()
            } else {
                return Err("员工定义已更新，请刷新后重新发起".into());
            };
            let flow = spec.flow(flow).or_else(|| spec.flow(&spec.fallback)).ok_or("流程不存在")?;
            let now = now_ms();
            let mut record = Record {
                id: uuid::Uuid::new_v4().to_string(),
                event_key,
                conversation_id: binding.conversation_id.clone(),
                title: model::display_title(&binding),
                sender: source.into(),
                text: input.trim().to_owned(),
                owner_profile: scope.owner.clone(),
                created_at: now,
                received_at: now,
                binding_id: binding.id,
                cwd: binding.cwd,
                ..Record::default()
            };
            start_flow(&mut record, flow, revision, source, None, now);
            if let Some(work) = record.assignment.as_mut() {
                work.auto_send = auto_send;
            }
            inner.inbox.push(record.clone());
            self.persist_inbox(&mut inner);
            record
        };
        self.sink.changed();
        if record.status == status::QUEUED {
            self.sink.message(&record);
        }
        Ok(record)
    }

    /// 当前登录的账号：先用状态页的新鲜缓存，过期了就问一次 dws（不写回缓存，免得盖掉完整的快照）。
    fn signed_in_owner(&self) -> String {
        let fresh = {
            let inner = self.lock();
            inner.auth.as_ref().filter(|(at, snapshot)| snapshot.authenticated && !snapshot.failed && at.elapsed() < AUTH_TTL).map(|(_, snapshot)| snapshot.owner_profile.clone())
        };
        if let Some(owner) = fresh.filter(|owner| !owner.is_empty()) {
            return owner;
        }
        let config = self.config();
        dws::resolve(&config.dws_path, &self.dir).map(|resolved| authenticated_owner(&resolved.path, &config.profile)).unwrap_or_default()
    }

    pub(crate) fn employee(&self, scope: &Scope, op: Operation) -> Result<Value, String> {
        let (inner, owner) = self.verified_owner()?;
        drop(inner);
        if owner != scope.owner {
            return Err("当前钉钉账号已变更，请刷新后重试".into());
        }
        {
            let inner = self.lock();
            Self::scoped_binding(&inner, scope)?;
        }
        match op {
            Operation::Get => {
                let file = self.employee_file(&scope.owner, &scope.binding_id);
                let mut runs: Vec<Record> = self.lock().inbox.iter().filter(|r| r.assignment.is_some() && r.binding_id == scope.binding_id && r.owner_profile == scope.owner).cloned().collect();
                runs.sort_by_key(|r| std::cmp::Reverse(r.received_at));
                Ok(json!({ "current": file.current, "history": file.history, "clocks": file.clocks, "runs": runs }))
            }
            Operation::Save { revision, spec } => {
                let mut file = self.employee_file(&scope.owner, &scope.binding_id);
                if file.current.revision != revision {
                    return Err("员工定义已被修改，请刷新后再保存".into());
                }
                spec.validate()?;
                let now = now_ms();
                if file.current.revision > 0 {
                    file.history.push(file.current.clone());
                    if file.history.len() > employee::MAX_HISTORY {
                        file.history.remove(0);
                    }
                }
                file.owner = scope.owner.clone();
                file.binding_id = scope.binding_id.clone();
                file.current = Revision { revision: revision + 1, saved_at: now, spec };
                self.write_employee(&file)?;
                self.sink.changed();
                Ok(json!({ "current": file.current }))
            }
            Operation::Restore { revision, version } => {
                let mut file = self.employee_file(&scope.owner, &scope.binding_id);
                if file.current.revision != revision {
                    return Err("员工定义已被修改，请刷新后再恢复".into());
                }
                let spec = file.history.iter().find(|r| r.revision == version).map(|r| r.spec.clone()).ok_or("找不到这个版本")?;
                file.history.push(file.current.clone());
                file.current = Revision { revision: revision + 1, saved_at: now_ms(), spec };
                self.write_employee(&file)?;
                self.sink.changed();
                Ok(json!({ "current": file.current }))
            }
            Operation::Launch { revision, flow, input, key } => self.launch(scope, revision, &flow, &input, &key, "手动发起", false).map(|r| json!(r)),
            Operation::Dispatch { id, run, plan } => {
                let record = {
                    let mut inner = self.lock();
                    Self::scoped_binding(&inner, scope)?;
                    let index = inner.inbox.iter().position(|r| r.id == id && r.owner_profile == scope.owner
                        && r.binding_id == scope.binding_id && r.cwd == scope.cwd && r.conversation_id == scope.conversation_id)
                        .ok_or("找不到这条任务")?;
                    let mut record = inner.inbox[index].clone();
                    if run.is_empty() || record.status != status::RUNNING || record.draft_run != run || record.owner_command || inner.sending.contains_key(&id) {
                        return Err("这轮任务执行已结束".into());
                    }
                    let file = self.employee_file(&scope.owner, &scope.binding_id);
                    let now = now_ms();
                    if let Some(mut work) = record.assignment.take() {
                        let from = work.planning_from.take().ok_or("此任务已有阶段计划")?;
                        let (_, flow) = Self::pinned(&file, &work)?;
                        plan.select(work.revision, &[&flow], from)?;
                        work.stages = Some(plan.stages);
                        advance(&mut record, &mut work, &flow, from, now);
                        record.assignment = Some(work);
                    } else {
                        let current = &file.current;
                        let flows: Vec<_> = current.spec.flows.iter().collect();
                        let flow = plan.select(current.revision, &flows, 0)?;
                        start_flow(&mut record, flow, current.revision, "群消息", Some(plan.stages), now);
                    }
                    record.draft_run.clear();
                    inner.inbox[index] = record.clone();
                    self.persist_inbox(&mut inner);
                    record
                };
                self.sink.changed();
                if record.status == status::QUEUED {
                    self.sink.message(&record);
                }
                Ok(json!(record))
            }
            Operation::Next { id, run } => {
                let inner = self.lock();
                let record = inner.inbox.iter().find(|r| r.id == id && r.owner_profile == scope.owner && r.binding_id == scope.binding_id).ok_or("找不到这条任务")?;
                let work = record.assignment.as_ref().ok_or("这不是流程任务")?;
                if record.status != status::RUNNING || record.draft_run != run || work.planning_from.is_some() {
                    return Err("这轮任务执行已结束".into());
                }
                let (spec, flow) = Self::pinned(&self.employee_file(&scope.owner, &scope.binding_id), work)?;
                let stage = flow.stages.get(work.cursor).ok_or("阶段不存在")?;
                let worker = spec.workers.iter().find(|w| w.name == stage.worker).ok_or("岗位不存在")?;
                let references: Vec<_> = spec.references.iter().filter(|r| (r.worker.is_empty() || r.worker == worker.name) && (r.member.is_empty() || r.member == record.sender_id)).collect();
                Ok(json!({
                    "flow": flow.name, "cursor": work.cursor, "total": work.total, "stage": stage, "worker": worker,
                    "references": references, "history": work.history, "input": record.text, "sender": record.sender,
                    "quoted": record.quoted,
                }))
            }
            Operation::Commit { id, run, cursor, text, question } => {
                let record = {
                    let mut inner = self.lock();
                    let index = inner.inbox.iter().position(|r| r.id == id && r.owner_profile == scope.owner && r.binding_id == scope.binding_id).ok_or("找不到这条任务")?;
                    if inner.sending.contains_key(&id) {
                        return Err("正在发送，请稍候".into());
                    }
                    let mut record = inner.inbox[index].clone();
                    let mut work = record.assignment.clone().ok_or("这不是流程任务")?;
                    if record.status != status::RUNNING || record.draft_run != run || work.cursor != cursor || !work.waiting.is_empty() || work.planning_from.is_some() {
                        return Err("这轮任务执行已结束或正在等人处理".into());
                    }
                    let (_spec, flow) = Self::pinned(&self.employee_file(&scope.owner, &scope.binding_id), &work)?;
                    let stage = flow.stages[cursor].clone();
                    let now = now_ms();
                    record.draft_run.clear();
                    if let Some(question) = question.filter(|q| !q.trim().is_empty()) {
                        work.waiting = "input".into();
                        work.note(now, "wait_input", format!("岗位「{}」请求补充信息", stage.worker));
                        record.status = status::NEEDS_YOU.into();
                        record.orbit_only = true;
                        record.needs_human = true;
                        record.draft = question.trim().to_owned();
                        record.error = format!("岗位「{}」需要你补充信息后继续", stage.worker);
                    } else {
                        let text = text.trim();
                        if text.is_empty() {
                            return Err("岗位没有给出结果".into());
                        }
                        work.history.push(StageResult { stage: stage.title.clone(), author: stage.worker.clone(), text: text.to_owned() });
                        work.note(now, "stage_done", format!("阶段「{}」· {}", stage.title, stage.worker));
                        advance(&mut record, &mut work, &flow, cursor + 1, now);
                    }
                    record.assignment = Some(work);
                    inner.inbox[index] = record.clone();
                    self.persist_inbox(&mut inner);
                    record
                };
                self.sink.changed();
                if record.status == status::QUEUED {
                    self.sink.message(&record);
                }
                Ok(json!(record))
            }
            Operation::Decide { id, cursor, answer, reject } => {
                let record = {
                    let mut inner = self.lock();
                    let index = inner.inbox.iter().position(|r| r.id == id && r.owner_profile == scope.owner && r.binding_id == scope.binding_id).ok_or("找不到这条任务")?;
                    if inner.sending.contains_key(&id) {
                        return Err("正在发送，请稍候".into());
                    }
                    let mut record = inner.inbox[index].clone();
                    let mut work = record.assignment.clone().ok_or("这不是流程任务")?;
                    if record.status != status::NEEDS_YOU || work.waiting.is_empty() || work.cursor != cursor {
                        return Err("这件任务现在不需要你处理".into());
                    }
                    let (_, flow) = Self::pinned(&self.employee_file(&scope.owner, &scope.binding_id), &work)?;
                    let stage = flow.stages[cursor].clone();
                    let now = now_ms();
                    let waiting = work.waiting.clone();
                    if reject {
                        work.finished = true;
                        work.waiting.clear();
                        work.note(now, "rejected", format!("你拒绝了继续（阶段「{}」）", stage.title));
                        record.status = status::IGNORED.into();
                        record.needs_human = false;
                        record.error.clear();
                        record.notes.push(format!("你在阶段「{}」拒绝了继续", stage.title));
                    } else {
                        if waiting == "input" {
                            if answer.trim().is_empty() {
                                return Err("请填写要补充的信息".into());
                            }
                            work.history.push(StageResult { stage: stage.title.clone(), author: "本人补充".into(), text: answer.trim().to_owned() });
                        }
                        work.note(now, "decided", if waiting == "input" { "已补充信息，重跑当前阶段" } else { "已确认继续" });
                        work.waiting.clear();
                        record.status = status::QUEUED.into();
                        record.orbit_only = false;
                        record.needs_human = false;
                        record.draft.clear();
                        record.error.clear();
                        record.draft_run.clear();
                    }
                    record.assignment = Some(work);
                    inner.inbox[index] = record.clone();
                    self.persist_inbox(&mut inner);
                    record
                };
                self.sink.changed();
                if record.status == status::QUEUED {
                    self.sink.message(&record);
                }
                Ok(json!(record))
            }
            Operation::Retry { id } => {
                let record = {
                    let mut inner = self.lock();
                    let index = inner.inbox.iter().position(|r| r.id == id && r.owner_profile == scope.owner && r.binding_id == scope.binding_id).ok_or("找不到这条任务")?;
                    if inner.sending.contains_key(&id) {
                        return Err("正在发送，请稍候".into());
                    }
                    let record = &mut inner.inbox[index];
                    let work = record.assignment.as_mut().ok_or("这不是流程任务")?;
                    if work.finished || !work.waiting.is_empty() || record.status == status::RUNNING || record.status == status::QUEUED {
                        return Err("这件任务现在不能重试".into());
                    }
                    work.note(now_ms(), "retried", format!("重跑阶段「{}」", work.cursor + 1));
                    record.status = status::QUEUED.into();
                    record.orbit_only = false;
                    record.needs_human = false;
                    record.draft.clear();
                    record.draft_run.clear();
                    record.error.clear();
                    let record = record.clone();
                    self.persist_inbox(&mut inner);
                    record
                };
                self.sink.changed();
                self.sink.message(&record);
                Ok(json!(record))
            }
        }
    }

    /// 到点的计划：每个时间槽只发起一次；只为当前已登录的账号跑（发送用的是记录上的账号）。
    pub(crate) fn employee_tick(&self) -> Result<usize, String> {
        let dir = self.dir.join("dingtalk-employees");
        let entries = match std::fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(_) => return Ok(0),
        };
        let owner = self.signed_in_owner();
        if owner.is_empty() {
            return Ok(0);
        }
        let now = now_ms();
        let mut launched = 0;
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().is_none_or(|e| e != "json") {
                continue;
            }
            let Ok(body) = std::fs::read_to_string(&path) else { continue };
            let Ok(mut file) = serde_json::from_str::<File>(&body) else { continue };
            let binding = self.lock().config.binding(&file.binding_id).filter(|b| b.enabled).map(|b| (b.conversation_id.clone(), b.cwd.clone()));
            let Some((conversation_id, cwd)) = binding else { continue };
            if owner != file.owner {
                continue;
            }
            let scope = Scope { owner: file.owner.clone(), binding_id: file.binding_id.clone(), conversation_id, cwd };
            let mut touched = false;
            for plan in file.current.spec.schedules.clone() {
                let Some(slot) = plan.due(now, file.clocks.get(&plan.id)) else { continue };
                let key = format!("{}:{slot}", plan.id);
                match self.launch(&scope, file.current.revision, &plan.flow, &plan.input, &key, "定时计划", plan.auto_send) {
                    Ok(_) => {
                        let clock = file.clocks.entry(plan.id.clone()).or_default();
                        clock.slot = slot;
                        clock.count += 1;
                        touched = true;
                        launched += 1;
                    }
                    Err(error) => log::warn!("dingtalk: schedule {} did not launch: {error}", plan.id),
                }
            }
            if touched {
                self.write_employee(&file)?;
            }
        }
        if launched > 0 {
            self.sink.changed();
        }
        Ok(launched)
    }
}
