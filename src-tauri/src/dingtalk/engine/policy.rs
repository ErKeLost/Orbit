//! 钉钉数字员工的统一领域策略与群会话生命周期治理层（Policy & Lifecycle Plane）：
//!
//! 统一收敛原本散落在收件箱、事实学习、任务续接、MR 跟进、出站限流与自进化模块中的：
//! 1. 账号本人（Owner）与群授权负责人（Lead Senders）身份判定；
//! 2. 生效中的群项目绑定（Active Binding）与成员触发白名单校验；
//! 3. 可信真人对话 vs 外部成员/系统通知的自动回复小时配额分层；
//! 4. 群共享起草会话 JSONL 体积膨胀（> 1.5MB）时的无损自动轮转（4 层长期记忆零丢失）。

use super::*;

/// 群共享起草会话 JSONL 体积软上限（1.5 MB）：超过后在下一次空闲认领时自动轮转新会话，
/// 避免跨周 7MB+ 长会话拖慢首字延迟并污染陈旧上下文（所有确认过的经验与事实已在 4 层记忆落盘）。
pub(super) const MAX_GROUP_DRAFT_SESSION_BYTES: u64 = 1_536 * 1024;

/// 账号本人或群授权 `lead_senders` 真人对话的每小时自动回复保底上限（不豁免 `mr-follow:` 后台推送）。
pub(super) const TRUSTED_HUMAN_REPLY_FLOOR_PER_HOUR: u32 = 60;

impl Inner {
    /// 当前已认证 `owner_profile` 对应的钉钉用户名（无缓存或不匹配时返回空串）。
    pub(super) fn authenticated_user_name(&self, owner: &str) -> &str {
        self.auth
            .as_ref()
            .filter(|(_, auth)| !owner.is_empty() && auth.owner_profile == owner)
            .map_or("", |(_, auth)| auth.user_name.as_str())
    }

    /// 该条消息是否由当前登录的钉钉账号本人发出。
    pub(super) fn is_owner_sender(&self, record: &Record) -> bool {
        let me = self.authenticated_user_name(&record.owner_profile);
        (!me.is_empty() && me == record.sender)
            || record.notes.iter().any(|n| n.contains("这条是你自己发的"))
    }

    /// 该条消息是否由可信负责人（当前登录账号本人，或群绑定显式配置的 `lead_senders`）发出。
    pub(super) fn is_trusted_lead(&self, record: &Record, binding: &model::Binding) -> bool {
        self.is_owner_sender(record)
            || (!record.sender_id.is_empty() && binding.lead_senders.contains(&record.sender_id))
    }

    /// 校验该记录对应的群绑定仍然开启，且 `conversation_id` 与项目 `cwd` 未发生漂移。
    pub(super) fn active_binding_for<'a>(&'a self, record: &Record) -> Option<&'a model::Binding> {
        self.config.binding(&record.binding_id).filter(|binding| {
            binding.enabled
                && binding.conversation_id == record.conversation_id
                && binding.cwd == record.cwd
        })
    }

    /// 校验群绑定有效且当前记录的发送人仍在允许触发名单内。
    pub(super) fn active_authorized_binding_for<'a>(
        &'a self,
        record: &Record,
    ) -> Option<&'a model::Binding> {
        self.active_binding_for(record).filter(|binding| {
            binding.allowed_senders.is_empty()
                || binding.allowed_senders.contains(&record.sender_id)
        })
    }

    /// 校验当前消息发送人是否有权在已有开发任务 `origin` 的工作树分支上续接开发。
    pub(super) fn can_continue_task(&self, current: &Record, origin: &Record) -> bool {
        let same_sender = !current.sender_id.is_empty() && current.sender_id == origin.sender_id;
        if same_sender {
            return true;
        }
        self.active_binding_for(current).is_some_and(|binding| {
            binding.allow_collaborator_continue || self.is_trusted_lead(current, binding)
        })
    }

    /// 计算该记录自动发送时适用的每小时配额上限：
    /// - 账号本人与群授权 `lead_senders` 的真实群聊互动享有至少 60 条/小时的高水位保底，防止密集排障中途静默断联；
    /// - 普通外部群成员以及 `mr-follow:` 后台自动状态推送严格受 `config.max_replies_per_hour` 约束。
    pub(super) fn effective_reply_limit(&self, record: &Record, binding: &model::Binding) -> usize {
        if !record.event_key.starts_with("mr-follow:") && self.is_trusted_lead(record, binding) {
            self.config
                .max_replies_per_hour
                .max(TRUSTED_HUMAN_REPLY_FLOOR_PER_HOUR) as usize
        } else {
            self.config.max_replies_per_hour as usize
        }
    }
}

