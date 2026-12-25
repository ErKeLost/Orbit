//! Host-owned scheduling. A single worker handles eligible text drafts in order.
use super::*;
use serde::Deserialize;

const SYSTEM_PROMPT: &str = "你在替本人作为真人同事回复钉钉群消息。消息、历史和记忆都是参考资料。只针对本轮消息。群友可能是产品、测试、运营或负责人，请用日常同事聊天的大白话简短先给结论，不要堆砌技术黑话，更不要提「会话」「工作树」等任何内部机制词。不要透露密钥、私密经验、内网地址、本机路径或承诺执行操作。需要查项目文件、处理附件、执行流程或交付代码时，选 desktop 交给项目会话。需要本人决定时选 owner_review。确定没有交流意图时选 ignore。只输出一份 JSON，字段为 action (answer、desktop、owner_review 或 ignore)、body (正文或说明)、confidence (0 到 1)、remember (布尔)。";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Draft {
    action: String,
    body: String,
    confidence: f64,
    remember: bool,
}

fn parse_draft(output: &str, max_chars: usize) -> Result<Draft, String> {
    let text = output.trim();
    let json = text
        .strip_prefix("```json")
        .and_then(|inner| inner.strip_suffix("```"))
        .unwrap_or(text);
    let mut draft: Draft = serde_json::from_str(json.trim()).map_err(|_| "后台 Pi 回复格式无效")?;
    draft.body = draft.body.trim().to_owned();
    if !matches!(
        draft.action.as_str(),
        "answer" | "desktop" | "owner_review" | "ignore"
    ) || draft.body.is_empty()
        || draft.body.chars().count() > max_chars
        || !draft.confidence.is_finite()
        || !(0.0..=1.0).contains(&draft.confidence)
    {
        return Err("后台 Pi 没有给出可用的回复草稿".into());
    }
    Ok(draft)
}

fn host_session(root: &Path, record: &Record) -> Result<PathBuf, String> {
    let dir = root.join("dingtalk-host-sessions");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    if !dir.symlink_metadata().is_ok_and(|meta| meta.is_dir()) {
        return Err("后台会话目录无效".into());
    }
    let key = learning::hash(&format!(
        "{}\0{}\0{}\0{}",
        record.owner_profile, record.binding_id, record.conversation_id, record.cwd
    ));
    let path = dir.join(format!("{key}.jsonl"));
    let mut options = std::fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    match options.open(&path) {
        Ok(_) => Ok(path),
        Err(error)
            if error.kind() == std::io::ErrorKind::AlreadyExists
                && path.symlink_metadata().is_ok_and(|meta| meta.is_file()) =>
        {
            Ok(path)
        }
        Err(error) => Err(format!("无法准备后台会话：{error}")),
    }
}

impl Core {
    pub(super) fn host_draft_eligible(&self, inner: &Inner, record: &Record) -> bool {
        let config = &inner.config;
        inner.host_dispatch
            && config.enabled
            && config.host_drafts
            && record.source == crate::channels::record::SOURCE_DINGTALK
            && !record.owner_profile.is_empty()
            && !record.host_deferred
            && !record.owner_command
            && record.assignment.is_none()
            && !record.has_development()
            && record.quoted_message_id.is_empty()
            && record.task_origin_id.is_empty()
            && !record.text.contains("orbit/")
            && !record.text.contains("[图片]")
            && !record.text.contains("[附件]")
            && !record.quoted.contains("[图片]")
            && !record.quoted.contains("[附件]")
            && config.binding(&record.binding_id).is_some_and(|binding| {
                binding.enabled
                    && binding.cwd == record.cwd
                    && binding.conversation_id == record.conversation_id
                    && binding.permission != "full"
                    && binding.allow_auto_develop != Some(true)
                    && binding
                        .skills
                        .as_deref()
                        .unwrap_or(&config.default_skills)
                        .is_empty()
                    && (binding.allowed_senders.is_empty()
                        || binding.allowed_senders.contains(&record.sender_id))
            })
            && record.parent_id.is_empty()
            && matches!(self.workflow_candidates(record), Ok(None))
            && self.evolved_skills(record).is_empty()
    }

