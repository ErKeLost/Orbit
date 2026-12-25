//! 钉钉出站安全过滤、附件白名单校验与投递执行层（Outbound Guard & Delivery Plane）：
//!
//! 集中管理所有离开本机发往钉钉群的消息与文件：
//! 1. 界面手动附件与 Agent 自动声明媒体（截图内联图、实机录屏视频、文件）的路径沙箱与敏感文件拦截；
//! 2. 非终态即时受理回执（`send_progress_ack`，独立幂等键、至多一次、不改状态机）；
//! 3. 终态草稿/自动回复投递、投递回执核验、项目记忆落盘与自进化效用埋点回写。

use super::*;

/// 一份要发出去的附件：dws 只认工作目录里的相对路径，所以拆成目录 + 文件名 + 媒体类型。
pub(in crate::dingtalk) struct Upload {
    pub(super) name: String,
    pub(super) directory: PathBuf,
    pub(super) kind: dws::MediaKind,
    pub(super) canonical: String,
}

/// 一条消息最多补几份附件、每份多大：支持高清实机录屏（放宽至 50MB）。
const MAX_UPLOADS: usize = 5;
const MAX_UPLOAD_BYTES: u64 = 50 * 1024 * 1024;

/// 校验界面选的文件：真实存在、是普通文件、不超过大小上限、文件名能拿去给 dws。
fn validate_uploads(paths: &[String]) -> Result<Vec<Upload>, String> {
    if paths.is_empty() {
        return Err("没有选择附件".into());
    }
    if paths.len() > MAX_UPLOADS {
        return Err(format!("一条消息最多附带 {MAX_UPLOADS} 个附件"));
    }
    let mut uploads = Vec::new();
    for path in paths {
        let canonical = dunce::canonicalize(path).map_err(|_| format!("附件不可读：{path}"))?;
        let meta =
            std::fs::symlink_metadata(&canonical).map_err(|_| format!("附件不可读：{path}"))?;
        if !meta.is_file() || meta.len() == 0 {
            return Err(format!("不是可以发送的文件：{path}"));
        }
        if meta.len() > MAX_UPLOAD_BYTES {
            return Err(format!(
                "「{}」超过 {}MB，没法发到群里",
                canonical
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or(path),
                MAX_UPLOAD_BYTES / 1024 / 1024
            ));
        }
        let name = canonical
            .file_name()
            .and_then(|name| name.to_str())
            .filter(|name| !name.is_empty() && !name.contains(['/', '\\', '<', '>', '\r', '\n']))
            .ok_or_else(|| format!("文件名不可用：{path}"))?
            .to_string();
        let directory = canonical
            .parent()
            .ok_or_else(|| format!("找不到附件所在目录：{path}"))?
            .to_path_buf();
        let kind = dws::media_kind_for_name(&name);
        uploads.push(Upload {
            name,
            directory,
            kind,
            canonical: canonical.to_string_lossy().into_owned(),
        });
    }
    Ok(uploads)
}

fn is_sensitive_upload(path: &Path) -> bool {
    let lower_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    if matches!(
        lower_name.as_str(),
        ".env"
            | "id_rsa"
            | "id_ed25519"
            | "id_ecdsa"
            | "id_dsa"
            | ".npmrc"
            | ".netrc"
            | ".pypirc"
            | "auth.json"
            | "credentials.json"
            | "secrets.json"
            | "service-account.json"
    ) || lower_name.starts_with(".env.")
    {
        return true;
    }
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    if matches!(
        ext.as_str(),
        "pem" | "key" | "p12" | "pfx" | "jks" | "keystore" | "kdbx"
    ) {
        return true;
    }
    path.components().any(|comp| {
        comp.as_os_str()
            .to_str()
            .is_some_and(|s| matches!(s, ".ssh" | ".gnupg" | ".aws" | ".kube" | ".git"))
    })
}

