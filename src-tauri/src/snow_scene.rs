//! 冬日雪景：桌面飘雪、窗沿积雪、铲雪车与圣诞老人。
//!
//! 实现在 `crates/snow-scene-core`（模拟）和 `crates/snow-scene-macos`（宿主）里；这个模块只负责
//! 把它接进 Orbit：读写设置、开机按设置自启、暴露给前端的命令。其它平台是空实现，
//! 命令统一返回 `supported: false`，设置页据此隐藏整块界面。
//!
//! 设置落在 Pi 的 `settings.json` 的 `snowScene` 键（见 [`crate::gui_settings`]），
//! Rust 侧启动时就能读到，不需要等前端起来。

use serde_json::{json, Value};
use snow_scene_core::config::Intensity;

/// 雪量档位的稳定键名。
pub const INTENSITIES: [&str; 4] = ["light", "normal", "heavy", "blizzard"];

#[derive(Clone, Debug, PartialEq)]
pub struct Prefs {
    pub enabled: bool,
    pub intensity: String,
    /// 是否让截屏 / 屏幕共享拍到雪。默认隐身，避免进桌面 agent 的截图。
    pub capture_visible: bool,
}

impl Default for Prefs {
    fn default() -> Self {
        Prefs {
            enabled: false,
            intensity: "normal".into(),
            capture_visible: false,
        }
    }
}

impl Prefs {
    pub fn from_settings(value: Option<&Value>) -> Self {
        let mut prefs = Prefs::default();
        let Some(object) = value.and_then(Value::as_object) else {
            return prefs;
        };
        if let Some(enabled) = object.get("enabled").and_then(Value::as_bool) {
            prefs.enabled = enabled;
        }
        if let Some(intensity) = object.get("intensity").and_then(Value::as_str) {
            if INTENSITIES.contains(&intensity) {
                prefs.intensity = intensity.into();
            }
        }
        if let Some(visible) = object.get("captureVisible").and_then(Value::as_bool) {
            prefs.capture_visible = visible;
        }
        prefs
    }

    pub fn to_json(&self) -> Value {
        json!({
            "enabled": self.enabled,
            "intensity": self.intensity,
            "captureVisible": self.capture_visible,
        })
    }
}

/// 校验设置里的 `snowScene` 对象；字段缺省即默认值，出现就必须合法。
pub fn validate_prefs(value: &Value) -> Result<(), String> {
    let Some(object) = value.as_object() else {
        return Err("snowScene 需要对象或 null".into());
    };
    for (key, value) in object {
        match key.as_str() {
            "enabled" | "captureVisible" => {
                if !value.is_boolean() {
                    return Err(format!("snowScene.{key} 需要 true 或 false"));
                }
            }
            "intensity" => match value.as_str() {
                Some(level) if INTENSITIES.contains(&level) => {}
                Some(other) => return Err(format!("不支持的 snowScene.intensity：{other}")),
                None => return Err("snowScene.intensity 需要字符串".into()),
            },
            other => return Err(format!("不支持的 snowScene 字段：{other}")),
        }
    }
    Ok(())
}

#[cfg(target_os = "macos")]
mod platform {
    use super::Prefs;
    use objc2::MainThreadMarker;
    use serde_json::{json, Value};
    use snow_scene_core::config::Intensity;
    use snow_scene_macos::{
        HostOptions, HostStatus, MainThreadExecutor, SnowSceneHost, SystemFlags,
    };
    use std::sync::{Arc, Mutex, OnceLock};
    use tauri::Manager;

    type HostSlot = Mutex<Option<Arc<SnowSceneHost>>>;

    static HOST: OnceLock<HostSlot> = OnceLock::new();