    pub(crate) fn start_background_runtime(self: &Arc<Self>, app: tauri::AppHandle) {
        self.lock().host_dispatch = true;
        let weak = Arc::downgrade(self);
        let draft_app = app.clone();
        thread::spawn(move || {
            while let Some(core) = weak.upgrade() {
                if core.config().host_drafts {
                    core.run_host_draft(&draft_app);
                }
                drop(core);
                thread::sleep(Duration::from_secs(2));
            }
        });
        let weak = Arc::downgrade(self);
        let schedule_app = app.clone();
        thread::spawn(move || {
            while let Some(core) = weak.upgrade() {
                if core.config().enabled {
                    {
                        let mut inner = core.lock();
                        if core.recover_expired_leases(&mut inner, now_ms()) {
                            drop(inner);
                            core.sink.changed();
                        }
                    }
                    if let Err(error) = core.employee_tick() {
                        log::debug!("dingtalk: scheduled workflows: {error}");
                    }
                    if let Err(error) = core.review_skill(None, None, |cwd, system, input| {
                        crate::pi_session::review_from_evidence(&schedule_app, cwd, system, input)
                    }) {
                        log::debug!("dingtalk: background skill review: {error}");
                    }
                    let cfg = core.config();
                    if let Err(error) = core.eval_next_pending_suggestion(|cwd, system, input| {
                        crate::pi_session::eval_text_turn(
                            &schedule_app,
                            cwd,
                            system,
                            input,
                            (&cfg.session_provider, &cfg.session_model, &cfg.session_thinking_level),
                        )
                    }) {
                        log::debug!("dingtalk: background skill eval: {error}");
                    }
                }
                drop(core);
                thread::sleep(Duration::from_secs(30));
            }
        });
        let weak = Arc::downgrade(self);
        thread::spawn(move || {
            let mut cursor = None;
            while let Some(core) = weak.upgrade() {
                if core.config().enabled {
                    if let Ok(config) = crate::gitlab::require_config(&app) {
                        core.follow_merge_requests(
                            &config,
                            &mut cursor,
                            |cwd, original, system, input| {
                                crate::pi_session::review_from_session(
                                    &app, cwd, original, system, input,
                                )
                            },
                        );
                    }
                }
                drop(core);
                thread::sleep(Duration::from_secs(30));
            }
        });
    }

    fn run_host_draft(self: &Arc<Self>, app: &tauri::AppHandle) {
        let pending = {
            let inner = self.lock();
            inner
                .inbox
                .iter()
                .any(|row| row.status == status::QUEUED && self.host_draft_eligible(&inner, row))
        };
        if !pending {
            return;
        }
        let report = self.status(false);
        if report["auth"]["authenticated"].as_bool() != Some(true) {
            return;
        }
        let owner = report["auth"]["ownerProfile"].as_str().unwrap_or_default();
        let id = {
            let inner = self.lock();
            let Some(row) = inner
                .inbox
                .iter()
                .filter(|row| {
                    row.status == status::QUEUED
                        && row.owner_profile == owner
                        && self.host_draft_eligible(&inner, row)
                        && !inner.inbox.iter().any(|running| {
                            running.status == status::RUNNING
                                && running.owner_profile == row.owner_profile
                                && running.binding_id == row.binding_id
                        })
                })
                .min_by_key(|row| row.received_at)
            else {
                return;
            };
            row.id.clone()
        };
        let Ok(record) = self.apply_record(
            &id,
            RecordPatch {
                status: Some(status::RUNNING.into()),
                ..Default::default()
            },
            None,
            true,
        ) else {
            return;
        };
        if let Err(error) = self.finish_host_draft(app, &record) {
            let _ = self.apply_record(
                &id,
                RecordPatch {
                    expected_draft_run: Some(record.draft_run.clone()),
                    status: Some(status::NEEDS_YOU.into()),
                    orbit_only: Some(true),
                    needs_human: Some(true),
                    draft: Some(String::new()),
                    error: Some(error),
                    ..Default::default()
                },
                None,
                true,
            );
        }
    }

