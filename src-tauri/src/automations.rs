//! Automations: user-defined recurring agent runs.
//!
//! The data model, validation rules, claim semantics and run ledger follow
//! Orbit's `src-tauri/src/automations.rs`; only storage differs — Orbit
//! keeps automations in its SQLite session store, Orbit writes two JSON files
//! in the app-data directory (same JSON shape, so the UI is a direct port).
//!
//! The same `Store` is shared by the Tauri commands (UI) and the background
//! automation worker (`--automation-worker`). Every read-modify-write goes
//! through an exclusive lock file so a UI edit and a worker claim can never
//! overwrite each other.

use chrono::{
    Datelike, Duration as ChronoDuration, Local, LocalResult, TimeZone, Timelike, Weekday,
};
use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Mutex,
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

pub(crate) const CHANGED: &str = "orbit:automations-changed";

const MAX_NAME: usize = 200;
const MAX_PROMPT: usize = 1_000_000;
const MAX_TRIGGERS: usize = 20;
const MAX_RUNS_PER_AUTOMATION: usize = 100;
const MAX_RUNS_STORED: usize = 2_000;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Automation {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) prompt: String,
    pub(crate) harness: String,
    pub(crate) model: String,
    #[serde(default)]
    pub(crate) model_settings: HashMap<String, String>,
    pub(crate) cwd: String,
    #[serde(default)]
    pub(crate) session_folder_id: String,
    pub(crate) reuse_session: bool,
    pub(crate) runtime_mode: String,
    #[serde(default = "default_trigger_kind")]
    pub(crate) trigger_kind: String,
    #[serde(default)]
    pub(crate) trigger_event: String,
    pub(crate) schedule_kind: String,
    pub(crate) minute: i64,
    pub(crate) time: String,
    pub(crate) day_of_week: i64,
    #[serde(default)]
    pub(crate) triggers: Option<Vec<AutomationTrigger>>,
    pub(crate) missed_run_grace_minutes: i64,
    pub(crate) enabled: bool,
    pub(crate) next_run_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) last_run_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) last_run_status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) last_run_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) last_session_id: Option<String>,
    pub(crate) created_at: i64,
    pub(crate) updated_at: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationUpsert {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) prompt: String,
    pub(crate) harness: String,
    pub(crate) model: String,
    #[serde(default)]
    pub(crate) model_settings: HashMap<String, String>,
    pub(crate) cwd: String,
    #[serde(default)]
    pub(crate) session_folder_id: String,
    #[serde(default)]
    pub(crate) reuse_session: bool,
    pub(crate) runtime_mode: String,
    #[serde(default = "default_trigger_kind")]
    pub(crate) trigger_kind: String,
    #[serde(default)]
    pub(crate) trigger_event: String,
    pub(crate) schedule_kind: String,
    pub(crate) minute: i64,
    pub(crate) time: String,
    pub(crate) day_of_week: i64,
    #[serde(default)]
    pub(crate) triggers: Option<Vec<AutomationTrigger>>,
    pub(crate) missed_run_grace_minutes: i64,
    #[serde(default = "default_true")]
    pub(crate) enabled: bool,
    pub(crate) next_run_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRun {
    pub(crate) id: String,
    pub(crate) automation_id: String,
    pub(crate) trigger: String,
    pub(crate) scheduled_for: i64,
    pub(crate) created_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) started_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) completed_at: Option<i64>,
    pub(crate) status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    event_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    event_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    event: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) prompt: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationTrigger {
    #[serde(default)]
    id: String,
    kind: String,
    #[serde(default)]
    event: String,
    #[serde(default = "default_schedule_kind")]
    schedule_kind: String,
    #[serde(default)]
    minute: i64,
    #[serde(default = "default_time")]
    time: String,
    #[serde(default = "default_day_of_week")]
    day_of_week: i64,
    #[serde(default)]
    repos: Vec<String>,
    #[serde(default)]
    repo: String,
    #[serde(default)]
    branch: String,
    #[serde(default = "default_actor")]
    actor: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DueAutomationRun {
    pub(crate) automation: Automation,
    pub(crate) run: AutomationRun,
}

fn default_true() -> bool {
    true
}
fn default_trigger_kind() -> String {
    "time".into()
}
fn default_schedule_kind() -> String {
    "weekdays".into()
}
fn default_time() -> String {
    "09:00".into()
}
fn default_day_of_week() -> i64 {
    1
}
fn default_actor() -> String {
    "anyone".into()
}

fn store_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("无法定位 Orbit 应用目录：{error}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

static AUTOMATIONS_WRITE_LOCK: Mutex<()> = Mutex::new(());
static AUTOMATIONS_TEMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// Write through a unique temporary file under a mutex so concurrent writes on
/// Windows never collide on `.tmp` (`os error 32`) or leave a half-written store.
fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let body = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    let seq = AUTOMATIONS_TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let temp = path.with_extension(format!("json.{}.{}.tmp", std::process::id(), seq));
    let _guard = AUTOMATIONS_WRITE_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    std::fs::write(&temp, body).map_err(|e| e.to_string())?;
    if let Err(err) = std::fs::rename(&temp, path) {
        let _ = std::fs::remove_file(&temp);
        return Err(err.to_string());
    }
    Ok(())
}

fn read_json<T: for<'de> Deserialize<'de> + Default>(path: &Path) -> T {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|body| serde_json::from_str(&body).ok())
        .unwrap_or_default()
}

fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 120
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == ':')
}

fn valid_time(value: &str) -> bool {
    let Some((hour, minute)) = value.split_once(':') else {
        return false;
    };
    if hour.len() != 2 || minute.len() != 2 {
        return false;
    }
    let (Ok(hour), Ok(minute)) = (hour.parse::<u32>(), minute.parse::<u32>()) else {
        return false;
    };
    hour < 24 && minute < 60
}

pub(crate) fn has_time_trigger(automation: &Automation) -> bool {
    match automation.triggers.as_ref() {
        Some(triggers) if !triggers.is_empty() => {
            triggers.iter().any(|trigger| trigger.kind == "time")
        }
        _ => automation.trigger_kind == "time",
    }
}

