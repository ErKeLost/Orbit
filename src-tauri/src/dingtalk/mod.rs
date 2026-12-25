//! 钉钉桥接：有人在钉钉群里 @ 你，Orbit 在这个群对应的项目里开会话，替你起草（或直接发出）回复。
//!
//! 分工（详见 docs/DINGTALK.md）：
//! * 这里（Rust）：盯着 `dws` 的事件流、去重、年龄与频率限制、收件箱存储、出站过滤、
//!   真正的发送。这些要在窗口隐藏时继续跑，也不能被界面伪造。
//! * 网页端：在群绑定的项目里开会话（真正的 Pi session，带项目上下文和工具），
//!   让 Pi 起草回复，再把结果交回来。会话和对话记录因此就在 Orbit 里，随时能点进去看。
//!
//! 钉钉这一侧用官方开源的 `dws` CLI 以**你本人的身份**收发：钉钉的机器人收不到「@ 你本人」
//! 的消息，而个人事件订阅可以。

pub(crate) mod development;
pub(crate) mod employee;
pub(crate) mod facts;
mod draft_context;
mod dws;
mod engine;
mod event;
mod hindsight;
pub(crate) mod learning;
pub(crate) mod memory;
mod model;
mod persona;
mod rates;
pub(crate) mod skills;

use serde_json::Value;
use std::sync::{Arc, OnceLock};
use tauri::{AppHandle, Emitter, Manager, State};

pub(crate) use engine::mr_follow_up::MrFollowUp;
use model::{Config, Record, RecordPatch};

/// 配置、收件箱或状态变了：界面重新取一遍。
pub const CHANGED: &str = "orbit:dingtalk-changed";
/// 一条新消息已经收下、等界面在对应项目里起会话。
pub const MESSAGE: &str = "orbit:dingtalk-message";

struct TauriSink(AppHandle);

impl engine::Sink for TauriSink {
    fn changed(&self) {
        let _ = self.0.emit(CHANGED, ());
    }

    fn message(&self, record: &Record) {
        let _ = self.0.emit(MESSAGE, record);
    }
}

#[derive(Default)]
pub struct DingtalkHost(OnceLock<Arc<engine::Core>>);

impl DingtalkHost {
    fn core(&self) -> Result<&Arc<engine::Core>, String> {
        self.0.get().ok_or_else(|| "钉钉桥接还没有初始化".to_string())
    }

    /// 正在替用户盯着钉钉：关窗口时据此隐藏窗口而不是退出（同手机 Host 的处理）。
    pub fn is_active(&self) -> bool {
        self.0.get().is_some_and(|core| core.is_active())
    }

    /// 同步停掉监听；应用退出前调用，不会留下孤儿的 dws 进程。
    pub fn stop(&self) {
        if let Some(core) = self.0.get() {
            core.stop();
        }
    }
}

/// 启动时挂上：读磁盘里的配置与收件箱，开着就接着监听。
pub fn attach(app: &AppHandle) {
    let dir = match app.path().app_data_dir() {
        Ok(dir) => dir,
        Err(error) => {
            log::warn!("dingtalk: no app data directory: {error}");
            return;
        }
    };
    let core = engine::Core::new(dir, Arc::new(TauriSink(app.clone())));
    if app.state::<DingtalkHost>().0.set(core.clone()).is_ok() {
        #[cfg(desktop)]
        core.start_background_runtime(app.clone());
        core.reconcile();
    }
}

/// 状态一览：dws 装了没有、登录没有、监听在不在跑、有几条在等你，以及当前配置。
#[tauri::command(async)]
pub fn dingtalk_status(host: State<'_, DingtalkHost>, refresh: Option<bool>) -> Result<Value, String> {
    Ok(host.core()?.status(refresh.unwrap_or(false)))
}

/// 群绑定能勾选的数字员工技能：按 Pi 的目录规则扫本机的 Agent Skills，读出 name / description。
/// `cwd` 是群绑定的项目（附加 root 一起传）；不传就只列用户目录里的。
#[tauri::command(async)]
pub fn dingtalk_skills(cwd: Option<String>, roots: Option<Vec<String>>) -> Result<Vec<skills::Skill>, String> {
    Ok(skills::discover(cwd.as_deref(), &roots.unwrap_or_default()))
}

