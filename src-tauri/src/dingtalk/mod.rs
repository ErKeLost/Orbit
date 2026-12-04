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

mod dws;
mod engine;
mod event;
mod hindsight;
mod memory;
mod model;

use serde_json::Value;
use std::sync::{Arc, OnceLock};
use tauri::{AppHandle, Emitter, Manager, State};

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
        core.reconcile();
        core.schedule_hindsight_sync();
    }
}

/// 状态一览：dws 装了没有、登录没有、监听在不在跑、有几条在等你，以及当前配置。
#[tauri::command(async)]
pub fn dingtalk_status(host: State<'_, DingtalkHost>, refresh: Option<bool>) -> Result<Value, String> {
    Ok(host.core()?.status(refresh.unwrap_or(false)))
}

#[tauri::command(async)]
pub fn dingtalk_config_save(host: State<'_, DingtalkHost>, config: Config) -> Result<Config, String> {
    host.core()?.save_config(config)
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
    Ok(host.core()?.inbox())
}

#[tauri::command(async)]
pub fn dingtalk_inbox_update(host: State<'_, DingtalkHost>, id: String, patch: RecordPatch) -> Result<Record, String> {
    host.core()?.update_record(&id, patch)
}

#[tauri::command(async)]
pub fn dingtalk_inbox_clear(host: State<'_, DingtalkHost>, all: Option<bool>) -> Result<usize, String> {
    Ok(host.core()?.clear_inbox(all.unwrap_or(false)))
}

/// 删掉一条记录。
#[tauri::command(async)]
pub fn dingtalk_inbox_remove(host: State<'_, DingtalkHost>, id: String) -> Result<(), String> {
    host.core()?.remove_record(&id)
}

/// 把回复发进群：过出站过滤，自动发送还要过模式、把握、频率这几道闸，然后用你本人的身份发出。
#[tauri::command(async)]
pub fn dingtalk_send(host: State<'_, DingtalkHost>, id: String, text: String, auto: Option<bool>) -> Result<Record, String> {
    host.core()?.send(&id, &text, auto.unwrap_or(false))
}

/// 我加入的群：设置页绑定群时不用手抄 openConversationId。
#[tauri::command(async)]
pub fn dingtalk_groups(host: State<'_, DingtalkHost>) -> Result<Vec<dws::Group>, String> {
    host.core()?.groups()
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

/// 仅钉钉起草会话会调用。项目和群从原收件箱记录查。
#[tauri::command]
pub async fn dingtalk_memory_recall(
    host: State<'_, DingtalkHost>,
    id: String,
) -> Result<memory::Recall, String> {
    let core = host.core()?.clone();
    tauri::async_runtime::spawn_blocking(move || core.recall_for_draft(&id))
        .await.map_err(|e| e.to_string())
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
pub fn dingtalk_logout(host: State<'_, DingtalkHost>) -> Result<(), String> {
    host.core()?.logout()
}

/// 在应用数据目录里装一份 dws。立即返回，进度通过状态里的 `install` 看。
#[tauri::command(async)]
pub fn dingtalk_install(host: State<'_, DingtalkHost>) -> Result<(), String> {
    host.core()?.start_install()
}