fn validate_upsert(input: &AutomationUpsert) -> Result<(), String> {
    if !valid_id(&input.id) {
        return Err("Invalid automation id.".into());
    }
    if input.name.trim().is_empty() || input.name.len() > MAX_NAME {
        return Err("Automation name is required and must be under 200 characters.".into());
    }
    if input.prompt.trim().is_empty() || input.prompt.len() > MAX_PROMPT {
        return Err("Automation prompt is required.".into());
    }
    if input.cwd.trim().is_empty() {
        return Err("Choose a project for this automation.".into());
    }
    if !matches!(
        input.runtime_mode.as_str(),
        "supervised" | "auto-accept-edits" | "auto" | "full-access"
    ) {
        return Err("Invalid automation run mode.".into());
    }
    if !matches!(input.trigger_kind.as_str(), "time" | "github" | "gitlab") {
        return Err("Invalid automation trigger.".into());
    }
    if !matches!(
        input.schedule_kind.as_str(),
        "hourly" | "daily" | "weekdays" | "weekly"
    ) {
        return Err("Invalid automation schedule.".into());
    }
    if !(0..=59).contains(&input.minute)
        || !(0..=6).contains(&input.day_of_week)
        || !valid_time(&input.time)
    {
        return Err("Invalid automation time.".into());
    }
    if !(0..=43_200).contains(&input.missed_run_grace_minutes) {
        return Err("Invalid missed-run grace period.".into());
    }
    if let Some(triggers) = input.triggers.as_ref() {
        if triggers.len() > MAX_TRIGGERS {
            return Err("Too many automation triggers.".into());
        }
    }
    Ok(())
}

fn new_run(
    automation_id: &str,
    trigger: &str,
    scheduled_for: i64,
    now: i64,
    prompt: &str,
) -> AutomationRun {
    AutomationRun {
        id: uuid::Uuid::new_v4().to_string(),
        automation_id: automation_id.into(),
        trigger: trigger.into(),
        scheduled_for,
        created_at: now,
        started_at: None,
        completed_at: None,
        status: "pending".into(),
        session_id: None,
        error: None,
        event_key: None,
        event_kind: None,
        event: None,
        prompt: Some(prompt.into()),
    }
}

fn apply_summary(automation: &mut Automation, run: &AutomationRun, now: i64) {
    automation.last_run_at = Some(now);
    automation.last_run_status = Some(run.status.clone());
    automation.last_run_error = run.error.clone();
    if run.session_id.is_some() {
        automation.last_session_id = run.session_id.clone();
    }
    automation.updated_at = now;
}

fn trim_history(runs: &mut Vec<AutomationRun>, automation_id: &str) {
    let mut mine: Vec<(String, i64)> = runs
        .iter()
        .filter(|run| run.automation_id == automation_id)
        .map(|run| (run.id.clone(), run.created_at))
        .collect();
    if mine.len() <= MAX_RUNS_PER_AUTOMATION {
        return;
    }
    // Keep the newest N by created_at; identity-based so index shifts cannot
    // drop the wrong row.
    mine.sort_by_key(|a| std::cmp::Reverse(a.1));
    let keep: std::collections::HashSet<String> = mine
        .into_iter()
        .take(MAX_RUNS_PER_AUTOMATION)
        .map(|(id, _)| id)
        .collect();
    runs.retain(|run| run.automation_id != automation_id || keep.contains(&run.id));
}

/* ---------------------------------------------------------------- schedule */

/// Clamp a clock field the same way the TypeScript scheduler does.
fn clamp(value: i64, min: i64, max: i64) -> i64 {
    value.max(min).min(max)
}

fn parse_time_parts(value: &str) -> (u32, u32) {
    let mut parts = value.split(':');
    let hour = parts
        .next()
        .and_then(|part| part.trim().parse::<i64>().ok())
        .map(|hour| clamp(hour, 0, 23) as u32)
        .unwrap_or(9);
    let minute = parts
        .next()
        .and_then(|part| part.trim().parse::<i64>().ok())
        .map(|minute| clamp(minute, 0, 59) as u32)
        .unwrap_or(0);
    (hour, minute)
}

/// Resolve a local wall-clock time to epoch milliseconds. A DST spring-forward
/// gap (the wall time does not exist) moves forward an hour, matching how JS
/// `Date` rolls `setHours` on the same day.
fn local_ms(naive: chrono::NaiveDateTime) -> i64 {
    match Local.from_local_datetime(&naive) {
        LocalResult::Single(value) => value.timestamp_millis(),
        LocalResult::Ambiguous(earlier, _) => earlier.timestamp_millis(),
        LocalResult::None => {
            let shifted = naive + ChronoDuration::hours(1);
            match Local.from_local_datetime(&shifted) {
                LocalResult::Single(value) => value.timestamp_millis(),
                LocalResult::Ambiguous(earlier, _) => earlier.timestamp_millis(),
                LocalResult::None => naive.and_utc().timestamp_millis(),
            }
        }
    }
}

fn local_datetime(after_ms: i64) -> chrono::DateTime<Local> {
    Local
        .timestamp_millis_opt(after_ms)
        .single()
        .unwrap_or_else(Local::now)
}