/// 校验 Agent 声明自动附带的本机媒体/文件：必须位于当前绑定项目、任务独立工作树、
/// Orbit 数据目录或系统临时目录内，且严禁外发私钥/环境变量等敏感文件，防止提示词注入渗漏。
pub(in crate::dingtalk) fn validate_agent_uploads(
    paths: &[String],
    record: &Record,
    data_dir: &Path,
    extra_roots: &[String],
) -> Result<Vec<Upload>, String> {
    let mut allowed_roots: Vec<PathBuf> = Vec::new();
    let mut push_root = |p: &Path| {
        if let Ok(canon) = dunce::canonicalize(p) {
            if !allowed_roots.contains(&canon) {
                allowed_roots.push(canon);
            }
        }
    };
    let primary_cwd = record.primary_task_cwd();
    if !record.cwd.is_empty() {
        push_root(Path::new(&record.cwd));
    }
    if !primary_cwd.is_empty() {
        push_root(Path::new(primary_cwd));
    }
    if let Some(workspaces) = &record.task_workspaces {
        for ws in workspaces {
            if !ws.root.is_empty() {
                push_root(Path::new(&ws.root));
            }
            if let Some(wt) = &ws.worktree {
                push_root(&wt.cwd);
                push_root(&wt.tree);
            }
        }
    }
    for root in extra_roots {
        if !root.trim().is_empty() {
            push_root(Path::new(root.trim()));
        }
    }
    push_root(data_dir);
    push_root(&std::env::temp_dir());
    #[cfg(unix)]
    push_root(Path::new("/tmp"));

    let resolved_paths: Vec<String> = paths
        .iter()
        .map(|raw| {
            let trimmed = raw
                .trim()
                .trim_matches('`')
                .trim_matches('"')
                .trim_matches('\'');
            let candidate = Path::new(trimmed);
            if candidate.is_absolute() || primary_cwd.is_empty() {
                trimmed.to_owned()
            } else {
                Path::new(primary_cwd)
                    .join(candidate)
                    .to_string_lossy()
                    .into_owned()
            }
        })
        .collect();
    let uploads = validate_uploads(&resolved_paths)?;
    for upload in &uploads {
        let canon = Path::new(&upload.canonical);
        if is_sensitive_upload(canon) {
            return Err(format!("安全策略禁止自动发送敏感文件：{}", upload.name));
        }
        if !allowed_roots.iter().any(|root| canon.starts_with(root)) {
            return Err(format!(
                "安全策略禁止自动发送工作区与临时目录之外的文件：{}",
                upload.name
            ));
        }
    }
    Ok(uploads)
}

impl Core {
    pub(crate) fn send(self: &Arc<Self>, id: &str, text: &str, auto: bool) -> Result<Record, String> {
        self.send_inner(id, text, auto, false)
    }

