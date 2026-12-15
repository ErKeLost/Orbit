//! macOS LaunchAgent for the background automation worker.
//!
//! Installing writes a per-user LaunchAgent plist that starts
//! `Orbit --automation-worker` at login and keeps it alive with launchd. The
//! worker then runs automations even when Orbit.app itself is not running.

#[cfg(any(target_os = "macos", test))]
use std::fs;
#[cfg(any(target_os = "macos", test))]
use std::path::{Path, PathBuf};

use serde::Serialize;

pub(crate) const LABEL: &str = "ai.pi.gui.automations";
#[cfg(target_os = "macos")]
const PLIST_NAME: &str = "ai.pi.gui.automations.plist";

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationServiceStatus {
    pub supported: bool,
    pub enabled: bool,
    pub loaded: bool,
    pub label: String,
    pub plist_path: Option<String>,
    pub detail: Option<String>,
}

#[cfg(any(target_os = "macos", test))]
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct PlistSpec {
    pub label: String,
    pub program: PathBuf,
    pub args: Vec<String>,
    pub stdout: PathBuf,
    pub stderr: PathBuf,
}

#[cfg(any(target_os = "macos", test))]
pub(crate) struct ServicePaths {
    pub plist: PathBuf,
    pub stdout: PathBuf,
    pub spec: PlistSpec,
}

#[cfg(any(target_os = "macos", test))]
fn xml_escape(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            '\'' => escaped.push_str("&apos;"),
            other => escaped.push(other),
        }
    }
    escaped
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn render_plist(spec: &PlistSpec) -> String {
    let mut program_arguments = Vec::new();
    program_arguments.push(xml_escape(&spec.program.to_string_lossy()));
    program_arguments.extend(spec.args.iter().map(|arg| xml_escape(arg)));
    let arguments = program_arguments
        .iter()
        .map(|arg| format!("    <string>{arg}</string>"))
        .collect::<Vec<_>>()
        .join("\n");
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{label}</string>
  <key>ProgramArguments</key>
  <array>
{arguments}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>{stdout}</string>
  <key>StandardErrorPath</key>
  <string>{stderr}</string>
</dict>
</plist>
"#,
        label = xml_escape(&spec.label),
        arguments = arguments,
        stdout = xml_escape(&spec.stdout.to_string_lossy()),
        stderr = xml_escape(&spec.stderr.to_string_lossy()),
    )
}

/// Operations needed from `launchctl`; tests substitute a recorder.
#[cfg(any(target_os = "macos", test))]
pub(crate) trait LaunchctlOps {
    fn bootstrap(&self, plist: &Path) -> Result<(), String>;
    fn bootout(&self, label: &str) -> Result<(), String>;
    fn is_loaded(&self, label: &str) -> bool;
}