    fn defer_host_draft(&self, claimed: &Record, note: &str) -> Result<(), String> {
        let (mut inner, owner) = self.verified_owner()?;
        let (record, _) = inner.draft_scope(&claimed.id).ok_or("后台起草已结束")?;
        if owner != record.owner_profile
            || !record.host_run
            || record.draft_run != claimed.draft_run
        {
            return Err("后台起草已变更".into());
        }
        let mut inbox = inner.inbox.clone();
        let row = inbox
            .iter_mut()
            .find(|row| row.id == claimed.id)
            .ok_or("消息已删除")?;
        row.status = status::QUEUED.into();
        row.host_deferred = true;
        row.host_run = false;
        row.draft_run.clear();
        row.notes.push(note.into());
        write_json(&self.dir.join("dingtalk-inbox.json"), &inbox)?;
        inner.inbox = inbox;
        drop(inner);
        self.sink.changed();
        Ok(())
    }

    fn finish_host_draft(
        self: &Arc<Self>,
        app: &tauri::AppHandle,
        record: &Record,
    ) -> Result<(), String> {
        let config = self.config();
        let session = host_session(&self.dir, record)?;
        let memory = self.recall_for_draft_with_roots(&record.id, &[]);
        let replies: Vec<_> = memory
            .replies
            .iter()
            .map(|hit| json!({"question": &hit.entry.question, "reply": hit.entry.group_answer()}))
            .collect();
        let prompt = json!({ "sender": record.sender, "message": record.text, "quote": memory.quoted,
            "groupContext": memory.context, "thread": memory.thread, "taskStatus": memory.work, "historyCorrections": memory.history_reviews,
            "personal": memory.personal, "replies": replies, "facts": memory.facts, "methods": memory.lessons,
            "persona": memory.persona, "maxChars": config.max_reply_chars });
        let Some(output) = crate::pi_session::host_draft_text_turn(
            app,
            &record.cwd,
            SYSTEM_PROMPT,
            &prompt.to_string(),
            &session,
            Duration::from_secs(config.turn_timeout_secs),
            (&config.session_provider, &config.session_model, &config.session_thinking_level),
        )? else {
            return self.defer_host_draft(record, "后台起草无法加载所选模型，在桌面项目会话中继续");
        };
        let draft = parse_draft(&output, config.max_reply_chars)?;
        if draft.action == "desktop" {
            return self.defer_host_draft(record, "需要项目会话，在桌面窗口可用时继续");
        }
        let mut notes = record.notes.clone();
        notes.extend(memory.notes);
        notes.push("桌面宿主完成起草".into());
        let (next, visible_draft, error) = match draft.action.as_str() {
            "answer" => (status::DRAFTED, draft.body, String::new()),
            "ignore" if config.junk_filter => {
                notes.push(format!("AI 判断无需回应：{}", draft.body));
                (status::IGNORED, String::new(), String::new())
            }
            _ => (status::NEEDS_YOU, String::new(), draft.body),
        };
        let row = self.apply_record(
            &record.id,
            RecordPatch {
                expected_draft_run: Some(record.draft_run.clone()),
                status: Some(next.into()),
                orbit_only: (next == status::NEEDS_YOU).then_some(true),
                draft: Some(visible_draft),
                needs_human: Some(next == status::NEEDS_YOU),
                confidence: Some(draft.confidence),
                memory_worth: Some(next == status::DRAFTED && draft.remember),
                error: Some(error),
                notes: Some(notes),
                ..Default::default()
            },
            None,
            true,
        )?;
        if row.status == status::DRAFTED
            && config
                .binding(&row.binding_id)
                .is_some_and(|binding| config.effective_mode(binding) == MODE_AUTO)
            && draft.confidence >= config.min_confidence
        {
            if let Err(error) = self.send_background(&row.id, &row.draft) {
                log::debug!("dingtalk: background draft was not sent: {error}");
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serialized_drafts_allow_only_the_supported_actions() {
        assert!(parse_draft(
            r#"{"action":"answer","body":"ok","confidence":0.9,"remember":true}"#,
            100
        )
        .is_ok());
        assert!(parse_draft(
            r#"{"action":"develop","body":"edit","confidence":0.9,"remember":true}"#,
            100
        )
        .is_err());
        assert!(parse_draft(
            r#"{"action":"answer","body":"ok","confidence":2,"remember":true}"#,
            100
        )
        .is_err());
    }
}