    /// 在任务转入开发/续做、实时 `steer` 或长耗时起草期间，向钉钉群同步发送一条简短自然的非终态受理回执，
    /// 避免用户干等。强制经过账号归属、自动模式、自动开发开关、内容脱敏与小时限流校验；
    /// 不改变记录的 `status`/`draft_run`/`attempts`，使用独立幂等键 `orbit-dingtalk-ack-{id}`，
    /// 且每条记录至多发出一次。未满足自动发送条件时静默返回 `Ok(false)`。
    pub(crate) fn send_progress_ack(
        self: &Arc<Self>,
        id: &str,
        text: &str,
    ) -> Result<bool, String> {
        let now = now_ms();
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return Ok(false);
        }
        let (record, config, resolved, sanitized_text, quote, to_myself) = {
            let (mut inner, owner) = self.verified_owner()?;
            if !inner.config.enabled {
                return Ok(false);
            }
            let Some(index) = inner
                .inbox
                .iter()
                .position(|r| r.id == id && r.owner_profile == owner)
            else {
                return Ok(false);
            };
            let existing = &inner.inbox[index];
            if existing.status != status::RUNNING
                || existing.ack_sent
                || existing.owner_command
                || existing.assignment.is_some()
                || !existing.parent_id.is_empty()
                || inner.sending.contains_key(id)
            {
                return Ok(false);
            }
            let Some(binding) = inner.active_authorized_binding_for(existing) else {
                return Ok(false);
            };
            if inner.config.effective_mode(binding) != MODE_AUTO
                || (existing.orbit_only && !binding.allow_auto_develop.unwrap_or(false))
            {
                return Ok(false);
            }
            let reserved = inner
                .sending
                .iter()
                .filter(|(rid, group)| {
                    group.as_deref() == Some(&binding.id) && !inner.rates.delivered(rid)
                })
                .count();
            let reply_limit = inner.effective_reply_limit(existing, binding);
            if inner.rates.sent(&binding.id, now) + reserved >= reply_limit {
                return Ok(false);
            }
            let cwd = if existing.cwd.is_empty() {
                binding.cwd.clone()
            } else {
                existing.cwd.clone()
            };
            let quote = inner.config.reply_style == "quote" && !existing.message_id.is_empty();
            let sanitized = guard::sanitize(
                trimmed,
                &GuardOptions {
                    cwd: &cwd,
                    allow_code: false,
                    preserve_markdown: !quote,
                    max_chars: 280,
                },
            );
            let clean = sanitized.text.trim().to_owned();
            if clean.is_empty() {
                return Ok(false);
            }
            let resolved = dws::resolve(&inner.config.dws_path, &self.dir)?;
            let me = inner.authenticated_user_name(&existing.owner_profile);
            let to_myself = !me.is_empty() && me == existing.sender;
            let config = inner.config.clone();
            // 先在内存占位，防止并发定时器或多次触发重复发送两条回执。
            inner.inbox[index].ack_sent = true;
            let record = inner.inbox[index].clone();
            (record, config, resolved, clean, quote, to_myself)
        };

        let key = format!("orbit-dingtalk-ack-{}", record.id);
        let ai_tag = match config.ai_tag.as_str() {
            "always" => true,
            "never" => false,
            _ => true,
        };
        let args = dws::send_args(&SendRequest {
            conversation_id: &record.conversation_id,
            message_id: &record.message_id,
            sender_id: &record.sender_id,
            text: &sanitized_text,
            quote,
            at_sender: config.at_sender && !to_myself,
            ai_tag,
            idempotency_key: &key,
            profile: &record.owner_profile,
        });
        let mut uncertain = false;
        let outcome =
            run(&resolved.path, &args, None, Duration::from_secs(30)).and_then(|output| {
                if output.success() && !stdout_reports_failure(&output.stdout) {
                    return dws::delivery_id(&output.stdout, &record.conversation_id, &key)
                        .ok_or_else(|| {
                            uncertain = true;
                            "受理回执已提交，投递回执待核对".to_string()
                        });
                }
                let detail = describe_failure(&output);
                uncertain = output.timed_out
                    || dws::is_duplicate_send(&detail)
                    || detail.contains("回执")
                    || detail.contains("投递");
                Err(detail)
            });