pub(crate) fn next_run_at_for(
    schedule_kind: &str,
    minute: i64,
    time: &str,
    day_of_week: i64,
    after_ms: i64,
) -> i64 {
    let after = local_datetime(after_ms);
    let date = after.date_naive();
    let (hour, min) = parse_time_parts(time);
    if schedule_kind == "hourly" {
        let minute = clamp(minute, 0, 59) as u32;
        let naive = date
            .and_hms_opt(after.hour(), minute, 0)
            .unwrap_or_else(|| date.and_hms_opt(0, 0, 0).unwrap());
        let mut candidate = local_ms(naive);
        if candidate <= after_ms {
            candidate = local_ms(naive + ChronoDuration::hours(1));
        }
        return candidate;
    }
    let mut naive = date
        .and_hms_opt(hour, min, 0)
        .unwrap_or_else(|| date.and_hms_opt(0, 0, 0).unwrap());
    if schedule_kind == "daily" {
        if local_ms(naive) <= after_ms {
            naive += ChronoDuration::days(1);
        }
        return local_ms(naive);
    }
    if schedule_kind == "weekdays" {
        if local_ms(naive) <= after_ms {
            naive += ChronoDuration::days(1);
        }
        while matches!(naive.weekday(), Weekday::Sat | Weekday::Sun) {
            naive += ChronoDuration::days(1);
        }
        return local_ms(naive);
    }
    // weekly (and the legacy fallback): day_of_week uses JS getDay() numbering,
    // 0 = Sunday … 6 = Saturday.
    let target = clamp(day_of_week, 0, 6) as u32;
    let current = date.weekday().num_days_from_sunday();
    let mut days = (target + 7 - current) % 7;
    if days == 0 && local_ms(naive) <= after_ms {
        days = 7;
    }
    if days > 0 {
        naive += ChronoDuration::days(days as i64);
    }
    local_ms(naive)
}

pub(crate) fn next_automation_run_at(automation: &Automation, after_ms: i64) -> i64 {
    next_run_at_for(
        &automation.schedule_kind,
        automation.minute,
        &automation.time,
        automation.day_of_week,
        after_ms,
    )
}

/* ------------------------------------------------------------------- store */

#[derive(Clone)]
pub(crate) struct Store {
    dir: PathBuf,
}

struct StoreLock {
    file: File,
}

impl Drop for StoreLock {
    fn drop(&mut self) {
        let _ = self.file.unlock();
    }
}

/// Held for the lifetime of a background worker process. A second worker
/// (manual invocation while launchd's worker is alive) must not run recovery
/// and mark the first worker's in-flight runs as failed.
#[cfg(any(desktop, test))]
pub(crate) struct WorkerLock {
    file: File,
}

#[cfg(any(desktop, test))]
impl Drop for WorkerLock {
    fn drop(&mut self) {
        let _ = self.file.unlock();
    }
}

impl Store {
    pub(crate) fn new(dir: impl Into<PathBuf>) -> Self {
        Self { dir: dir.into() }
    }

    #[cfg(any(desktop, test))]
    pub(crate) fn dir(&self) -> &Path {
        &self.dir
    }

    fn automations_path(&self) -> PathBuf {
        self.dir.join("automations.json")
    }

    fn runs_path(&self) -> PathBuf {
        self.dir.join("automation-runs.json")
    }

    fn lock_path(&self) -> PathBuf {
        self.dir.join(".automations.lock")
    }

    /// Non-blocking single-worker lease. Returns `None` when another worker
    /// already holds it.
    #[cfg(any(desktop, test))]
    pub(crate) fn try_worker_lock(&self) -> Result<Option<WorkerLock>, String> {
        std::fs::create_dir_all(&self.dir).map_err(|e| e.to_string())?;
        let file = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .open(self.dir.join(".automation-worker.lock"))
            .map_err(|e| format!("无法打开 worker 锁：{e}"))?;
        match file.try_lock() {
            Ok(()) => Ok(Some(WorkerLock { file })),
            Err(std::fs::TryLockError::WouldBlock) => Ok(None),
            Err(std::fs::TryLockError::Error(error)) => Err(format!("无法锁定 worker：{error}")),
        }
    }

    /// Exclusive cross-process lock around a read-modify-write. The lock file
    /// is separate from both JSON files so atomic renames never carry the lock.
    fn lock(&self) -> Result<StoreLock, String> {
        std::fs::create_dir_all(&self.dir).map_err(|e| e.to_string())?;
        let file = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .open(self.lock_path())
            .map_err(|e| format!("无法打开自动化存储锁：{e}"))?;
        file.lock()
            .map_err(|e| format!("无法锁定自动化存储：{e}"))?;
        Ok(StoreLock { file })
    }

    fn load_unlocked(&self) -> Result<Vec<Automation>, String> {
        Ok(read_json::<Vec<Automation>>(&self.automations_path()))
    }

    fn load_runs_unlocked(&self) -> Result<Vec<AutomationRun>, String> {
        Ok(read_json::<Vec<AutomationRun>>(&self.runs_path()))
    }

    fn save_unlocked(&self, automations: &[Automation]) -> Result<(), String> {
        write_json(&self.automations_path(), &automations)
    }

    fn save_runs_unlocked(&self, runs: &[AutomationRun]) -> Result<(), String> {
        let mut trimmed = runs.to_vec();
        // Keep the newest MAX_RUNS_STORED, per-automation history is trimmed separately.
        trimmed.sort_by_key(|a| std::cmp::Reverse(a.created_at));
        trimmed.truncate(MAX_RUNS_STORED);
        write_json(&self.runs_path(), &trimmed)
    }

    pub(crate) fn list(&self) -> Result<Vec<Automation>, String> {
        self.load_unlocked()
    }

    pub(crate) fn list_runs(
        &self,
        automation_id: &str,
        limit: Option<usize>,
    ) -> Result<Vec<AutomationRun>, String> {
        let mut runs: Vec<AutomationRun> = self
            .load_runs_unlocked()?
            .into_iter()
            .filter(|run| run.automation_id == automation_id)
            .collect();
        runs.sort_by_key(|a| std::cmp::Reverse(a.created_at));
        runs.truncate(limit.unwrap_or(20).min(MAX_RUNS_PER_AUTOMATION));
        Ok(runs)
    }