#[tauri::command(async)]
pub fn dingtalk_config_save(host: State<'_, DingtalkHost>, config: Config) -> Result<Config, String> {
    host.core()?.save_config(config)
}

#[tauri::command(async)]
pub fn dingtalk_persona(host: State<'_, DingtalkHost>, owner: String, update: Option<persona::Persona>) -> Result<persona::Persona, String> {
    host.core()?.persona(&owner, update)
}

#[tauri::command(async)]
pub fn dingtalk_skill_evolution(host: State<'_, DingtalkHost>, owner: Option<String>, action: engine::evolution::Operation) -> Result<Value, String> {
    use engine::evolution::Operation;
    if matches!(action, Operation::Claim { .. } | Operation::Complete { .. } | Operation::Fail { .. }) {
        return Err("复盘由桌面 Pi 进程执行".into());
    }
    host.core()?.skill_evolution(owner.as_deref(), action)
}

#[tauri::command(async)]
pub fn dingtalk_skill_review(
    app: AppHandle,
    host: State<'_, DingtalkHost>,
    owner: Option<String>,
    task_id: Option<String>,
    reflection_lesson: Option<String>,
) -> Result<bool, String> {
    if let (Some(id), Some(lesson)) = (
        task_id.as_deref().filter(|s| !s.trim().is_empty()),
        reflection_lesson.as_deref().filter(|s| !s.trim().is_empty()),
    ) {
        let outcome = host.core()?.evolve_from_reflection(owner.as_deref(), id, lesson, |cwd, system_prompt, evidence| {
            crate::pi_session::review_from_evidence(&app, cwd, system_prompt, evidence)
        })?;
        return Ok(outcome["evolved"].as_bool() == Some(true));
    }
    host.core()?.review_skill(owner.as_deref(), task_id, |cwd, system_prompt, evidence| {
        crate::pi_session::review_from_evidence(&app, cwd, system_prompt, evidence)
    })
}

#[tauri::command(async)]
pub fn dingtalk_skill_eval(app: AppHandle, host: State<'_, DingtalkHost>, owner: Option<String>, task_id: String) -> Result<Value, String> {
    let core = host.core()?;
    let config = core.config();
    let report = core.eval_suggestion(owner.as_deref(), &task_id, |cwd, system_prompt, prompt| {
        crate::pi_session::eval_text_turn(
            &app,
            cwd,
            system_prompt,
            prompt,
            (&config.session_provider, &config.session_model, &config.session_thinking_level),
        )
    })?;
    serde_json::to_value(report).map_err(|e| e.to_string())
}

/// 群级数字员工：岗位、路由、流程、资料、计划，以及流程任务的推进 / 确认 / 重试。
#[tauri::command(async)]
pub fn dingtalk_employee(host: State<'_, DingtalkHost>, scope: employee::Scope, action: employee::Operation) -> Result<Value, String> {
    host.core()?.employee(&scope, action)
}

/// 到点的计划在这里发起；网页端定时调用，启动和改配置时 Rust 自己也会跑一次。
#[tauri::command(async)]
pub fn dingtalk_employee_tick(host: State<'_, DingtalkHost>) -> Result<usize, String> {
    host.core()?.employee_tick()
}

/// 收件箱的「本群直接发送」开关，只设置指定群的回复方式。
#[tauri::command(async)]
pub fn dingtalk_binding_mode(
    host: State<'_, DingtalkHost>,
    conversation_id: String,
    mode: String,
) -> Result<model::Binding, String> {
    host.core()?.set_binding_mode(&conversation_id, &mode)
}

/// 记下某个群专属的会话文件（由网页端在首次回答后调用）。
#[tauri::command(async)]
pub fn dingtalk_binding_session(host: State<'_, DingtalkHost>, binding_id: String, session_path: String) -> Result<(), String> {
    host.core()?.set_binding_session(&binding_id, &session_path)
}

#[tauri::command(async)]
pub fn dingtalk_inbox(host: State<'_, DingtalkHost>) -> Result<Vec<Record>, String> {
    Ok(host.core()?.visible_inbox())
}