#[cfg(any(target_os = "macos", test))]
fn write_atomic(path: &Path, body: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| format!("无法创建目录 {}：{error}", parent.display()))?;
    }
    let temp = path.with_extension(format!(
        "plist.{}.{}.tmp",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    fs::write(&temp, body).map_err(|error| format!("无法写入后台任务配置：{error}"))?;
    if let Err(error) = fs::rename(&temp, path) {
        let _ = fs::remove_file(&temp);
        return Err(format!("无法安装后台任务配置：{error}"));
    }
    Ok(())
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn status_with(
    paths: &ServicePaths,
    runner: &dyn LaunchctlOps,
    supported: bool,
) -> AutomationServiceStatus {
    let enabled = paths.plist.is_file();
    let loaded = supported && runner.is_loaded(&paths.spec.label);
    let detail = if !supported {
        Some("后台常驻目前支持 macOS LaunchAgent；其他平台会回退到 Orbit 打开时调度。".into())
    } else if enabled && !loaded {
        Some("后台任务配置已安装，但尚未运行；可重新开启或查看日志。".into())
    } else if !enabled && loaded {
        Some("后台任务仍在运行，但配置文件缺失；关闭后再开启可修复。".into())
    } else if enabled {
        Some("关闭 Orbit 后，自动化仍会按计划在后台运行。".into())
    } else {
        Some("只在 Orbit 打开时按计划运行自动化。".into())
    };
    AutomationServiceStatus {
        supported,
        enabled,
        loaded,
        label: paths.spec.label.clone(),
        plist_path: supported.then(|| paths.plist.to_string_lossy().into_owned()),
        detail,
    }
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn install_plist(
    paths: &ServicePaths,
    runner: &dyn LaunchctlOps,
) -> Result<AutomationServiceStatus, String> {
    if let Some(parent) = paths.stdout.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("无法创建日志目录：{error}"))?;
    }
    let body = render_plist(&paths.spec);
    write_atomic(&paths.plist, &body)?;
    // Replace an existing loaded job so the program path / arguments refresh.
    let _ = runner.bootout(&paths.spec.label);
    if let Err(error) = runner.bootstrap(&paths.plist) {
        let _ = fs::remove_file(&paths.plist);
        return Err(error);
    }
    Ok(status_with(paths, runner, true))
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn uninstall_plist(
    paths: &ServicePaths,
    runner: &dyn LaunchctlOps,
) -> Result<AutomationServiceStatus, String> {
    if runner.is_loaded(&paths.spec.label) {
        if let Err(error) = runner.bootout(&paths.spec.label) {
            return Err(error);
        }
    }
    if paths.plist.exists() {
        fs::remove_file(&paths.plist).map_err(|error| format!("无法删除后台任务配置：{error}"))?;
    }
    Ok(status_with(paths, runner, true))
}

#[cfg(target_os = "macos")]
struct SystemLaunchctl {
    uid: u32,
}

#[cfg(target_os = "macos")]
impl SystemLaunchctl {
    fn new() -> Self {
        Self {
            uid: unsafe { libc::getuid() },
        }
    }
    fn domain(&self) -> String {
        format!("gui/{}", self.uid)
    }
    fn service(&self) -> String {
        format!("{}/{}", self.domain(), LABEL)
    }
}

#[cfg(target_os = "macos")]
impl LaunchctlOps for SystemLaunchctl {
    fn bootstrap(&self, plist: &Path) -> Result<(), String> {
        let output = std::process::Command::new("launchctl")
            .arg("bootstrap")
            .arg(self.domain())
            .arg(plist)
            .output()
            .map_err(|error| format!("无法运行 launchctl：{error}"))?;
        if output.status.success() {
            Ok(())
        } else {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            Err(format!(
                "launchctl bootstrap 失败{}",
                if stderr.is_empty() {
                    String::new()
                } else {
                    format!("：{stderr}")
                }
            ))
        }
    }

    fn bootout(&self, _label: &str) -> Result<(), String> {
        let output = std::process::Command::new("launchctl")
            .arg("bootout")
            .arg(self.service())
            .output()
            .map_err(|error| format!("无法运行 launchctl：{error}"))?;
        if output.status.success() {
            Ok(())
        } else {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            Err(format!(
                "launchctl bootout 失败{}",
                if stderr.is_empty() {
                    String::new()
                } else {
                    format!("：{stderr}")
                }
            ))
        }
    }

    fn is_loaded(&self, _label: &str) -> bool {
        std::process::Command::new("launchctl")
            .arg("print")
            .arg(self.service())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|status| status.success())
    }
}

#[cfg(target_os = "macos")]
fn paths_for_app(app: &tauri::AppHandle) -> Result<ServicePaths, String> {
    use tauri::Manager;
    let home = crate::bridge::home_dir()?;
    let program =
        std::env::current_exe().map_err(|error| format!("无法定位 Orbit 可执行文件：{error}"))?;
    let resources_dir = crate::bridge::app_resources_dir(app)?;
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("无法定位 Orbit 应用目录：{error}"))?;
    let logs_dir = data_dir.join("logs");
    let stdout = logs_dir.join("automation-worker.out.log");
    let stderr = logs_dir.join("automation-worker.err.log");
    let plist = home.join("Library/LaunchAgents").join(PLIST_NAME);
    let spec = PlistSpec {
        label: LABEL.to_string(),
        program,
        args: vec![
            "--automation-worker".into(),
            "--data-dir".into(),
            data_dir.to_string_lossy().into_owned(),
            "--resources-dir".into(),
            resources_dir.to_string_lossy().into_owned(),
        ],
        stdout: stdout.clone(),
        stderr: stderr.clone(),
    };
    Ok(ServicePaths {
        plist,
        stdout,
        spec,
    })
}

