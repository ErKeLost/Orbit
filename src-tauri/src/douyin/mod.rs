//! 抖音频道：以你本人的身份盯着作品下的评论，Orbit 在作品绑定的项目（或工作目录）里开
//! 会话起草回复，你确认后（或把握够时自动）发回评论区。
//!
//! 分工见 docs/DOUYIN.md：这里（Rust）管定时拉评论、去重、年龄与频率限制、收件箱、
//! 出站过滤、真正的发送；网页端管会话和界面。CLI 是官方开源的 `douyin-open-cli`。

mod cli;
mod engine;
mod model;

use serde_json::Value;
use std::sync::{Arc, OnceLock};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::channels::Record;
use model::Config;

/// 配置、收件箱或状态变了：界面重新取一遍。
pub const CHANGED: &str = "orbit:douyin-changed";
/// 一条新评论已经收下、等界面在对应项目里起会话。
pub const MESSAGE: &str = "orbit:douyin-message";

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
pub struct DouyinHost(OnceLock<Arc<engine::Core>>);

impl DouyinHost {
    fn core(&self) -> Result<&Arc<engine::Core>, String> {
        self.0.get().ok_or_else(|| "抖音频道还没有初始化".to_string())
    }

    /// 正在替用户盯着评论区：关窗口时据此隐藏窗口而不是退出。
    pub fn is_active(&self) -> bool {
        self.0.get().is_some_and(|core| core.is_active())
    }

    /// 同步停掉轮询；应用退出前调用。
    pub fn stop(&self) {
        if let Some(core) = self.0.get() {
            core.stop();
        }
    }
}

/// 启动时挂上：读磁盘里的配置与收件箱，开着就接着轮询。
pub fn attach(app: &AppHandle) {
    let dir = match app.path().app_data_dir() {
        Ok(dir) => dir,
        Err(error) => {
            log::warn!("douyin: no app data directory: {error}");
            return;
        }
    };
    let core = engine::Core::new(dir, Arc::new(TauriSink(app.clone())));
    if app.state::<DouyinHost>().0.set(core.clone()).is_ok() {
        core.reconcile();
    }
}

/// 状态一览：CLI 装了没有、登录没有、轮询在不在跑、有几条在等你，以及当前配置。
#[tauri::command(async)]
pub fn douyin_status(host: State<'_, DouyinHost>, refresh: Option<bool>) -> Result<Value, String> {
    Ok(host.core()?.status(refresh.unwrap_or(false)))
}

#[tauri::command(async)]
pub fn douyin_config_save(host: State<'_, DouyinHost>, config: Config) -> Result<Config, String> {
    host.core()?.save_config(config)
}

/// 记下某条作品专属的会话文件（由网页端在首次回答后调用）。
#[tauri::command(async)]
pub fn douyin_binding_session(host: State<'_, DouyinHost>, binding_id: String, session_path: String) -> Result<(), String> {
    host.core()?.set_binding_session(&binding_id, &session_path)
}

#[tauri::command(async)]
pub fn douyin_inbox(host: State<'_, DouyinHost>) -> Result<Vec<Record>, String> {
    Ok(host.core()?.inbox())
}

#[tauri::command(async)]
pub fn douyin_inbox_update(host: State<'_, DouyinHost>, id: String, patch: crate::channels::RecordPatch) -> Result<Record, String> {
    host.core()?.update_record(&id, patch)
}

#[tauri::command(async)]
pub fn douyin_inbox_clear(host: State<'_, DouyinHost>, all: Option<bool>) -> Result<usize, String> {
    Ok(host.core()?.clear_inbox(all.unwrap_or(false)))
}

/// 删掉一条记录。
#[tauri::command(async)]
pub fn douyin_inbox_remove(host: State<'_, DouyinHost>, id: String) -> Result<(), String> {
    host.core()?.remove_record(&id)
}

/// 把回复发进评论区：过出站过滤，自动发送还要过模式、把握、频率这几道闸。
#[tauri::command(async)]
pub fn douyin_send(host: State<'_, DouyinHost>, id: String, text: String, auto: Option<bool>) -> Result<Record, String> {
    host.core()?.send(&id, &text, auto.unwrap_or(false))
}

/// 起草用的上下文：作品文案和这条评论下已有的回复。
#[tauri::command(async)]
pub fn douyin_context(host: State<'_, DouyinHost>, id: String) -> Result<engine::DraftContext, String> {
    let core = host.core()?;
    let record = core.inbox().into_iter().find(|record| record.id == id).ok_or("找不到这条评论")?;
    Ok(core.context(&record))
}

/// 我最近发布的作品：设置页绑定作品时列出来选。
#[tauri::command(async)]
pub fn douyin_videos(host: State<'_, DouyinHost>) -> Result<Vec<cli::Video>, String> {
    host.core()?.videos()
}

/// 立刻拉一轮评论。立即返回收下几条。
#[tauri::command(async)]
pub fn douyin_poll_now(host: State<'_, DouyinHost>) -> Result<usize, String> {
    host.core()?.poll_now()
}

/// 开始扫码登录。立即返回，二维码在状态的 `login.qrPng` 里，结果看 `login.state`。
#[tauri::command(async)]
pub fn douyin_login(host: State<'_, DouyinHost>) -> Result<(), String> {
    host.core()?.start_login()
}

#[tauri::command(async)]
pub fn douyin_logout(host: State<'_, DouyinHost>) -> Result<(), String> {
    host.core()?.logout()
}

/// 把官方发行包装进应用数据目录。立即返回，进度通过状态里的 `install` 看。
#[tauri::command(async)]
pub fn douyin_install(host: State<'_, DouyinHost>) -> Result<(), String> {
    host.core()?.start_install()
}