#[tauri::command(async)]
pub fn dingtalk_inbox_claim(host: State<'_, DingtalkHost>, busy: Vec<String>, attempted: Vec<String>) -> Result<Option<Record>, String> {
    host.core()?.claim_frontend(&busy, &attempted).map(|record| record.map(reply_record))
}

#[tauri::command(async)]
pub fn dingtalk_inbox_update(host: State<'_, DingtalkHost>, id: String, patch: RecordPatch) -> Result<Record, String> {
    host.core()?.update_record(&id, patch).map(reply_record)
}

#[tauri::command(async)]
pub fn dingtalk_inbox_clear(host: State<'_, DingtalkHost>, all: Option<bool>) -> Result<usize, String> {
    host.core()?.clear_inbox(all.unwrap_or(false))
}

/// 删掉一条记录。
#[tauri::command(async)]
pub fn dingtalk_inbox_remove(host: State<'_, DingtalkHost>, id: String) -> Result<(), String> {
    host.core()?.remove_record(&id)
}

/// 把回复发进群：过出站过滤，自动发送还要过模式、把握、频率这几道闸，然后用你本人的身份发出。
#[tauri::command(async)]
pub fn dingtalk_send(host: State<'_, DingtalkHost>, id: String, text: String, auto: Option<bool>) -> Result<Record, String> {
    host.core()?.send(&id, &text, auto.unwrap_or(false)).map(reply_record)
}

/// 我加入的群：设置页绑定群时不用手抄 openConversationId。
#[tauri::command(async)]
pub fn dingtalk_groups(host: State<'_, DingtalkHost>, owner: Option<String>) -> Result<Vec<dws::Group>, String> {
    host.core()?.groups(owner.as_deref())
}

/// 群里最近的几条消息，给 agent 当上下文。
#[tauri::command(async)]
pub fn dingtalk_context(
    host: State<'_, DingtalkHost>,
    conversation_id: String,
    limit: Option<u32>,
    exclude_message_id: Option<String>,
) -> Result<Vec<crate::channels::ContextMessage>, String> {
    host.core()?.context(&conversation_id, limit.unwrap_or(8), exclude_message_id.as_deref().unwrap_or(""))
}

#[tauri::command(async)]
pub fn dingtalk_images(host: State<'_, DingtalkHost>, id: String, expected_draft_run: Option<String>) -> Result<engine::images::Images, String> {
    host.core()?.message_images(&id, expected_draft_run.as_deref())
}

/// 这条记录某个起草轮次里的附件（文件、视频、语音）：落盘后给起草会话绝对路径。
#[tauri::command(async)]
pub fn dingtalk_files(host: State<'_, DingtalkHost>, id: String, expected_draft_run: Option<String>) -> Result<engine::files::Files, String> {
    host.core()?.message_files(&id, expected_draft_run.as_deref())
}

/// 正文发完之后补发附件（一份附件一条文件消息）。
#[tauri::command(async)]
pub fn dingtalk_send_files(host: State<'_, DingtalkHost>, id: String, paths: Vec<String>) -> Result<Record, String> {
    host.core()?.send_files(&id, &paths)
}

/// 仅钉钉起草会话会调用。账号、群和项目从原收件箱记录查。
#[tauri::command]
pub async fn dingtalk_memory_recall(
    host: State<'_, DingtalkHost>,
    id: String,
    roots: Option<Vec<String>>,
    change_review_run: Option<String>,
) -> Result<memory::Recall, String> {
    let core = host.core()?.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut recall = core.recall_for_draft_with_roots(&id, &roots.unwrap_or_default());
        if let Some(run) = change_review_run {
            recall.change_review = Some(core.change_review(&id, &run)?);
        }
        Ok(recall)
    }).await.map_err(|e| e.to_string())?
}

/// Attach this desktop turn's successful read evidence atomically with its completed draft.
#[tauri::command(async)]
pub fn dingtalk_finish_draft(host: State<'_, DingtalkHost>, id: String, patch: RecordPatch,
    candidate: learning::Candidate, roots: Vec<String>) -> Result<Record, String> {
    host.core()?.finish_draft(&id, patch, candidate, &roots).map(reply_record)
}