    fn host_slot() -> &'static HostSlot {
        HOST.get_or_init(|| Mutex::new(None))
    }

    /// 把闭包送到 Tauri 的主线程（也就是 AppKit 主线程）。
    struct TauriExecutor(tauri::AppHandle);

    impl MainThreadExecutor for TauriExecutor {
        fn run(&self, f: Box<dyn FnOnce(MainThreadMarker) + Send>) {
            let app = self.0.clone();
            if let Err(error) = app.run_on_main_thread(move || match MainThreadMarker::new() {
                Some(mtm) => f(mtm),
                None => {
                    log::warn!("[snow-scene] run_on_main_thread 没落在主线程上，跳过一次主线程任务")
                }
            }) {
                log::warn!("[snow-scene] 无法投递主线程任务：{error}");
            }
        }
    }

    /// 应用启动时调用（在主线程）：设置里开着就立刻把雪景跑起来。
    pub fn attach(app: &tauri::AppHandle) {
        let prefs = match crate::gui_settings::snow_scene_prefs() {
            Ok(prefs) => prefs,
            Err(error) => {
                log::warn!("[snow-scene] 无法读取设置，保持关闭：{error}");
                return;
            }
        };
        if prefs.enabled {
            match start(app, &prefs) {
                Ok(()) => log::info!(
                    "[snow-scene] 已按设置启动：{:?}（窗口号 {}）",
                    prefs.intensity,
                    hero_window_number(app)
                ),
                Err(error) => log::warn!("[snow-scene] 启动失败：{error}"),
            }
        } else {
            log::info!("[snow-scene] 设置里是关闭的，不启动");
        }
    }

    fn start(app: &tauri::AppHandle, prefs: &Prefs) -> Result<(), String> {
        let mut slot = host_slot().lock().unwrap();
        if slot.is_some() {
            return Ok(());
        }
        let intensity = Intensity::from_key(&prefs.intensity).unwrap_or_default();
        let flags = SystemFlags::new();
        flags.install_observers();
        let options = HostOptions {
            intensity,
            capture_visible: prefs.capture_visible,
            ..HostOptions::default()
        };
        let host = SnowSceneHost::start(
            options,
            Arc::new(TauriExecutor(app.clone())),
            flags,
            true,
            hero_window_number(app),
        );
        *slot = Some(Arc::new(host));
        Ok(())
    }

    fn stop() {
        if let Some(host) = host_slot().lock().unwrap().take() {
            let _ = Arc::try_unwrap(host).map(|mut host| host.stop());
        }
    }

    /// Orbit 主窗口的窗口号：圣诞老人优先在它的屋顶上散步。
    fn hero_window_number(app: &tauri::AppHandle) -> u32 {
        let Some(window) = app.get_webview_window("main") else {
            return 0;
        };
        let Ok(ptr) = window.ns_window() else {
            return 0;
        };
        if ptr.is_null() {
            return 0;
        }
        let window = unsafe { &*(ptr as *const objc2_app_kit::NSWindow) };
        window.windowNumber() as u32
    }

    pub fn set_enabled(app: &tauri::AppHandle, enabled: bool) -> Result<(), String> {
        if enabled {
            let prefs = crate::gui_settings::snow_scene_prefs()?;
            start(app, &prefs)
        } else {
            stop();
            Ok(())
        }
    }

    pub fn status() -> Value {
        let slot = host_slot().lock().unwrap();
        match slot.as_deref() {
            None => json!({ "supported": true, "running": false }),
            Some(host) => status_json(host.status()),
        }
    }

    pub fn set_intensity(intensity: Intensity) {
        if let Some(host) = host_slot().lock().unwrap().as_deref() {
            host.set_intensity(intensity);
        }
    }

    pub fn set_capture_visible(visible: bool) {
        if let Some(host) = host_slot().lock().unwrap().as_deref() {
            host.set_capture_visible(visible);
        }
    }

    pub fn summon_plow() -> Result<(), String> {
        match host_slot().lock().unwrap().as_deref() {
            Some(host) => {
                host.summon_plow();
                Ok(())
            }
            None => Err("雪景还没打开".into()),
        }
    }

    pub fn summon_santa() -> Result<(), String> {
        match host_slot().lock().unwrap().as_deref() {
            Some(host) => {
                host.summon_santa();
                Ok(())
            }
            None => Err("雪景还没打开".into()),
        }
    }

    fn status_json(status: HostStatus) -> Value {
        let displays: Vec<Value> = status
            .displays
            .iter()
            .map(|d| {
                json!({
                    "id": d.id,
                    "width": d.width,
                    "height": d.height,
                    "renderScale": d.render_scale,
                    "paused": d.paused.map(|reason| reason.key()),
                    "pausedLabel": d.paused.map(|reason| reason.label()),
                    "particles": d.particles,
                    "snowArea": d.snow_area,
                    "frames": d.frames,
                    "plowOut": d.plow_out,
                    "santaOut": d.santa_out,
                })
            })
            .collect();
        json!({
            "supported": true,
            "running": status.running,
            "displays": displays,
            "trackedWindows": status.tracked_windows,
            "frameMs": status.frame_ms,
            "fps": status.measured_fps,
            "error": status.error,
        })
    }
}