        let mut inner = self.lock();
        match outcome {
            Ok(sent_id) => {
                inner.self_sent.insert(
                    format!(
                        "{}\0{}\0{sent_id}",
                        record.owner_profile, record.conversation_id
                    ),
                    Instant::now(),
                );
                if let Some(stored) = inner.inbox.iter_mut().find(|r| r.id == record.id) {
                    stored.ack_sent = true;
                    stored.ack_message_id = sent_id;
                    let preview: String = sanitized_text.chars().take(80).collect();
                    stored.notes.push(format!("已同步发出受理回执：{preview}"));
                }
                self.persist_inbox(&mut inner);
                drop(inner);
                self.sink.changed();
                Ok(true)
            }
            Err(error) => {
                if !uncertain {
                    if let Some(stored) = inner.inbox.iter_mut().find(|r| r.id == record.id) {
                        stored.ack_sent = false;
                    }
                } else {
                    self.persist_inbox(&mut inner);
                }
                Err(error)
            }
        }
    }

    pub(super) fn send_background(
        self: &Arc<Self>,
        id: &str,
        text: &str,
    ) -> Result<Record, String> {
        self.send_inner(id, text, true, true)
    }

    fn send_inner(
        self: &Arc<Self>,
        id: &str,
        text: &str,
        auto: bool,
        background: bool,
    ) -> Result<Record, String> {
        let now = now_ms();
        let (record, config, resolved) = {
            let (mut inner, owner) = self.verified_owner()?;
            let record = inner
                .inbox
                .iter()
                .find(|record| record.id == id)
                .cloned()
                .ok_or("找不到这条消息")?;
            if owner != record.owner_profile {
                return Err("这条消息不属于当前钉钉账号，不能发送".into());
            }
            if record.owner_command
                && (!matches!(record.status.as_str(), status::DRAFTED | status::FAILED)
                    || !inner.config.enabled
                    || !inner
                        .active_binding_for(&record)
                        .is_some_and(|b| b.owner_computer == record.owner_profile))
            {
                return Err("电脑指令未完成，或账号、群及项目授权已变更".into());
            }
            if record.status == status::SENT {
                return Err("这条回复已经发出".into());
            }
            if let Some(work) = &record.assignment {
                // 流程的最终交付默认由人确认发送；显式启用自动发送的定时计划走完后允许经出站过滤与限流闸自动发。
                if !work.finished
                    || (auto && !work.auto_send)
                    || record.status != status::DRAFTED && record.status != status::FAILED
                {
                    return Err("流程结果需要走完并由你确认后发送".into());
                }
                if inner.active_binding_for(&record).is_none() {
                    return Err("群或项目绑定已变更，不能发送".into());
                }
            }
            if auto && record.orbit_only {
                return Err("这条任务的处理说明仅在 Orbit 中显示".into());
            }
            if record.orbit_only && record.status == status::RUNNING {
                return Err("这条开发任务还在执行中，请等执行完成后再发送".into());
            }
            if record.status == status::IGNORED {
                return Err("这条消息已忽略".into());
            }
            if record.status == status::UNBOUND {
                return Err("这个群还没有绑定项目".into());
            }
            if inner.sending.contains_key(id) {
                return Err("正在发送，请稍候".into());
            }
            let config = inner.config.clone();
            if auto {
                if background && !config.enabled {
                    return Err("钉钉监听已关闭".into());
                }
                // 自动发送的最后一道闸在这里，而不在界面：界面算错了也发不出去。
                if config.binding(&record.binding_id).is_none() {
                    return Err("这个群的绑定已经删除，不能自动发送".into());
                }
                let binding = inner
                    .active_binding_for(&record)
                    .ok_or("这个群的项目绑定已变更，不能自动发送")?;
                if background
                    && !binding.allowed_senders.is_empty()
                    && !binding.allowed_senders.contains(&record.sender_id)
                {
                    return Err("发送人已移出本群名单".into());
                }
                if config.effective_mode(binding) != MODE_AUTO {
                    return Err("这个群没有开启自动回复".into());
                }
                if record.needs_human {
                    return Err("agent 判断这条需要你本人处理，不会自动发送".into());
                }
                let workflow_auto_send = record
                    .assignment
                    .as_ref()
                    .is_some_and(|w| w.finished && w.auto_send);
                if !workflow_auto_send
                    && record
                        .confidence
                        .is_none_or(|confidence| confidence < config.min_confidence)
                {
                    return Err("agent 的把握不足，不会自动发送".into());
                }
                if record.delivery_uncertain {
                    return Err("上次投递结果待核对，请先查看原群消息".into());
                }
                if record.status != status::DRAFTED || text.trim() != record.draft.trim() {
                    return Err("自动发送只适用于当前已完成的原草稿".into());
                }
                if record.owner_profile.is_empty() {
                    return Err("这条消息缺少钉钉账号归属，请人工确认".into());
                }
                let reserved = inner
                    .sending
                    .iter()
                    .filter(|(id, group)| {
                        group.as_deref() == Some(&binding.id) && !inner.rates.delivered(id)
                    })
                    .count();
                let reply_limit = inner.effective_reply_limit(&record, binding);
                if inner.rates.sent(&binding.id, now) + reserved >= reply_limit {
                    return Err(format!(
                        "这个群一小时内已自动回复 {} 条，到上限了",
                        reply_limit
                    ));
                }
            }
            let resolved = dws::resolve(&config.dws_path, &self.dir)?;
            inner
                .sending
                .insert(id.to_string(), auto.then(|| record.binding_id.clone()));
            (record, config, resolved)
        };
        let result = self.send_now(record, &config, &resolved.path, text, auto);
        self.lock().sending.remove(id);
        if let Ok(sent) = &result {
            self.schedule_hindsight_sync(&sent.owner_profile);
        }
        self.sink.changed();
        result
    }

    fn send_now(
        &self,
        record: Record,
        config: &Config,
        dws_path: &Path,
        text: &str,
        auto: bool,
    ) -> Result<Record, String> {
        let binding = config.binding(&record.binding_id);
        let cwd = if record.cwd.is_empty() {
            binding.map(|b| b.cwd.clone()).unwrap_or_default()
        } else {
            record.cwd.clone()
        };
        let quote = config.reply_style == "quote" && !record.message_id.is_empty();
        let sanitized = guard::sanitize(
            text,
            &GuardOptions {
                cwd: &cwd,
                allow_code: binding.is_some_and(|b| b.allow_code),
                preserve_markdown: !quote,
                max_chars: config.max_reply_chars,
            },
        );
        let remainder: String = sanitized.text.replace(guard::CODE_OMITTED, "");
        if sanitized.text.trim().is_empty() {
            return Err("过滤之后没有可发送的内容".into());
        }
        if remainder.trim().is_empty() {
            return Err("回复里只有代码块，而这个群未开启「允许代码块」".into());
        }
        let attempt = record.attempts + 1;
        let key = if attempt == 1 {
            format!("orbit-dingtalk-{}", record.id)
        } else {
            format!("orbit-dingtalk-{}-r{attempt}", record.id)
        };
        let ai_tag = match config.ai_tag.as_str() {
            "always" => true,
            "never" => false,
            _ => auto,
        };
        // 自己 @ 自己（测试）：回复不再 @ 回去，否则这条回复会再触发一个事件。
        let to_myself = {
            let inner = self.lock();
            let me = inner.authenticated_user_name(&record.owner_profile);
            !me.is_empty() && me == record.sender
        };
        let args = dws::send_args(&SendRequest {
            conversation_id: &record.conversation_id,
            message_id: &record.message_id,
            sender_id: &record.sender_id,
            text: &sanitized.text,
            quote,
            at_sender: config.at_sender && !to_myself,
            ai_tag,
            idempotency_key: &key,
            profile: &record.owner_profile,
        });
        let mut uncertain = false;
        let outcome = run(dws_path, &args, None, Duration::from_secs(60)).and_then(|output| {
            if output.success() && !stdout_reports_failure(&output.stdout) {
                return dws::delivery_id(&output.stdout, &record.conversation_id, &key).ok_or_else(
                    || {
                        uncertain = true;
                        "发送请求已提交，投递回执待核对，请查看原群消息".to_string()
                    },
                );
            }
            let detail = describe_failure(&output);
            uncertain = output.timed_out
                || dws::is_duplicate_send(&detail)
                || detail.contains("回执")
                || detail.contains("投递")
                || output.stdout.contains("delivery_unknown")
                || output.stderr.contains("delivery_unknown");
            Err(if uncertain {
                format!("消息可能已经发出，请到原群核对（{detail}）")
            } else {
                detail
            })
        });
        let mut inner = self.lock();
        let memory_enabled = inner.config.memory;
        let learn = memory_enabled
            && inner.config.learn_from_drafts
            && !record.owner_profile.is_empty()
            && record.source == crate::channels::record::SOURCE_DINGTALK
            && matches!(record.status.as_str(), status::DRAFTED | status::FAILED)
            && !record.needs_human
            && inner.active_binding_for(&record).is_some();
        let thread_subject = if memory_enabled {
            draft_context::turns(
                &record,
                &inner.inbox,
                inner.ledger_for_thread(&record),
                &inner.reviews(&record),
            )
            .into_iter()
            .find_map(|turn| memory::searchable(&turn.text))
            .unwrap_or_default()
        } else {
            String::new()
        };
        let parent_injected = if !record.task_origin_id.is_empty() {
            inner
                .inbox
                .iter()
                .find(|r| r.id == record.task_origin_id)
                .map(|r| r.injected_skills.clone())
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        let stored = inner
            .inbox
            .iter_mut()
            .find(|r| r.id == record.id)
            .ok_or("发送记录已变更，请到原群核对投递结果")?;
        stored.attempts = attempt;
        stored.delivery_uncertain = uncertain;
        stored.draft_run.clear();
        if to_myself {
            stored
                .notes
                .push("这条是你自己发的，回复没有 @ 回去".into());
        }
        let mut remembered: Option<memory::Entry> = None;
        let mut sent_id: Option<String> = None;
        let mut delivery_telemetry: Option<(
            String,
            Vec<crate::channels::record::InjectedSkillRef>,
            Vec<String>,
            bool,
        )> = None;
        let result = match outcome {
            Ok(sent) => {
                stored.reply_message_id.clone_from(&sent);
                sent_id = Some(sent);
                stored.status = status::SENT.into();
                stored.orbit_only = false;
                stored.needs_human = false;
                stored.reply = sanitized.text;
                stored.sent_at = Some(now_ms());
                stored.auto = auto;
                stored.error = String::new();
                stored.last_error.clear();
                stored.base_branch_prompt = None;
                stored.notes.extend(sanitized.notes);
                // 记进项目记忆：问的是 @ 我的那条，答的是真正发出去的这条。`record` 是发送前的
                // 快照，它的 draft 还是 agent 的原稿——和你发出去的不一样，就是你改过它。
                let edited =
                    !auto && !record.draft.trim().is_empty() && text.trim() != record.draft.trim();
                if edited && stored.original_draft.is_empty() {
                    stored.original_draft = record.draft.clone();
                }
                let recalled_ids: Vec<String> = stored
                    .memory_receipt
                    .as_ref()
                    .map(|rec| rec.reads.iter().map(|item| item.source_id.clone()).collect())
                    .unwrap_or_default();
                delivery_telemetry = Some((
                    stored.owner_profile.clone(),
                    stored.injected_skills.clone(),
                    recalled_ids,
                    edited,
                ));
                let lesson = stored.pending_lesson.take().filter(|lesson| {
                    learn
                        && !edited
                        && record.pending_lesson.as_ref() == Some(lesson)
                        && (lesson.matches_reply(text) || lesson.matches_reply(&stored.reply))
                });
                stored.learned_method = lesson.is_some();
                stored.pending_lesson = lesson;
                stored.draft = text.to_string();
                // 记不记进账本由起草会话的 agent 判断（输出里的「记忆」行）；没说就记。ignore 的回复
                // 被标成不记，寒暄、致谢因此不会占账本名额，也不靠词表。
                if memory_enabled && stored.memory_worth != Some(false) {
                    let mut entry = memory::Entry::from_sent(stored, edited, thread_subject);
                    entry.cwd = cwd.clone();
                    remembered = Some(entry);
                }
                Ok(stored.clone())
            }
            Err(error) => {
                stored.status = status::FAILED.into();
                stored.error = error.clone();
                Err(error)
            }
        };
        if let Ok(sent) = &result {
            if sent.auto {
                inner.rates.observe(sent, now_ms());
                self.persist_rates(&inner);
            }
        }
        if let Some(id) = sent_id {
            inner.self_sent.insert(
                format!("{}\0{}\0{id}", record.owner_profile, record.conversation_id),
                Instant::now(),
            );
        }
        let mut memory_dirty = false;
        if let Some((_, _, ref recalled_ids, edited)) = delivery_telemetry {
            memory_dirty =
                memory::observe_recall_delivery(recalled_ids, edited, now_ms(), &mut inner.memory);
        }
        if let Some(entry) = remembered {
            memory::record(entry, &mut inner.memory);
            // 先写记忆并回填 memory_receipt.writes，再统一写一次收件箱，避免单次发送双重写盘。
            self.persist_memory_with_inbox(&mut inner, false);
        } else if memory_dirty {
            let _ = write_json(&self.dir.join(MEMORY_FILE), &inner.memory);
        }
        self.persist_inbox(&mut inner);
        let final_record = result
            .map(|sent| inner.inbox.iter().find(|row| row.id == sent.id).cloned().unwrap_or(sent));
        drop(inner);
        if let Some((owner, injected, _, edited)) = delivery_telemetry {
            self.record_delivery_telemetry(&owner, &injected, edited, &parent_injected);
        }
        final_record
    }

    /// 给这条记录发附件（`--msg-type file`）：草稿发出之后单独补的文件消息。
    ///
    /// 钉钉的文件消息与正文互斥，一条文件一条消息，@ 也挂不上去——所以调用方先发正文，
    /// 再发附件；已经发过的记录还可以继续补。每个文件单独一个幂等键，重试不会重复发。
    pub(crate) fn send_files(
        self: &Arc<Self>,
        id: &str,
        paths: &[String],
    ) -> Result<Record, String> {
        let files = validate_uploads(paths)?;
        let (record, config, resolved) = {
            let (mut inner, owner) = self.verified_owner()?;
            let record = inner
                .inbox
                .iter()
                .find(|record| record.id == id)
                .cloned()
                .ok_or("找不到这条消息")?;
            if owner != record.owner_profile {
                return Err("这条消息不属于当前钉钉账号，不能发送".into());
            }
            if record.owner_command || record.source != crate::channels::record::SOURCE_DINGTALK {
                return Err("只有钉钉群消息可以带附件".into());
            }
            if record.status == status::IGNORED || record.status == status::UNBOUND {
                return Err("这条记录不能发送附件".into());
            }
            if !matches!(
                record.status.as_str(),
                status::DRAFTED | status::NEEDS_YOU | status::FAILED | status::SENT
            ) {
                return Err("回复还没起草好，暂时不能带附件".into());
            }
            if inner.sending.contains_key(id) {
                return Err("正在发送，请稍候".into());
            }
            // 群 / 项目绑定变了就不该再把本机文件发进这个群。
            if inner.active_binding_for(&record).is_none() {
                return Err("群或项目绑定已变更，不能发送".into());
            }
            let config = inner.config.clone();
            let resolved = dws::resolve(&config.dws_path, &self.dir)?;
            inner.sending.insert(id.to_string(), None);
            (record, config, resolved)
        };
        let result = self.send_files_now(&record, &config, &resolved.path, &files, false);
        self.lock().sending.remove(id);
        self.sink.changed();
        result
    }

    /// Agent 自动交付 / 自动回复后附带发出媒体（截图内联图、录屏视频、音频或文件）：
    /// 强制校验自动回复模式、账号与群绑定，并经 `validate_agent_uploads` 限制路径在安全工作区/临时目录内。
    pub(crate) fn send_agent_files(
        self: &Arc<Self>,
        id: &str,
        paths: &[String],
        extra_roots: &[String],
    ) -> Result<Record, String> {
        let (record, config, resolved, uploads) = {
            let (mut inner, owner) = self.verified_owner()?;
            let record = inner
                .inbox
                .iter()
                .find(|record| record.id == id)
                .cloned()
                .ok_or("找不到这条消息")?;
            if owner != record.owner_profile {
                return Err("这条消息不属于当前钉钉账号，不能发送附件".into());
            }
            if record.owner_command || record.source != crate::channels::record::SOURCE_DINGTALK {
                return Err("只有钉钉群消息可以带附件".into());
            }
            if !matches!(record.status.as_str(), status::SENT | status::DRAFTED) {
                return Err("当前消息状态不允许自动发送附件".into());
            }
            if inner.sending.contains_key(id) {
                return Err("正在发送，请稍候".into());
            }
            let binding = inner
                .active_binding_for(&record)
                .cloned()
                .ok_or("群或项目绑定已变更，不能自动发送附件")?;
            if inner.config.effective_mode(&binding) != MODE_AUTO {
                return Err("该群未开启自动回复，附件已保留在草稿中等待手动确认".into());
            }
            let config = inner.config.clone();
            let uploads = validate_agent_uploads(paths, &record, &self.dir, extra_roots)?;
            let resolved = dws::resolve(&config.dws_path, &self.dir)?;
            inner
                .sending
                .insert(id.to_string(), Some(binding.id.clone()));
            (record, config, resolved, uploads)
        };
        let result = self.send_files_now(&record, &config, &resolved.path, &uploads, true);
        self.lock().sending.remove(id);
        self.sink.changed();
        result
    }

    pub(super) fn send_files_now(
        &self,
        record: &Record,
        config: &Config,
        dws_path: &Path,
        files: &[Upload],
        auto: bool,
    ) -> Result<Record, String> {
        let ai_tag = match config.ai_tag.as_str() {
            "always" => true,
            "never" => false,
            _ => auto,
        };
        let base_offset = record.attachments.len();
        let mut sent: Vec<String> = Vec::new();
        let mut sent_ids: Vec<String> = Vec::new();
        let mut failures: Vec<String> = Vec::new();
        for (index, file) in files.iter().enumerate() {
            let key = format!(
                "orbit-dingtalk-{}-file{}",
                record.id,
                base_offset + index + 1
            );
            let args = dws::send_file_args(&dws::SendFileRequest {
                conversation_id: &record.conversation_id,
                name: &file.name,
                kind: file.kind,
                ai_tag,
                idempotency_key: &key,
                profile: &record.owner_profile,
            });
            let timeout = if file.kind == dws::MediaKind::Video {
                Duration::from_secs(180)
            } else {
                Duration::from_secs(120)
            };
            // dws 只收工作目录内的相对路径：cd 到文件所在目录，只传文件名。
            let outcome =
                run(dws_path, &args, Some(&file.directory), timeout).and_then(|output| {
                    if output.success() && !stdout_reports_failure(&output.stdout) {
                        let msg_id = if file.kind == dws::MediaKind::Image {
                            dws::delivery_id(&output.stdout, &record.conversation_id, &key)
                                .or_else(|| {
                                    dws::sent_file_id(&output.stdout, &record.conversation_id)
                                })
                        } else {
                            dws::sent_file_id(&output.stdout, &record.conversation_id)
                        };
                        return Ok(msg_id);
                    }
                    Err(describe_failure(&output))
                });
            match outcome {
                Ok(msg_id) => {
                    sent.push(file.name.clone());
                    if let Some(id) = msg_id {
                        sent_ids.push(id);
                    }
                }
                Err(error) => failures.push(format!("{}：{error}", file.name)),
            }
        }
        let mut inner = self.lock();
        for msg_id in sent_ids {
            inner.self_sent.insert(
                format!(
                    "{}\0{}\0{msg_id}",
                    record.owner_profile, record.conversation_id
                ),
                Instant::now(),
            );
        }
        let stored = inner
            .inbox
            .iter_mut()
            .find(|row| row.id == record.id)
            .ok_or("发送记录已变更，请到原群核对投递结果")?;
        if !sent.is_empty() {
            stored.attachments.extend(sent.iter().cloned());
            stored.notes.push(format!("已发送附件：{}", sent.join("、")));
        }
        if failures.is_empty() {
            stored.pending_attachments.clear();
        } else {
            stored.error = format!("附件发送失败：{}", failures.join("；"));
        }
        let result = stored.clone();
        self.persist_inbox(&mut inner);
        if failures.is_empty() {
            Ok(result)
        } else {
            Err(result.error.clone())
        }
    }
}
