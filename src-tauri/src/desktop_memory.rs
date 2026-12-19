//! Per-App Notes & Safe Replayable Routines — 1:1 port of Freefall's
//! `app_notes.py` and `tasks/routines.py`.
//!
//! - **App Notes (`~/.orbit/app-notes.json`)**:
//!   Short per-app user instructions ("In Mail, sign emails with 'Best, Sam'") that reach the
//!   planner ONLY when that app is the active/targeted app. Strict caps (`MAX_APPS = 10`,
//!   `MAX_LINES = 5`, `MAX_CHARS = 200`), atomic temp-file writes, `0o600` owner-only permissions.
//!   Never alters Safety Gate rules.
//! - **Saved Routines (`~/.orbit/routines.json`)**:
//!   Portable AX-element workflow steps recorded from verified completed runs. NEVER serializes
//!   raw typed secrets, passwords, or bare pixel coordinates — only actionable AX roles/labels
//!   plus optional plain search-word index references (`Step::resolve`).

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;

pub const MAX_APPS: usize = 10;
pub const MAX_LINES_PER_APP: usize = 5;
pub const MAX_NOTE_CHARS: usize = 200;
pub const MAX_APP_NAME_CHARS: usize = 256;
pub const MAX_ROUTINES: usize = 30;
pub const MAX_ROUTINE_STEPS: usize = 40;

static NOTES_LOCK: Mutex<()> = Mutex::new(());
static ROUTINES_LOCK: Mutex<()> = Mutex::new(());

fn orbit_data_dir() -> PathBuf {
    crate::bridge::home_dir()
        .unwrap_or_else(|_| std::env::temp_dir())
        .join(".orbit")
}

fn notes_path() -> PathBuf {
    orbit_data_dir().join("app-notes.json")
}

fn routines_path() -> PathBuf {
    orbit_data_dir().join("routines.json")
}

/// Atomic private write (`0o600` on Unix) so readers never see a truncated file.
fn write_private_json(path: &PathBuf, value: &Value) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建目录失败：{e}"))?;
    }
    let tmp = path.with_extension(format!("tmp.{}", uuid::Uuid::new_v4().simple()));
    let body = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    fs::write(&tmp, body).map_err(|e| format!("写入临时文件失败：{e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("保存文件失败：{e}")
    })
}

// ============================================================================
// Per-App Notes (`app_notes.py`)
// ============================================================================

/// Case-insensitive key stripping `.app` / `.exe` so `"Mail"` matches `"mail.app"`,
/// while never matching `"Mailspring"` (exact match after suffix strip).
pub fn app_key(name: &str) -> String {
    let mut k = name.trim().to_ascii_lowercase();
    for suffix in [".app", ".exe"] {
        if let Some(rest) = k.strip_suffix(suffix) {
            k = rest.trim().to_string();
        }
    }
    k
}

fn validate_app_name(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() || app_key(trimmed).is_empty() {
        return Err("应用名称不能为空".into());
    }
    if trimmed.chars().count() > MAX_APP_NAME_CHARS || trimmed.chars().any(char::is_control) {
        return Err(format!("应用名称必须是可打印单行文本，且不超过 {MAX_APP_NAME_CHARS} 字符"));
    }
    Ok(trimmed.to_string())
}

fn validate_note_line(line: &str) -> Result<String, String> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return Err("笔记内容不能为空".into());
    }
    if trimmed.chars().any(char::is_control) {
        return Err("每条应用笔记必须是单行纯文本".into());
    }
    if trimmed.chars().count() > MAX_NOTE_CHARS {
        return Err(format!("单条应用笔记不能超过 {MAX_NOTE_CHARS} 个字符"));
    }
    Ok(trimmed.to_string())
}

fn read_notes_map() -> BTreeMap<String, Vec<String>> {
    let Ok(raw) = fs::read_to_string(notes_path()) else {
        return BTreeMap::new();
    };
    let Ok(doc) = serde_json::from_str::<Value>(&raw) else {
        return BTreeMap::new();
    };
    let Some(apps) = doc.get("apps").and_then(Value::as_object) else {
        return BTreeMap::new();
    };
    let mut out = BTreeMap::new();
    for (name, arr) in apps {
        if out.len() >= MAX_APPS {
            break;
        }
        let Ok(clean_name) = validate_app_name(name) else { continue };
        let Some(lines) = arr.as_array() else { continue };
        let kept: Vec<String> = lines
            .iter()
            .filter_map(Value::as_str)
            .filter_map(|s| validate_note_line(s).ok())
            .take(MAX_LINES_PER_APP)
            .collect();
        if !kept.is_empty() {
            out.insert(clean_name, kept);
        }
    }
    out
}

/// Return `(stored_app_name, notes)` matching `active_app`, or `None`.
pub fn notes_for_app(active_app: &str) -> Option<(String, Vec<String>)> {
    let key = app_key(active_app);
    if key.is_empty() {
        return None;
    }
    let _g = NOTES_LOCK.lock().ok()?;
    let map = read_notes_map();
    for (name, lines) in map {
        if app_key(&name) == key {
            return Some((name, lines));
        }
    }
    None
}