    pub(crate) fn upsert(&self, input: AutomationUpsert, now: i64) -> Result<Automation, String> {
        validate_upsert(&input)?;
        if input.next_run_at <= now {
            return Err("The next run must be in the future.".into());
        }
        let _guard = self.lock()?;
        let mut automations = self.load_unlocked()?;
        let existing = automations.iter().position(|item| item.id == input.id);
        let created_at = existing
            .map(|index| automations[index].created_at)
            .unwrap_or(now);
        let last = existing.map(|index| automations[index].clone());
        let automation = Automation {
            id: input.id,
            name: input.name.trim().to_string(),
            prompt: input.prompt,
            harness: input.harness,
            model: input.model,
            model_settings: input.model_settings,
            cwd: input.cwd,
            session_folder_id: input.session_folder_id,
            reuse_session: input.reuse_session,
            runtime_mode: input.runtime_mode,
            trigger_kind: input.trigger_kind,
            trigger_event: input.trigger_event,
            schedule_kind: input.schedule_kind,
            minute: input.minute,
            time: input.time,
            day_of_week: input.day_of_week,
            triggers: input.triggers,
            missed_run_grace_minutes: input.missed_run_grace_minutes,
            enabled: input.enabled,
            next_run_at: input.next_run_at,
            last_run_at: last.as_ref().and_then(|item| item.last_run_at),
            last_run_status: last.as_ref().and_then(|item| item.last_run_status.clone()),
            last_run_error: last.as_ref().and_then(|item| item.last_run_error.clone()),
            last_session_id: last.as_ref().and_then(|item| item.last_session_id.clone()),
            created_at,
            updated_at: now,
        };
        match existing {
            Some(index) => automations[index] = automation.clone(),
            None => automations.push(automation.clone()),
        }
        self.save_unlocked(&automations)?;
        Ok(automation)
    }

    pub(crate) fn delete(&self, automation_id: &str) -> Result<(), String> {
        let _guard = self.lock()?;
        let mut automations = self.load_unlocked()?;
        automations.retain(|item| item.id != automation_id);
        self.save_unlocked(&automations)?;
        let mut runs = self.load_runs_unlocked()?;
        runs.retain(|run| run.automation_id != automation_id);
        self.save_runs_unlocked(&runs)?;
        Ok(())
    }

    /// Runs left in `running`/`pending` by a crash become failures on startup.
    pub(crate) fn recover(&self, now: i64) -> Result<usize, String> {
        let _guard = self.lock()?;
        let mut runs = self.load_runs_unlocked()?;
        let mut automations = self.load_unlocked()?;
        let mut changed = 0usize;
        for run in runs.iter_mut() {
            if run.status != "running" && run.status != "pending" {
                continue;
            }
            run.status = "failed".into();
            run.completed_at = Some(now);
            run.error = Some("Orbit stopped before this run finished.".into());
            changed += 1;
            if let Some(automation) = automations
                .iter_mut()
                .find(|item| item.id == run.automation_id)
            {
                apply_summary(automation, run, now);
            }
        }
        if changed > 0 {
            self.save_runs_unlocked(&runs)?;
            self.save_unlocked(&automations)?;
        }
        Ok(changed)
    }

    /// Record a manual run and hand it back for the caller to launch.
    pub(crate) fn create_manual_run(
        &self,
        automation_id: &str,
        now: i64,
    ) -> Result<AutomationRun, String> {
        let _guard = self.lock()?;
        let mut automations = self.load_unlocked()?;
        let Some(automation) = automations.iter_mut().find(|item| item.id == automation_id) else {
            return Err("Automation not found.".into());
        };
        let run = new_run(automation_id, "manual", now, now, &automation.prompt);
        apply_summary(automation, &run, now);
        let mut runs = self.load_runs_unlocked()?;
        runs.push(run.clone());
        trim_history(&mut runs, automation_id);
        self.save_unlocked(&automations)?;
        self.save_runs_unlocked(&runs)?;
        Ok(run)
    }

    fn claim_run(
        automation: &mut Automation,
        runs: &mut Vec<AutomationRun>,
        trigger: &str,
        scheduled_for: i64,
        now: i64,
    ) -> AutomationRun {
        let mut run = new_run(
            &automation.id,
            trigger,
            scheduled_for,
            now,
            &automation.prompt,
        );
        let grace_ms = automation.missed_run_grace_minutes.saturating_mul(60_000);
        if now.saturating_sub(scheduled_for) > grace_ms {
            run.status = "skipped".into();
            run.completed_at = Some(now);
            run.error = Some("Missed the scheduled run beyond its grace period.".into());
        }
        apply_summary(automation, &run, now);
        runs.push(run.clone());
        trim_history(runs, &automation.id);
        run
    }

    /// Claim one due occurrence. `expected_next_run_at` is the schedule slot the
    /// caller saw; the claim only succeeds if nothing else advanced it, and a
    /// slot missed beyond the grace period is recorded as skipped rather than run.
    pub(crate) fn claim_due(
        &self,
        automation_id: &str,
        expected_next_run_at: i64,
        next_run_at: i64,
        now: i64,
    ) -> Result<Option<DueAutomationRun>, String> {
        if next_run_at <= expected_next_run_at {
            return Err("The following automation occurrence must advance the schedule.".into());
        }
        let _guard = self.lock()?;
        let mut automations = self.load_unlocked()?;
        let Some(index) = automations.iter().position(|item| item.id == automation_id) else {
            return Err("Automation not found.".into());
        };
        let current = automations[index].clone();
        if !current.enabled
            || current.next_run_at != expected_next_run_at
            || current.next_run_at > now
        {
            return Ok(None);
        }
        if !has_time_trigger(&current) {
            return Ok(None);
        }
        let mut automation = current;
        automation.next_run_at = next_run_at;
        let mut runs = self.load_runs_unlocked()?;
        let run = Self::claim_run(
            &mut automation,
            &mut runs,
            "scheduled",
            expected_next_run_at,
            now,
        );
        automations[index] = automation.clone();
        self.save_unlocked(&automations)?;
        self.save_runs_unlocked(&runs)?;
        Ok(Some(DueAutomationRun { automation, run }))
    }

