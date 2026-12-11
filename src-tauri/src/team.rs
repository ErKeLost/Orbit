//! Team Mode: pure-Pi multi-member rooms, shared timelines, task drafts/cards,
//! worktree task bindings, and Captain patrol telemetry.
//!
//! All conversation transcripts remain authoritative in Pi's own `.jsonl` files;
//! this module persists only the lightweight room roster, shared timeline index,
//! task board cards, and Captain patrol counters under `app_data/team`.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};
use uuid::Uuid;

static TEAM_LOCK: Mutex<()> = Mutex::new(());

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

fn validate_safe_id(value: &str, label: &str) -> Result<(), String> {
    if value.is_empty()
        || value.len() > 96
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err(format!("无效的 {label} ID：{value}"));
    }
    Ok(())
}

fn atomic_write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let parent = path.parent().ok_or("无效的存储路径")?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let mut tmp = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    let bytes = serde_json::to_vec_pretty(value).map_err(|e| e.to_string())?;
    tmp.write_all(&bytes).map_err(|e| e.to_string())?;
    tmp.flush().map_err(|e| e.to_string())?;
    tmp.persist(path).map_err(|e| e.error.to_string())?;
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamMember {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub role_title: String,
    pub avatar_seed: String,
    #[serde(default)]
    pub avatar_history: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking_level: Option<String>,
    #[serde(default)]
    pub instructions: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_tools: Option<Vec<String>>,
    #[serde(default)]
    pub skills: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system_role: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamMemberUpsert {
    #[serde(default)]
    pub id: Option<String>,
    pub name: String,
    #[serde(default)]
    pub role_title: String,
    #[serde(default)]
    pub avatar_seed: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub model_id: Option<String>,
    #[serde(default)]
    pub thinking_level: Option<String>,
    #[serde(default)]
    pub instructions: String,
    #[serde(default)]
    pub allowed_tools: Option<Vec<String>>,
    #[serde(default)]
    pub skills: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamParticipant {
    pub member_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pi_session_path: Option<String>,
    #[serde(default)]
    pub last_seen_seq: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ctx_fraction: Option<f64>,
    pub joined_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamRoom {
    pub id: String,
    pub project_cwd: String,
    pub name: String,
    #[serde(default = "default_room_kind")]
    pub kind: String, // "group" | "captain"
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin_session_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub steward_member_id: Option<String>,
    #[serde(default)]
    pub participants: Vec<TeamParticipant>,
    #[serde(default)]
    pub wake_spent: i64,
    #[serde(default)]
    pub read_seq: i64,
    #[serde(default)]
    pub next_seq: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_preview: Option<String>,
    #[serde(default)]
    pub pending_draft_count: usize,
    #[serde(default)]
    pub archived: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

fn default_room_kind() -> String {
    "group".into()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamTimelineEntry {
    pub id: String,
    pub room_id: String,
    pub seq: i64,
    pub kind: String, // "user" | "reply" | "mention" | "system" | "task_draft" | "task_card" | "artifact_card"
    pub author_kind: String, // "user" | "member" | "system"
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_message_id: Option<String>,
    pub status: String, // "queued" | "working" | "waiting_input" | "done" | "failed" | "stopped"
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub mentions: Vec<String>,
    #[serde(default)]
    pub data: Value,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamStep {
    pub id: String,
    pub title: String,
    pub status: String, // "pending" | "in_progress" | "completed"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamTaskComment {
    pub id: String,
    pub author_kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member_id: Option<String>,
    pub text: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamTask {
    pub id: String,
    pub number: i64,
    pub project_cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub room_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin_entry_id: Option<String>,
    pub title: String,
    pub description: String,
    #[serde(default)]
    pub acceptance_criteria: Vec<String>,
    pub status: String, // "todo" | "in_progress" | "in_review" | "wait_external" | "blocked" | "done" | "cancelled"
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_by_member: Option<String>,
    pub assignee_member_id: String,
    pub workspace_mode: String, // "worktree" | "local"
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_session_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external_wait_note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_summary: Option<String>,
    #[serde(default)]
    pub steps: Vec<TeamStep>,
    #[serde(default)]
    pub comments: Vec<TeamTaskComment>,
    #[serde(default)]
    pub group_wakes_spent: i64,
    #[serde(default)]
    pub archived: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptainPatrolStatus {
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_patrol_at: Option<i64>,
    #[serde(default)]
    pub archived_count: usize,
    #[serde(default)]
    pub watched_pr_count: usize,
    #[serde(default)]
    pub pending_approval_count: usize,
    #[serde(default = "default_patrol_headline")]
    pub headline: String,
}

fn default_patrol_headline() -> String {
    "巡检正常".into()
}

impl Default for CaptainPatrolStatus {
    fn default() -> Self {
        Self {
            enabled: true,
            last_patrol_at: None,
            archived_count: 0,
            watched_pr_count: 0,
            pending_approval_count: 0,
            headline: default_patrol_headline(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedTeamState {
    #[serde(default)]
    members: Vec<TeamMember>,
    #[serde(default)]
    rooms: Vec<TeamRoom>,
    #[serde(default)]
    tasks: Vec<TeamTask>,
    #[serde(default = "default_next_task_number")]
    next_task_number: i64,
    #[serde(default)]
    captain: CaptainPatrolStatus,
}

fn default_next_task_number() -> i64 {
    801
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamBootstrap {
    pub members: Vec<TeamMember>,
    pub rooms: Vec<TeamRoom>,
    pub tasks: Vec<TeamTask>,
    pub captain: CaptainPatrolStatus,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamRoomDetail {
    pub room: TeamRoom,
    pub timeline: Vec<TeamTimelineEntry>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamTimelineSeed {
    pub author_kind: String,
    #[serde(default)]
    pub member_id: Option<String>,
    pub text: String,
    #[serde(default)]
    pub created_at: Option<i64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamRoomCreateInput {
    pub project_cwd: String,
    pub name: String,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub origin_session_path: Option<String>,
    #[serde(default)]
    pub steward_member_id: Option<String>,
    #[serde(default)]
    pub member_ids: Vec<String>,
    #[serde(default)]
    pub initial_timeline: Vec<TeamTimelineSeed>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamParticipantPatch {
    pub member_id: String,
    #[serde(default)]
    pub pi_session_path: Option<String>,
    #[serde(default)]
    pub last_seen_seq: Option<i64>,
    #[serde(default)]
    pub ctx_fraction: Option<f64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamRoomUpdateInput {
    pub room_id: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub steward_member_id: Option<Option<String>>,
    #[serde(default)]
    pub add_member_ids: Vec<String>,
    #[serde(default)]
    pub remove_member_ids: Vec<String>,
    #[serde(default)]
    pub participant_patches: Vec<TeamParticipantPatch>,
    #[serde(default)]
    pub wake_spent: Option<i64>,
    #[serde(default)]
    pub read_seq: Option<i64>,
    #[serde(default)]
    pub archived: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamTimelineAppendInput {
    pub room_id: String,
    pub kind: String,
    pub author_kind: String,
    #[serde(default)]
    pub member_id: Option<String>,
    #[serde(default)]
    pub reply_to_id: Option<String>,
    #[serde(default)]
    pub turn_message_id: Option<String>,
    pub status: String,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub mentions: Vec<String>,
    #[serde(default)]
    pub data: Option<Value>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamTimelinePatch {
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub data: Option<Value>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamTaskCreateInput {
    pub project_cwd: String,
    #[serde(default)]
    pub room_id: Option<String>,
    #[serde(default)]
    pub draft_entry_id: Option<String>,
    #[serde(default)]
    pub turn_message_id: Option<String>,
    pub title: String,
    pub description: String,
    #[serde(default)]
    pub acceptance_criteria: Vec<String>,
    #[serde(default)]
    pub created_by_member: Option<String>,
    pub assignee_member_id: String,
    #[serde(default)]
    pub workspace_mode: Option<String>,
    #[serde(default)]
    pub base_branch: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamTaskConfirmResult {
    pub task: TeamTask,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub entry: Option<TeamTimelineEntry>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamTaskPatch {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub worktree_id: Option<String>,
    #[serde(default)]
    pub worktree_cwd: Option<String>,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default)]
    pub task_session_path: Option<String>,
    #[serde(default)]
    pub external_wait_note: Option<Option<String>>,
    #[serde(default)]
    pub result_summary: Option<String>,
    #[serde(default)]
    pub steps: Option<Vec<TeamStep>>,
    #[serde(default)]
    pub comment: Option<TeamTaskCommentInput>,
    #[serde(default)]
    pub increment_group_wake: Option<bool>,
    #[serde(default)]
    pub reset_group_wake: Option<bool>,
    #[serde(default)]
    pub archived: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamTaskCommentInput {
    pub author_kind: String,
    #[serde(default)]
    pub member_id: Option<String>,
    pub text: String,
}

/// Renames members that still carry the legacy seeded names, so existing installs
/// pick up the new defaults without wiping their team state. Only exact legacy
/// name + id pairs are touched; user-renamed members are left alone.
fn migrate_legacy_member_names(state: &mut PersistedTeamState) {
    const RENAMES: &[(&str, &str, &str)] = &[
        ("neon", "Neon", "天枢"),
        ("hydrogen", "Hydrogen", "天璇"),
        ("golden-cat", "金渐层", "天玑"),
        ("captain", "Captain", "天权"),
    ];
    const INSTRUCTION_ALIASES: &[(&str, &str)] = &[("Hydrogen", "天璇"), ("金渐层", "天玑")];

    let now = now_millis();
    for member in state.members.iter_mut() {
        let Some((_, legacy_name, new_name)) = RENAMES
            .iter()
            .find(|(id, _, _)| *id == member.id.as_str())
        else {
            continue;
        };
        if member.name != *legacy_name {
            continue;
        }
        member.name = (*new_name).into();
        for (legacy, replacement) in INSTRUCTION_ALIASES {
            if member.instructions.contains(legacy) {
                member.instructions = member.instructions.replace(legacy, replacement);
            }
        }
        member.updated_at = now;
    }
}

fn seed_default_members(now: i64) -> Vec<TeamMember> {
    vec![
        TeamMember {
            id: "neon".into(),
            name: "天枢".into(),
            role_title: "架构与 PR 统筹".into(),
            avatar_seed: "preset:neon".into(),
            avatar_history: vec!["preset:neon".into()],
            provider: None,
            model_id: None,
            thinking_level: Some("high".into()),
            instructions: "你是团队的默认群主理人（Steward）。负责接待用户目标、快速探查仓库与 PR 状态、处理轻量只读或明确授权的操作；遇到需要改代码、解冲突、跑测试的工作时，主动使用 draft_task 起草任务并指派给合适的队友（如 天璇 或 天玑）在独立 worktree 执行，最后汇总把关验收。回答言简意赅、结论先行。".into(),
            allowed_tools: None,
            skills: Vec::new(),
            system_role: None,
            created_at: now,
            updated_at: now,
        },
        TeamMember {
            id: "hydrogen".into(),
            name: "天璇".into(),
            role_title: "高并发执行 · Worktree 解冲突".into(),
            avatar_seed: "preset:hydrogen".into(),
            avatar_history: vec!["preset:hydrogen".into()],
            provider: None,
            model_id: None,
            thinking_level: Some("medium".into()),
            instructions: "你是团队的高效执行工程师。擅长在独立 Git worktree 中快速解开变基/合并冲突、实现功能代码并运行编译与单元测试验证。执行多步任务时主动调用 report_steps 上报步骤进度，完工后调用 finish_task 提交清晰的自测证据供主理人或用户验收。".into(),
            allowed_tools: None,
            skills: Vec::new(),
            system_role: None,
            created_at: now,
            updated_at: now,
        },
        TeamMember {
            id: "golden-cat".into(),
            name: "天玑".into(),
            role_title: "版本适配 · 代码审查".into(),
            avatar_seed: "preset:golden-cat".into(),
            avatar_history: vec!["preset:golden-cat".into()],
            provider: None,
            model_id: None,
            thinking_level: Some("high".into()),
            instructions: "你是严谨的跨模块适配与代码审查专员。负责依赖升级适配、边界条件核查与 Code Review；当任务受制于上游仓库 PR 或外部 CI 时，使用 wait_external 标注清晰原因。指出问题时直接给出文件路径、行号与修复建议。".into(),
            allowed_tools: None,
            skills: Vec::new(),
            system_role: None,
            created_at: now,
            updated_at: now,
        },
        TeamMember {
            id: "captain".into(),
            name: "天权".into(),
            role_title: "全局巡检总控".into(),
            avatar_seed: "preset:captain".into(),
            avatar_history: vec!["preset:captain".into()],
            provider: None,
            model_id: None,
            thinking_level: Some("medium".into()),
            instructions: "你是自治舰队总控天权（Captain 角色）。负责跨项目群聊巡检任务进度、盯守开放 PR 与待审事项、归档已闭环任务，并将需要人类拍板的关键决策精炼呈现。你负责统筹与派发，不亲自接手具体代码修改任务。".into(),
            allowed_tools: None,
            skills: Vec::new(),
            system_role: Some("captain".into()),
            created_at: now,
            updated_at: now,
        },
    ]
}

fn team_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("team");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn state_path(dir: &Path) -> PathBuf {
    dir.join("state.json")
}

fn room_timeline_path(dir: &Path, room_id: &str) -> Result<PathBuf, String> {
    validate_safe_id(room_id, "room")?;
    Ok(dir.join("rooms").join(format!("{room_id}.json")))
}

fn load_state_in(dir: &Path) -> Result<PersistedTeamState, String> {
    let path = state_path(dir);
    if !path.exists() {
        let now = now_millis();
        let initial = PersistedTeamState {
            members: seed_default_members(now),
            rooms: Vec::new(),
            tasks: Vec::new(),
            next_task_number: default_next_task_number(),
            captain: CaptainPatrolStatus::default(),
        };
        atomic_write_json(&path, &initial)?;
        return Ok(initial);
    }
    let raw = fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let mut state: PersistedTeamState = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    migrate_legacy_member_names(&mut state);
    // Ensure Captain always exists in the roster.
    if !state
        .members
        .iter()
        .any(|m| m.system_role.as_deref() == Some("captain"))
    {
        let now = now_millis();
        if let Some(captain) = seed_default_members(now)
            .into_iter()
            .find(|m| m.system_role.as_deref() == Some("captain"))
        {
            state.members.push(captain);
        }
    }
    recompute_captain_counts(&mut state);
    Ok(state)
}

fn save_state_in(dir: &Path, state: &mut PersistedTeamState) -> Result<(), String> {
    recompute_captain_counts(state);
    atomic_write_json(&state_path(dir), state)
}

fn recompute_captain_counts(state: &mut PersistedTeamState) {
    let pending_drafts: usize = state
        .rooms
        .iter()
        .filter(|room| !room.archived)
        .map(|room| room.pending_draft_count)
        .sum();
    let review_or_blocked = state
        .tasks
        .iter()
        .filter(|task| !task.archived && matches!(task.status.as_str(), "in_review" | "blocked"))
        .count();
    state.captain.pending_approval_count = pending_drafts + review_or_blocked;
}

fn load_timeline_in(dir: &Path, room_id: &str) -> Result<Vec<TeamTimelineEntry>, String> {
    let path = room_timeline_path(dir, room_id)?;
    if !path.exists() {
        return Ok(Vec::new());
    }
    let raw = fs::read_to_string(&path).map_err(|e| e.to_string())?;
    serde_json::from_str(&raw).map_err(|e| e.to_string())
}

fn save_timeline_in(dir: &Path, room_id: &str, entries: &[TeamTimelineEntry]) -> Result<(), String> {
    let path = room_timeline_path(dir, room_id)?;
    atomic_write_json(&path, &entries)
}

fn refresh_room_summary(
    room: &mut TeamRoom,
    entries: &[TeamTimelineEntry],
    members: &[TeamMember],
) {
    room.pending_draft_count = entries
        .iter()
        .filter(|entry| {
            entry.kind == "task_draft"
                && !entry
                    .data
                    .get("draft")
                    .and_then(|d| d.get("discarded"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
        })
        .count();

    let name_of = |member_id: Option<&str>| -> String {
        member_id
            .and_then(|id| members.iter().find(|m| m.id == id))
            .map(|m| m.name.clone())
            .unwrap_or_else(|| "成员".into())
    };

    // Active reply takes priority in left-rail live preview, otherwise last meaningful line.
    if let Some(working) = entries
        .iter()
        .rev()
        .find(|entry| matches!(entry.status.as_str(), "working" | "queued") && entry.author_kind == "member")
    {
        room.last_preview = Some(format!("{} 正在思考与执行…", name_of(working.member_id.as_deref())));
        return;
    }

    if let Some(last) = entries.iter().rev().find(|entry| {
        !entry.text.trim().is_empty() || matches!(entry.kind.as_str(), "task_draft" | "task_card")
    }) {
        let preview = match last.kind.as_str() {
            "task_draft" => {
                let title = last
                    .data
                    .get("draft")
                    .and_then(|d| d.get("title"))
                    .and_then(Value::as_str)
                    .unwrap_or(&last.text);
                format!("草案待确认：{title}")
            }
            "task_card" => format!("任务动态：{}", last.text.trim()),
            _ if last.author_kind == "member" => {
                let compact: String = last
                    .text
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ")
                    .chars()
                    .take(48)
                    .collect();
                format!("{}: {compact}", name_of(last.member_id.as_deref()))
            }
            _ => last
                .text
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .chars()
                .take(48)
                .collect(),
        };
        room.last_preview = Some(preview);
    }
}

fn bootstrap_from(state: PersistedTeamState) -> TeamBootstrap {
    TeamBootstrap {
        members: state.members,
        rooms: state.rooms,
        tasks: state.tasks,
        captain: state.captain,
    }
}

fn bootstrap_in(dir: &Path) -> Result<TeamBootstrap, String> {
    let _guard = TEAM_LOCK.lock().map_err(|e| e.to_string())?;
    Ok(bootstrap_from(load_state_in(dir)?))
}

fn upsert_member_in(dir: &Path, input: TeamMemberUpsert) -> Result<TeamMember, String> {
    let _guard = TEAM_LOCK.lock().map_err(|e| e.to_string())?;
    let mut state = load_state_in(dir)?;
    let name = input.name.trim().to_string();
    if name.is_empty() {
        return Err("成员名称不能为空".into());
    }
    let now = now_millis();
    let id = match input.id {
        Some(existing) if !existing.trim().is_empty() => {
            validate_safe_id(existing.trim(), "member")?;
            existing.trim().to_string()
        }
        _ => format!("m-{}", &Uuid::new_v4().simple().to_string()[..10]),
    };
    if state
        .members
        .iter()
        .any(|m| m.id != id && m.name.eq_ignore_ascii_case(&name))
    {
        return Err(format!("已存在同名成员：{name}"));
    }
    if let Some(member) = state.members.iter_mut().find(|m| m.id == id) {
        member.name = name;
        member.role_title = input.role_title.trim().to_string();
        if let Some(seed) = input.avatar_seed.filter(|s| !s.trim().is_empty()) {
            if member.avatar_seed != seed {
                member.avatar_seed = seed.clone();
                member.avatar_history.retain(|s| s != &seed);
                member.avatar_history.insert(0, seed);
                member.avatar_history.truncate(8);
            }
        }
        member.provider = input.provider.filter(|s| !s.trim().is_empty());
        member.model_id = input.model_id.filter(|s| !s.trim().is_empty());
        member.thinking_level = input.thinking_level.filter(|s| !s.trim().is_empty());
        member.instructions = input.instructions;
        member.allowed_tools = input.allowed_tools;
        member.skills = input.skills;
        member.updated_at = now;
        let saved = member.clone();
        save_state_in(dir, &mut state)?;
        return Ok(saved);
    }
    let seed = input
        .avatar_seed
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| id.clone());
    let created = TeamMember {
        id: id.clone(),
        name,
        role_title: input.role_title.trim().to_string(),
        avatar_seed: seed.clone(),
        avatar_history: vec![seed],
        provider: input.provider.filter(|s| !s.trim().is_empty()),
        model_id: input.model_id.filter(|s| !s.trim().is_empty()),
        thinking_level: input.thinking_level.filter(|s| !s.trim().is_empty()),
        instructions: input.instructions,
        allowed_tools: input.allowed_tools,
        skills: input.skills,
        system_role: None,
        created_at: now,
        updated_at: now,
    };
    state.members.push(created.clone());
    save_state_in(dir, &mut state)?;
    Ok(created)
}

fn delete_member_in(dir: &Path, member_id: &str) -> Result<TeamBootstrap, String> {
    let _guard = TEAM_LOCK.lock().map_err(|e| e.to_string())?;
    let mut state = load_state_in(dir)?;
    let Some(pos) = state.members.iter().position(|m| m.id == member_id) else {
        return Err("找不到该成员".into());
    };
    if state.members[pos].system_role.as_deref() == Some("captain") {
        return Err("Captain 为全局内置巡检角色，不可删除".into());
    }
    let removed_name = state.members[pos].name.clone();
    state.members.remove(pos);
    let now = now_millis();
    for room in &mut state.rooms {
        let was_steward = room.steward_member_id.as_deref() == Some(member_id);
        let before = room.participants.len();
        room.participants.retain(|p| p.member_id != member_id);
        if room.participants.len() != before {
            if was_steward {
                room.steward_member_id = None;
                if let Ok(mut timeline) = load_timeline_in(dir, &room.id) {
                    room.next_seq += 1;
                    timeline.push(TeamTimelineEntry {
                        id: format!("msg-{}", Uuid::new_v4().simple()),
                        room_id: room.id.clone(),
                        seq: room.next_seq,
                        kind: "system".into(),
                        author_kind: "system".into(),
                        member_id: None,
                        reply_to_id: None,
                        turn_message_id: None,
                        status: "done".into(),
                        text: format!("{removed_name} 已离开群聊，当前群暂无主理人。"),
                        mentions: Vec::new(),
                        data: json!({ "event": "steward_left", "from": member_id }),
                        created_at: now,
                        updated_at: now,
                    });
                    let _ = save_timeline_in(dir, &room.id, &timeline);
                }
            }
            room.updated_at = now;
        }
    }
    save_state_in(dir, &mut state)?;
    Ok(bootstrap_from(state))
}

fn get_room_in(dir: &Path, room_id: &str) -> Result<TeamRoomDetail, String> {
    let _guard = TEAM_LOCK.lock().map_err(|e| e.to_string())?;
    let state = load_state_in(dir)?;
    let room = state
        .rooms
        .into_iter()
        .find(|r| r.id == room_id)
        .ok_or_else(|| format!("找不到团队群聊：{room_id}"))?;
    let timeline = load_timeline_in(dir, &room.id)?;
    Ok(TeamRoomDetail { room, timeline })
}

fn create_or_upgrade_room_in(
    dir: &Path,
    input: TeamRoomCreateInput,
) -> Result<TeamRoomDetail, String> {
    let _guard = TEAM_LOCK.lock().map_err(|e| e.to_string())?;
    let mut state = load_state_in(dir)?;
    let kind = input.kind.unwrap_or_else(|| "group".into());

    // Captain's direct patrol room is a singleton.
    if kind == "captain" {
        if let Some(existing) = state.rooms.iter().find(|r| r.kind == "captain").cloned() {
            let timeline = load_timeline_in(dir, &existing.id)?;
            return Ok(TeamRoomDetail {
                room: existing,
                timeline,
            });
        }
    }

    // Upgrading an already-upgraded single session is idempotent.
    if let Some(origin) = input.origin_session_path.as_deref().filter(|s| !s.is_empty()) {
        if let Some(existing) = state
            .rooms
            .iter()
            .find(|r| r.origin_session_path.as_deref() == Some(origin))
            .cloned()
        {
            let timeline = load_timeline_in(dir, &existing.id)?;
            return Ok(TeamRoomDetail {
                room: existing,
                timeline,
            });
        }
    }

    let now = now_millis();
    let room_id = if kind == "captain" {
        "captain-direct".into()
    } else {
        format!("room-{}", &Uuid::new_v4().simple().to_string()[..12])
    };

    let mut ordered_members: Vec<String> = Vec::new();
    if kind == "captain" {
        ordered_members.push("captain".into());
    } else {
        if let Some(steward) = input.steward_member_id.as_ref() {
            if state.members.iter().any(|m| &m.id == steward) {
                ordered_members.push(steward.clone());
            }
        }
        for id in input.member_ids {
            if !ordered_members.contains(&id) && state.members.iter().any(|m| m.id == id) {
                ordered_members.push(id);
            }
        }
        if ordered_members.is_empty() {
            // Default team trio when none specified.
            for preset in ["neon", "hydrogen", "golden-cat"] {
                if state.members.iter().any(|m| m.id == preset) {
                    ordered_members.push(preset.into());
                }
            }
        }
    }

    let steward_id = if kind == "captain" {
        Some("captain".into())
    } else {
        input
            .steward_member_id
            .filter(|id| ordered_members.contains(id))
            .or_else(|| ordered_members.first().cloned())
    };

    let mut timeline = Vec::new();
    let mut seq: i64 = 0;
    for seed in input.initial_timeline {
        if seed.text.trim().is_empty() {
            continue;
        }
        seq += 1;
        let ts = seed.created_at.unwrap_or(now);
        let member_id = if seed.author_kind == "member" {
            seed.member_id.or_else(|| steward_id.clone())
        } else {
            None
        };
        timeline.push(TeamTimelineEntry {
            id: format!("msg-{}", Uuid::new_v4().simple()),
            room_id: room_id.clone(),
            seq,
            kind: if seed.author_kind == "member" {
                "reply".into()
            } else {
                "user".into()
            },
            author_kind: seed.author_kind,
            member_id,
            reply_to_id: None,
            turn_message_id: None,
            status: "done".into(),
            text: seed.text,
            mentions: Vec::new(),
            data: json!({ "seededFromSingleSession": true }),
            created_at: ts,
            updated_at: ts,
        });
    }

    let origin_session = input.origin_session_path.filter(|s| !s.trim().is_empty());
    let participants: Vec<TeamParticipant> = ordered_members
        .iter()
        .map(|member_id| {
            let is_origin_steward =
                origin_session.is_some() && steward_id.as_deref() == Some(member_id.as_str());
            TeamParticipant {
                member_id: member_id.clone(),
                // In-place single-session upgrade: the existing Pi `.jsonl` immediately becomes
                // the steward's room session, already caught up through `seq`!
                pi_session_path: if is_origin_steward {
                    origin_session.clone()
                } else {
                    None
                },
                last_seen_seq: if is_origin_steward { seq } else { 0 },
                ctx_fraction: None,
                joined_at: now,
            }
        })
        .collect();

    let mut room = TeamRoom {
        id: room_id.clone(),
        project_cwd: input.project_cwd,
        name: if input.name.trim().is_empty() {
            "团队协作".into()
        } else {
            input.name.trim().to_string()
        },
        kind,
        origin_session_path: origin_session,
        steward_member_id: steward_id,
        participants,
        wake_spent: 0,
        read_seq: seq,
        next_seq: seq,
        last_preview: None,
        pending_draft_count: 0,
        archived: false,
        created_at: now,
        updated_at: now,
    };
    refresh_room_summary(&mut room, &timeline, &state.members);
    save_timeline_in(dir, &room_id, &timeline)?;
    state.rooms.insert(0, room.clone());
    save_state_in(dir, &mut state)?;
    Ok(TeamRoomDetail { room, timeline })
}

fn update_room_in(dir: &Path, input: TeamRoomUpdateInput) -> Result<TeamRoom, String> {
    let _guard = TEAM_LOCK.lock().map_err(|e| e.to_string())?;
    let mut state = load_state_in(dir)?;
    let members_snapshot = state.members.clone();
    let room_idx = state
        .rooms
        .iter()
        .position(|r| r.id == input.room_id)
        .ok_or_else(|| format!("找不到团队群聊：{}", input.room_id))?;

    let now = now_millis();
    let mut timeline = load_timeline_in(dir, &input.room_id)?;
    let mut timeline_dirty = false;

    {
        let room = &mut state.rooms[room_idx];
        if let Some(name) = input.name.filter(|s| !s.trim().is_empty()) {
            room.name = name.trim().to_string();
        }
        for member_id in &input.add_member_ids {
            if members_snapshot.iter().any(|m| &m.id == member_id)
                && !room.participants.iter().any(|p| &p.member_id == member_id)
            {
                room.participants.push(TeamParticipant {
                    member_id: member_id.clone(),
                    pi_session_path: None,
                    last_seen_seq: 0,
                    ctx_fraction: None,
                    joined_at: now,
                });
            }
        }
        for remove_id in &input.remove_member_ids {
            if room.participants.len() <= 1 {
                continue;
            }
            let was_steward = room.steward_member_id.as_deref() == Some(remove_id.as_str());
            let before = room.participants.len();
            room.participants.retain(|p| &p.member_id != remove_id);
            if room.participants.len() != before && was_steward {
                room.steward_member_id = None;
                let old_name = members_snapshot
                    .iter()
                    .find(|m| &m.id == remove_id)
                    .map(|m| m.name.as_str())
                    .unwrap_or("原主理人");
                room.next_seq += 1;
                timeline.push(TeamTimelineEntry {
                    id: format!("msg-{}", Uuid::new_v4().simple()),
                    room_id: room.id.clone(),
                    seq: room.next_seq,
                    kind: "system".into(),
                    author_kind: "system".into(),
                    member_id: None,
                    reply_to_id: None,
                    turn_message_id: None,
                    status: "done".into(),
                    text: format!("{old_name} 已移出群聊，当前群暂无主理人。"),
                    mentions: Vec::new(),
                    data: json!({ "event": "steward", "from": remove_id, "to": Value::Null, "reason": "left" }),
                    created_at: now,
                    updated_at: now,
                });
                timeline_dirty = true;
            }
        }
        if let Some(next_steward) = input.steward_member_id {
            if let Some(ref target_id) = next_steward {
                if !room.participants.iter().any(|p| &p.member_id == target_id) {
                    return Err("主理人必须是当前群内成员".into());
                }
            }
            if room.steward_member_id != next_steward {
                let prev = room.steward_member_id.clone();
                room.steward_member_id = next_steward.clone();
                let name_of = |id: Option<&str>| -> String {
                    id.and_then(|k| members_snapshot.iter().find(|m| m.id == k))
                        .map(|m| m.name.clone())
                        .unwrap_or_else(|| "无".into())
                };
                let notice = match (prev.as_deref(), next_steward.as_deref()) {
                    (_, None) => format!("{} 不再担任群主理人。", name_of(prev.as_deref())),
                    (None, Some(to)) => format!("{} 现已担任群主理人。", name_of(Some(to))),
                    (Some(from), Some(to)) => format!(
                        "{} 接替 {} 担任群主理人。",
                        name_of(Some(to)),
                        name_of(Some(from))
                    ),
                };
                room.next_seq += 1;
                timeline.push(TeamTimelineEntry {
                    id: format!("msg-{}", Uuid::new_v4().simple()),
                    room_id: room.id.clone(),
                    seq: room.next_seq,
                    kind: "system".into(),
                    author_kind: "system".into(),
                    member_id: None,
                    reply_to_id: None,
                    turn_message_id: None,
                    status: "done".into(),
                    text: notice,
                    mentions: Vec::new(),
                    data: json!({ "event": "steward", "from": prev, "to": next_steward }),
                    created_at: now,
                    updated_at: now,
                });
                timeline_dirty = true;
            }
        }
        for patch in input.participant_patches {
            if let Some(part) = room
                .participants
                .iter_mut()
                .find(|p| p.member_id == patch.member_id)
            {
                if let Some(path) = patch.pi_session_path {
                    part.pi_session_path = Some(path);
                }
                if let Some(seen) = patch.last_seen_seq {
                    part.last_seen_seq = part.last_seen_seq.max(seen);
                }
                if let Some(ctx) = patch.ctx_fraction {
                    part.ctx_fraction = Some(ctx.clamp(0.0, 1.0));
                }
            }
        }
        if let Some(spent) = input.wake_spent {
            room.wake_spent = spent.max(0);
        }
        if let Some(read_seq) = input.read_seq {
            room.read_seq = room.read_seq.max(read_seq);
        }
        if let Some(archived) = input.archived {
            room.archived = archived;
        }
        if timeline_dirty {
            refresh_room_summary(room, &timeline, &members_snapshot);
        }
        room.updated_at = now;
    }

    if timeline_dirty {
        save_timeline_in(dir, &input.room_id, &timeline)?;
    }
    let updated = state.rooms[room_idx].clone();
    save_state_in(dir, &mut state)?;
    Ok(updated)
}

fn append_timeline_in(
    dir: &Path,
    input: TeamTimelineAppendInput,
) -> Result<TeamTimelineEntry, String> {
    let _guard = TEAM_LOCK.lock().map_err(|e| e.to_string())?;
    let mut state = load_state_in(dir)?;
    let members_snapshot = state.members.clone();
    let room = state
        .rooms
        .iter_mut()
        .find(|r| r.id == input.room_id)
        .ok_or_else(|| format!("找不到团队群聊：{}", input.room_id))?;

    let mut timeline = load_timeline_in(dir, &input.room_id)?;
    let now = now_millis();
    room.next_seq += 1;
    if input.author_kind == "user" {
        room.wake_spent = 0;
        room.read_seq = room.next_seq;
    }
    let entry = TeamTimelineEntry {
        id: format!("msg-{}", Uuid::new_v4().simple()),
        room_id: input.room_id.clone(),
        seq: room.next_seq,
        kind: input.kind,
        author_kind: input.author_kind,
        member_id: input.member_id,
        reply_to_id: input.reply_to_id,
        turn_message_id: input.turn_message_id,
        status: input.status,
        text: input.text,
        mentions: input.mentions,
        data: input.data.unwrap_or_else(|| json!({})),
        created_at: now,
        updated_at: now,
    };
    timeline.push(entry.clone());
    refresh_room_summary(room, &timeline, &members_snapshot);
    room.updated_at = now;
    save_timeline_in(dir, &input.room_id, &timeline)?;
    save_state_in(dir, &mut state)?;
    Ok(entry)
}

fn patch_timeline_in(
    dir: &Path,
    room_id: &str,
    entry_id: &str,
    patch: TeamTimelinePatch,
) -> Result<TeamTimelineEntry, String> {
    let _guard = TEAM_LOCK.lock().map_err(|e| e.to_string())?;
    let mut state = load_state_in(dir)?;
    let members_snapshot = state.members.clone();
    let room = state
        .rooms
        .iter_mut()
        .find(|r| r.id == room_id)
        .ok_or_else(|| format!("找不到团队群聊：{room_id}"))?;

    let mut timeline = load_timeline_in(dir, room_id)?;
    let entry = timeline
        .iter_mut()
        .find(|e| e.id == entry_id)
        .ok_or_else(|| format!("找不到时间线记录：{entry_id}"))?;

    let now = now_millis();
    if let Some(kind) = patch.kind {
        entry.kind = kind;
    }
    if let Some(status) = patch.status {
        entry.status = status;
    }
    if let Some(text) = patch.text {
        entry.text = text;
    }
    if let Some(data) = patch.data {
        if let (Some(existing_obj), Some(patch_obj)) = (entry.data.as_object_mut(), data.as_object())
        {
            for (k, v) in patch_obj {
                existing_obj.insert(k.clone(), v.clone());
            }
        } else {
            entry.data = data;
        }
    }
    entry.updated_at = now;
    let saved = entry.clone();
    refresh_room_summary(room, &timeline, &members_snapshot);
    room.updated_at = now;
    save_timeline_in(dir, room_id, &timeline)?;
    save_state_in(dir, &mut state)?;
    Ok(saved)
}

fn create_or_confirm_task_in(
    dir: &Path,
    input: TeamTaskCreateInput,
) -> Result<TeamTaskConfirmResult, String> {
    let _guard = TEAM_LOCK.lock().map_err(|e| e.to_string())?;
    let mut state = load_state_in(dir)?;
    let assignee = state
        .members
        .iter()
        .find(|m| m.id == input.assignee_member_id)
        .ok_or_else(|| format!("找不到指派成员：{}", input.assignee_member_id))?;
    if assignee.system_role.as_deref() == Some("captain") {
        return Err("Captain 仅负责全局协调与巡检，不能作为具体任务执行人".into());
    }

    let now = now_millis();
    let number = state.next_task_number;
    state.next_task_number += 1;
    let task_id = format!("task-{}", &Uuid::new_v4().simple().to_string()[..12]);
    let workspace_mode = input
        .workspace_mode
        .filter(|m| m == "worktree" || m == "local")
        .unwrap_or_else(|| "worktree".into());

    let mut updated_entry: Option<TeamTimelineEntry> = None;
    let mut origin_entry_id = input.draft_entry_id.clone();

    if let Some(ref room_id) = input.room_id {
        if let Some(room) = state.rooms.iter_mut().find(|r| &r.id == room_id) {
            if !room
                .participants
                .iter()
                .any(|p| p.member_id == input.assignee_member_id)
            {
                return Err("任务执行人必须是当前团队群聊的成员".into());
            }
            let mut timeline = load_timeline_in(dir, room_id)?;
            if let Some(ref draft_id) = input.draft_entry_id {
                let draft_row = timeline
                    .iter_mut()
                    .find(|e| &e.id == draft_id)
                    .ok_or_else(|| format!("找不到草案卡片：{draft_id}"))?;
                if draft_row.kind != "task_draft" {
                    return Err("该草案已确认或不是有效草案".into());
                }
                if draft_row
                    .data
                    .get("draft")
                    .and_then(|d| d.get("discarded"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
                {
                    return Err("已驳回的草案不可再次确认".into());
                }
                draft_row.kind = "task_card".into();
                draft_row.text = input.title.clone();
                draft_row.data["taskId"] = json!(task_id);
                draft_row.data["taskNumber"] = json!(number);
                draft_row.updated_at = now;
                updated_entry = Some(draft_row.clone());
            } else {
                room.next_seq += 1;
                let card = TeamTimelineEntry {
                    id: format!("msg-{}", Uuid::new_v4().simple()),
                    room_id: room_id.clone(),
                    seq: room.next_seq,
                    kind: "task_card".into(),
                    author_kind: if input.created_by_member.is_some() {
                        "member".into()
                    } else {
                        "user".into()
                    },
                    member_id: input.created_by_member.clone(),
                    reply_to_id: None,
                    turn_message_id: input.turn_message_id.clone(),
                    status: "done".into(),
                    text: input.title.clone(),
                    mentions: Vec::new(),
                    data: json!({
                        "taskId": task_id,
                        "taskNumber": number,
                    }),
                    created_at: now,
                    updated_at: now,
                };
                origin_entry_id = Some(card.id.clone());
                timeline.push(card.clone());
                updated_entry = Some(card);
            }
            refresh_room_summary(room, &timeline, &state.members);
            room.updated_at = now;
            save_timeline_in(dir, room_id, &timeline)?;
        }
    }

    let task = TeamTask {
        id: task_id,
        number,
        project_cwd: input.project_cwd,
        room_id: input.room_id,
        origin_entry_id,
        title: input.title.trim().to_string(),
        description: input.description,
        acceptance_criteria: input.acceptance_criteria,
        status: "in_progress".into(),
        created_by_member: input.created_by_member,
        assignee_member_id: input.assignee_member_id,
        workspace_mode,
        base_branch: input.base_branch.filter(|b| !b.trim().is_empty()),
        worktree_id: None,
        worktree_cwd: None,
        branch: None,
        task_session_path: None,
        external_wait_note: None,
        result_summary: None,
        steps: Vec::new(),
        comments: Vec::new(),
        group_wakes_spent: 0,
        archived: false,
        started_at: Some(now),
        finished_at: None,
        created_at: now,
        updated_at: now,
    };
    state.tasks.insert(0, task.clone());
    save_state_in(dir, &mut state)?;
    Ok(TeamTaskConfirmResult {
        task,
        entry: updated_entry,
    })
}

fn discard_draft_in(
    dir: &Path,
    room_id: &str,
    entry_id: &str,
) -> Result<TeamTimelineEntry, String> {
    let _guard = TEAM_LOCK.lock().map_err(|e| e.to_string())?;
    let mut state = load_state_in(dir)?;
    let members_snapshot = state.members.clone();
    let room = state
        .rooms
        .iter_mut()
        .find(|r| r.id == room_id)
        .ok_or_else(|| format!("找不到团队群聊：{room_id}"))?;
    let mut timeline = load_timeline_in(dir, room_id)?;
    let entry = timeline
        .iter_mut()
        .find(|e| e.id == entry_id)
        .ok_or_else(|| format!("找不到草案卡片：{entry_id}"))?;
    if entry.kind != "task_draft" {
        return Err("该卡片不是待确认草案".into());
    }
    let now = now_millis();
    if !entry.data["draft"].is_object() {
        entry.data["draft"] = json!({});
    }
    entry.data["draft"]["discarded"] = json!(true);
    entry.updated_at = now;
    let saved = entry.clone();
    refresh_room_summary(room, &timeline, &members_snapshot);
    room.updated_at = now;
    save_timeline_in(dir, room_id, &timeline)?;
    save_state_in(dir, &mut state)?;
    Ok(saved)
}

fn patch_task_in(dir: &Path, task_id: &str, patch: TeamTaskPatch) -> Result<TeamTask, String> {
    let _guard = TEAM_LOCK.lock().map_err(|e| e.to_string())?;
    let mut state = load_state_in(dir)?;
    let task = state
        .tasks
        .iter_mut()
        .find(|t| t.id == task_id)
        .ok_or_else(|| format!("找不到任务：{task_id}"))?;
    let now = now_millis();
    if let Some(title) = patch.title.filter(|s| !s.trim().is_empty()) {
        task.title = title.trim().to_string();
    }
    if let Some(description) = patch.description {
        task.description = description;
    }
    if let Some(status) = patch.status {
        if matches!(status.as_str(), "done" | "cancelled") && task.finished_at.is_none() {
            task.finished_at = Some(now);
        } else if status == "in_progress" && task.started_at.is_none() {
            task.started_at = Some(now);
        }
        task.status = status;
    }
    if let Some(wt_id) = patch.worktree_id {
        task.worktree_id = Some(wt_id);
    }
    if let Some(wt_cwd) = patch.worktree_cwd {
        task.worktree_cwd = Some(wt_cwd);
    }
    if let Some(branch) = patch.branch {
        task.branch = Some(branch);
    }
    if let Some(session_path) = patch.task_session_path {
        task.task_session_path = Some(session_path);
    }
    if let Some(wait_note) = patch.external_wait_note {
        task.external_wait_note = wait_note;
    }
    if let Some(summary) = patch.result_summary {
        task.result_summary = Some(summary);
    }
    if let Some(steps) = patch.steps {
        task.steps = steps;
    }
    if let Some(comment) = patch.comment {
        if !comment.text.trim().is_empty() {
            if comment.author_kind == "user" {
                task.group_wakes_spent = 0;
            }
            task.comments.push(TeamTaskComment {
                id: format!("c-{}", &Uuid::new_v4().simple().to_string()[..10]),
                author_kind: comment.author_kind,
                member_id: comment.member_id,
                text: comment.text.trim().to_string(),
                created_at: now,
            });
        }
    }
    if patch.increment_group_wake == Some(true) {
        task.group_wakes_spent += 1;
    }
    if patch.reset_group_wake == Some(true) {
        task.group_wakes_spent = 0;
    }
    if let Some(archived) = patch.archived {
        task.archived = archived;
    }
    task.updated_at = now;
    let saved = task.clone();
    save_state_in(dir, &mut state)?;
    Ok(saved)
}

fn captain_patrol_in(dir: &Path, watched_pr_count: Option<usize>) -> Result<TeamBootstrap, String> {
    let _guard = TEAM_LOCK.lock().map_err(|e| e.to_string())?;
    let mut state = load_state_in(dir)?;
    let now = now_millis();
    let mut newly_archived = 0usize;
    for task in &mut state.tasks {
        if !task.archived && matches!(task.status.as_str(), "done" | "cancelled") {
            task.archived = true;
            task.updated_at = now;
            newly_archived += 1;
        }
    }
    state.captain.archived_count += newly_archived;
    if let Some(pr_count) = watched_pr_count {
        state.captain.watched_pr_count = pr_count;
    }
    state.captain.last_patrol_at = Some(now);
    state.captain.headline = "巡检正常".into();
    save_state_in(dir, &mut state)?;
    Ok(bootstrap_from(state))
}

/* ------------------------------ Tauri Commands ------------------------------ */

#[tauri::command]
pub async fn team_bootstrap(app: AppHandle) -> Result<TeamBootstrap, String> {
    let dir = team_dir(&app)?;
    bootstrap_in(&dir)
}

#[tauri::command]
pub async fn team_member_upsert(
    app: AppHandle,
    member: TeamMemberUpsert,
) -> Result<TeamMember, String> {
    let dir = team_dir(&app)?;
    upsert_member_in(&dir, member)
}

#[tauri::command]
pub async fn team_member_delete(app: AppHandle, member_id: String) -> Result<TeamBootstrap, String> {
    let dir = team_dir(&app)?;
    delete_member_in(&dir, &member_id)
}

#[tauri::command]
pub async fn team_room_get(app: AppHandle, room_id: String) -> Result<TeamRoomDetail, String> {
    let dir = team_dir(&app)?;
    get_room_in(&dir, &room_id)
}

#[tauri::command]
pub async fn team_room_create_or_upgrade(
    app: AppHandle,
    input: TeamRoomCreateInput,
) -> Result<TeamRoomDetail, String> {
    let dir = team_dir(&app)?;
    create_or_upgrade_room_in(&dir, input)
}

#[tauri::command]
pub async fn team_room_update(
    app: AppHandle,
    input: TeamRoomUpdateInput,
) -> Result<TeamRoom, String> {
    let dir = team_dir(&app)?;
    update_room_in(&dir, input)
}

#[tauri::command]
pub async fn team_timeline_append(
    app: AppHandle,
    entry: TeamTimelineAppendInput,
) -> Result<TeamTimelineEntry, String> {
    let dir = team_dir(&app)?;
    append_timeline_in(&dir, entry)
}

#[tauri::command]
pub async fn team_timeline_patch(
    app: AppHandle,
    room_id: String,
    entry_id: String,
    patch: TeamTimelinePatch,
) -> Result<TeamTimelineEntry, String> {
    let dir = team_dir(&app)?;
    patch_timeline_in(&dir, &room_id, &entry_id, patch)
}

#[tauri::command]
pub async fn team_task_create_or_confirm(
    app: AppHandle,
    input: TeamTaskCreateInput,
) -> Result<TeamTaskConfirmResult, String> {
    let dir = team_dir(&app)?;
    create_or_confirm_task_in(&dir, input)
}

#[tauri::command]
pub async fn team_draft_discard(
    app: AppHandle,
    room_id: String,
    entry_id: String,
) -> Result<TeamTimelineEntry, String> {
    let dir = team_dir(&app)?;
    discard_draft_in(&dir, &room_id, &entry_id)
}

#[tauri::command]
pub async fn team_task_patch(
    app: AppHandle,
    task_id: String,
    patch: TeamTaskPatch,
) -> Result<TeamTask, String> {
    let dir = team_dir(&app)?;
    patch_task_in(&dir, &task_id, patch)
}

#[tauri::command]
pub async fn team_captain_patrol(
    app: AppHandle,
    watched_pr_count: Option<usize>,
) -> Result<TeamBootstrap, String> {
    let dir = team_dir(&app)?;
    captain_patrol_in(&dir, watched_pr_count)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seeds_default_roster_and_upgrades_single_session_in_place() {
        let dir = tempfile::tempdir().unwrap();
        let boot = bootstrap_in(dir.path()).unwrap();
        assert_eq!(boot.members.len(), 4);
        assert!(boot.members.iter().any(|m| m.id == "neon"));
        assert!(boot.members.iter().any(|m| m.id == "hydrogen"));
        assert!(boot.members.iter().any(|m| m.id == "golden-cat"));
        assert!(boot.members.iter().any(|m| m.system_role.as_deref() == Some("captain")));

        // Upgrade an existing single session `.jsonl` to a 3-member team room.
        let detail = create_or_upgrade_room_in(
            dir.path(),
            TeamRoomCreateInput {
                project_cwd: "/repo/orbit".into(),
                name: "orbit".into(),
                kind: Some("group".into()),
                origin_session_path: Some("/sessions/s1.jsonl".into()),
                steward_member_id: Some("neon".into()),
                member_ids: vec!["neon".into(), "hydrogen".into(), "golden-cat".into()],
                initial_timeline: vec![
                    TeamTimelineSeed {
                        author_kind: "user".into(),
                        member_id: None,
                        text: "先把无冲突 PR 合并".into(),
                        created_at: Some(1000),
                    },
                    TeamTimelineSeed {
                        author_kind: "member".into(),
                        member_id: Some("neon".into()),
                        text: "好的，正在核查 PR 列表。".into(),
                        created_at: Some(1005),
                    },
                ],
            },
        )
        .unwrap();

        assert_eq!(detail.timeline.len(), 2);
        assert_eq!(detail.room.steward_member_id.as_deref(), Some("neon"));
        let neon = detail
            .room
            .participants
            .iter()
            .find(|p| p.member_id == "neon")
            .unwrap();
        // Neon keeps the origin `.jsonl` and has `last_seen_seq == 2`!
        assert_eq!(neon.pi_session_path.as_deref(), Some("/sessions/s1.jsonl"));
        assert_eq!(neon.last_seen_seq, 2);
        // Hydrogen starts lazy (no process/session yet, `last_seen_seq == 0`).
        let hydrogen = detail
            .room
            .participants
            .iter()
            .find(|p| p.member_id == "hydrogen")
            .unwrap();
        assert!(hydrogen.pi_session_path.is_none());
        assert_eq!(hydrogen.last_seen_seq, 0);

        // Calling upgrade again on the same `origin_session_path` returns the exact same room!
        let again = create_or_upgrade_room_in(
            dir.path(),
            TeamRoomCreateInput {
                project_cwd: "/repo/orbit".into(),
                name: "orbit".into(),
                kind: None,
                origin_session_path: Some("/sessions/s1.jsonl".into()),
                steward_member_id: None,
                member_ids: vec![],
                initial_timeline: vec![],
            },
        )
        .unwrap();
        assert_eq!(again.room.id, detail.room.id);
    }

    #[test]
    fn draft_confirmation_transforms_card_and_captain_patrol_archives_done_tasks() {
        let dir = tempfile::tempdir().unwrap();
        let detail = create_or_upgrade_room_in(
            dir.path(),
            TeamRoomCreateInput {
                project_cwd: "/repo/eta".into(),
                name: "eta".into(),
                kind: Some("group".into()),
                origin_session_path: None,
                steward_member_id: Some("neon".into()),
                member_ids: vec!["neon".into(), "hydrogen".into()],
                initial_timeline: vec![],
            },
        )
        .unwrap();

        let draft = append_timeline_in(
            dir.path(),
            TeamTimelineAppendInput {
                room_id: detail.room.id.clone(),
                kind: "task_draft".into(),
                author_kind: "member".into(),
                member_id: Some("neon".into()),
                reply_to_id: None,
                turn_message_id: Some("turn-1".into()),
                status: "done".into(),
                text: "解冲突并合并 stacked PR #1322 与 #1323".into(),
                mentions: vec![],
                data: Some(json!({
                    "draft": {
                        "title": "解冲突并合并 stacked PR #1322 与 #1323",
                        "assigneeMemberId": "hydrogen",
                        "workspaceMode": "worktree"
                    }
                })),
            },
        )
        .unwrap();

        let boot_pending = bootstrap_in(dir.path()).unwrap();
        assert_eq!(boot_pending.captain.pending_approval_count, 1);

        // Confirm draft -> transforms into `task_card` #801 assigned to Hydrogen!
        let confirmed = create_or_confirm_task_in(
            dir.path(),
            TeamTaskCreateInput {
                project_cwd: "/repo/eta".into(),
                room_id: Some(detail.room.id.clone()),
                draft_entry_id: Some(draft.id.clone()),
                turn_message_id: Some("turn-1".into()),
                title: "解冲突并合并 stacked PR #1322 与 #1323".into(),
                description: "Rebase #1322 and #1323 onto squashed main".into(),
                acceptance_criteria: vec!["cargo test passes".into()],
                created_by_member: Some("neon".into()),
                assignee_member_id: "hydrogen".into(),
                workspace_mode: Some("worktree".into()),
                base_branch: Some("main".into()),
            },
        )
        .unwrap();

        assert_eq!(confirmed.task.number, 801);
        assert_eq!(confirmed.entry.as_ref().unwrap().kind, "task_card");
        assert!(create_or_confirm_task_in(
            dir.path(),
            TeamTaskCreateInput {
                project_cwd: "/repo/eta".into(),
                room_id: Some(detail.room.id.clone()),
                draft_entry_id: None,
                turn_message_id: None,
                title: "Invalid Captain assignment".into(),
                description: "...".into(),
                acceptance_criteria: vec![],
                created_by_member: None,
                assignee_member_id: "captain".into(),
                workspace_mode: None,
                base_branch: None,
            }
        )
        .is_err());

        // Move task to `done`, run Captain patrol -> auto-archived!
        patch_task_in(
            dir.path(),
            &confirmed.task.id,
            TeamTaskPatch {
                title: None,
                description: None,
                status: Some("done".into()),
                worktree_id: None,
                worktree_cwd: None,
                branch: None,
                task_session_path: None,
                external_wait_note: None,
                result_summary: Some("已合并".into()),
                steps: None,
                comment: None,
                increment_group_wake: None,
                reset_group_wake: None,
                archived: None,
            },
        )
        .unwrap();

        let patrolled = captain_patrol_in(dir.path(), Some(17)).unwrap();
        assert_eq!(patrolled.captain.archived_count, 1);
        assert_eq!(patrolled.captain.watched_pr_count, 17);
        assert!(patrolled.tasks[0].archived);
    }
}