#[tauri::command]
pub async fn automation_service_status(app: tauri::AppHandle) -> Result<AutomationServiceStatus, String> {
    #[cfg(target_os = "macos")]
    {
        // `launchctl print` spawns a subprocess and runs on launch + every 30s;
        // keep it off the main Tauri thread so the UI event loop never stutters.
        tauri::async_runtime::spawn_blocking(move || {
            let paths = paths_for_app(&app)?;
            Ok(status_with(&paths, &SystemLaunchctl::new(), true))
        })
        .await
        .map_err(|error| error.to_string())?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Ok(AutomationServiceStatus {
            supported: false,
            enabled: false,
            loaded: false,
            label: LABEL.into(),
            plist_path: None,
            detail: Some(
                "后台常驻目前支持 macOS LaunchAgent；其他平台会回退到 Orbit 打开时调度。".into(),
            ),
        })
    }
}

#[tauri::command]
pub async fn automation_service_set_enabled(
    app: tauri::AppHandle,
    enabled: bool,
) -> Result<AutomationServiceStatus, String> {
    #[cfg(target_os = "macos")]
    {
        tauri::async_runtime::spawn_blocking(move || {
            let paths = paths_for_app(&app)?;
            let runner = SystemLaunchctl::new();
            if enabled {
                install_plist(&paths, &runner)
            } else {
                uninstall_plist(&paths, &runner)
            }
        })
        .await
        .map_err(|error| error.to_string())?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, enabled);
        Err("后台常驻目前仅支持 macOS LaunchAgent".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[derive(Default)]
    struct FakeLaunchctl {
        calls: RefCell<Vec<String>>,
        loaded: RefCell<bool>,
        fail_bootstrap: bool,
        fail_bootout: bool,
    }

    impl LaunchctlOps for FakeLaunchctl {
        fn bootstrap(&self, plist: &Path) -> Result<(), String> {
            self.calls
                .borrow_mut()
                .push(format!("bootstrap {}", plist.display()));
            if self.fail_bootstrap {
                return Err("load failed".into());
            }
            *self.loaded.borrow_mut() = true;
            Ok(())
        }
        fn bootout(&self, label: &str) -> Result<(), String> {
            self.calls.borrow_mut().push(format!("bootout {label}"));
            if self.fail_bootout {
                return Err("unload failed".into());
            }
            *self.loaded.borrow_mut() = false;
            Ok(())
        }
        fn is_loaded(&self, label: &str) -> bool {
            self.calls.borrow_mut().push(format!("is_loaded {label}"));
            *self.loaded.borrow()
        }
    }

    fn scratch_paths(name: &str) -> (ServicePaths, PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "orbit-service-{name}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let plist = dir.join("LaunchAgents").join(PLIST_NAME);
        let stdout = dir.join("logs/out.log");
        let stderr = dir.join("logs/err.log");
        let spec = PlistSpec {
            label: LABEL.into(),
            program: PathBuf::from("/Applications/Orbit & Sons.app/Contents/MacOS/orbit"),
            args: vec![
                "--automation-worker".into(),
                "--data-dir".into(),
                "/tmp/orbit <data>".into(),
            ],
            stdout: stdout.clone(),
            stderr: stderr.clone(),
        };
        (
            ServicePaths {
                plist,
                stdout,
                spec,
            },
            dir,
        )
    }

    #[test]
    fn plist_contains_launchd_keys_and_escapes_xml() {
        let (paths, dir) = scratch_paths("render");
        let body = render_plist(&paths.spec);
        assert!(body.contains("<string>ai.pi.gui.automations</string>"));
        assert!(body.contains("<key>RunAtLoad</key>\n  <true/>"));
        assert!(body.contains("<key>KeepAlive</key>\n  <true/>"));
        assert!(body.contains("<key>ProcessType</key>\n  <string>Background</string>"));
        assert!(body.contains("Orbit &amp; Sons.app"));
        assert!(body.contains("/tmp/orbit &lt;data&gt;"));
        assert!(body.contains("--automation-worker"));
        assert!(body.contains(&paths.stdout.to_string_lossy().to_string()));
        assert!(!body.contains("& Sons"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn install_writes_plist_bootstraps_and_reports_enabled() {
        let (paths, dir) = scratch_paths("install");
        let runner = FakeLaunchctl::default();
        // Pretend an old job is loaded so install replaces it (bootout first).
        *runner.loaded.borrow_mut() = true;
        let status = install_plist(&paths, &runner).unwrap();
        assert!(status.supported);
        assert!(status.enabled);
        assert!(status.loaded);
        assert!(paths.plist.is_file());
        assert!(paths.stdout.parent().unwrap().is_dir());
        let body = std::fs::read_to_string(&paths.plist).unwrap();
        assert!(body.contains("--automation-worker"));
        let calls = runner.calls.borrow();
        assert!(calls
            .iter()
            .any(|call| call == "bootout ai.pi.gui.automations"));
        assert!(calls.iter().any(|call| call.starts_with("bootstrap ")));
        // bootout happens before bootstrap.
        let bootout_index = calls
            .iter()
            .position(|call| call.starts_with("bootout"))
            .unwrap();
        let bootstrap_index = calls
            .iter()
            .position(|call| call.starts_with("bootstrap"))
            .unwrap();
        assert!(bootout_index < bootstrap_index);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn failed_bootstrap_removes_the_plist_and_returns_the_error() {
        let (paths, dir) = scratch_paths("bootstrap-fail");
        let runner = FakeLaunchctl {
            fail_bootstrap: true,
            ..Default::default()
        };
        let error = install_plist(&paths, &runner).unwrap_err();
        assert!(error.contains("load failed"));
        assert!(
            !paths.plist.exists(),
            "a failed install must not look enabled"
        );
        let status = status_with(&paths, &runner, true);
        assert!(!status.enabled);
        assert!(!status.loaded);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn uninstall_boots_out_loaded_job_and_removes_plist() {
        let (paths, dir) = scratch_paths("uninstall");
        let runner = FakeLaunchctl::default();
        install_plist(&paths, &runner).unwrap();
        assert!(paths.plist.is_file());
        let status = uninstall_plist(&paths, &runner).unwrap();
        assert!(!status.enabled);
        assert!(!status.loaded);
        assert!(!paths.plist.exists());
        let calls = runner.calls.borrow();
        assert!(calls
            .iter()
            .any(|call| call == "bootout ai.pi.gui.automations"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn uninstall_removes_stale_plist_even_when_not_loaded() {
        let (paths, dir) = scratch_paths("stale");
        std::fs::create_dir_all(paths.plist.parent().unwrap()).unwrap();
        std::fs::write(&paths.plist, "stale").unwrap();
        let runner = FakeLaunchctl::default();
        let status = uninstall_plist(&paths, &runner).unwrap();
        assert!(!status.enabled);
        assert!(!paths.plist.exists());
        assert!(!runner
            .calls
            .borrow()
            .iter()
            .any(|call| call.starts_with("bootout")));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn launchctl_targets_the_current_users_gui_domain() {
        let runner = SystemLaunchctl::new();
        assert!(runner.domain().starts_with("gui/"));
        assert_eq!(runner.service(), format!("{}/{}", runner.domain(), LABEL));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn rendered_plist_passes_plutil_lint() {
        let (paths, dir) = scratch_paths("plutil");
        std::fs::create_dir_all(paths.plist.parent().unwrap()).unwrap();
        std::fs::write(&paths.plist, render_plist(&paths.spec)).unwrap();
        let output = std::process::Command::new("/usr/bin/plutil")
            .arg("-lint")
            .arg(&paths.plist)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "plutil rejected the generated plist: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn status_reports_loaded_and_unsupported_states() {
        let (paths, dir) = scratch_paths("status");
        let runner = FakeLaunchctl::default();
        let status = status_with(&paths, &runner, true);
        assert!(status.supported);
        assert!(!status.enabled);
        assert!(!status.loaded);
        let unsupported = status_with(&paths, &runner, false);
        assert!(!unsupported.supported);
        assert!(unsupported.plist_path.is_none());
        assert!(!unsupported.loaded);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