    /// Worker entry point: claim every enabled, due time-triggered automation
    /// in one lock acquisition. Each claimed automation's schedule is advanced
    /// before this returns so the caller can execute the run without holding
    /// the store lock.
    #[cfg(any(desktop, test))]
    pub(crate) fn claim_due_time_automations(
        &self,
        now: i64,
    ) -> Result<Vec<DueAutomationRun>, String> {
        let _guard = self.lock()?;
        let mut automations = self.load_unlocked()?;
        let mut runs = self.load_runs_unlocked()?;
        let mut claimed = Vec::new();
        for automation in automations.iter_mut() {
            if !automation.enabled || automation.next_run_at > now || !has_time_trigger(automation)
            {
                continue;
            }
            let expected = automation.next_run_at;
            let next = next_automation_run_at(automation, now);
            if next <= expected {
                continue;
            }
            automation.next_run_at = next;
            let run = Self::claim_run(automation, &mut runs, "scheduled", expected, now);
            claimed.push(DueAutomationRun {
                automation: automation.clone(),
                run,
            });
        }
        if !claimed.is_empty() {
            self.save_unlocked(&automations)?;
            self.save_runs_unlocked(&runs)?;
        }
        Ok(claimed)
    }

    pub(crate) fn update_run(
        &self,
        run_id: &str,
        status: &str,
        session_id: Option<&str>,
        error: Option<&str>,
        now: i64,
    ) -> Result<AutomationRun, String> {
        if !matches!(
            status,
            "pending" | "running" | "succeeded" | "failed" | "skipped" | "cancelled"
        ) {
            return Err("Invalid automation run status.".into());
        }
        let _guard = self.lock()?;
        let mut runs = self.load_runs_unlocked()?;
        let Some(index) = runs.iter().position(|run| run.id == run_id) else {
            return Err("Automation run not found.".into());
        };
        let mut run = runs[index].clone();
        run.status = status.to_string();
        if run.status == "running" && run.started_at.is_none() {
            run.started_at = Some(now);
        }
        if matches!(
            run.status.as_str(),
            "succeeded" | "failed" | "skipped" | "cancelled"
        ) {
            run.completed_at = Some(now);
        }
        if let Some(session_id) = session_id {
            run.session_id = Some(session_id.to_string());
        }
        run.error = error
            .filter(|value| !value.trim().is_empty())
            .map(str::to_string);
        let mut automations = self.load_unlocked()?;
        if let Some(automation) = automations
            .iter_mut()
            .find(|item| item.id == run.automation_id)
        {
            apply_summary(automation, &run, now);
        }
        runs[index] = run.clone();
        self.save_unlocked(&automations)?;
        self.save_runs_unlocked(&runs)?;
        Ok(run)
    }
}

/* --------------------------------------------------------------- commands */

#[tauri::command]
pub async fn automations_list(app: AppHandle) -> Result<Vec<Automation>, String> {
    Store::new(store_dir(&app)?).list()
}

#[tauri::command]
pub async fn automations_upsert(
    app: AppHandle,
    input: AutomationUpsert,
    now: i64,
) -> Result<Automation, String> {
    let automation = Store::new(store_dir(&app)?).upsert(input, now)?;
    let _ = app.emit(CHANGED, ());
    Ok(automation)
}

#[tauri::command]
pub async fn automations_delete(app: AppHandle, automation_id: String) -> Result<(), String> {
    Store::new(store_dir(&app)?).delete(&automation_id)?;
    let _ = app.emit(CHANGED, ());
    Ok(())
}

#[tauri::command]
pub async fn automation_runs_list(
    app: AppHandle,
    automation_id: String,
    limit: Option<usize>,
) -> Result<Vec<AutomationRun>, String> {
    Store::new(store_dir(&app)?).list_runs(&automation_id, limit)
}

#[tauri::command]
pub async fn automation_runs_recover(app: AppHandle, now: i64) -> Result<usize, String> {
    let changed = Store::new(store_dir(&app)?).recover(now)?;
    if changed > 0 {
        let _ = app.emit(CHANGED, ());
    }
    Ok(changed)
}

#[tauri::command]
pub async fn automation_run_now(
    app: AppHandle,
    automation_id: String,
    now: i64,
) -> Result<AutomationRun, String> {
    let run = Store::new(store_dir(&app)?).create_manual_run(&automation_id, now)?;
    let _ = app.emit(CHANGED, ());
    Ok(run)
}

#[tauri::command]
pub async fn automations_claim_due(
    app: AppHandle,
    automation_id: String,
    expected_next_run_at: i64,
    next_run_at: i64,
    now: i64,
) -> Result<Option<DueAutomationRun>, String> {
    let claimed = Store::new(store_dir(&app)?).claim_due(
        &automation_id,
        expected_next_run_at,
        next_run_at,
        now,
    )?;
    if claimed.is_some() {
        let _ = app.emit(CHANGED, ());
    }
    Ok(claimed)
}