// Reply commands also serve paired devices. Only the scoped inbox and task commands return development data.
fn reply_record(mut record: Record) -> Record {
    record.dev_task = None;
    record.task_session = None;
    record.task_workspaces = None;
    record.task_origin_id.clear();
    record
}

/// Inspect or withdraw a learned project method under the currently authenticated account.
#[tauri::command(async)]
pub fn dingtalk_learned_method(host: State<'_, DingtalkHost>, id: String, withdraw: bool) -> Result<Option<String>, String> {
    host.core()?.learned_method(&id, withdraw)
}

#[tauri::command]
pub(crate) async fn dingtalk_route_incoming(
    app: AppHandle,
    host: State<'_, DingtalkHost>,
    id: String,
    expected_draft_run: String,
    active_sessions: Vec<engine::session_router::ActiveSessionSummary>,
) -> Result<engine::session_router::IncomingRouteDecision, String> {
    let core = host.core()?.clone();
    tauri::async_runtime::spawn_blocking(move || {
        core.route_incoming_session_with(&id, &expected_draft_run, &active_sessions, |cwd, system, input, selection| {
            crate::pi_session::route_text_turn(&app, cwd, system, input, selection)
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command(async)]
pub(crate) fn dingtalk_mark_steered(
    host: State<'_, DingtalkHost>,
    id: String,
    expected_draft_run: String,
    target_record_id: String,
    reason: String,
) -> Result<Record, String> {
    host.core()?
        .mark_steered(&id, &expected_draft_run, &target_record_id, &reason)
        .map(reply_record)
}

#[tauri::command(async)]
pub(crate) fn dingtalk_mid_turn_reply(
    host: State<'_, DingtalkHost>,
    id: String,
    target_record_id: String,
    text: String,
    confidence: Option<f64>,
    files: Option<Vec<String>>,
    roots: Option<Vec<String>>,
) -> Result<engine::session_router::MidTurnReplyOutcome, String> {
    let mut outcome = host.core()?.deliver_mid_turn_reply_with_files(
        &id,
        &target_record_id,
        &text,
        confidence,
        files.as_deref().unwrap_or(&[]),
        roots.as_deref().unwrap_or(&[]),
    )?;
    outcome.record = reply_record(outcome.record);
    Ok(outcome)
}

#[tauri::command(async)]
pub(crate) fn dingtalk_release_steered(
    host: State<'_, DingtalkHost>,
    id: String,
    target_record_id: String,
    note: String,
) -> Result<Option<Record>, String> {
    host.core()?
        .release_steered_fallback(&id, &target_record_id, &note)
        .map(|record| record.map(reply_record))
}

#[tauri::command(async)]
pub(crate) fn dingtalk_send_ack(
    host: State<'_, DingtalkHost>,
    id: String,
    text: String,
) -> Result<bool, String> {
    host.core()?.send_progress_ack(&id, &text)
}

#[tauri::command(async)]
pub(crate) fn dingtalk_send_agent_files(
    host: State<'_, DingtalkHost>,
    id: String,
    paths: Vec<String>,
    roots: Option<Vec<String>>,
) -> Result<Record, String> {
    host.core()?
        .send_agent_files(&id, &paths, roots.as_deref().unwrap_or(&[]))
        .map(reply_record)
}

#[tauri::command]
pub(crate) async fn dingtalk_task_route(host: State<'_, DingtalkHost>, id: String, expected_draft_run: String) -> Result<engine::task_route::TaskRoute, String> {
    let core = host.core()?.clone();
    core.route_task(id, expected_draft_run).await
}

/// 由起草规划层直接把无引用补充消息挂接到已有开发任务分支（无需依赖 Jev Key）。
#[tauri::command(async)]
pub(crate) fn dingtalk_task_continue(host: State<'_, DingtalkHost>, id: String, expected_draft_run: String, task_id: String) -> Result<engine::task_route::TaskRoute, String> {
    host.core()?.link_continuation_by_triage(&id, &expected_draft_run, &task_id)
}

/// 将独立工作树的当前分支按仓库规范（如 `uniapp.md`）重命名并同步工作树元数据与台账。
#[tauri::command(async)]
pub fn dingtalk_task_relabel_branch(host: State<'_, DingtalkHost>, id: String, expected_draft_run: Option<String>, root: String, branch: String) -> Result<Vec<development::TaskWorkspace>, String> {
    host.core()?.relabel_task_branch(&id, expected_draft_run.as_deref(), &root, &branch)
}

/// 一拆多派单（`1 Envelope -> N WorkUnits`）：将一条复合消息拆成多个带独立 Worktree / 分支 / 堆叠依赖的子任务。
#[tauri::command(async)]
pub fn dingtalk_dispatch_tasks(
    host: State<'_, DingtalkHost>,
    id: String,
    expected_draft_run: String,
    tasks: Vec<engine::tasks::SubTaskSpec>,
    summary: String,
    confidence: f64,
) -> Result<Vec<Record>, String> {
    host.core()?.dispatch_multi_tasks(&id, &expected_draft_run, tasks, &summary, confidence)
        .map(|list| list.into_iter().map(reply_record).collect())
}

/// L2 结构化动态事实与跨组黑话词典操作（列出 / 写入 / 删除 / 从起草输出自动学习）。
#[derive(serde::Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum TeamFactsAction {
    List { binding_id: String },
    Upsert { binding_id: String, fact: facts::FactUpsert, source_id: Option<String> },
    Remove { id: String },
    Learn { record_id: String, lines: Vec<String> },
}

#[tauri::command(async)]
pub fn dingtalk_team_facts(host: State<'_, DingtalkHost>, action: TeamFactsAction) -> Result<Value, String> {
    let core = host.core()?;
    match action {
        TeamFactsAction::List { binding_id } => serde_json::to_value(core.list_team_facts(&binding_id)?).map_err(|e| e.to_string()),
        TeamFactsAction::Upsert { binding_id, fact, source_id } => serde_json::to_value(core.upsert_team_fact(&binding_id, fact, source_id.as_deref())?).map_err(|e| e.to_string()),
        TeamFactsAction::Remove { id } => Ok(serde_json::json!({ "removed": core.remove_team_fact(&id)? })),
        TeamFactsAction::Learn { record_id, lines } => Ok(serde_json::json!({ "learned": core.learn_facts_from_record(&record_id, &lines)? })),
    }
}

/// Reserve one Pi session per attributed task. Every Git root of the bound project
/// gets its own checkout and branch so concurrent tasks never share a working tree.
#[tauri::command(async)]
pub fn dingtalk_task_prepare(
    host: State<'_, DingtalkHost>,
    id: String,
    expected_draft_run: Option<String>,
    extra_roots: Option<Vec<String>>,
    base_branch: Option<String>,
    confirmed_base: Option<bool>,
) -> Result<development::PreparedTask, String> {
    host.core()?.prepare_project_session(
        &id,
        expected_draft_run.as_deref(),
        extra_roots.as_deref().unwrap_or(&[]),
        base_branch.as_deref(),
        confirmed_base.unwrap_or(false),
    )
}

#[tauri::command(async)]
pub fn dingtalk_task_context(host: State<'_, DingtalkHost>, id: String, expected_draft_run: Option<String>) -> Result<engine::task_context::TaskContext, String> {
    host.core()?.task_context(&id, expected_draft_run.as_deref())
}

#[tauri::command(async)]
pub fn dingtalk_task_retry_mr(app: AppHandle, host: State<'_, DingtalkHost>, id: String, expected_draft_run: String, roots: Vec<String>, task_id: String, target_branch: Option<String>) -> Result<Record, String> {
    host.core()?.retry_project_mr(&id, &expected_draft_run, &task_id, target_branch.as_deref(), &roots, || crate::gitlab::require_config(&app)).map(reply_record)
}

#[tauri::command(async)]
#[allow(clippy::too_many_arguments, reason = "the Tauri command mirrors the finish_draft arguments plus optional dev lesson, pending media attachments, and manual-review handoff")]
pub fn dingtalk_task_finish(
    host: State<'_, DingtalkHost>,
    id: String,
    expected_draft_run: String,
    session_path: String,
    reply: String,
    confidence: Option<f64>,
    needs_human: Option<bool>,
    warning: Option<String>,
    basis: Option<String>,
    notes: Option<Vec<String>>,
    candidate: Option<learning::Candidate>,
    roots: Option<Vec<String>>,
    attachments: Option<Vec<String>>,
) -> Result<Record, String> {
    host.core()?
        .finish_automatic_task_with_lesson(
            &id,
            &expected_draft_run,
            &session_path,
            &reply,
            confidence,
            needs_human.unwrap_or(false),
            warning.as_deref(),
            basis.as_deref(),
            notes.unwrap_or_default(),
            candidate,
            roots.as_deref().unwrap_or(&[]),
            attachments.unwrap_or_default(),
        )
        .map(reply_record)
}

#[tauri::command(async)]
pub fn dingtalk_task_gitlab(app: AppHandle, cwd: String) -> Result<String, String> {
    let config = crate::gitlab::require_config(&app)?;
    crate::gitlab::task_mr::Repository::for_checkout(&config, &cwd).map(|repo| repo.url)
}

#[tauri::command(async)]
pub fn dingtalk_task_publish(app: AppHandle, host: State<'_, DingtalkHost>, id: String, title: String, description: Option<String>) -> Result<development::Task, String> {
    host.core()?.publish_task(&id, &title, description.as_deref().unwrap_or_default(), || crate::gitlab::require_config(&app))
}

/// 一个群（当前账号 + 绑定项目 + 群）在账本里的已发问答，给 agent 整理记忆用。
#[tauri::command]
pub async fn dingtalk_memory_entries(host: State<'_, DingtalkHost>, binding_id: String) -> Result<Vec<memory::Entry>, String> {
    let core = host.core()?.clone();
    tauri::async_runtime::spawn_blocking(move || core.memory_entries(&binding_id)).await.map_err(|e| e.to_string())?
}

/// 按 agent 的判断删掉这个群账本里的问答；返回删了几条。
#[tauri::command]
pub async fn dingtalk_memory_forget(host: State<'_, DingtalkHost>, binding_id: String, ids: Vec<String>) -> Result<usize, String> {
    let core = host.core()?.clone();
    tauri::async_runtime::spawn_blocking(move || core.forget_memory(&binding_id, &ids)).await.map_err(|e| e.to_string())?
}

#[tauri::command(async)]
pub fn dingtalk_group_correction(host: State<'_, DingtalkHost>, id: String, binding_id: String, text: Option<String>) -> Result<Option<String>, String> {
    host.core()?.group_correction(&id, &binding_id, text)
}

/// 读取或保存当前账号确认可跨群复用的一条经验。
#[tauri::command]
pub async fn dingtalk_personal_memory(
    host: State<'_, DingtalkHost>,
    id: String,
    note: Option<String>,
) -> Result<String, String> {
    let core = host.core()?.clone();
    tauri::async_runtime::spawn_blocking(move || core.personal_note(&id, note))
        .await.map_err(|error| error.to_string())?
}

/// 清空钉钉的本地记忆和 Hindsight 索引；返回删掉的本地记录数。
#[tauri::command]
pub async fn dingtalk_memory_clear(host: State<'_, DingtalkHost>) -> Result<usize, String> {
    let core = host.core()?.clone();
    tauri::async_runtime::spawn_blocking(move || core.clear_memory())
        .await.map_err(|e| e.to_string())?
}

/// 打开浏览器做钉钉授权（`dws auth login`）。立即返回，结果通过状态里的 `login` 看。
#[tauri::command(async)]
pub fn dingtalk_login(host: State<'_, DingtalkHost>) -> Result<(), String> {
    host.core()?.start_login()
}

#[tauri::command(async)]
pub fn dingtalk_logout(host: State<'_, DingtalkHost>, owner: Option<String>) -> Result<(), String> {
    host.core()?.logout(owner.as_deref())
}

/// 在应用数据目录里装一份 dws。立即返回，进度通过状态里的 `install` 看。
#[tauri::command(async)]
pub fn dingtalk_install(host: State<'_, DingtalkHost>) -> Result<(), String> {
    host.core()?.start_install()
}