impl Core {
    /// 当群共享起草会话文件超过 `MAX_GROUP_DRAFT_SESSION_BYTES` 且当前无其他运行中记录挂载该会话时，
    /// 清空 `binding.session_path` 触发前端无缝开启全新起草会话，并在被认领记录上留下可审计备注。
    pub(super) fn rotate_oversized_group_session_if_idle(&self, record_id: &str) {
        let candidate_path = {
            let inner = self.lock();
            let Some(record) = inner.inbox.iter().find(|r| r.id == record_id) else {
                return;
            };
            if record.assignment.is_some() || record.owner_command || record.has_development() {
                return;
            }
            let Some(binding) = inner.active_binding_for(record) else {
                return;
            };
            if binding.session_path.is_empty() {
                return;
            }
            let busy_elsewhere = inner.inbox.iter().any(|other| {
                other.id != record_id
                    && other.status == status::RUNNING
                    && other.session_path == binding.session_path
            });
            if busy_elsewhere {
                return;
            }
            binding.session_path.clone()
        };

        let Ok(meta) = std::fs::metadata(&candidate_path) else {
            return;
        };
        let bytes = meta.len();
        if !meta.is_file() || bytes <= MAX_GROUP_DRAFT_SESSION_BYTES {
            return;
        }

        let mut inner = self.lock();
        let Some(record_idx) = inner.inbox.iter().position(|r| r.id == record_id) else {
            return;
        };
        let binding_id = inner.inbox[record_idx].binding_id.clone();
        let still_idle = !inner.inbox.iter().any(|other| {
            other.id != record_id
                && other.status == status::RUNNING
                && other.session_path == candidate_path
        });
        if !still_idle {
            return;
        }
        let rotated = if let Some(binding) = inner
            .config
            .bindings
            .iter_mut()
            .find(|b| b.id == binding_id && b.session_path == candidate_path)
        {
            binding.session_path.clear();
            binding.session_owner.clear();
            true
        } else {
            false
        };
        if rotated {
            self.persist_config(&inner);
            let mb = bytes as f64 / (1024.0 * 1024.0);
            inner.inbox[record_idx].notes.push(format!(
                "群起草会话历史已达 {mb:.1}MB，已自动轮转新会话（长期记忆与团队事实完整保留）"
            ));
            self.persist_inbox(&mut inner);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct NoopSink;
    impl Sink for NoopSink {
        fn changed(&self) {}
        fn message(&self, _record: &Record) {}
    }

    #[test]
    fn trusted_owner_and_leads_get_elevated_reply_floor_while_external_and_mr_follow_respect_config() {
        let mut inner = Inner::default();
        inner.config.max_replies_per_hour = 8;
        inner.auth = Some((
            Instant::now(),
            AuthSnapshot {
                authenticated: true,
                owner_profile: "org:me".into(),
                message: String::new(),
                who: "俞波".into(),
                user_name: "俞波".into(),
                failed: false,
            },
        ));
        let binding = model::Binding {
            id: "b1".into(),
            enabled: true,
            conversation_id: "cid1".into(),
            cwd: "/project".into(),
            lead_senders: vec!["u-lead".into()],
            ..model::Binding::default()
        };
        let owner_msg = Record {
            owner_profile: "org:me".into(),
            sender: "俞波".into(),
            sender_id: "u-owner".into(),
            ..Record::default()
        };
        let lead_msg = Record {
            owner_profile: "org:me".into(),
            sender: "测试组长".into(),
            sender_id: "u-lead".into(),
            ..Record::default()
        };
        let guest_msg = Record {
            owner_profile: "org:me".into(),
            sender: "张三".into(),
            sender_id: "u-guest".into(),
            ..Record::default()
        };
        let mr_follow_msg = Record {
            event_key: "mr-follow:abc:def".into(),
            ..owner_msg.clone()
        };

        assert_eq!(inner.effective_reply_limit(&owner_msg, &binding), 60);
        assert_eq!(inner.effective_reply_limit(&lead_msg, &binding), 60);
        assert_eq!(inner.effective_reply_limit(&guest_msg, &binding), 8);
        assert_eq!(inner.effective_reply_limit(&mr_follow_msg, &binding), 8);
    }

    #[test]
    fn oversized_group_draft_session_rotates_when_idle_and_skips_when_busy() {
        let dir = std::env::temp_dir().join(format!("orbit-policy-rot-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let big_session = dir.join("bloated-group.jsonl");
        std::fs::write(&big_session, vec![b'x'; (MAX_GROUP_DRAFT_SESSION_BYTES + 4096) as usize])
            .unwrap();
        let big_path = big_session.to_string_lossy().into_owned();

        let core = Core::new(dir.clone(), Arc::new(NoopSink));
        {
            let mut inner = core.lock();
            inner.config.bindings.push(model::Binding {
                id: "b1".into(),
                enabled: true,
                conversation_id: "cid1".into(),
                cwd: dir.to_string_lossy().into_owned(),
                session_path: big_path.clone(),
                session_owner: "org:me".into(),
                ..model::Binding::default()
            });
            inner.inbox.push(Record {
                id: "running-1".into(),
                binding_id: "b1".into(),
                conversation_id: "cid1".into(),
                cwd: dir.to_string_lossy().into_owned(),
                status: status::RUNNING.into(),
                session_path: big_path.clone(),
                ..Record::default()
            });
            inner.inbox.push(Record {
                id: "queued-2".into(),
                binding_id: "b1".into(),
                conversation_id: "cid1".into(),
                cwd: dir.to_string_lossy().into_owned(),
                status: status::QUEUED.into(),
                ..Record::default()
            });
        }

        // 1. While `running-1` is actively using `big_path`, rotation is deferred.
        core.rotate_oversized_group_session_if_idle("queued-2");
        assert_eq!(core.config().bindings[0].session_path, big_path);

        // 2. Once `running-1` finishes, claiming `queued-2` rotates `binding.session_path` cleanly.
        {
            let mut inner = core.lock();
            inner.inbox[0].status = status::SENT.into();
        }
        core.rotate_oversized_group_session_if_idle("queued-2");
        assert_eq!(core.config().bindings[0].session_path, "");
        let notes = &core.lock().inbox[1].notes;
        assert!(notes.iter().any(|n| n.contains("已自动轮转新会话")));
        let _ = std::fs::remove_dir_all(&dir);
    }
}