#[tauri::command]
pub fn desktop_app_notes_list() -> Result<Value, String> {
    let _g = NOTES_LOCK.lock().map_err(|_| "notes lock poisoned".to_string())?;
    let map = read_notes_map();
    let entries: Vec<Value> = map
        .into_iter()
        .map(|(app, lines)| json!({ "app": app, "lines": lines }))
        .collect();
    Ok(json!({ "apps": entries }))
}

#[tauri::command]
pub fn desktop_app_notes_add(app_name: String, line: String) -> Result<Value, String> {
    let app = validate_app_name(&app_name)?;
    let note = validate_note_line(&line)?;
    let _g = NOTES_LOCK.lock().map_err(|_| "notes lock poisoned".to_string())?;
    let mut map = read_notes_map();
    let target_key = app_key(&app);
    let stored_name = map
        .keys()
        .find(|k| app_key(k) == target_key)
        .cloned()
        .unwrap_or_else(|| app.clone());
    if !map.contains_key(&stored_name) && map.len() >= MAX_APPS {
        return Err(format!("最多支持保存 {MAX_APPS} 个应用的笔记，请先删除旧应用"));
    }
    let lines = map.entry(stored_name.clone()).or_default();
    if lines.contains(&note) {
        return Err(format!("{stored_name} 已经有这条笔记了"));
    }
    if lines.len() >= MAX_LINES_PER_APP {
        return Err(format!("{stored_name} 最多保存 {MAX_LINES_PER_APP} 条笔记"));
    }
    lines.push(note);
    let doc = json!({ "version": 1, "apps": map });
    write_private_json(&notes_path(), &doc)?;
    Ok(json!({ "ok": true, "app": stored_name, "lines": map.get(&stored_name).cloned().unwrap_or_default() }))
}

#[tauri::command]
pub fn desktop_app_notes_remove(app_name: String, line: Option<String>) -> Result<Value, String> {
    let target_key = app_key(&app_name);
    if target_key.is_empty() {
        return Ok(json!({ "ok": true }));
    }
    let _g = NOTES_LOCK.lock().map_err(|_| "notes lock poisoned".to_string())?;
    let mut map = read_notes_map();
    let Some(stored_name) = map.keys().find(|k| app_key(k) == target_key).cloned() else {
        return Ok(json!({ "ok": true }));
    };
    if let Some(target_line) = line.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(lines) = map.get_mut(&stored_name) {
            lines.retain(|l| l != target_line);
            if lines.is_empty() {
                map.remove(&stored_name);
            }
        }
    } else {
        map.remove(&stored_name);
    }
    let doc = json!({ "version": 1, "apps": map });
    write_private_json(&notes_path(), &doc)?;
    Ok(json!({ "ok": true }))
}