#[cfg(not(target_os = "macos"))]
mod platform {
    use serde_json::{json, Value};
    use snow_scene_core::config::Intensity;

    pub fn attach(_app: &tauri::AppHandle) {}

    pub fn set_enabled(_app: &tauri::AppHandle, _enabled: bool) -> Result<(), String> {
        Err("雪景目前只在 macOS 上提供".into())
    }

    pub fn status() -> Value {
        json!({ "supported": false, "running": false })
    }

    pub fn set_intensity(_intensity: Intensity) {}

    pub fn set_capture_visible(_visible: bool) {}

    pub fn summon_plow() -> Result<(), String> {
        Err("雪景目前只在 macOS 上提供".into())
    }

    pub fn summon_santa() -> Result<(), String> {
        Err("雪景目前只在 macOS 上提供".into())
    }
}

/// 应用启动时由 `setup` 钩子在主线程上调用：设置里开着雪景就立刻跑起来。
pub fn attach(app: &tauri::AppHandle) {
    platform::attach(app);
}

/// 当前状态：是否支持、是否在跑、每块显示器的暂停原因与帧率。
#[tauri::command]
pub fn snow_scene_status() -> Value {
    platform::status()
}

/// 开关雪景。设置会一并落盘，下次启动按它自启。
#[tauri::command]
pub fn snow_scene_set_enabled(app: tauri::AppHandle, enabled: bool) -> Result<Value, String> {
    platform::set_enabled(&app, enabled)?;
    let prefs = crate::gui_settings::update_snow_scene_prefs(|prefs| prefs.enabled = enabled)?;
    Ok(prefs.to_json())
}

#[tauri::command]
pub fn snow_scene_set_intensity(intensity: String) -> Result<Value, String> {
    let level =
        Intensity::from_key(&intensity).ok_or_else(|| format!("不支持的雪量：{intensity}"))?;
    platform::set_intensity(level);
    let prefs = crate::gui_settings::update_snow_scene_prefs(|prefs| {
        prefs.intensity = level.key().to_string()
    })?;
    Ok(prefs.to_json())
}

#[tauri::command]
pub fn snow_scene_set_capture_visible(visible: bool) -> Result<Value, String> {
    platform::set_capture_visible(visible);
    let prefs =
        crate::gui_settings::update_snow_scene_prefs(|prefs| prefs.capture_visible = visible)?;
    Ok(prefs.to_json())
}

#[tauri::command]
pub fn snow_scene_summon_plow() -> Result<(), String> {
    platform::summon_plow()
}

#[tauri::command]
pub fn snow_scene_summon_santa() -> Result<(), String> {
    platform::summon_santa()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_are_off_and_normal() {
        assert_eq!(
            Prefs::from_settings(None),
            Prefs {
                enabled: false,
                intensity: "normal".into(),
                capture_visible: false
            }
        );
    }

    #[test]
    fn reads_known_fields_and_ignores_junk() {
        let prefs = Prefs::from_settings(Some(&json!({
            "enabled": true,
            "intensity": "blizzard",
            "captureVisible": true,
            "unknown": 1,
            "intensityX": "heavy"
        })));
        assert!(prefs.enabled && prefs.capture_visible);
        assert_eq!(prefs.intensity, "blizzard");
        assert_eq!(
            Prefs::from_settings(Some(&json!({ "intensity": "sleet" }))).intensity,
            "normal"
        );
        assert_eq!(Prefs::from_settings(Some(&json!("text"))), Prefs::default());
    }

    #[test]
    fn validation_accepts_partial_objects_and_rejects_bad_values() {
        assert!(validate_prefs(&json!({})).is_ok());
        assert!(validate_prefs(&json!({ "enabled": true, "intensity": "light" })).is_ok());
        assert!(validate_prefs(&json!({ "intensity": "sleet" })).is_err());
        assert!(validate_prefs(&json!({ "enabled": "yes" })).is_err());
        assert!(validate_prefs(&json!({ "snow": 1 })).is_err());
        assert!(validate_prefs(&json!(7)).is_err());
    }

    #[test]
    fn prefs_round_trip_through_json() {
        let prefs = Prefs {
            enabled: true,
            intensity: "heavy".into(),
            capture_visible: false,
        };
        assert_eq!(Prefs::from_settings(Some(&prefs.to_json())), prefs);
    }
}