#[tauri::command]
pub async fn automation_run_update(
    app: AppHandle,
    run_id: String,
    status: String,
    session_id: Option<String>,
    error: Option<String>,
    now: i64,
) -> Result<AutomationRun, String> {
    let run = Store::new(store_dir(&app)?).update_run(
        &run_id,
        &status,
        session_id.as_deref(),
        error.as_deref(),
        now,
    )?;
    let _ = app.emit(CHANGED, ());
    Ok(run)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(id: &str) -> Automation {
        Automation {
            id: id.into(),
            name: "Audit".into(),
            prompt: "Look for regressions".into(),
            harness: "pi".into(),
            model: "".into(),
            model_settings: HashMap::new(),
            cwd: "/tmp/project".into(),
            session_folder_id: String::new(),
            reuse_session: false,
            runtime_mode: "supervised".into(),
            trigger_kind: "time".into(),
            trigger_event: String::new(),
            schedule_kind: "weekdays".into(),
            minute: 0,
            time: "09:00".into(),
            day_of_week: 1,
            triggers: None,
            missed_run_grace_minutes: 120,
            enabled: true,
            next_run_at: 1_000,
            last_run_at: None,
            last_run_status: None,
            last_run_error: None,
            last_session_id: None,
            created_at: 0,
            updated_at: 0,
        }
    }

    fn scratch(name: &str) -> Store {
        let dir = std::env::temp_dir().join(format!(
            "orbit-automations-{name}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        Store::new(dir)
    }

    fn local_ms_at(year: i32, month: u32, day: u32, hour: u32, minute: u32) -> i64 {
        Local
            .with_ymd_and_hms(year, month, day, hour, minute, 0)
            .single()
            .unwrap()
            .timestamp_millis()
    }

    fn upsert_sample(store: &Store, id: &str, now: i64, next_run_at: i64) -> Automation {
        store
            .upsert(
                AutomationUpsert {
                    id: id.into(),
                    name: "Audit".into(),
                    prompt: "Look for regressions".into(),
                    harness: "pi".into(),
                    model: String::new(),
                    model_settings: HashMap::new(),
                    cwd: "/tmp/project".into(),
                    session_folder_id: String::new(),
                    reuse_session: false,
                    runtime_mode: "supervised".into(),
                    trigger_kind: "time".into(),
                    trigger_event: String::new(),
                    schedule_kind: "daily".into(),
                    minute: 0,
                    time: "09:00".into(),
                    day_of_week: 1,
                    triggers: None,
                    missed_run_grace_minutes: 120,
                    enabled: true,
                    next_run_at,
                },
                now,
            )
            .unwrap()
    }

    #[test]
    fn validates_time_fields() {
        assert!(valid_time("09:30"));
        assert!(valid_time("23:59"));
        assert!(!valid_time("24:00"));
        assert!(!valid_time("9:30"));
    }

    #[test]
    fn legacy_automations_default_to_time_triggers() {
        assert!(has_time_trigger(&sample("a")));
    }

    #[test]
    fn trigger_lists_win_over_the_legacy_field() {
        let mut automation = sample("a");
        automation.triggers = Some(vec![AutomationTrigger {
            id: "t".into(),
            kind: "github".into(),
            event: "pull_request".into(),
            schedule_kind: "weekdays".into(),
            minute: 0,
            time: "09:00".into(),
            day_of_week: 1,
            repos: vec![],
            repo: String::new(),
            branch: String::new(),
            actor: "anyone".into(),
        }]);
        assert!(!has_time_trigger(&automation));
    }

    #[test]
    fn history_keeps_the_newest_runs() {
        let mut runs: Vec<AutomationRun> = (0..(MAX_RUNS_PER_AUTOMATION + 5) as i64)
            .map(|index| {
                let mut run = new_run("a", "scheduled", index, index, "p");
                run.created_at = index;
                run
            })
            .collect();
        trim_history(&mut runs, "a");
        assert_eq!(runs.len(), MAX_RUNS_PER_AUTOMATION);
        let oldest = runs.iter().map(|run| run.created_at).min().unwrap_or(-1);
        assert_eq!(oldest, 5, "kept {oldest} as the oldest run");
    }

    #[test]
    fn concurrent_write_json_never_collides_on_temp_files() {
        let dir = std::env::temp_dir().join(format!(
            "orbit-automations-write-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let target = dir.join("automations.json");
        std::thread::scope(|scope| {
            for i in 0..8 {
                let target = &target;
                scope.spawn(move || {
                    let items = vec![sample(&format!("auto-{i}"))];
                    write_json(target, &items).unwrap();
                });
            }
        });
        let loaded = read_json::<Vec<Automation>>(&target);
        assert_eq!(loaded.len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn schedule_hourly_advances_to_the_next_minute_slot() {
        let after = local_ms_at(2026, 12, 15, 10, 10);
        assert_eq!(
            next_run_at_for("hourly", 15, "09:00", 1, after),
            local_ms_at(2026, 12, 15, 10, 15)
        );
        assert_eq!(
            next_run_at_for("hourly", 5, "09:00", 1, after),
            local_ms_at(2026, 12, 15, 11, 5)
        );
        // Exactly on the minute: the next occurrence is the following hour.
        let exact = local_ms_at(2026, 10, 5, 8, 15);
        assert_eq!(
            next_run_at_for("hourly", 15, "09:00", 1, exact),
            local_ms_at(2026, 10, 5, 9, 15)
        );
    }

    #[test]
    fn schedule_daily_before_and_after_the_clock_time() {
        let tuesday = local_ms_at(2026, 12, 15, 0, 0);
        let before = local_ms_at(2026, 12, 15, 8, 59);
        let after = local_ms_at(2026, 12, 15, 9, 0);
        let expected_today = local_ms_at(2026, 12, 15, 9, 0);
        let expected_tomorrow = local_ms_at(2026, 12, 16, 9, 0);
        assert_eq!(
            next_run_at_for("daily", 0, "09:00", 1, tuesday),
            expected_today
        );
        assert_eq!(
            next_run_at_for("daily", 0, "09:00", 1, before),
            expected_today
        );
        assert_eq!(
            next_run_at_for("daily", 0, "09:00", 1, after),
            expected_tomorrow
        );
    }

    #[test]
    fn schedule_weekdays_skips_saturday_and_sunday() {
        // 2026-12-18 is a Friday.
        let friday_after = local_ms_at(2026, 12, 18, 10, 0);
        assert_eq!(
            next_run_at_for("weekdays", 0, "09:00", 1, friday_after),
            local_ms_at(2026, 12, 21, 9, 0)
        );
        // Saturday advances straight to Monday.
        let saturday = local_ms_at(2026, 12, 19, 8, 0);
        assert_eq!(
            next_run_at_for("weekdays", 0, "09:00", 1, saturday),
            local_ms_at(2026, 12, 21, 9, 0)
        );
        // Monday before the clock time stays on Monday.
        let monday_early = local_ms_at(2026, 12, 21, 8, 0);
        assert_eq!(
            next_run_at_for("weekdays", 0, "09:00", 1, monday_early),
            local_ms_at(2026, 12, 21, 9, 0)
        );
    }

    #[test]
    fn schedule_weekly_rolls_to_next_week_on_same_day_after_time() {
        // 2026-12-15 is a Tuesday (dayOfWeek = 2).
        let tuesday_before = local_ms_at(2026, 12, 15, 8, 0);
        let tuesday_after = local_ms_at(2026, 12, 15, 10, 0);
        assert_eq!(
            next_run_at_for("weekly", 0, "09:00", 2, tuesday_before),
            local_ms_at(2026, 12, 15, 9, 0)
        );
        assert_eq!(
            next_run_at_for("weekly", 0, "09:00", 2, tuesday_after),
            local_ms_at(2026, 12, 22, 9, 0)
        );
        // A later weekday this week, and wrapping from Saturday back to Monday.
        assert_eq!(
            next_run_at_for("weekly", 0, "09:00", 4, tuesday_after),
            local_ms_at(2026, 12, 17, 9, 0)
        );
        assert_eq!(
            next_run_at_for("weekly", 0, "09:00", 1, local_ms_at(2026, 12, 19, 12, 0)),
            local_ms_at(2026, 12, 21, 9, 0)
        );
    }

    #[test]
    fn upsert_validates_and_preserves_identity_and_last_summary() {
        let store = scratch("upsert");
        let now = 10_000;
        let first = upsert_sample(&store, "a", now, 20_000);
        assert_eq!(first.created_at, now);
        assert_eq!(first.name, "Audit");

        // Bad inputs never touch the store.
        let mut bad = AutomationUpsert {
            id: "b".into(),
            name: "Bad".into(),
            prompt: "p".into(),
            harness: "pi".into(),
            model: String::new(),
            model_settings: HashMap::new(),
            cwd: "/tmp/project".into(),
            session_folder_id: String::new(),
            reuse_session: false,
            runtime_mode: "supervised".into(),
            trigger_kind: "time".into(),
            trigger_event: String::new(),
            schedule_kind: "daily".into(),
            minute: 0,
            time: "09:00".into(),
            day_of_week: 1,
            triggers: None,
            missed_run_grace_minutes: 120,
            enabled: true,
            next_run_at: now, // must be in the future
        };
        assert!(store.upsert(bad.clone(), now).is_err());
        bad.id = "bad id".into();
        bad.next_run_at = now + 10_000;
        assert!(store.upsert(bad, now).is_err());

        // A manual run updates the summary; editing keeps created_at and summary.
        let run = store.create_manual_run("a", now + 500).unwrap();
        assert_eq!(run.status, "pending");
        store
            .update_run(&run.id, "running", Some("session-1"), None, now + 600)
            .unwrap();
        let edited = upsert_sample(&store, "a", now + 700, 30_000);
        assert_eq!(edited.created_at, now);
        assert_eq!(edited.last_session_id.as_deref(), Some("session-1"));
        assert_eq!(edited.last_run_status.as_deref(), Some("running"));
        let _ = std::fs::remove_dir_all(store.dir());
    }

    #[test]
    fn delete_removes_automation_and_its_runs() {
        let store = scratch("delete");
        upsert_sample(&store, "a", 100, 20_000);
        upsert_sample(&store, "b", 100, 20_000);
        let run = store.create_manual_run("a", 200).unwrap();
        store.delete("a").unwrap();
        assert_eq!(store.list().unwrap().len(), 1);
        assert!(store.list_runs("a", None).unwrap().is_empty());
        assert_eq!(store.list_runs("b", None).unwrap().len(), 0);
        assert!(store
            .update_run(&run.id, "failed", None, Some("x"), 300)
            .is_err());
        let _ = std::fs::remove_dir_all(store.dir());
    }

    #[test]
    fn claim_due_is_a_compare_and_set_and_only_claims_once() {
        let store = scratch("claim");
        let now = 20_000;
        upsert_sample(&store, "a", 1_000, now);
        let next = next_automation_run_at(&sample("a"), now);
        let claimed = store.claim_due("a", now, next, now).unwrap().unwrap();
        assert_eq!(claimed.run.status, "pending");
        assert_eq!(claimed.run.trigger, "scheduled");
        assert_eq!(claimed.run.scheduled_for, now);
        assert_eq!(claimed.automation.next_run_at, next);

        // Same slot cannot be claimed twice, and a stale expected slot is rejected as "not mine".
        assert!(store.claim_due("a", now, next, now).unwrap().is_none());
        assert!(store.claim_due("a", now - 1, next, now).unwrap().is_none());

        // Validation guards non-advancing claims and unknown ids.
        assert!(store.claim_due("a", now, now, now).is_err());
        assert!(store.claim_due("missing", now, now + 1, now).is_err());

        // After the next slot advances, it can be claimed again.
        let later = next;
        let next2 = next_automation_run_at(&sample("a"), later) + 0;
        assert!(store.claim_due("a", later, next2, later).unwrap().is_some());
        let _ = std::fs::remove_dir_all(store.dir());
    }

    #[test]
    fn claim_due_skips_disabled_future_and_non_time_triggers() {
        let store = scratch("claim-guards");
        let now = 20_000;
        upsert_sample(&store, "a", 1_000, now);

        // Not due yet.
        assert!(store
            .claim_due("a", now, now + 10, now - 1)
            .unwrap()
            .is_none());

        // Disabled.
        let mut input = AutomationUpsert {
            id: "b".into(),
            name: "Audit".into(),
            prompt: "p".into(),
            harness: "pi".into(),
            model: String::new(),
            model_settings: HashMap::new(),
            cwd: "/tmp/project".into(),
            session_folder_id: String::new(),
            reuse_session: false,
            runtime_mode: "supervised".into(),
            trigger_kind: "time".into(),
            trigger_event: String::new(),
            schedule_kind: "daily".into(),
            minute: 0,
            time: "09:00".into(),
            day_of_week: 1,
            triggers: None,
            missed_run_grace_minutes: 120,
            enabled: false,
            next_run_at: now,
        };
        store.upsert(input.clone(), 1_000).unwrap();
        assert!(store.claim_due("b", now, now + 10, now).unwrap().is_none());

        // GitHub-triggered automation is not claimed by the time scheduler.
        input.id = "c".into();
        input.trigger_kind = "github".into();
        input.enabled = true;
        store.upsert(input, 1_000).unwrap();
        assert!(store.claim_due("c", now, now + 10, now).unwrap().is_none());
        let _ = std::fs::remove_dir_all(store.dir());
    }

    #[test]
    fn missed_runs_beyond_grace_are_recorded_as_skipped_and_schedule_advances() {
        let store = scratch("grace");
        let now = 20_000;
        upsert_sample(&store, "a", 1_000, now);
        let next = next_automation_run_at(&sample("a"), now);
        // Two hours + one millisecond late with a 120 minute grace.
        let late = now + 120 * 60_000 + 1;
        let claimed = store.claim_due("a", now, next, late).unwrap().unwrap();
        assert_eq!(claimed.run.status, "skipped");
        assert!(claimed.run.completed_at.is_some());
        assert!(claimed.run.error.as_deref().unwrap().contains("grace"));
        assert_eq!(claimed.automation.next_run_at, next);
        assert_eq!(
            claimed.automation.last_run_status.as_deref(),
            Some("skipped")
        );
        let _ = std::fs::remove_dir_all(store.dir());
    }

    #[test]
    fn claim_due_time_automations_claims_every_due_item_atomically() {
        let store = scratch("claim-all");
        let now = 20_000;
        upsert_sample(&store, "a", 1_000, now);
        upsert_sample(&store, "b", 1_000, now);
        let future = now + 60_000;
        upsert_sample(&store, "future", 1_000, future);
        let claimed = store.claim_due_time_automations(now).unwrap();
        assert_eq!(claimed.len(), 2);
        assert!(claimed.iter().all(|item| item.run.status == "pending"));
        assert!(claimed.iter().any(|item| item.automation.id == "a"));
        assert!(claimed.iter().any(|item| item.automation.id == "b"));
        assert_eq!(store.list().unwrap().len(), 3);
        assert!(store.claim_due_time_automations(now).unwrap().is_empty());
        // Future automation's next run is untouched.
        let future_item = store
            .list()
            .unwrap()
            .into_iter()
            .find(|item| item.id == "future")
            .unwrap();
        assert_eq!(future_item.next_run_at, future);
        let _ = std::fs::remove_dir_all(store.dir());
    }

    #[test]
    fn recover_marks_only_in_flight_runs_as_failed() {
        let store = scratch("recover");
        upsert_sample(&store, "a", 1_000, 20_000);
        let pending = store.create_manual_run("a", 100).unwrap();
        let running = store.create_manual_run("a", 200).unwrap();
        store
            .update_run(&running.id, "running", Some("s1"), None, 200)
            .unwrap();
        let done = store.create_manual_run("a", 300).unwrap();
        store
            .update_run(&done.id, "succeeded", Some("s2"), None, 300)
            .unwrap();
        let recovered = store.recover(10_000).unwrap();
        assert_eq!(recovered, 2);
        let runs = store.list_runs("a", None).unwrap();
        let status = |id: &str| runs.iter().find(|run| run.id == id).unwrap().status.clone();
        assert_eq!(status(&pending.id), "failed");
        assert_eq!(status(&running.id), "failed");
        assert_eq!(status(&done.id), "succeeded");
        assert_eq!(store.recover(11_000).unwrap(), 0);
        let _ = std::fs::remove_dir_all(store.dir());
    }

    #[test]
    fn update_run_tracks_timestamps_session_and_clears_blank_error() {
        let store = scratch("update");
        upsert_sample(&store, "a", 1_000, 20_000);
        let run = store.create_manual_run("a", 2_000).unwrap();
        let running = store
            .update_run(&run.id, "running", None, None, 2_100)
            .unwrap();
        assert_eq!(running.started_at, Some(2_100));
        assert_eq!(running.completed_at, None);
        assert_eq!(running.error, None);
        let with_error = store
            .update_run(&run.id, "failed", None, Some("ignored"), 2_150)
            .unwrap();
        assert_eq!(with_error.error.as_deref(), Some("ignored"));
        let cleared = store
            .update_run(&run.id, "running", None, Some("   "), 2_160)
            .unwrap();
        assert_eq!(cleared.error, None);
        let done = store
            .update_run(&run.id, "succeeded", Some("s9"), Some("  "), 2_200)
            .unwrap();
        assert_eq!(done.completed_at, Some(2_200));
        assert_eq!(done.session_id.as_deref(), Some("s9"));
        assert_eq!(done.error, None);
        assert!(store
            .update_run(&run.id, "bogus", None, None, 2_300)
            .is_err());
        assert!(store
            .update_run("missing", "failed", None, None, 2_300)
            .is_err());
        let _ = std::fs::remove_dir_all(store.dir());
    }

    #[test]
    fn store_lock_is_exclusive_across_handles() {
        let store = scratch("lock");
        let started = std::time::Instant::now();
        let first = store.lock().unwrap();
        let other = store.clone();
        let waiter = std::thread::spawn(move || {
            let _guard = other.lock().unwrap();
            std::time::Instant::now()
        });
        std::thread::sleep(std::time::Duration::from_millis(80));
        drop(first);
        let acquired = waiter.join().unwrap();
        assert!(
            acquired.duration_since(started) >= std::time::Duration::from_millis(60),
            "second lock should wait for the first to release"
        );
        let _ = std::fs::remove_dir_all(store.dir());
    }

    #[test]
    fn worker_lease_allows_only_one_worker_and_releases_on_drop() {
        let store = scratch("worker-lock");
        let first = store.try_worker_lock().unwrap();
        assert!(first.is_some());
        assert!(store.try_worker_lock().unwrap().is_none());
        drop(first);
        let second = store.try_worker_lock().unwrap();
        assert!(second.is_some());
        drop(second);
        let _ = std::fs::remove_dir_all(store.dir());
    }

    #[test]
    fn concurrent_claims_only_produce_one_scheduled_run() {
        let store = scratch("concurrent-claim");
        let now = 20_000;
        upsert_sample(&store, "a", 1_000, now);
        let next = next_automation_run_at(&sample("a"), now);
        let mut handles = Vec::new();
        for _ in 0..8 {
            let store = store.clone();
            handles.push(std::thread::spawn(move || {
                store.claim_due("a", now, next, now).unwrap().is_some()
            }));
        }
        let winners = handles
            .into_iter()
            .map(|handle| handle.join().unwrap())
            .filter(|claimed| *claimed)
            .count();
        assert_eq!(winners, 1);
        assert_eq!(store.list_runs("a", None).unwrap().len(), 1);
        let _ = std::fs::remove_dir_all(store.dir());
    }
}