// ============================================================================
// Safe Replayable Routines (`tasks/routines.py`)
// ============================================================================

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RoutineStep {
    pub action: String, // "press" | "focus" | "type" | "plan"
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub role: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub word: Option<usize>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedRoutine {
    pub id: String,
    pub request: String,
    pub target: String,
    pub steps: Vec<RoutineStep>,
    pub created_at: u64,
}

fn contains_secret_like(text: &str) -> bool {
    let low = text.to_ascii_lowercase();
    [
        "password",
        "passcode",
        "passwd",
        "secret",
        "token",
        "api_key",
        "apikey",
        "cvv",
        "ssn",
        "pin",
        "密码",
        "验证码",
        "密钥",
        "口令",
        "银行卡",
    ]
    .iter()
    .any(|kw| low.contains(kw))
}

fn is_safe_public_line(s: &str, max_len: usize) -> bool {
    let trimmed = s.trim();
    !trimmed.is_empty()
        && trimmed.chars().count() <= max_len
        && !trimmed.chars().any(char::is_control)
        && !contains_secret_like(trimmed)
}

#[derive(Clone, Debug)]
pub struct RoutineRecorder {
    pub request: String,
    pub target: String,
    pub steps: Vec<RoutineStep>,
    pub eligible: bool,
}

impl RoutineRecorder {
    pub fn new(request: impl Into<String>, target: impl Into<String>) -> Self {
        let req = request.into();
        let tgt = target.into();
        let eligible = is_safe_public_line(&req, 512) && is_safe_public_line(&tgt, 256);
        Self {
            request: req,
            target: tgt,
            steps: Vec::new(),
            eligible,
        }
    }

    /// Record one confirmed mutating step (Freefall `Recording.acknowledge`).
    /// Never saves raw typed text unless it is a plain search term from the user's request.
    pub fn record_step(
        &mut self,
        verb: &str,
        role: Option<&str>,
        label: Option<&str>,
        typed_text: Option<&str>,
    ) {
        if !self.eligible || self.steps.len() >= MAX_ROUTINE_STEPS {
            self.eligible = false;
            return;
        }
        if verb == "type" && role.is_none() {
            self.eligible = false;
            return;
        }
        let Some(r) = role.filter(|s| !s.is_empty()) else {
            self.steps.push(RoutineStep {
                action: "plan".into(),
                role: String::new(),
                label: String::new(),
                word: None,
            });
            return;
        };
        let Some(lbl) = label.map(str::trim).filter(|s| is_safe_public_line(s, 200)) else {
            self.steps.push(RoutineStep {
                action: "plan".into(),
                role: String::new(),
                label: String::new(),
                word: None,
            });
            return;
        };
        if verb == "type" || verb == "el_type" {
            let is_search = r.to_ascii_lowercase().contains("search")
                || lbl.to_ascii_lowercase().contains("search")
                || lbl.contains("搜索");
            let Some(txt) = typed_text else {
                self.eligible = false;
                return;
            };
            if !is_search || contains_secret_like(txt) {
                self.eligible = false;
                return;
            }
            let words: Vec<&str> = self.request.split_whitespace().collect();
            if let Some(pos) = words.iter().position(|&w| w == txt) {
                self.steps.push(RoutineStep {
                    action: "type".into(),
                    role: r.to_string(),
                    label: lbl.to_string(),
                    word: Some(pos + 1),
                });
            } else {
                self.eligible = false;
            }
            return;
        }
        let action = match verb {
            "focus" | "el_focus" => "focus",
            _ => "press",
        };
        self.steps.push(RoutineStep {
            action: action.into(),
            role: r.to_string(),
            label: lbl.to_string(),
            word: None,
        });
    }

    pub fn build_candidate(&self) -> Option<SavedRoutine> {
        if !self.eligible || self.steps.is_empty() {
            return None;
        }
        let has_concrete = self.steps.iter().any(|s| s.action != "plan");
        if !has_concrete {
            return None;
        }
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        Some(SavedRoutine {
            id: format!("rt-{}", uuid::Uuid::new_v4().simple()),
            request: self.request.clone(),
            target: self.target.clone(),
            steps: self.steps.clone(),
            created_at: now,
        })
    }
}

fn read_routines() -> Vec<SavedRoutine> {
    let Ok(raw) = fs::read_to_string(routines_path()) else {
        return Vec::new();
    };
    serde_json::from_str::<Value>(&raw)
        .ok()
        .and_then(|v| v.get("routines").cloned())
        .and_then(|v| serde_json::from_value::<Vec<SavedRoutine>>(v).ok())
        .unwrap_or_default()
}

pub fn save_routine_record(routine: SavedRoutine) -> Result<(), String> {
    if !is_safe_public_line(&routine.request, 512) || !is_safe_public_line(&routine.target, 256) {
        return Err("该流程包含敏感字样或不可保存内容，已拒绝写入".into());
    }
    let _g = ROUTINES_LOCK.lock().map_err(|_| "routines lock poisoned".to_string())?;
    let mut list = read_routines();
    // Deduplicate by identical (request, target)
    list.retain(|r| !(r.request == routine.request && app_key(&r.target) == app_key(&routine.target)));
    list.insert(0, routine);
    list.truncate(MAX_ROUTINES);
    let doc = json!({ "version": 1, "routines": list });
    write_private_json(&routines_path(), &doc)
}

#[tauri::command]
pub fn desktop_routines_list() -> Result<Value, String> {
    let _g = ROUTINES_LOCK.lock().map_err(|_| "routines lock poisoned".to_string())?;
    let list = read_routines();
    Ok(json!({ "routines": list }))
}

#[tauri::command]
pub fn desktop_routines_delete(id: String) -> Result<Value, String> {
    let _g = ROUTINES_LOCK.lock().map_err(|_| "routines lock poisoned".to_string())?;
    let mut list = read_routines();
    list.retain(|r| r.id != id);
    let doc = json!({ "version": 1, "routines": list });
    write_private_json(&routines_path(), &doc)?;
    Ok(json!({ "ok": true }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn app_key_normalizes_case_and_suffixes_without_prefix_collision() {
        assert_eq!(app_key("Mail.app"), "mail");
        assert_eq!(app_key("  notepad.exe "), "notepad");
        assert_ne!(app_key("Mail"), app_key("Mailspring"));
    }

    #[test]
    fn routine_recorder_refuses_secrets_and_keeps_safe_ax_steps() {
        let mut bad = RoutineRecorder::new("enter my password in Chrome", "Google Chrome");
        assert!(!bad.eligible);
        bad.record_step("press", Some("button"), Some("Sign in"), None);
        assert!(bad.build_candidate().is_none());

        let mut good = RoutineRecorder::new("search weather in Safari", "Safari");
        good.record_step("focus", Some("search_field"), Some("Search"), None);
        good.record_step("type", Some("search_field"), Some("Search"), Some("weather"));
        let cand = good.build_candidate().expect("safe search routine");
        assert_eq!(cand.steps.len(), 2);
        assert_eq!(cand.steps[1].word, Some(2));
    }
}
