//! Real-Time Multimodal Live Engine + Native CoreAudio/WinMM Voice Session Controller
//! modeled 1:1 on Freefall (`live/{agent,gemini,interactions,openai,qwen,resolve}.py`
//! and `providers/gemini_live.py`).
//!
//! Two seamlessly unified native voice modes (ZERO WKWebView audio!):
//! 1. **True Multimodal Live (`desktop_live_start`)**:
//!    Persistent WebSocket directly to Gemini Full-Duplex (`gemini-live-duplex-1`),
//!    Gemini Live (`gemini-live-1` / `gemini-4-live` / `gemini-2.5-flash-native-audio`),
//!    OpenAI Realtime (`gpt-realtime-2.1`), or Qwen Omni Realtime (experimental):
//!    - Continuous 24 kHz / 16 kHz PCM audio stream from CoreAudio/WinMM (`desktop_audio`)
//!    - Freefall `diff_box` luma-grid change-gated screen stream (`FrameGate::diff_grids`):
//!      immediate Frame-0 on connect, idle 3.0 s / active `max_fps` / **2.0 s post-action burst**,
//!      OpenAI Realtime changed-region crop + rebase chain (`keep_images = 2`), password-hold safe,
//!      and 60 s idle keepalive
//!    - Transparent WebSocket reconnect / session resumption (`sessionResumption` + `goAway` rotation
//!      for Gemini Bidi, `interaction.connect` for Gemini Full-Duplex) + HTTP CONNECT proxy support
//!    - Real-time tool calling (`act`, `find`, `check`, `draw`, `say`, `task(delegate|add|status|stop)`)
//!      with 3-tier semantic `@"target"` `Resolver`:
//!      1) AX fuzzy + role + ordinal + transient-layer-first with event-driven FrameRing retry (~1 ms)
//!      2) Text-only Gemini Decisions API `ax+choice` over reading-order numbered AX elements (~120 ms)
//!      3) Full 4-protocol Vision Grounder on the user's configured planner model
//!    - Server-VAD + `toolCallCancellation` + Full-Duplex active `_barge_in()` + `_spoken_stop()`
//!      + `<10 ms` native audio `flush_player()`
//! 2. **Native CoreAudio/WinMM PTT & Hands-Free VAD (`desktop_native_voice_*`)**:
//!    Runs 100% in native Rust audio + Freefall `EnergyVad` (320 ms pre-roll, 250 ms
//!    speculative Early-STT, 500 ms hangover, fan noise escape) + `speech.rs` STT.

use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_tungstenite::tungstenite::Message;

use crate::desktop_agent::{self, AxElementItem, DesktopAgentRunRequest};
use crate::desktop_audio::{self, EnergyVad, VadEvent, CHUNK_SAMPLES, WIRE_SAMPLE_RATE};
use crate::desktop_capture::{self, CapturedDesktopFrame, FrameGate};
use crate::native_overlay::{self, BuddyState, DesktopMode, Rect2};
use crate::speech;

pub const LIVE_EVENT: &str = "orbit:desktop-live-event";
const RAW_TOLERANCE_PX: f64 = 16.0;
const ACT_LINE_LIMIT: usize = 12;
const BARGED_IN_ERR: &str = "stopped: the user started talking over you";
const HEARD_STOP_ERR: &str = "refused: the user said stop; nothing runs until they ask again";
const QUEUED_AFTER_DENY_ERR: &str = "skipped: an earlier action was denied, so this one did not run";

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveStatusEvent {
    pub kind: String, // "state" | "transcript" | "activity" | "tool" | "error" | "mic_stall"
    pub active: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub final_flag: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveStartRequest {
    pub provider_spec: String,
    #[serde(default)]
    pub speak: Option<bool>,
    #[serde(default)]
    pub voice: Option<String>,
    #[serde(default)]
    pub mode: Option<DesktopMode>,
    #[serde(default)]
    pub confirm_risky: Option<bool>,
    #[serde(default)]
    pub planner_provider: Option<String>,
    #[serde(default)]
    pub planner_model: Option<String>,
    #[serde(default)]
    pub headphone_barge_in: Option<bool>,
    #[serde(default)]
    pub decider_mode: Option<String>,
    #[serde(default)]
    pub capture_scope: Option<String>,
    #[serde(default)]
    pub target_app_pid: Option<i32>,
    #[serde(default)]
    pub target_app_name: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeVoiceConfig {
    /// `"live-vad"` (hands-free VAD -> STT -> planner) or `"ptt"` (hold-to-talk).
    pub kind: String,
    #[serde(default)]
    pub stt_mode: Option<String>,
    #[serde(default)]
    pub early_transcribe: Option<bool>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub mode: Option<DesktopMode>,
    #[serde(default)]
    pub speak_replies: Option<bool>,
    #[serde(default)]
    pub tts_mode: Option<String>,
    #[serde(default)]
    pub tts_voice: Option<String>,
    #[serde(default)]
    pub tts_rate: Option<f64>,
    #[serde(default)]
    pub confirm_risky: Option<bool>,
    #[serde(default)]
    pub confirm_timeout_secs: Option<f64>,
    #[serde(default)]
    pub action_speed: Option<String>,
    #[serde(default)]
    pub use_ax_elements: Option<bool>,
    #[serde(default)]
    pub fast_thinking_off: Option<bool>,
    #[serde(default)]
    pub headphone_barge_in: Option<bool>,
    #[serde(default)]
    pub decider_mode: Option<String>,
    #[serde(default)]
    pub capture_scope: Option<String>,
    #[serde(default)]
    pub target_app_pid: Option<i32>,
    #[serde(default)]
    pub target_app_name: Option<String>,
}

// ============================================================================
// 3-Tier Semantic Target Resolver (`@"Search button"`, `@"第二个结果"`, `@t1`)
// ============================================================================

#[derive(Clone, Debug)]
pub struct ResolvedTarget {
    pub x: f64,
    pub y: f64,
    pub label: String,
    pub via: String,
}

fn target_words(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    for ch in s.to_lowercase().chars() {
        if ch.is_ascii_alphanumeric() {
            cur.push(ch);
        } else {
            if !cur.is_empty() {
                let w = if cur.len() > 3 && cur.ends_with('s') && !cur.ends_with("ss") {
                    cur[..cur.len() - 1].to_string()
                } else {
                    cur.clone()
                };
                out.push(w);
                cur.clear();
            }
            if ('\u{4E00}'..='\u{9FFF}').contains(&ch) {
                out.push(ch.to_string());
            }
        }
    }
    if !cur.is_empty() {
        let w = if cur.len() > 3 && cur.ends_with('s') && !cur.ends_with("ss") {
            cur[..cur.len() - 1].to_string()
        } else {
            cur
        };
        out.push(w);
    }
    out
}

fn parse_ordinal(target: &str) -> Option<isize> {
    let low = target.to_ascii_lowercase();
    for (pat, ord) in [
        ("first", 1), ("1st", 1), ("第一个", 1), ("第一条", 1), ("第一项", 1),
        ("second", 2), ("2nd", 2), ("第二个", 2), ("第二条", 2), ("第二项", 2),
        ("third", 3), ("3rd", 3), ("第三个", 3), ("第三条", 3), ("第三项", 3),
        ("fourth", 4), ("4th", 4), ("第四个", 4), ("第四条", 4),
        ("fifth", 5), ("5th", 5), ("第五个", 5), ("第五条", 5),
        ("sixth", 6), ("6th", 6), ("第六个", 6),
        ("last", -1), ("最后一个", -1), ("最后一条", -1), ("最后一项", -1),
    ] {
        if low.contains(pat) {
            return Some(ord);
        }
    }
    None
}

fn role_hint_matches(target: &str, role: &str) -> Option<bool> {
    let low = target.to_ascii_lowercase();
    let wants_field = ["field", "input", "box", "textbox", "searchbox", "bar", "search", "输入框", "搜索框", "文本框", "地址栏"]
        .iter()
        .any(|w| low.contains(w));
    let wants_btn = ["button", "btn", "checkbox", "按钮", "复选框"].iter().any(|w| low.contains(w));
    let wants_tab = ["tab", "标签"].iter().any(|w| low.contains(w));
    let wants_link = ["link", "链接"].iter().any(|w| low.contains(w));
    let wants_menu = ["menu", "菜单"].iter().any(|w| low.contains(w));
    if !wants_field && !wants_btn && !wants_tab && !wants_link && !wants_menu {
        return None;
    }
    let matched = (wants_field && matches!(role, "text_field" | "text_area" | "combo_box" | "search_field"))
        || (wants_btn && matches!(role, "button" | "menu_item" | "menu_button" | "check_box" | "radio_button" | "switch" | "link"))
        || (wants_tab && matches!(role, "tab" | "radio_button"))
        || (wants_link && role == "link")
        || (wants_menu && matches!(role, "menu_item" | "menu_button" | "popup_button" | "menu_bar_item"));
    Some(matched)
}

/// Tier-1 Freefall AX fuzzy + role + ordinal + transient-layer-first matcher (0 ms, free).
pub fn match_ax_target(target: &str, elements: &[AxElementItem]) -> Option<ResolvedTarget> {
    if elements.is_empty() || target.trim().is_empty() {
        return None;
    }
    const STOP: &[&str] = &[
        "the", "a", "an", "on", "in", "of", "to", "at", "for", "please", "that", "this", "it",
        "one", "item", "element", "named", "called", "labeled", "with", "list", "page", "screen",
        "window", "click", "open", "press", "tap", "button", "field", "box", "input", "textbox",
        "searchbox", "bar", "link", "checkbox", "tab", "menu", "first", "second", "third", "fourth",
        "fifth", "sixth", "last", "1st", "2nd", "3rd", "4th", "5th", "6th",
        "的", "个", "条", "项", "按", "钮", "框", "第", "一", "二", "三", "四", "五", "六",
    ];
    let ordinal = parse_ordinal(target);
    let toks: Vec<String> = target_words(target)
        .into_iter()
        .filter(|t| !STOP.contains(&t.as_str()))
        .collect();

    let mut scored: Vec<(f64, &AxElementItem)> = Vec::new();
    for el in elements {
        if el.pw <= 0.0 || el.ph <= 0.0 {
            continue;
        }
        let cw = target_words(&el.name);
        let mut s = if toks.is_empty() {
            if role_hint_matches(target, &el.role) == Some(true) {
                0.65
            } else {
                0.0
            }
        } else {
            let hits = toks
                .iter()
                .filter(|w| {
                    cw.iter()
                        .any(|x| x == *w || (x.len() > 2 && (x.starts_with(w.as_str()) || w.starts_with(x.as_str()))))
                })
                .count();
            hits as f64 / toks.len() as f64
        };
        if let Some(rm) = role_hint_matches(target, &el.role) {
            if rm {
                s = (s + 0.3).min(1.0);
            } else {
                s *= 0.5;
            }
        }
        if el.role == "static_text" {
            s *= 0.8;
        }
        if s >= 0.48 {
            scored.push((s, el));
        }
    }
    if scored.is_empty() {
        return None;
    }
    let best = scored.iter().map(|(s, _)| *s).fold(0.0f64, f64::max);
    let chosen = if let Some(ord) = ordinal {
        let mut group: Vec<&AxElementItem> = scored
            .into_iter()
            .filter(|(s, _)| *s >= best - 0.15)
            .map(|(_, e)| e)
            .collect();
        // Freefall `resolve.py:180-187`: keep the most common role in the matched group
        // so rows of results win over a heading that shares the same words.
        let mut role_counts: HashMap<&str, usize> = HashMap::new();
        for e in &group {
            *role_counts.entry(e.role.as_str()).or_insert(0) += 1;
        }
        if let Some((&dominant_role, _)) = role_counts.iter().max_by_key(|(&r, &cnt)| {
            (cnt, usize::from(r != "static_text"))
        }) {
            let filtered: Vec<&AxElementItem> = group
                .iter()
                .copied()
                .filter(|e| e.role == dominant_role)
                .collect();
            if !filtered.is_empty() {
                group = filtered;
            }
        }
        group.sort_by(|a, b| {
            let ra = (a.py / 8.0).round() as i32;
            let rb = (b.py / 8.0).round() as i32;
            ra.cmp(&rb).then_with(|| a.px.total_cmp(&b.px))
        });
        if ord == -1 {
            group.last().copied()?
        } else {
            group.get((ord - 1).max(0) as usize).copied()?
        }
    } else {
        // Equal scores: transient overlay (`layer.is_some()`) wins, then higher on screen
        scored
            .into_iter()
            .max_by(|(sa, ea), (sb, eb)| {
                sa.total_cmp(sb)
                    .then_with(|| ea.layer.is_some().cmp(&eb.layer.is_some()))
                    .then_with(|| eb.py.total_cmp(&ea.py))
            })?
            .1
    };

    Some(ResolvedTarget {
        x: chosen.px + chosen.pw * 0.5,
        y: chosen.py + chosen.ph * 0.5,
        label: chosen.name.clone(),
        via: "ax".into(),
    })
}

/// Tier-2 Freefall `ax+choice` Resolver (`live/resolve.py:_choose`):
/// asks Google's zero-output-token Decisions API to pick from the reading-order AX table (~120 ms).
async fn resolve_ax_via_choice(target: &str, elements: &[AxElementItem]) -> Option<ResolvedTarget> {
    let mut usable: Vec<&AxElementItem> = elements
        .iter()
        .filter(|e| e.pw > 0.0 && e.ph > 0.0 && !e.name.trim().is_empty())
        .collect();
    if usable.is_empty() {
        return None;
    }
    usable.sort_by(|a, b| {
        let ra = (a.py / 8.0).round() as i32;
        let rb = (b.py / 8.0).round() as i32;
        ra.cmp(&rb).then_with(|| a.px.total_cmp(&b.px))
    });
    usable.truncate(40);
    let options: Vec<String> = usable
        .iter()
        .enumerate()
        .map(|(i, e)| {
            if let Some(layer) = &e.layer {
                format!("{}. {} '{}' [{}]", i + 1, e.role, e.name, layer)
            } else {
                format!("{}. {} '{}'", i + 1, e.role, e.name)
            }
        })
        .collect();
    let (idx, _prob, via) = desktop_agent::decide_ax_choice(target, &options).await?;
    let chosen = usable.get(idx)?;
    Some(ResolvedTarget {
        x: chosen.px + chosen.pw * 0.5,
        y: chosen.py + chosen.ph * 0.5,
        label: chosen.name.clone(),
        via,
    })
}

/// Tier-3 Vision Grounder (`live/resolve.py:ProviderGrounder`):
/// delegates to `desktop_agent::single_shot_vision` so ALL 4 protocols (including
/// GitHub Copilot OAuth, Google Gemini 3.x/4, Anthropic, OpenAI Responses/Completions) work seamlessly!
async fn ground_target_with_vlm(
    target: &str,
    frame: &CapturedDesktopFrame,
    planner_provider: Option<&str>,
    planner_model: Option<&str>,
) -> Option<ResolvedTarget> {
    let caps = desktop_agent::discover_capabilities();
    let provider = planner_provider
        .map(str::trim)
        .filter(|s| !s.is_empty() && !desktop_agent::is_excluded_provider(s))
        .unwrap_or(&caps.default_provider);
    let model = planner_model
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&caps.default_model);
    let coord_space = desktop_agent::CoordSpace::for_model(provider, model);
    let units = match coord_space {
        desktop_agent::CoordSpace::Norm1000 => {
            "on a 0-1000 grid (0 0 top-left, 1000 1000 bottom-right)".to_string()
        }
        desktop_agent::CoordSpace::Pixels => {
            format!("in screenshot pixels ({}x{})", frame.width, frame.height)
        }
    };
    let prompt = format!(
        "Click the center of: {target}.\nReply with exactly one line `click X Y` {units}, or `say \"not found\"` if it is not visible."
    );
    let jpeg_b64 = base64::engine::general_purpose::STANDARD.encode(&frame.jpeg);
    let reply = tokio::time::timeout(
        Duration::from_secs(15),
        desktop_agent::single_shot_vision(
            provider,
            model,
            "You are a GUI grounding model. Output one command line only.",
            &prompt,
            &jpeg_b64,
            120,
        ),
    )
    .await
    .ok()?
    .ok()?;

    for line in reply.lines() {
        let Some(cmd) = desktop_agent::parse_command_line_with_elements(line, &[]) else {
            continue;
        };
        if let Some((x, y)) = command_first_point(&cmd) {
            let (px, py) = match coord_space {
                desktop_agent::CoordSpace::Norm1000 => (
                    (x / 1000.0).clamp(0.0, 1.0) * f64::from(frame.width),
                    (y / 1000.0).clamp(0.0, 1.0) * f64::from(frame.height),
                ),
                desktop_agent::CoordSpace::Pixels => (x, y),
            };
            return Some(ResolvedTarget {
                x: px,
                y: py,
                label: target.to_string(),
                via: format!("grounder:{provider}/{model}"),
            });
        }
    }
    None
}

fn command_first_point(cmd: &desktop_agent::Command) -> Option<(f64, f64)> {
    use desktop_agent::Command;
    match cmd {
        Command::Click { x, y, .. }
        | Command::Double { x, y }
        | Command::Focus { x, y }
        | Command::TypeAt { x, y, .. }
        | Command::Move { x, y }
        | Command::Scroll { x, y, .. } => Some((*x, *y)),
        Command::Drag { x1, y1, .. } => Some((*x1, *y1)),
        _ => None,
    }
}

fn command_pointer_points(cmd: &desktop_agent::Command) -> Vec<(f64, f64)> {
    use desktop_agent::Command;
    match cmd {
        Command::Click { x, y, .. }
        | Command::Double { x, y }
        | Command::Focus { x, y }
        | Command::TypeAt { x, y, .. }
        | Command::Move { x, y }
        | Command::Scroll { x, y, .. } => vec![(*x, *y)],
        Command::Drag { x1, y1, x2, y2 } => vec![(*x1, *y1), (*x2, *y2)],
        _ => vec![],
    }
}

async fn collect_ax_for_frame(frame: &CapturedDesktopFrame) -> Vec<AxElementItem> {
    let f = frame.clone();
    tokio::task::spawn_blocking(move || {
        desktop_agent::frontmost_app_info()
            .and_then(|(app_n, pid)| pid.map(|p| desktop_agent::collect_ax_elements_for_frame(p, &app_n, &f)))
            .unwrap_or_default()
    })
    .await
    .unwrap_or_default()
}

/// Full 3-tier Freefall `Resolver.find(target, wait_s)`:
/// 1. AX fuzzy + role + ordinal + transient-layer-first with event-driven FrameRing retry (up to `wait_s`).
/// 2. Text-only Gemini Decisions API `ax+choice` over numbered reading-order AX elements.
/// 3. Full 4-protocol Vision Grounder on the newest frame.
async fn resolve_target_3tier(
    target: &str,
    wait_s: f64,
    planner_provider: Option<&str>,
    planner_model: Option<&str>,
) -> Option<(ResolvedTarget, Arc<CapturedDesktopFrame>, Vec<AxElementItem>)> {
    let ring = desktop_capture::shared_ring();
    let deadline = Instant::now() + Duration::from_secs_f64(wait_s.max(0.0));
    let (latest_frame, latest_ax) = loop {
        let (seq_before, _) = ring.stats();
        let frame = if let Some(f) = ring.newest() {
            f
        } else {
            match tokio::task::spawn_blocking(|| {
                desktop_capture::grab_fresh_frame(Duration::from_millis(350))
            })
            .await
            .ok()
            .and_then(Result::ok)
            {
                Some(f) => f,
                None => return None,
            }
        };
        let ax = collect_ax_for_frame(&frame).await;
        if let Some(hit) = match_ax_target(target, &ax) {
            return Some((hit, frame, ax));
        }
        let Some(rem) = deadline.checked_duration_since(Instant::now()) else {
            break (frame, ax);
        };
        let poll = rem.min(Duration::from_millis(250));
        // Wake early if a changed frame arrives while waiting!
        let _ = ring.wait_for_seq(seq_before, poll).await;
    };

    let frame = latest_frame;

    // Tier 2: Freefall `ax+choice` via zero-output-token Decisions API (text-only)
    if !latest_ax.is_empty() {
        if let Some(hit) = resolve_ax_via_choice(target, &latest_ax).await {
            return Some((hit, frame, latest_ax));
        }
    }

    // Tier 3: Vision Grounder on newest frame using user's planner model
    let ground_frame = ring.newest().unwrap_or(frame);
    let hit = ground_target_with_vlm(target, &ground_frame, planner_provider, planner_model).await?;
    Some((hit, ground_frame, latest_ax))
}

/// Fast visual yes/no verifier powering the Live `check(question)` tool (Freefall `live/agent.py:745-760`).
async fn verify_screen_check(
    question: &str,
    frame: &CapturedDesktopFrame,
    planner_provider: Option<&str>,
    planner_model: Option<&str>,
) -> Value {
    let frontmost = desktop_agent::frontmost_app_info()
        .map(|(n, _)| n)
        .unwrap_or_default();
    let ctx = if frontmost.is_empty() {
        "Current desktop screen.".to_string()
    } else {
        format!("Current desktop screen. Active app: {frontmost}.")
    };
    match tokio::time::timeout(
        Duration::from_secs(10),
        desktop_agent::decide_predicate(question, &ctx, frame, planner_provider, planner_model),
    )
    .await
    {
        Ok(Some((prob, via, detail))) => {
            let yes = prob >= 0.5;
            json!({
                "ok": true,
                "yes": yes,
                "answer": if yes { "yes" } else { "no" },
                "probability": (prob * 100.0).round() / 100.0,
                "via": via,
                "detail": detail,
                "frontmostApp": frontmost
            })
        }
        Ok(None) => json!({ "ok": false, "error": "no answer", "frontmostApp": frontmost }),
        Err(_) => json!({ "ok": false, "error": "verifier timed out", "frontmostApp": frontmost }),
    }
}

/// Resolve `@"target"` or `@tN` tokens inside a Live command line into frame pixel coords,
/// and enforce Freefall's `RAW_TOLERANCE_PX = 16` raw-coordinate guard.
async fn resolve_semantic_line(
    line: &str,
    refs: &Mutex<HashMap<String, ResolvedTarget>>,
    planner_provider: Option<&str>,
    planner_model: Option<&str>,
    is_draw: bool,
) -> Result<(String, Arc<CapturedDesktopFrame>, Vec<AxElementItem>), String> {
    static REF_RE: OnceLock<regex::Regex> = OnceLock::new();
    let re = REF_RE.get_or_init(|| {
        regex::Regex::new(r#"@(?:"([^"]+)"|'([^']+)'|(t\d+)\b)"#).unwrap()
    });

    let ring = desktop_capture::shared_ring();
    let matches: Vec<(String, Option<String>, Option<String>)> = re
        .captures_iter(line)
        .map(|c| {
            let full = c.get(0).map(|m| m.as_str().to_string()).unwrap_or_default();
            let desc = c.get(1).or_else(|| c.get(2)).map(|m| m.as_str().to_string());
            let ref_id = c.get(3).map(|m| m.as_str().to_string());
            (full, desc, ref_id)
        })
        .collect();

    let mut out = line.to_string();
    let mut frame_used: Option<Arc<CapturedDesktopFrame>> = None;
    let mut ax_used: Vec<AxElementItem> = Vec::new();

    for (full, desc, ref_id) in matches {
        let found = if let Some(d) = desc {
            let Some((hit, frame, ax)) =
                resolve_target_3tier(&d, 1.0, planner_provider, planner_model).await
            else {
                return Err(format!("could not find \"{d}\" on screen"));
            };
            frame_used = Some(frame);
            ax_used = ax;
            if let Ok(mut map) = refs.lock() {
                let key = format!("t{}", map.len() + 1);
                map.insert(key, hit.clone());
            }
            hit
        } else if let Some(rid) = ref_id {
            let hit = refs.lock().ok().and_then(|m| m.get(&rid).cloned());
            let Some(hit) = hit else {
                return Err(format!("unknown ref {rid}"));
            };
            hit
        } else {
            continue;
        };
        let coords = format!("{} {}", found.x.round() as i32, found.y.round() as i32);
        out = out.replacen(&full, &coords, 1);
    }

    // Fast-path: for non-ref lines (type, press, wait, open, clear), avoid blocking grab_fresh_frame + AX walk!
    let frame = match frame_used {
        Some(f) => f,
        None => match ring.newest() {
            Some(f) => f,
            None => tokio::task::spawn_blocking(|| {
                desktop_capture::grab_fresh_frame(Duration::from_millis(350))
            })
            .await
            .map_err(|e| e.to_string())??,
        },
    };

    // Freefall raw-coordinate guard (`live/agent.py:657-668`): pointer lines in `act` must come
    // from `@"description"` or a `find` ref (within 16 px), never invented coordinates.
    if !is_draw {
        if let Some(cmd) = desktop_agent::parse_command_line_with_elements(&out, &ax_used) {
            let pts = command_pointer_points(&cmd);
            if !pts.is_empty() {
                let known: Vec<(f64, f64)> = refs
                    .lock()
                    .ok()
                    .map(|m| m.values().map(|r| (r.x, r.y)).collect())
                    .unwrap_or_default();
                for (px, py) in pts {
                    let near = known.iter().any(|&(rx, ry)| {
                        (rx - px).abs() <= RAW_TOLERANCE_PX && (ry - py).abs() <= RAW_TOLERANCE_PX
                    });
                    if !near {
                        return Err(format!(
                            "\"{line}\": use @\"description\" or a find ref, not raw coordinates"
                        ));
                    }
                }
            }
        }
    }

    Ok((out, frame, ax_used))
}

// ============================================================================
// Persistent Multimodal Live WebSocket Session (Gemini / Duplex / OpenAI / Qwen)
// ============================================================================

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum LiveProtocol {
    GeminiBidi,
    GeminiDuplex,
    OpenAIRealtime,
    ElevenLabsLive,
    RimePrism,
    QwenRealtime,
}

impl LiveProtocol {
    fn parse(spec: &str) -> (Self, String) {
        let (vendor, model) = spec
            .split_once(':')
            .map(|(v, m)| (v.trim().to_ascii_lowercase(), m.trim().to_string()))
            .unwrap_or_else(|| ("gemini-live".into(), spec.trim().to_string()));
        match vendor.as_str() {
            "gemini-duplex" => (
                Self::GeminiDuplex,
                if model.is_empty() { "gemini-live-duplex-1".into() } else { model },
            ),
            "openai-realtime" | "openai" | "realtime" => (
                Self::OpenAIRealtime,
                if model.is_empty() { "gpt-realtime-2.1".into() } else { model },
            ),
            "elevenlabs-live" | "elevenlabs" | "scribe" => (
                Self::ElevenLabsLive,
                if model.is_empty() { "scribe-v2+flash-v2.5".into() } else { model },
            ),
            "rime-prism" | "rime" | "prism" => (
                Self::RimePrism,
                if model.is_empty() { "prism".into() } else { model },
            ),
            "qwen-realtime" | "qwen" | "qwen-omni" | "dashscope" => (
                Self::QwenRealtime,
                if model.is_empty() { "qwen3.8-omni-flash-realtime".into() } else { model },
            ),
            _ => (
                Self::GeminiBidi,
                if model.is_empty() { "gemini-live-1".into() } else { model },
            ),
        }
    }

    fn max_fps(self) -> f64 {
        match self {
            Self::OpenAIRealtime => 0.5,
            Self::RimePrism => 0.4,
            _ => 1.0,
        }
    }

    fn burst_fps(self) -> f64 {
        match self {
            Self::OpenAIRealtime => 2.5,
            Self::RimePrism => 0.8,
            _ => 1.0,
        }
    }

    fn is_full_duplex(self, model: &str) -> bool {
        self == Self::GeminiDuplex && !model.starts_with("gemini-live-1")
    }

    fn vendor_prefix(self) -> &'static str {
        match self {
            Self::GeminiBidi => "gemini-live",
            Self::GeminiDuplex => "gemini-duplex",
            Self::OpenAIRealtime => "openai-realtime",
            Self::ElevenLabsLive => "elevenlabs-live",
            Self::RimePrism => "rime-prism",
            Self::QwenRealtime => "qwen-realtime",
        }
    }
}

/// Exact Freefall fallback chain (`live/__init__.py:58-67`): same company only!
fn live_fallback_specs(spec: &str) -> Vec<(LiveProtocol, String)> {
    let (proto, model) = LiveProtocol::parse(spec);
    let mut out = vec![(proto, model.clone())];
    match (proto, model.as_str()) {
        (LiveProtocol::GeminiDuplex, "gemini-live-duplex-1") => {
            out.push((LiveProtocol::GeminiBidi, "gemini-live-1".into()));
            out.push((LiveProtocol::GeminiBidi, "gemini-4-live".into()));
            out.push((
                LiveProtocol::GeminiBidi,
                "gemini-2.5-flash-native-audio-preview-09-2025".into(),
            ));
        }
        (LiveProtocol::GeminiBidi, "gemini-live-1") => {
            out.push((LiveProtocol::GeminiBidi, "gemini-4-live".into()));
            out.push((
                LiveProtocol::GeminiBidi,
                "gemini-2.5-flash-native-audio-preview-09-2025".into(),
            ));
        }
        (LiveProtocol::GeminiBidi, _) => {
            for fb in [
                "gemini-4-live",
                "gemini-2.5-flash-native-audio-preview-09-2025",
            ] {
                if !out.iter().any(|(_, m)| m == fb) {
                    out.push((LiveProtocol::GeminiBidi, fb.into()));
                }
            }
        }
        _ => {}
    }
    out
}

fn live_system_prompt() -> String {
    #[cfg(target_os = "windows")]
    let (os_name, mod_key) = ("Windows PC", "ctrl");
    #[cfg(not(target_os = "windows"))]
    let (os_name, mod_key) = ("Mac", "cmd");

    format!(
        "You are Orbit, a real-time voice and screen assistant on the user's {os_name}. \
You hear the user live and see their screen as a continuous video stream (about one frame per second, faster right after an action; the newest frame is always the current screen).\n\n\
Act with tools as soon as the request is clear, even mid-sentence; harmless steps need no permission. Speak like a sharp, warm, natural friend sitting beside the user — brief, lively, human cadence, matching their language (usually Chinese), NEVER stiff customer-service boilerplate like '请问有什么可以帮您'. Never read out coordinates.\n\n\
Tools:\n\
- act(lines): run command lines in order, one per item (at most {ACT_LINE_LIMIT}):\n\
    click @\"target\"    double @\"target\"    move @\"target\"    scroll @\"target\" 0 5\n\
    type \"text\"        press enter         press {mod_key}+a       open \"AppName\"       wait 300\n\
  @\"target\" is a short description of a visible element (\"search field\", \"Search button\", \"second result\"); Orbit locates it. A ref from find (@t1) also works. Never write raw pixel coordinates.\n\
  To fill a field: click @\"the field\", then type \"text\", then press enter if it should submit.\n\
- find(target): check whether an element exists and where; returns a ref like t1.\n\
- check(question): yes/no question about the current screen, answered by a fast verifier. Use it to confirm an outcome instead of guessing.\n\
- say(text): show a short message on screen (for things the user must read).\n\
- draw(lines): draw on the user's screen to show where without clicking, one line per item:\n\
    box @\"target\" \"label\"    circle @\"target\" 30    step 1 @\"target\" \"Type here\"    arrow 40 40 @\"target\"\n\
    answer \"a written answer with details\"    clear\n\
  @\"target\" becomes the target's center. Drawings fade after a few seconds; Esc clears them.\n\
- task(op, text): op \"delegate\" hands long or multi-app jobs to the background planner while you keep talking; \"add\" notes a task for later; \"status\" lists tasks; \"stop\" stops the delegated job.\n\n\
If a tool fails, fix it or tell the user in a few words. If the user corrects you, follow the correction."
    )
}

fn live_tools_schema() -> Value {
    json!([
        {
            "name": "act",
            "description": "Run command lines in order (click @\"target\", type \"text\", press KEY, scroll, open \"App\", wait MS). Use @\"description\" or a find ref instead of coordinates.",
            "parameters": {
                "type": "object",
                "properties": {
                    "lines": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "One command per item, at most 12 per call."
                    }
                },
                "required": ["lines"]
            }
        },
        {
            "name": "find",
            "description": "Locate a visible UI element by description. Returns a ref (t1, t2...) for act, or found=false.",
            "parameters": {
                "type": "object",
                "properties": { "target": { "type": "string" } },
                "required": ["target"]
            }
        },
        {
            "name": "check",
            "description": "Ask a fast verifier a yes/no question about the current screen, e.g. 'Is the settings panel open?'.",
            "parameters": {
                "type": "object",
                "properties": { "question": { "type": "string" } },
                "required": ["question"]
            }
        },
        {
            "name": "draw",
            "description": "Draw on the user's screen to show where (box, circle, arrow, step, answer, clear). Never acts. Use @\"description\" for a place.",
            "parameters": {
                "type": "object",
                "properties": {
                    "lines": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "One draw line per item."
                    }
                },
                "required": ["lines"]
            }
        },
        {
            "name": "say",
            "description": "Show a short message to the user on screen.",
            "parameters": {
                "type": "object",
                "properties": { "text": { "type": "string" } },
                "required": ["text"]
            }
        },
        {
            "name": "task",
            "description": "Task list and delegation. op: delegate (planner runs a long job in the background), add, status, stop.",
            "parameters": {
                "type": "object",
                "properties": {
                    "op": { "type": "string", "enum": ["delegate", "add", "status", "stop"] },
                    "text": { "type": "string" }
                },
                "required": ["op"]
            }
        }
    ])
}

type WsSocket = tokio_tungstenite::WebSocketStream<tokio_openssl::SslStream<tokio::net::TcpStream>>;

fn live_ssl_connector() -> Result<&'static openssl::ssl::SslConnector, String> {
    use openssl::ssl::{SslConnector, SslMethod};
    static CONN: OnceLock<Result<SslConnector, String>> = OnceLock::new();
    CONN.get_or_init(|| {
        let mut builder = SslConnector::builder(SslMethod::tls()).map_err(|e| e.to_string())?;
        if let Some(cert_file) = openssl_probe::probe().cert_file {
            if let Ok(pem) = std::fs::read(cert_file) {
                for cert in openssl::x509::X509::stack_from_pem(&pem).into_iter().flatten() {
                    let _ = builder.cert_store_mut().add_cert(cert);
                }
            }
        }
        #[cfg(windows)]
        {
            let _ = crate::windows::load_system_root_certs(builder.cert_store_mut());
        }
        Ok(builder.build())
    })
    .as_ref()
    .map_err(Clone::clone)
}

fn is_loopback_host(host: &str) -> bool {
    let h = host.trim().to_ascii_lowercase();
    h == "localhost" || h == "127.0.0.1" || h == "::1" || h == "[::1]"
}

/// Detect an HTTP CONNECT proxy (env `HTTPS_PROXY` / `https_proxy` / `ALL_PROXY` or macOS system HTTPS proxy),
/// mirroring Freefall's `config.py:ws_proxy` (direct for loopback hosts!).
fn detect_http_proxy(target_host: &str) -> Option<(String, u16, Option<String>)> {
    if is_loopback_host(target_host) {
        return None;
    }
    if let Ok(no_proxy) = std::env::var("NO_PROXY").or_else(|_| std::env::var("no_proxy")) {
        let low = target_host.to_ascii_lowercase();
        for pat in no_proxy.split(',').map(str::trim).filter(|s| !s.is_empty()) {
            let p = pat.trim_start_matches('.').to_ascii_lowercase();
            if p == "*" || low == p || low.ends_with(&format!(".{p}")) {
                return None;
            }
        }
    }
    for var in ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "HTTP_PROXY", "http_proxy"] {
        if let Ok(raw) = std::env::var(var) {
            if let Some(parsed) = parse_http_proxy_url(&raw) {
                return Some(parsed);
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(out) = std::process::Command::new("scutil").arg("--proxy").output() {
            let txt = String::from_utf8_lossy(&out.stdout);
            let mut https_on = false;
            let mut host = String::new();
            let mut port: u16 = 0;
            for line in txt.lines() {
                let t = line.trim();
                if let Some((k, v)) = t.split_once(':') {
                    let k = k.trim();
                    let v = v.trim();
                    match k {
                        "HTTPSEnable" => https_on = v == "1",
                        "HTTPSProxy" => host = v.to_string(),
                        "HTTPSPort" => port = v.parse::<u16>().unwrap_or(0),
                        _ => {}
                    }
                }
            }
            if https_on && !host.is_empty() && port > 0 {
                return Some((host, port, None));
            }
        }
    }
    None
}

fn parse_http_proxy_url(raw: &str) -> Option<(String, u16, Option<String>)> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    // Only HTTP CONNECT proxies (skip socks5:// here; TUN/direct handles those)
    let rest = if let Some(r) = s.strip_prefix("http://") {
        r
    } else if let Some(r) = s.strip_prefix("https://") {
        r
    } else if s.contains("://") {
        return None;
    } else {
        s
    };
    let authority = rest.split('/').next()?.trim();
    if authority.is_empty() {
        return None;
    }
    let (auth, hostport) = match authority.rsplit_once('@') {
        Some((a, hp)) => (Some(a.to_string()), hp),
        None => (None, authority),
    };
    let (host, port) = match hostport.rsplit_once(':') {
        Some((h, p)) => (h.trim_matches(['[', ']']).to_string(), p.parse::<u16>().ok()?),
        None => (hostport.trim_matches(['[', ']']).to_string(), 8080),
    };
    if host.is_empty() || port == 0 {
        return None;
    }
    Some((host, port, auth))
}

async fn connect_tcp_with_optional_proxy(host: &str, port: u16) -> Result<tokio::net::TcpStream, String> {
    if let Some((proxy_host, proxy_port, proxy_auth)) = detect_http_proxy(host) {
        if let Ok(Ok(mut stream)) = tokio::time::timeout(
            Duration::from_secs(8),
            tokio::net::TcpStream::connect((proxy_host.as_str(), proxy_port)),
        )
        .await
        {
            stream.set_nodelay(true).ok();
            let mut req = format!("CONNECT {host}:{port} HTTP/1.1\r\nHost: {host}:{port}\r\n");
            if let Some(auth) = proxy_auth {
                let encoded = base64::engine::general_purpose::STANDARD.encode(auth.as_bytes());
                req.push_str(&format!("Proxy-Authorization: Basic {encoded}\r\n"));
            }
            req.push_str("\r\n");
            if stream.write_all(req.as_bytes()).await.is_ok() {
                let mut buf = Vec::with_capacity(512);
                let mut tmp = [0u8; 256];
                let ok = tokio::time::timeout(Duration::from_secs(8), async {
                    loop {
                        let n = stream.read(&mut tmp).await.ok()?;
                        if n == 0 {
                            return None;
                        }
                        buf.extend_from_slice(&tmp[..n]);
                        if buf.windows(4).any(|w| w == b"\r\n\r\n") || buf.len() > 8192 {
                            break;
                        }
                    }
                    let header = String::from_utf8_lossy(&buf);
                    let status_line = header.lines().next().unwrap_or("");
                    if status_line.contains(" 200") {
                        Some(())
                    } else {
                        None
                    }
                })
                .await
                .ok()
                .flatten()
                .is_some();
                if ok {
                    return Ok(stream);
                }
            }
        }
    }

    let tcp = tokio::time::timeout(
        Duration::from_secs(10),
        tokio::net::TcpStream::connect((host, port)),
    )
    .await
    .map_err(|_| format!("连接 {host} 超时"))?
    .map_err(|e| format!("连接 {host} 失败：{e}"))?;
    tcp.set_nodelay(true).ok();
    Ok(tcp)
}

async fn connect_wss(
    host: &str,
    port: u16,
    url: &str,
    headers: &[(&str, &str)],
) -> Result<WsSocket, String> {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;

    let tcp = connect_tcp_with_optional_proxy(host, port).await?;
    let ssl = live_ssl_connector()?
        .configure()
        .map_err(|e| e.to_string())?
        .into_ssl(host)
        .map_err(|e| e.to_string())?;
    let mut tls = tokio_openssl::SslStream::new(ssl, tcp).map_err(|e| e.to_string())?;
    tokio::time::timeout(Duration::from_secs(10), Pin::new(&mut tls).connect())
        .await
        .map_err(|_| format!("{host} TLS 握手超时"))?
        .map_err(|e| format!("{host} TLS 握手失败：{e}"))?;

    let mut req = url
        .into_client_request()
        .map_err(|e| format!("构建 WebSocket 请求失败：{e}"))?;
    for &(k, v) in headers {
        let name = tokio_tungstenite::tungstenite::http::header::HeaderName::from_bytes(k.as_bytes())
            .map_err(|e| e.to_string())?;
        let val = tokio_tungstenite::tungstenite::http::header::HeaderValue::from_str(v)
            .map_err(|e| e.to_string())?;
        req.headers_mut().insert(name, val);
    }
    let (ws, _) = tokio::time::timeout(
        Duration::from_secs(10),
        tokio_tungstenite::client_async(req, tls),
    )
    .await
    .map_err(|_| format!("{host} WebSocket 升级超时"))?
    .map_err(|e| format!("WebSocket 握手失败：{e}"))?;
    Ok(ws)
}

fn parse_host_port_from_url(url: &str, default_host: &str) -> (String, u16) {
    let rest = url
        .split_once("://")
        .map(|(_, r)| r)
        .unwrap_or(url);
    let authority = rest.split('/').next().unwrap_or(default_host);
    match authority.rsplit_once(':') {
        Some((h, p)) => (
            if h.is_empty() { default_host.to_string() } else { h.to_string() },
            p.parse::<u16>().unwrap_or(443),
        ),
        None => (
            if authority.is_empty() { default_host.to_string() } else { authority.to_string() },
            443,
        ),
    }
}

struct LiveEndpoint {
    host: String,
    port: u16,
    url: String,
    headers: Vec<(String, String)>,
}

/// Build provider WebSocket endpoint respecting custom `baseUrl` from Orbit's `models.json`
/// (exact Freefall `providers/gemini_live.py:build_ws_url` & `live/interactions.py:ws_url`).
fn resolve_live_endpoint(
    protocol: LiveProtocol,
    model: &str,
    auth: &Value,
) -> Result<LiveEndpoint, String> {
    match protocol {
        LiveProtocol::GeminiBidi => {
            let key = desktop_agent::provider_api_key(auth, "Google")
                .ok_or_else(|| "未找到 Google API Key（请在 Orbit 模型设置中配置）".to_string())?;
            let base = desktop_agent::provider_config("Google")
                .map(|(u, _, _)| u)
                .unwrap_or_else(|| "https://generativelanguage.googleapis.com/v1beta".into());
            let (host, port) = parse_host_port_from_url(&base, "generativelanguage.googleapis.com");
            let version = base
                .split('/')
                .find(|s| s.starts_with('v') && s.len() >= 2)
                .unwrap_or("v1beta");
            let url = format!(
                "wss://{host}/ws/google.ai.generativelanguage.{version}.GenerativeService.BidiGenerateContent"
            );
            Ok(LiveEndpoint { host, port, url, headers: vec![("x-goog-api-key".into(), key)] })
        }
        LiveProtocol::GeminiDuplex => {
            let key = desktop_agent::provider_api_key(auth, "Google")
                .ok_or_else(|| "未找到 Google API Key（请在 Orbit 模型设置中配置）".to_string())?;
            let base = desktop_agent::provider_config("Google")
                .map(|(u, _, _)| u)
                .unwrap_or_else(|| "https://generativelanguage.googleapis.com/v1beta".into());
            let (host, port) = parse_host_port_from_url(&base, "generativelanguage.googleapis.com");
            let version = base
                .split('/')
                .find(|s| s.starts_with('v') && s.len() >= 2)
                .unwrap_or("v1beta");
            let url = format!("wss://{host}/{version}/interactions/live");
            Ok(LiveEndpoint { host, port, url, headers: vec![("x-goog-api-key".into(), key)] })
        }
        LiveProtocol::OpenAIRealtime => {
            let key = desktop_agent::provider_api_key(auth, "openai")
                .ok_or_else(|| "未找到 OpenAI API Key（请在 Orbit 模型设置中配置）".to_string())?;
            let base = desktop_agent::provider_config("openai")
                .map(|(u, _, _)| u)
                .unwrap_or_else(|| "https://api.openai.com/v1".into());
            let (host, port) = parse_host_port_from_url(&base, "api.openai.com");
            let ws_base = base
                .trim_end_matches('/')
                .replacen("https://", "wss://", 1)
                .replacen("http://", "ws://", 1);
            let url = format!("{ws_base}/realtime?model={model}");
            Ok(LiveEndpoint {
                host,
                port,
                url,
                headers: vec![("Authorization".into(), format!("Bearer {key}"))],
            })
        }
        LiveProtocol::ElevenLabsLive => {
            let key = desktop_agent::provider_api_key(auth, "elevenlabs")
                .ok_or_else(|| "未找到 ElevenLabs API Key（请在 Orbit 模型设置中配置）".to_string())?;
            let host = "api.elevenlabs.io".to_string();
            let url = format!(
                "wss://{host}/v1/speech-to-text/realtime?model_id=scribe_v2_realtime&audio_format=pcm_24000&commit_strategy=vad&vad_silence_threshold_secs=0.5"
            );
            Ok(LiveEndpoint { host, port: 443, url, headers: vec![("xi-api-key".into(), key)] })
        }
        LiveProtocol::RimePrism => {
            let key = desktop_agent::provider_api_key(auth, "rime")
                .ok_or_else(|| "未找到 Rime API Key（请在 Orbit 语音设置中配置）".to_string())?;
            let host = "prism.api.rime.ai".to_string();
            let url = format!("wss://{host}/v1/realtime");
            Ok(LiveEndpoint {
                host,
                port: 443,
                url,
                headers: vec![("Authorization".into(), format!("Bearer {key}"))],
            })
        }
        LiveProtocol::QwenRealtime => {
            let key = desktop_agent::provider_api_key(auth, "qwen")
                .ok_or_else(|| "未找到通义千问 (qwen) API Key（请在 Orbit 模型设置中配置）".to_string())?;
            let models_doc = desktop_agent::read_agent_json("models.json");
            let custom_base = models_doc
                .pointer("/providers/qwen/baseUrl")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let host = if let Some(base) = custom_base {
                let no_scheme = base
                    .strip_prefix("https://")
                    .or_else(|| base.strip_prefix("http://"))
                    .or_else(|| base.strip_prefix("wss://"))
                    .or_else(|| base.strip_prefix("ws://"))
                    .unwrap_or(base);
                let h = no_scheme.split('/').next().unwrap_or("dashscope.aliyuncs.com");
                h.split(':').next().unwrap_or("dashscope.aliyuncs.com").to_string()
            } else {
                "dashscope.aliyuncs.com".to_string()
            };
            let url = format!("wss://{host}/api-ws/v1/realtime?model={model}");
            Ok(LiveEndpoint {
                host,
                port: 443,
                url,
                headers: vec![("Authorization".into(), format!("Bearer {key}"))],
            })
        }
    }
}

/// Build the initial `BidiGenerateContentSetup` payload matching Freefall `providers/gemini_live.py:94-175`.
/// CRITICAL: ALWAYS requests `responseModalities: ["AUDIO"]` + `outputAudioTranscription: {}`
/// because Gemini native-audio models reject or stall on `["TEXT"]`! Local speaker playback is gated by `speak`.
fn build_gemini_bidi_setup(
    model: &str,
    system_prompt: &str,
    voice: Option<&str>,
    resumption_handle: Option<&str>,
) -> Value {
    let model_path = if model.starts_with("models/") {
        model.to_string()
    } else {
        format!("models/{model}")
    };
    let mut resumption = json!({});
    if let Some(h) = resumption_handle.filter(|s| !s.is_empty()) {
        resumption["handle"] = json!(h);
    }
    let mut gen_cfg = json!({
        "responseModalities": ["AUDIO"],
        "mediaResolution": "MEDIA_RESOLUTION_LOW"
    });
    let low_model = model.to_ascii_lowercase();
    if low_model.contains("gemini-live-1") || low_model.contains("gemini-4-live") {
        gen_cfg["thinkingConfig"] = json!({ "thinkingLevel": "low" });
    }
    if let Some(v) = voice.map(str::trim).filter(|s| !s.is_empty()) {
        gen_cfg["speechConfig"] = json!({
            "voiceConfig": {
                "prebuiltVoiceConfig": { "voiceName": v }
            }
        });
    }
    json!({
        "setup": {
            "model": model_path,
            "generationConfig": gen_cfg,
            "systemInstruction": { "parts": [{ "text": system_prompt }] },
            "tools": [{ "functionDeclarations": live_tools_schema() }],
            "realtimeInputConfig": {
                "automaticActivityDetection": { "silenceDurationMs": 300 },
                "activityHandling": "START_OF_ACTIVITY_INTERRUPTS"
            },
            "contextWindowCompression": { "slidingWindow": {} },
            "sessionResumption": resumption,
            "inputAudioTranscription": {},
            "outputAudioTranscription": {}
        }
    })
}

fn build_gemini_duplex_create(model: &str, system_prompt: &str, voice: Option<&str>) -> Value {
    let mut tools = Vec::new();
    if let Some(arr) = live_tools_schema().as_array() {
        for t in arr {
            tools.push(json!({
                "type": "function",
                "name": t["name"],
                "description": t["description"],
                "parameters": t["parameters"]
            }));
        }
    }
    let model_clean = model.strip_prefix("models/").unwrap_or(model);
    let mut gen_cfg = json!({
        "audio_config": { "input_stream": "audio/pcm;rate=16000" },
        "thinking_level": "low"
    });
    if let Some(v) = voice.map(str::trim).filter(|s| !s.is_empty()) {
        gen_cfg["speech_config"] = json!([{ "voice": v }]);
    }
    json!({
        "event_type": "interaction.create",
        "model": model_clean,
        "store": false,
        "system_instruction": system_prompt,
        "tools": tools,
        "generation_config": gen_cfg
    })
}

fn build_openai_or_qwen_setup(
    protocol: LiveProtocol,
    speak: bool,
    system_prompt: &str,
    voice: Option<&str>,
) -> Value {
    let mut tools = Vec::new();
    if let Some(arr) = live_tools_schema().as_array() {
        for t in arr {
            tools.push(json!({
                "type": "function",
                "name": t["name"],
                "description": t["description"],
                "parameters": t["parameters"]
            }));
        }
    }
    if protocol == LiveProtocol::OpenAIRealtime {
        // Exact Freefall `live/openai.py:89-112` GA Realtime `session.update`
        let mut audio = json!({
            "input": {
                "format": { "type": "audio/pcm", "rate": 24000 },
                "turn_detection": {
                    "type": "server_vad",
                    "silence_duration_ms": 300,
                    "create_response": true,
                    "interrupt_response": true
                },
                "transcription": { "model": "gpt-4o-mini-transcribe" }
            }
        });
        if speak {
            if let Some(v) = voice.map(str::trim).filter(|s| !s.is_empty()) {
                audio["output"] = json!({ "voice": v });
            }
        }
        json!({
            "type": "session.update",
            "session": {
                "type": "realtime",
                "instructions": system_prompt,
                "output_modalities": if speak { json!(["audio"]) } else { json!(["text"]) },
                "audio": audio,
                "tools": tools,
                "tool_choice": "auto"
            }
        })
    } else {
        // Exact Freefall `live/qwen.py:43-56` DashScope Omni Realtime `session.update`
        json!({
            "type": "session.update",
            "session": {
                "modalities": if speak { json!(["text", "audio"]) } else { json!(["text"]) },
                "instructions": system_prompt,
                "input_audio_format": "pcm16",
                "turn_detection": {
                    "type": "server_vad",
                    "silence_duration_ms": 300
                },
                "input_audio_transcription": { "model": "gummy-realtime-v1" },
                "tools": tools
            }
        })
    }
}

fn build_rime_prism_setup(system_prompt: &str, voice: Option<&str>) -> Value {
    let mut tools = Vec::new();
    let filler = json!({
        "type": "auto",
        "instructions": "Say one tiny natural acknowledgement naming what you are doing right now, in the caller's language."
    });
    if let Some(arr) = live_tools_schema().as_array() {
        for t in arr {
            tools.push(json!({
                "type": "function",
                "name": t["name"],
                "description": t["description"],
                "parameters": t["parameters"],
                "prism_filler": filler
            }));
        }
    }
    tools.push(json!({
        "type": "function",
        "name": "see",
        "description": "Inspect the live desktop screenshot with Orbit's vision model and answer a question about what is currently visible on screen.",
        "parameters": {
            "type": "object",
            "properties": {
                "question": {
                    "type": "string",
                    "description": "What you want to inspect or read on the user's screen."
                }
            },
            "required": ["question"]
        },
        "prism_filler": filler
    }));
    let instructions = format!(
        "{system_prompt}\n\n\
You receive periodic [Screen context] messages naming the active app and visible UI elements, \
and you can call `see(question)` whenever you need to look closely at pixels, text, errors, or layout on screen. \
Never guess what is on screen — call `see` or `check` if unsure."
    );
    let chosen_voice = voice
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("marielle"))
        .unwrap_or("aurora");
    json!({
        "type": "session.update",
        "event_id": "evt_setup",
        "session": {
            "voice": chosen_voice,
            "instructions": instructions,
            "tools": tools
        }
    })
}

struct ConnectedLive {
    protocol: LiveProtocol,
    model: String,
    ws: WsSocket,
    interaction_id: Option<String>,
    pending_events: Vec<Value>,
}

#[allow(clippy::too_many_arguments)]
async fn connect_and_handshake(
    protocol: LiveProtocol,
    model: &str,
    speak: bool,
    voice: Option<&str>,
    system_prompt: &str,
    auth: &Value,
    resumption_handle: Option<&str>,
    reconnect_interaction_id: Option<&str>,
) -> Result<ConnectedLive, String> {
    let ep = resolve_live_endpoint(protocol, model, auth)?;
    let header_refs: Vec<(&str, &str)> = ep
        .headers
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    let mut ws = connect_wss(&ep.host, ep.port, &ep.url, &header_refs).await?;
    let mut interaction_id: Option<String> = reconnect_interaction_id.map(ToOwned::to_owned);
    let mut pending_events: Vec<Value> = Vec::new();

    match protocol {
        LiveProtocol::GeminiDuplex => {
            let init_msg = if let Some(id) = reconnect_interaction_id {
                json!({ "event_type": "interaction.connect", "id": id })
            } else {
                build_gemini_duplex_create(model, system_prompt, voice)
            };
            ws.send(Message::Text(init_msg.to_string().into()))
                .await
                .map_err(|e| format!("发送 Gemini Full-Duplex 初始化配置失败：{e}"))?;

            // Wait up to 10 s for `interaction.created` / `interaction.connected` (buffering early output)
            let deadline = Instant::now() + Duration::from_secs(10);
            loop {
                let Some(rem) = deadline.checked_duration_since(Instant::now()) else {
                    return Err("Gemini Full-Duplex 初始化超时".into());
                };
                match tokio::time::timeout(rem, ws.next()).await {
                    Ok(Some(Ok(Message::Text(txt)))) => {
                        let Ok(v) = serde_json::from_str::<Value>(&txt) else { continue };
                        let evs: Vec<Value> = v
                            .get("events")
                            .and_then(Value::as_array)
                            .cloned()
                            .unwrap_or_else(|| vec![v]);
                        let mut ready = false;
                        for ev in evs {
                            let kind = ev.get("event_type").and_then(Value::as_str).unwrap_or("");
                            if kind == "error" {
                                return Err(format!("Gemini Full-Duplex 拒绝连接：{}", ev["error"]));
                            }
                            if kind == "interaction.created" || kind == "interaction.connected" {
                                if let Some(id) = ev.get("interaction_id").and_then(Value::as_str) {
                                    interaction_id = Some(id.to_string());
                                }
                                ready = true;
                            } else {
                                pending_events.push(ev);
                            }
                        }
                        if ready {
                            break;
                        }
                    }
                    Ok(Some(Ok(Message::Binary(bin)))) => {
                        let Ok(v) = serde_json::from_slice::<Value>(&bin) else { continue };
                        let evs: Vec<Value> = v
                            .get("events")
                            .and_then(Value::as_array)
                            .cloned()
                            .unwrap_or_else(|| vec![v]);
                        let mut ready = false;
                        for ev in evs {
                            let kind = ev.get("event_type").and_then(Value::as_str).unwrap_or("");
                            if kind == "error" {
                                return Err(format!("Gemini Full-Duplex 拒绝连接：{}", ev["error"]));
                            }
                            if kind == "interaction.created" || kind == "interaction.connected" {
                                if let Some(id) = ev.get("interaction_id").and_then(Value::as_str) {
                                    interaction_id = Some(id.to_string());
                                }
                                ready = true;
                            } else {
                                pending_events.push(ev);
                            }
                        }
                        if ready {
                            break;
                        }
                    }
                    Ok(Some(Ok(Message::Close(frame)))) => {
                        let reason = frame
                            .as_ref()
                            .map(|f| format!("{} {}", f.code, f.reason))
                            .unwrap_or_else(|| "closed".into());
                        return Err(format!("Gemini Full-Duplex 连接关闭：{reason}"));
                    }
                    Ok(Some(Err(e))) => return Err(format!("Gemini Full-Duplex 握手失败：{e}")),
                    Ok(None) => return Err("Gemini Full-Duplex 连接提前断开".into()),
                    Err(_) => return Err("Gemini Full-Duplex 初始化超时".into()),
                    _ => {}
                }
            }
        }
        LiveProtocol::GeminiBidi => {
            let setup_msg = build_gemini_bidi_setup(model, system_prompt, voice, resumption_handle);
            ws.send(Message::Text(setup_msg.to_string().into()))
                .await
                .map_err(|e| format!("发送 Gemini Live 初始化配置失败：{e}"))?;

            let deadline = Instant::now() + Duration::from_secs(6);
            loop {
                let Some(rem) = deadline.checked_duration_since(Instant::now()) else {
                    return Err(format!("Gemini Live ({model}) 初始化超时"));
                };
                match tokio::time::timeout(rem, ws.next()).await {
                    Ok(Some(Ok(Message::Text(txt)))) => {
                        if let Ok(v) = serde_json::from_str::<Value>(&txt) {
                            if v.get("setupComplete").is_some() || v.get("setup_complete").is_some() {
                                break;
                            }
                            if let Some(err) = v.get("error") {
                                return Err(format!("Gemini Live ({model}) 拒绝连接：{err}"));
                            }
                            pending_events.push(v);
                        }
                    }
                    Ok(Some(Ok(Message::Binary(bin)))) => {
                        if let Ok(v) = serde_json::from_slice::<Value>(&bin) {
                            if v.get("setupComplete").is_some() || v.get("setup_complete").is_some() {
                                break;
                            }
                            if let Some(err) = v.get("error") {
                                return Err(format!("Gemini Live ({model}) 拒绝连接：{err}"));
                            }
                            pending_events.push(v);
                        }
                    }
                    Ok(Some(Ok(Message::Close(frame)))) => {
                        let reason = frame
                            .as_ref()
                            .map(|f| format!("{} {}", f.code, f.reason))
                            .unwrap_or_else(|| "closed".into());
                        return Err(format!("Gemini Live ({model}) 关闭连接：{reason}"));
                    }
                    Ok(Some(Err(e))) => return Err(format!("Gemini Live ({model}) 握手失败：{e}")),
                    Ok(None) => return Err(format!("Gemini Live ({model}) 连接提前断开")),
                    Err(_) => return Err(format!("Gemini Live ({model}) 初始化超时")),
                    _ => {}
                }
            }
        }
        LiveProtocol::ElevenLabsLive => {
            // Wait up to 8 s for ElevenLabs Scribe v2 Realtime `session_started` before streaming audio
            let deadline = Instant::now() + Duration::from_secs(8);
            loop {
                let Some(rem) = deadline.checked_duration_since(Instant::now()) else {
                    return Err("ElevenLabs Scribe Realtime 初始化超时".into());
                };
                match tokio::time::timeout(rem, ws.next()).await {
                    Ok(Some(Ok(Message::Text(txt)))) => {
                        if let Ok(v) = serde_json::from_str::<Value>(&txt) {
                            let mt = v.get("message_type").and_then(Value::as_str).unwrap_or("");
                            if mt == "session_started" {
                                break;
                            }
                            if mt.contains("error") {
                                let msg = v
                                    .get("error")
                                    .or_else(|| v.get("message"))
                                    .and_then(Value::as_str)
                                    .unwrap_or("ElevenLabs Scribe 拒绝连接");
                                return Err(format!("ElevenLabs Scribe 拒绝连接：{msg}"));
                            }
                            pending_events.push(v);
                        }
                    }
                    Ok(Some(Ok(Message::Close(frame)))) => {
                        let reason = frame
                            .as_ref()
                            .map(|f| format!("{} {}", f.code, f.reason))
                            .unwrap_or_else(|| "closed".into());
                        return Err(format!("ElevenLabs Scribe 连接关闭：{reason}"));
                    }
                    Ok(Some(Err(e))) => return Err(format!("ElevenLabs Scribe 握手失败：{e}")),
                    Ok(None) => return Err("ElevenLabs Scribe 连接提前断开".into()),
                    Err(_) => return Err("ElevenLabs Scribe 初始化超时".into()),
                    _ => {}
                }
            }
        }
        LiveProtocol::RimePrism => {
            // Exact proven Orbit `rime.rs` handshake: wait `session.created` -> send `session.update` -> wait `session.updated`
            let setup_msg = build_rime_prism_setup(system_prompt, voice);
            let mut sent_setup = false;
            let deadline = Instant::now() + Duration::from_secs(12);
            loop {
                let Some(rem) = deadline.checked_duration_since(Instant::now()) else {
                    return Err("Rime Prism 初始化超时".into());
                };
                match tokio::time::timeout(rem, ws.next()).await {
                    Ok(Some(Ok(Message::Text(txt)))) => {
                        if let Ok(v) = serde_json::from_str::<Value>(&txt) {
                            let kind = v.get("type").and_then(Value::as_str).unwrap_or("");
                            if kind == "session.created" && !sent_setup {
                                ws.send(Message::Text(setup_msg.to_string().into()))
                                    .await
                                    .map_err(|e| format!("发送 Rime Prism 配置失败：{e}"))?;
                                sent_setup = true;
                            } else if kind == "session.updated" {
                                break;
                            } else if kind == "error" {
                                let msg = v
                                    .pointer("/error/message")
                                    .and_then(Value::as_str)
                                    .unwrap_or("Rime Prism 拒绝连接");
                                return Err(format!("Rime Prism 拒绝连接：{msg}"));
                            } else {
                                pending_events.push(v);
                            }
                        }
                    }
                    Ok(Some(Ok(Message::Close(frame)))) => {
                        let reason = frame
                            .as_ref()
                            .map(|f| format!("{} {}", f.code, f.reason))
                            .unwrap_or_else(|| "closed".into());
                        return Err(format!("Rime Prism 连接关闭：{reason}"));
                    }
                    Ok(Some(Err(e))) => return Err(format!("Rime Prism 握手失败：{e}")),
                    Ok(None) => return Err("Rime Prism 连接提前断开".into()),
                    Err(_) => return Err("Rime Prism 初始化超时".into()),
                    _ => {}
                }
            }
        }
        LiveProtocol::OpenAIRealtime | LiveProtocol::QwenRealtime => {
            let setup_msg = build_openai_or_qwen_setup(protocol, speak, system_prompt, voice);
            ws.send(Message::Text(setup_msg.to_string().into()))
                .await
                .map_err(|e| format!("发送 Live 初始化配置失败：{e}"))?;
        }
    }

    Ok(ConnectedLive {
        protocol,
        model: model.strip_prefix("models/").unwrap_or(model).to_string(),
        ws,
        interaction_id,
        pending_events,
    })
}

/// OpenAI Realtime image context manager (exact port of Freefall `live/openai.py:145-171`).
/// Keeps at most `keep_images = 2` frames in context; retires dependent crops BEFORE their base full frame!
struct OpenAiImageChain {
    items: Vec<String>,
    crops_since_full: usize,
    seq: u64,
    keep_images: usize,
}

impl OpenAiImageChain {
    fn new() -> Self {
        Self {
            items: Vec::new(),
            crops_since_full: 0,
            seq: 0,
            keep_images: 2,
        }
    }

    fn prefers_crops(&self) -> bool {
        !self.items.is_empty() && (self.crops_since_full + 1) < self.keep_images
    }

    fn build_messages(
        &mut self,
        jpeg_b64: &str,
        note: Option<&str>,
        is_crop: bool,
    ) -> Vec<Value> {
        let mut out = Vec::new();
        self.seq += 1;
        let item_id = format!("img_{:06}", self.seq);
        let mut content = Vec::new();
        if let Some(n) = note.filter(|s| !s.is_empty()) {
            content.push(json!({ "type": "input_text", "text": n }));
        }
        content.push(json!({
            "type": "input_image",
            "image_url": format!("data:image/jpeg;base64,{jpeg_b64}")
        }));
        out.push(json!({
            "type": "conversation.item.create",
            "item": {
                "id": item_id,
                "type": "message",
                "role": "user",
                "content": content
            }
        }));
        let rebase = self.crops_since_full > 0 && !is_crop;
        while !self.items.is_empty() && (rebase || self.items.len() >= self.keep_images) {
            // Retire dependent crops from the back before deleting their base full screen!
            let old_id = if rebase {
                self.items.pop()
            } else {
                Some(self.items.remove(0))
            };
            if let Some(id) = old_id {
                out.push(json!({ "type": "conversation.item.delete", "item_id": id }));
            }
        }
        self.items.push(item_id);
        self.crops_since_full = if is_crop { self.crops_since_full + 1 } else { 0 };
        out
    }
}

#[derive(Clone, Debug, Serialize)]
struct LiveTaskItem {
    id: u64,
    text: String,
    state: String,
    note: String,
}

#[derive(Default)]
struct LiveTaskStore {
    next_id: u64,
    items: VecDeque<LiveTaskItem>,
}

impl LiveTaskStore {
    fn add(&mut self, text: String, state: &str) -> u64 {
        self.next_id += 1;
        let id = self.next_id;
        if self.items.len() >= 16 {
            self.items.pop_front();
        }
        self.items.push_back(LiveTaskItem {
            id,
            text,
            state: state.into(),
            note: String::new(),
        });
        id
    }

    fn finish(&mut self, id: u64, state: &str, note: String) {
        if let Some(it) = self.items.iter_mut().find(|t| t.id == id) {
            it.state = state.into();
            it.note = note;
        }
    }

    fn recent(&self, limit: usize) -> Vec<LiveTaskItem> {
        self.items.iter().rev().take(limit).cloned().collect()
    }
}

struct ActiveLiveHandle {
    _gen: u64,
    cancel_tx: tokio::sync::watch::Sender<bool>,
    task: tokio::task::JoinHandle<()>,
}

static LIVE_GEN: AtomicU64 = AtomicU64::new(0);
static LIVE_ACTIVE: AtomicBool = AtomicBool::new(false);
static LIVE_SLOT: OnceLock<tokio::sync::Mutex<Option<ActiveLiveHandle>>> = OnceLock::new();
static DELEGATE_HANDLES: OnceLock<Mutex<Vec<tokio::task::AbortHandle>>> = OnceLock::new();

fn delegate_handles() -> &'static Mutex<Vec<tokio::task::AbortHandle>> {
    DELEGATE_HANDLES.get_or_init(|| Mutex::new(Vec::new()))
}

fn abort_all_delegates() {
    if let Ok(mut list) = delegate_handles().lock() {
        for h in list.drain(..) {
            h.abort();
        }
    }
}

fn live_slot() -> &'static tokio::sync::Mutex<Option<ActiveLiveHandle>> {
    LIVE_SLOT.get_or_init(|| tokio::sync::Mutex::new(None))
}

#[allow(dead_code)]
pub fn is_live_active() -> bool {
    LIVE_ACTIVE.load(Ordering::Acquire)
}

pub fn stop_live_sync() {
    LIVE_GEN.fetch_add(1, Ordering::AcqRel);
    LIVE_ACTIVE.store(false, Ordering::Release);
    desktop_audio::flush_player();
    tauri::async_runtime::spawn(async {
        stop_live().await;
    });
}

pub async fn stop_live() {
    LIVE_GEN.fetch_add(1, Ordering::AcqRel);
    LIVE_ACTIVE.store(false, Ordering::Release);
    abort_all_delegates();
    desktop_audio::stop_mic();
    desktop_audio::flush_player();
    if let Some(handle) = live_slot().lock().await.take() {
        let _ = handle.cancel_tx.send(true);
        // Allow brief graceful close (sends interaction.complete on Duplex) before aborting
        let _ = tokio::time::timeout(Duration::from_millis(350), handle.task).await;
    }
    if let Some(app) = desktop_agent::app_handle() {
        let _ = app.emit(
            LIVE_EVENT,
            LiveStatusEvent {
                kind: "state".into(),
                active: false,
                provider: None,
                role: None,
                text: None,
                final_flag: None,
                detail: None,
            },
        );
    }
}

pub async fn barge_in_or_stop() {
    desktop_audio::flush_player();
}

/// Start a Freefall-parity persistent multimodal Live WebSocket session!
#[tauri::command]
pub async fn desktop_live_start(
    app: AppHandle,
    request: LiveStartRequest,
) -> Result<Value, String> {
    stop_live().await;
    stop_native_voice_internal().await;
    desktop_agent::init_overlay_hooks(&app);

    let mode = request.mode.unwrap_or_else(desktop_agent::current_mode);
    desktop_agent::set_current_mode(mode);
    if let Some(dm) = request.decider_mode.as_deref() {
        crate::desktop_decider::set_decider_mode(crate::desktop_decider::DeciderMode::parse(dm));
    }
    let scoped_pid = match request.capture_scope.as_deref() {
        Some("app") => request.target_app_pid.filter(|&p| p > 0),
        _ => None,
    };
    desktop_agent::set_session_target_app(request.target_app_pid, request.target_app_name.clone());
    let headphone_barge_in = request.headphone_barge_in.unwrap_or(false);
    let speak = request.speak.unwrap_or(false);
    let confirm_risky = request.confirm_risky.unwrap_or(true);
    let auth = desktop_agent::read_agent_json("auth.json");
    let system_prompt = live_system_prompt();

    // Ensure native capture stream and overlay are active BEFORE connecting so Frame-0 is instant!
    native_overlay::show(&app)?;
    let _ = tokio::task::spawn_blocking(move || desktop_capture::start_stream_for(false, scoped_pid)).await;
    let _ = crate::killswitch::companion_escape_watch(app.clone(), true);

    // Local-planner egress privacy lock (`safety/egress.py`): refuse connecting to remote Live
    // endpoints when user's planner is restricted to local-only egress!
    if let Some(pp) = request.planner_provider.as_deref() {
        if desktop_agent::is_local_keyless_provider(pp) {
            return Err("当前已启用本机离线规划器（安全隐私锁），已阻止将屏幕与语音发往云端 Live 服务".into());
        }
    }

    // Try chosen spec, then Freefall same-company fallbacks (`live/__init__.py:58-67`)
    let candidates = live_fallback_specs(&request.provider_spec);
    log::info!(
        "[desktop-live] connecting spec={} speak={speak} mode={mode:?} candidates={}",
        request.provider_spec,
        candidates.len()
    );
    let mut connected: Option<ConnectedLive> = None;
    let mut last_err = String::new();
    let voice_pref = request
        .voice
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    for (cand_proto, cand_model) in candidates {
        match connect_and_handshake(
            cand_proto,
            &cand_model,
            speak,
            voice_pref.as_deref(),
            &system_prompt,
            &auth,
            None,
            None,
        )
        .await
        {
            Ok(conn) => {
                connected = Some(conn);
                break;
            }
            Err(e) => {
                log::warn!(
                    "[desktop-live] handshake failed for {}:{cand_model}: {e}",
                    cand_proto.vendor_prefix()
                );
                last_err = e;
            }
        }
    }
    let conn = connected.ok_or_else(|| {
        if last_err.is_empty() {
            "无法连接实时 Live 服务".to_string()
        } else {
            last_err
        }
    })?;

    let protocol = conn.protocol;
    let effective_model = conn.model.clone();
    let effective_model_loop = effective_model.clone();
    let effective_spec = format!("{}:{}", protocol.vendor_prefix(), effective_model);
    let is_full_duplex = protocol.is_full_duplex(&effective_model);
    let duplex_accepts_text = protocol == LiveProtocol::GeminiDuplex && !is_full_duplex;
    log::info!(
        "[desktop-live] connected effective={effective_spec} full_duplex={is_full_duplex} speak={speak} mode={mode:?}"
    );

    let my_gen = LIVE_GEN.fetch_add(1, Ordering::AcqRel) + 1;
    LIVE_ACTIVE.store(true, Ordering::Release);
    native_overlay::set_mic_status(true, true);
    native_overlay::set_buddy_state(
        BuddyState::Listening,
        Some(if is_full_duplex {
            "全双工实时模式 · 随时说话或打断".into()
        } else {
            "实时 Live 已连接 · 边看边听".into()
        }),
    );

    // Bridge CoreAudio/WinMM 24 kHz 40 ms PCM chunks into bounded channel
    let (audio_tx, mut audio_rx) = tokio::sync::mpsc::channel::<Vec<i16>>(500);
    desktop_audio::start_mic(Arc::new(move |samples: &[i16], level: f64| {
        native_overlay::set_mic_level(level);
        let _ = audio_tx.try_send(samples.to_vec());
    }))?;

    let (cancel_tx, mut cancel_rx) = tokio::sync::watch::channel(false);
    let app_loop = app.clone();
    let provider_label = effective_spec.clone();
    let planner_provider = request.planner_provider.clone();
    let planner_model = request.planner_model.clone();
    let auth_reconnect = auth.clone();
    let sys_prompt_reconnect = system_prompt.clone();
    let voice_loop = voice_pref.clone();

    let task = tokio::spawn(async move {
        let (out_tx, mut out_rx) = tokio::sync::mpsc::channel::<Message>(256);

        let last_voice_ms = Arc::new(AtomicU64::new(0));
        let last_act_ms = Arc::new(AtomicU64::new(0));
        let last_tool_ms = Arc::new(AtomicU64::new(0));
        let last_ws_send_ms = Arc::new(AtomicU64::new(0));
        let active_tools = Arc::new(AtomicU64::new(0));
        let audio_sent = Arc::new(AtomicBool::new(false));
        let heard_stop = Arc::new(AtomicBool::new(false));
        let denials = Arc::new(AtomicU64::new(0));
        let act_lock = Arc::new(tokio::sync::Mutex::new(()));
        let refs: Arc<Mutex<HashMap<String, ResolvedTarget>>> = Arc::new(Mutex::new(HashMap::new()));
        let answered: Arc<Mutex<VecDeque<(String, Value)>>> =
            Arc::new(Mutex::new(VecDeque::with_capacity(64)));
        let tool_handles: Arc<Mutex<HashMap<String, (String, tokio::task::AbortHandle)>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let cancelled_calls: Arc<Mutex<HashSet<String>>> = Arc::new(Mutex::new(HashSet::new()));
        let barged_calls: Arc<Mutex<HashSet<String>>> = Arc::new(Mutex::new(HashSet::new()));
        let task_store: Arc<Mutex<LiveTaskStore>> = Arc::new(Mutex::new(LiveTaskStore::default()));
        let prism_finished: Arc<Mutex<HashMap<String, String>>> = Arc::new(Mutex::new(HashMap::new()));
        let prism_waiting: Arc<Mutex<Vec<PrismPendingTool>>> = Arc::new(Mutex::new(Vec::new()));
        let start_epoch = Instant::now();

        // Task 1: Audio pump (24kHz -> 16kHz for Gemini/Qwen, native 24kHz for OpenAI)
        let out_audio = out_tx.clone();
        let lv_audio = last_voice_ms.clone();
        let as_audio = audio_sent.clone();
        let audio_pump = tokio::spawn(async move {
            let mut keepalive_tick = tokio::time::interval(Duration::from_millis(100));
            let mut last_sent = Instant::now();
            loop {
                tokio::select! {
                    maybe_pcm = audio_rx.recv() => {
                        let Some(pcm) = maybe_pcm else { break };
                        // Acoustic echo suppression gate: without headphones/hardware AEC, speaker audio
                        // leaks into the mic and causes self-interruption; when `headphone_barge_in` is
                        // enabled, keep mic hot during playback so the user can interrupt mid-sentence!
                        let echo_muted = !headphone_barge_in && speech::is_tts_busy(Duration::from_millis(450));
                        let silence_buf;
                        let pcm_out: &[i16] = if echo_muted {
                            silence_buf = vec![0i16; pcm.len()];
                            &silence_buf
                        } else {
                            &pcm
                        };
                        if !echo_muted && desktop_audio::pcm_rms(pcm_out) > 0.01 {
                            lv_audio.store(start_epoch.elapsed().as_millis() as u64, Ordering::Release);
                        }
                        let payload = match protocol {
                            LiveProtocol::GeminiBidi => {
                                let pcm16k = desktop_audio::resample_pcm16(pcm_out, WIRE_SAMPLE_RATE, 16_000);
                                let b64 = base64::engine::general_purpose::STANDARD
                                    .encode(desktop_audio::samples_to_le_bytes(&pcm16k));
                                json!({
                                    "realtimeInput": {
                                        "audio": { "mimeType": "audio/pcm;rate=16000", "data": b64 }
                                    }
                                })
                            }
                            LiveProtocol::GeminiDuplex => {
                                let pcm16k = desktop_audio::resample_pcm16(pcm_out, WIRE_SAMPLE_RATE, 16_000);
                                let b64 = base64::engine::general_purpose::STANDARD
                                    .encode(desktop_audio::samples_to_le_bytes(&pcm16k));
                                json!({ "event_type": "input.audio.append", "data": b64 })
                            }
                            LiveProtocol::OpenAIRealtime => {
                                let b64 = base64::engine::general_purpose::STANDARD
                                    .encode(desktop_audio::samples_to_le_bytes(pcm_out));
                                json!({ "type": "input_audio_buffer.append", "audio": b64 })
                            }
                            LiveProtocol::ElevenLabsLive => {
                                // Native 24 kHz PCM16LE straight to ElevenLabs Scribe v2 Realtime (zero resampling!)
                                let b64 = base64::engine::general_purpose::STANDARD
                                    .encode(desktop_audio::samples_to_le_bytes(pcm_out));
                                json!({
                                    "message_type": "input_audio_chunk",
                                    "audio_base_64": b64,
                                    "sample_rate": WIRE_SAMPLE_RATE,
                                    "commit": false
                                })
                            }
                            LiveProtocol::RimePrism | LiveProtocol::QwenRealtime => {
                                // Both Rime Prism (`prism.api.rime.ai`) and Qwen Omni expect 16 kHz PCM16LE
                                let pcm16k = desktop_audio::resample_pcm16(pcm_out, WIRE_SAMPLE_RATE, 16_000);
                                let b64 = base64::engine::general_purpose::STANDARD
                                    .encode(desktop_audio::samples_to_le_bytes(&pcm16k));
                                json!({ "type": "input_audio_buffer.append", "audio": b64 })
                            }
                        };
                        last_sent = Instant::now();
                        as_audio.store(true, Ordering::Release);
                        if out_audio.send(Message::Text(payload.to_string().into())).await.is_err() {
                            break;
                        }
                    }
                    _ = keepalive_tick.tick(), if protocol == LiveProtocol::GeminiDuplex => {
                        // Freefall `live/interactions.py:267`: Duplex audio stream must NEVER pause!
                        if last_sent.elapsed() >= Duration::from_millis(100) {
                            let zeros = vec![0u8; 3200]; // 100 ms silence @ 16 kHz PCM16
                            let b64 = base64::engine::general_purpose::STANDARD.encode(zeros);
                            let payload = json!({ "event_type": "input.audio.append", "data": b64 });
                            last_sent = Instant::now();
                            if out_audio.send(Message::Text(payload.to_string().into())).await.is_err() {
                                break;
                            }
                        }
                    }
                }
            }
        });

        // Task 2: Freefall 1:1 Adaptive Change-Gated Frame Pump (`live/agent.py:383-424`)
        // Fixes the #1 "live 也不知道我在干啥" bug:
        // - Sends Frame-0 IMMEDIATELY on connect (even if ring only has a heartbeat or is empty!).
        // - Uses `FrameGate::diff_grids(last_sent_luma, newest.luma_grid)` instead of `!newest.changed`,
        //   so 1.0 s capture heartbeats NEVER drop real screen changes!
        // - Supports OpenAI Realtime changed-region cropping + rebase chain (`keep_images = 2`).
        let out_frame = out_tx.clone();
        let lv_frame = last_voice_ms.clone();
        let la_frame = last_act_ms.clone();
        let lt_frame = last_tool_ms.clone();
        let lws_frame = last_ws_send_ms.clone();
        let at_frame = active_tools.clone();
        let as_frame = audio_sent.clone();
        let frame_pump = tokio::spawn(async move {
            let ring = desktop_capture::shared_ring();
            let mut last_seq = 0u64;
            let mut last_sent = Instant::now() - Duration::from_secs(10);
            let mut last_sent_luma: Option<Arc<[u8]>> = None;
            let mut last_sent_dims: (u32, u32) = (0, 0);
            let mut last_prism_ctx = String::new();
            let mut openai_chain = OpenAiImageChain::new();

            // ElevenLabs Scribe Realtime is an audio-only STT socket; keep ScreenCaptureKit FrameRing warm
            // for instant 0 ms frames in `desktop_agent::run_task`, without sending image JSON to Scribe.
            if protocol == LiveProtocol::ElevenLabsLive {
                return;
            }

            // Ensure at least one initial screen frame exists immediately upon Live connect!
            if ring.newest().is_none() {
                let _ = tokio::task::spawn_blocking(|| {
                    desktop_capture::grab_fresh_frame(Duration::from_millis(450))
                })
                .await;
            }

            loop {
                // Qwen Omni requires audio before the first image (`live/qwen.py:11-12`)
                if protocol == LiveProtocol::QwenRealtime && !as_frame.load(Ordering::Acquire) {
                    tokio::time::sleep(Duration::from_millis(60)).await;
                    continue;
                }

                // On Frame-0 (`last_sent_luma.is_none()`), use `ring.newest()` immediately without waiting!
                let frame_ready = if last_sent_luma.is_none() {
                    if let Some(f) = ring.newest() {
                        Some(f)
                    } else {
                        ring.wait_for_seq(last_seq, Duration::from_secs(5)).await
                    }
                } else {
                    ring.wait_for_seq(last_seq, Duration::from_secs(5)).await
                };

                let Some(_) = frame_ready else {
                    // 60 s keepalive frame when idle and NOT password-held (`live/agent.py:390-398`)
                    let now_ms = start_epoch.elapsed().as_millis() as u64;
                    let idle_ms = now_ms.saturating_sub(lws_frame.load(Ordering::Acquire));
                    if last_sent_luma.is_some()
                        && idle_ms >= 60_000
                        && ring.held_reason().is_none()
                    {
                        if let Some(latest) = ring.newest() {
                            let msgs = build_live_frame_messages(
                                protocol,
                                &latest,
                                None,
                                &mut openai_chain,
                            );
                            for m in msgs {
                                let _ = out_frame.send(Message::Text(m.to_string().into())).await;
                            }
                            last_sent = Instant::now();
                        }
                    }
                    continue;
                };

                // Adaptive pacing loop (wakes every 100 ms so speaking, tool call, or act wakes early!)
                if last_sent_luma.is_some() {
                    loop {
                        let now_ms = start_epoch.elapsed().as_millis() as u64;
                        let act_t = la_frame.load(Ordering::Acquire);
                        let act_age_ms = now_ms.saturating_sub(act_t);
                        let voice_age_ms = now_ms.saturating_sub(lv_frame.load(Ordering::Acquire));
                        let tool_t = lt_frame.load(Ordering::Acquire);
                        let tool_age_ms = now_ms.saturating_sub(tool_t);
                        let fast_gap = 1.0 / protocol.max_fps().max(0.05);
                        let gap_s = if act_t > 0 && act_age_ms < 2_000 {
                            // 2.0 s post-action burst!
                            fast_gap.min(1.0 / protocol.burst_fps().max(0.05))
                        } else if voice_age_ms < 1_000
                            || (tool_t > 0 && tool_age_ms < 4_000)
                            || at_frame.load(Ordering::Acquire) > 0
                        {
                            fast_gap
                        } else {
                            fast_gap.max(3.0) // Idle: 1 frame every 3 s
                        };
                        let wait_s = gap_s - last_sent.elapsed().as_secs_f64();
                        if wait_s <= 0.0 {
                            break;
                        }
                        tokio::time::sleep(Duration::from_secs_f64(wait_s.min(0.1))).await;
                    }
                }

                let Some(newest) = ring.newest() else { continue };
                last_seq = newest.seq;
                if ring.held_reason().is_some() {
                    continue;
                }

                // Exact Freefall `diff_box(prev, img)` on our 256×160 luma grid (~0.03 ms, zero JPEG decode!)
                let prev_ref = if last_sent_dims == (newest.width, newest.height) {
                    last_sent_luma.as_deref()
                } else {
                    None
                };
                let (frac, diff_rect) = FrameGate::diff_grids(
                    prev_ref,
                    &newest.luma_grid,
                    newest.width,
                    newest.height,
                    24,
                );
                let Some(rect) = diff_rect else {
                    continue;
                };

                // OpenAI Realtime changed-region crop when `< 30%` of the screen changed (`live/agent.py:417`)
                let crop_arg = if protocol == LiveProtocol::OpenAIRealtime
                    && last_sent_luma.is_some()
                    && openai_chain.prefers_crops()
                    && frac < 0.30
                {
                    Some(rect)
                } else {
                    None
                };

                // Rime Prism is Speech-to-Speech (no raw video frames): inject silent `[Screen context]`
                // via `conversation.item.create` (active app + visible AX elements) whenever the UI changes!
                let msgs = if protocol == LiveProtocol::RimePrism {
                    let front = desktop_agent::frontmost_app_info()
                        .map(|(n, _)| n)
                        .unwrap_or_else(|| "Unknown".into());
                    let ax = collect_ax_for_frame(&newest).await;
                    let summary = format_prism_screen_context(&front, &ax);
                    if summary == last_prism_ctx {
                        last_sent_luma = Some(newest.luma_grid.clone());
                        last_sent_dims = (newest.width, newest.height);
                        continue;
                    }
                    last_prism_ctx = summary.clone();
                    vec![json!({
                        "type": "conversation.item.create",
                        "item": {
                            "type": "message",
                            "role": "user",
                            "content": [{ "type": "input_text", "text": summary }]
                        }
                    })]
                } else {
                    build_live_frame_messages(protocol, &newest, crop_arg, &mut openai_chain)
                };
                let mut send_ok = !msgs.is_empty();
                for m in msgs {
                    if out_frame.send(Message::Text(m.to_string().into())).await.is_err() {
                        send_ok = false;
                        break;
                    }
                }
                if !send_ok {
                    break;
                }
                last_sent = Instant::now();
                last_sent_luma = Some(newest.luma_grid.clone());
                last_sent_dims = (newest.width, newest.height);
            }
        });

        // Task 3: Single owner of live WebSocket (`ws`), handling both outbound `out_rx`
        // AND inbound server events + transparent session resumption / rotation!
        let mut active_ws = conn.ws;
        let mut interaction_id = conn.interaction_id;
        let mut resumption_handle: Option<String> = None;
        let mut go_away_received = false;
        let mut pending_queue: VecDeque<Value> = conn.pending_events.into();

        let mut agent_text = String::new();
        let mut user_text = String::new();
        let mut duplex_sources: HashMap<String, String> = HashMap::new();
        let mut duplex_said: HashMap<String, String> = HashMap::new();
        let mut prism_item_id = String::new();
        let mut user_stopped = false;
        let mut resumption_handle_at: Option<Instant> = None;
        let mut stall_tick = tokio::time::interval(Duration::from_millis(400));

        'session: loop {
            // Freefall 2h Gemini session resumption handle TTL (`7200s`)
            if resumption_handle_at.is_some_and(|t| t.elapsed() >= Duration::from_secs(7_200)) {
                resumption_handle = None;
                resumption_handle_at = None;
            }
            if resumption_handle.is_some() && resumption_handle_at.is_none() {
                resumption_handle_at = Some(Instant::now());
            }
            // Drain any early events buffered during handshake/reconnect before reading socket
            if let Some(val) = pending_queue.pop_front() {
                let outcome = handle_inbound_live_json(
                    protocol,
                    is_full_duplex,
                    duplex_accepts_text,
                    speak,
                    confirm_risky,
                    &val,
                    &app_loop,
                    &provider_label,
                    &out_tx,
                    &planner_provider,
                    &planner_model,
                    &voice_loop,
                    start_epoch,
                    &last_act_ms,
                    &last_tool_ms,
                    &active_tools,
                    &heard_stop,
                    &denials,
                    &act_lock,
                    &refs,
                    &answered,
                    &tool_handles,
                    &cancelled_calls,
                    &barged_calls,
                    &task_store,
                    &prism_finished,
                    &prism_waiting,
                    &mut prism_item_id,
                    &mut agent_text,
                    &mut user_text,
                    &mut duplex_sources,
                    &mut duplex_said,
                    &mut resumption_handle,
                    &mut go_away_received,
                    &mut interaction_id,
                );
                match outcome {
                    InboundOutcome::Continue => continue,
                    InboundOutcome::Reconnect => {
                        if let Some(new_conn) = try_live_reconnect(
                            protocol,
                            &effective_model_loop,
                            speak,
                            voice_loop.as_deref(),
                            &sys_prompt_reconnect,
                            &auth_reconnect,
                            resumption_handle.as_deref(),
                            interaction_id.as_deref(),
                        )
                        .await
                        {
                            active_ws = new_conn.ws;
                            if new_conn.interaction_id.is_some() {
                                interaction_id = new_conn.interaction_id;
                            }
                            go_away_received = false;
                            pending_queue.extend(new_conn.pending_events);
                            continue;
                        }
                        break 'session;
                    }
                    InboundOutcome::Closed => break 'session,
                }
            }

            // Proactive Gemini Bidi `goAway` rotation so 10-min socket cap never drops the session!
            if protocol == LiveProtocol::GeminiBidi
                && go_away_received
                && resumption_handle.is_some()
            {
                if let Some(new_conn) = try_live_reconnect(
                    protocol,
                    &effective_model_loop,
                    speak,
                    voice_loop.as_deref(),
                    &sys_prompt_reconnect,
                    &auth_reconnect,
                    resumption_handle.as_deref(),
                    None,
                )
                .await
                {
                    active_ws = new_conn.ws;
                    go_away_received = false;
                    pending_queue.extend(new_conn.pending_events);
                    continue;
                }
                break 'session;
            }

            tokio::select! {
                _ = stall_tick.tick() => {
                    if let Ok(mut w) = desktop_audio::mic_watch().lock() {
                        if w.take_recovered() {
                            native_overlay::show_say("麦克风音频已恢复");
                            emit_live(&app_loop, "mic_recovered", true, Some(&provider_label), None, None, None, None);
                        } else if w.check_stalled() {
                            native_overlay::show_say("麦克风无音频输入，请检查系统麦克风权限或设备");
                            emit_live(&app_loop, "mic_stall", true, Some(&provider_label), None, Some("麦克风无音频输入"), None, None);
                        } else if w.check_auto_stop() && !desktop_agent::has_pending_confirm() {
                            native_overlay::show_say("麦克风持续 12 秒无输入，已自动停止实时语音");
                            emit_live(&app_loop, "error", false, Some(&provider_label), None, Some("麦克风持续无输入，已自动停止"), None, None);
                            user_stopped = true;
                            break 'session;
                        }
                    }
                }
                _ = cancel_rx.changed() => {
                    if *cancel_rx.borrow() {
                        user_stopped = true;
                        break 'session;
                    }
                }
                maybe_out = out_rx.recv() => {
                    let Some(msg) = maybe_out else { break 'session };
                    if active_ws.send(msg).await.is_err() {
                        // Try transparent reconnect on write drop
                        if let Some(new_conn) = try_live_reconnect(
                            protocol,
                            &effective_model_loop,
                            speak,
                            voice_loop.as_deref(),
                            &sys_prompt_reconnect,
                            &auth_reconnect,
                            resumption_handle.as_deref(),
                            interaction_id.as_deref(),
                        ).await {
                            active_ws = new_conn.ws;
                            if new_conn.interaction_id.is_some() {
                                interaction_id = new_conn.interaction_id;
                            }
                            go_away_received = false;
                            pending_queue.extend(new_conn.pending_events);
                            continue;
                        }
                        break 'session;
                    }
                    last_ws_send_ms.store(start_epoch.elapsed().as_millis() as u64, Ordering::Release);
                }
                incoming = active_ws.next() => {
                    let text_payload = match incoming {
                        Some(Ok(Message::Text(t))) => t.to_string(),
                        Some(Ok(Message::Binary(b))) => String::from_utf8_lossy(&b).into_owned(),
                        Some(Ok(Message::Ping(p))) => {
                            let _ = active_ws.send(Message::Pong(p)).await;
                            continue;
                        }
                        Some(Ok(Message::Pong(_))) => continue,
                        Some(Ok(Message::Close(frame))) => {
                            log::info!(
                                "[desktop-live] socket closed spec={provider_label} user_stopped={user_stopped} frame={frame:?}"
                            );
                            if !user_stopped {
                                if let Some(new_conn) = try_live_reconnect(
                                    protocol,
                                    &effective_model_loop,
                                    speak,
                                    voice_loop.as_deref(),
                                    &sys_prompt_reconnect,
                                    &auth_reconnect,
                                    resumption_handle.as_deref(),
                                    interaction_id.as_deref(),
                                ).await {
                                    log::info!("[desktop-live] reconnected spec={provider_label}");
                                    active_ws = new_conn.ws;
                                    if new_conn.interaction_id.is_some() {
                                        interaction_id = new_conn.interaction_id;
                                    }
                                    go_away_received = false;
                                    pending_queue.extend(new_conn.pending_events);
                                    continue;
                                }
                            }
                            break 'session;
                        }
                        Some(Err(err)) => {
                            log::warn!(
                                "[desktop-live] socket error spec={provider_label} user_stopped={user_stopped} err={err}"
                            );
                            if !user_stopped {
                                if let Some(new_conn) = try_live_reconnect(
                                    protocol,
                                    &effective_model_loop,
                                    speak,
                                    voice_loop.as_deref(),
                                    &sys_prompt_reconnect,
                                    &auth_reconnect,
                                    resumption_handle.as_deref(),
                                    interaction_id.as_deref(),
                                ).await {
                                    log::info!("[desktop-live] reconnected after error spec={provider_label}");
                                    active_ws = new_conn.ws;
                                    if new_conn.interaction_id.is_some() {
                                        interaction_id = new_conn.interaction_id;
                                    }
                                    go_away_received = false;
                                    pending_queue.extend(new_conn.pending_events);
                                    continue;
                                }
                            }
                            break 'session;
                        }
                        None => {
                            log::info!(
                                "[desktop-live] socket EOF spec={provider_label} user_stopped={user_stopped}"
                            );
                            if !user_stopped {
                                if let Some(new_conn) = try_live_reconnect(
                                    protocol,
                                    &effective_model_loop,
                                    speak,
                                    voice_loop.as_deref(),
                                    &sys_prompt_reconnect,
                                    &auth_reconnect,
                                    resumption_handle.as_deref(),
                                    interaction_id.as_deref(),
                                ).await {
                                    log::info!("[desktop-live] reconnected after EOF spec={provider_label}");
                                    active_ws = new_conn.ws;
                                    if new_conn.interaction_id.is_some() {
                                        interaction_id = new_conn.interaction_id;
                                    }
                                    go_away_received = false;
                                    pending_queue.extend(new_conn.pending_events);
                                    continue;
                                }
                            }
                            break 'session;
                        }
                        _ => continue,
                    };

                    let Ok(val) = serde_json::from_str::<Value>(&text_payload) else { continue };
                    let outcome = handle_inbound_live_json(
                        protocol,
                        is_full_duplex,
                        duplex_accepts_text,
                        speak,
                        confirm_risky,
                        &val,
                        &app_loop,
                        &provider_label,
                        &out_tx,
                        &planner_provider,
                        &planner_model,
                        &voice_loop,
                        start_epoch,
                        &last_act_ms,
                        &last_tool_ms,
                        &active_tools,
                        &heard_stop,
                        &denials,
                        &act_lock,
                        &refs,
                        &answered,
                        &tool_handles,
                        &cancelled_calls,
                        &barged_calls,
                        &task_store,
                        &prism_finished,
                        &prism_waiting,
                        &mut prism_item_id,
                        &mut agent_text,
                        &mut user_text,
                        &mut duplex_sources,
                        &mut duplex_said,
                        &mut resumption_handle,
                        &mut go_away_received,
                        &mut interaction_id,
                    );
                    match outcome {
                        InboundOutcome::Continue => {}
                        InboundOutcome::Reconnect => {
                            if let Some(new_conn) = try_live_reconnect(
                                protocol,
                                &effective_model_loop,
                                speak,
                                voice_loop.as_deref(),
                                &sys_prompt_reconnect,
                                &auth_reconnect,
                                resumption_handle.as_deref(),
                                interaction_id.as_deref(),
                            ).await {
                                active_ws = new_conn.ws;
                                if new_conn.interaction_id.is_some() {
                                    interaction_id = new_conn.interaction_id;
                                }
                                go_away_received = false;
                                pending_queue.extend(new_conn.pending_events);
                            } else {
                                break 'session;
                            }
                        }
                        InboundOutcome::Closed => break 'session,
                    }
                }
            }
        }

        // Graceful shutdown: notify Gemini Full-Duplex `interaction.complete` & cancel running tools
        if protocol == LiveProtocol::GeminiDuplex {
            let _ = tokio::time::timeout(
                Duration::from_millis(250),
                active_ws.send(Message::Text(
                    json!({ "event_type": "interaction.complete" }).to_string().into(),
                )),
            )
            .await;
        }
        if let Ok(mut map) = tool_handles.lock() {
            for (_, (_, h)) in map.drain() {
                h.abort();
            }
        }
        audio_pump.abort();
        frame_pump.abort();
        if LIVE_GEN.load(Ordering::Acquire) == my_gen {
            LIVE_ACTIVE.store(false, Ordering::Release);
            desktop_audio::stop_mic();
            native_overlay::set_mic_status(false, false);
            emit_live(
                &app_loop,
                "state",
                false,
                Some(&provider_label),
                None,
                None,
                None,
                Some(if user_stopped { "stopped" } else { "disconnected" }),
            );
        }
    });

    *live_slot().lock().await = Some(ActiveLiveHandle {
        _gen: my_gen,
        cancel_tx,
        task,
    });
    emit_live(
        &app,
        "state",
        true,
        Some(&effective_spec),
        None,
        None,
        None,
        Some("connected"),
    );
    Ok(json!({
        "ok": true,
        "provider": effective_spec,
        "model": effective_model,
        "fullDuplex": is_full_duplex
    }))
}

#[allow(clippy::too_many_arguments)]
async fn try_live_reconnect(
    protocol: LiveProtocol,
    model: &str,
    speak: bool,
    voice: Option<&str>,
    system_prompt: &str,
    auth: &Value,
    resumption_handle: Option<&str>,
    interaction_id: Option<&str>,
) -> Option<ConnectedLive> {
    match protocol {
        LiveProtocol::GeminiBidi => {
            let handle = resumption_handle.filter(|s| !s.is_empty())?;
            connect_and_handshake(protocol, model, speak, voice, system_prompt, auth, Some(handle), None)
                .await
                .ok()
        }
        LiveProtocol::GeminiDuplex => {
            let id = interaction_id.filter(|s| !s.is_empty())?;
            connect_and_handshake(protocol, model, speak, voice, system_prompt, auth, None, Some(id))
                .await
                .ok()
        }
        _ => None,
    }
}

#[derive(Clone, Debug)]
struct PrismPendingTool {
    call_id: String,
    response_id: String,
    output: String,
    speak: bool,
}

fn format_prism_screen_context(frontmost: &str, ax: &[AxElementItem]) -> String {
    let mut labels: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for el in ax {
        let name = el.name.trim();
        if name.is_empty() || name.chars().count() > 40 {
            continue;
        }
        let tag = format!("{}:{}", el.role, name);
        if seen.insert(tag) {
            labels.push(name.to_string());
            if labels.len() >= 18 {
                break;
            }
        }
    }
    if labels.is_empty() {
        format!("[Screen context] Active app: {frontmost}.")
    } else {
        format!(
            "[Screen context] Active app: {frontmost}. Visible UI: {}.",
            labels.join(" | ")
        )
    }
}

async fn send_prism_tool_continuation(
    out_tx: &tokio::sync::mpsc::Sender<Message>,
    call_id: &str,
    response_id: &str,
    output: &str,
    status: &str,
    speak: bool,
    trigger_continuation: bool,
) {
    let clipped: String = output.trim().chars().take(600).collect();
    let created = json!({
        "type": "conversation.item.create",
        "item": {
            "type": "function_call_output",
            "call_id": call_id,
            "output": clipped
        }
    });
    let _ = out_tx.send(Message::Text(created.to_string().into())).await;
    if trigger_continuation && status == "completed" && speak {
        let cont = json!({
            "type": "response.create",
            "response": {
                "metadata": {
                    "prism_cause": "tool_continuation",
                    "prism_parent_response_id": response_id
                }
            }
        });
        let _ = out_tx.send(Message::Text(cont.to_string().into())).await;
    }
}

/// Filter out pure punctuation / 1-2 char ambient mic noise bursts (e.g. `"-т"`, `"..."`, `"uh"`).
fn is_plausible_voice_utterance(text: &str) -> bool {
    let meaningful: Vec<char> = text
        .chars()
        .filter(|c| c.is_alphanumeric() || ('\u{4E00}'..='\u{9FFF}').contains(c))
        .collect();
    if meaningful.is_empty() {
        return false;
    }
    let has_cjk = meaningful.iter().any(|c| ('\u{4E00}'..='\u{9FFF}').contains(c));
    if has_cjk {
        !meaningful.is_empty()
    } else {
        meaningful.len() >= 2
    }
}

enum InboundOutcome {
    Continue,
    Reconnect,
    Closed,
}

#[allow(clippy::too_many_arguments)]
fn handle_inbound_live_json(
    protocol: LiveProtocol,
    is_full_duplex: bool,
    duplex_accepts_text: bool,
    speak: bool,
    confirm_risky: bool,
    val: &Value,
    app_loop: &AppHandle,
    provider_label: &str,
    out_tx: &tokio::sync::mpsc::Sender<Message>,
    planner_provider: &Option<String>,
    planner_model: &Option<String>,
    live_voice: &Option<String>,
    start_epoch: Instant,
    last_act_ms: &Arc<AtomicU64>,
    last_tool_ms: &Arc<AtomicU64>,
    active_tools: &Arc<AtomicU64>,
    heard_stop: &Arc<AtomicBool>,
    denials: &Arc<AtomicU64>,
    act_lock: &Arc<tokio::sync::Mutex<()>>,
    refs: &Arc<Mutex<HashMap<String, ResolvedTarget>>>,
    answered: &Arc<Mutex<VecDeque<(String, Value)>>>,
    tool_handles: &Arc<Mutex<HashMap<String, (String, tokio::task::AbortHandle)>>>,
    cancelled_calls: &Arc<Mutex<HashSet<String>>>,
    barged_calls: &Arc<Mutex<HashSet<String>>>,
    task_store: &Arc<Mutex<LiveTaskStore>>,
    prism_finished: &Arc<Mutex<HashMap<String, String>>>,
    prism_waiting: &Arc<Mutex<Vec<PrismPendingTool>>>,
    prism_item_id: &mut String,
    agent_text: &mut String,
    user_text: &mut String,
    duplex_sources: &mut HashMap<String, String>,
    duplex_said: &mut HashMap<String, String>,
    resumption_handle: &mut Option<String>,
    go_away_received: &mut bool,
    interaction_id: &mut Option<String>,
) -> InboundOutcome {
    if protocol == LiveProtocol::GeminiDuplex {
        let events: Vec<&Value> = val
            .get("events")
            .and_then(Value::as_array)
            .map(|arr| arr.iter().collect())
            .unwrap_or_else(|| vec![val]);
        for ev in events {
            let kind = ev.get("event_type").and_then(Value::as_str).unwrap_or("");
            match kind {
                "interaction.created" | "interaction.connected" => {
                    if let Some(id) = ev.get("interaction_id").and_then(Value::as_str) {
                        *interaction_id = Some(id.to_string());
                    }
                }
                "interaction.requires_reconnection" => {
                    return InboundOutcome::Reconnect;
                }
                "output.audio.append" if speak && !heard_stop.load(Ordering::Acquire) => {
                    if let Some(b64) = ev.get("data").and_then(Value::as_str) {
                        if let Ok(pcm) = base64::engine::general_purpose::STANDARD.decode(b64.as_bytes()) {
                            let _ = desktop_audio::play_pcm24k(&pcm);
                        }
                    }
                }
                "output.transcript.start" => {
                    let tid = ev.get("transcript_id").and_then(Value::as_str).unwrap_or("").to_string();
                    let src = ev.get("source").and_then(Value::as_str).unwrap_or("").to_string();
                    duplex_sources.insert(tid, src.clone());
                    if src == "user" {
                        // Exact Freefall `live/agent.py:_barge_in()` for full-duplex models:
                        // reset heard_stop, cancel running tool calls with BARGED_IN reply,
                        // and flush queued agent voice!
                        if is_full_duplex {
                            heard_stop.store(false, Ordering::Release);
                            barge_in_running_tools(
                                protocol,
                                out_tx,
                                tool_handles,
                                barged_calls,
                                answered,
                            );
                            if desktop_audio::is_player_playing(Duration::from_secs(1)) {
                                desktop_audio::flush_player();
                                agent_text.clear();
                                emit_live(app_loop, "activity", true, Some(provider_label), Some("agent"), None, None, Some("interrupted"));
                            }
                        }
                        emit_live(app_loop, "activity", true, Some(provider_label), Some("user"), None, None, Some("speech_started"));
                    }
                }
                "output.transcript.delta" => {
                    if ev.get("transcription_type").and_then(Value::as_str) == Some("interim") {
                        continue;
                    }
                    let tid = ev.get("transcript_id").and_then(Value::as_str).unwrap_or("");
                    let src = ev
                        .get("source")
                        .and_then(Value::as_str)
                        .or_else(|| duplex_sources.get(tid).map(String::as_str))
                        .unwrap_or("");
                    let txt = ev.get("text").and_then(Value::as_str).unwrap_or("");
                    if txt.is_empty() {
                        continue;
                    }
                    if src == "user" {
                        let acc = duplex_said.entry(tid.to_string()).or_default();
                        acc.push_str(txt);
                        native_overlay::show_transcript(acc.as_str());
                        emit_live(app_loop, "transcript", true, Some(provider_label), Some("user"), Some(acc.as_str()), Some(false), None);
                    } else if !heard_stop.load(Ordering::Acquire) {
                        agent_text.push_str(txt);
                        native_overlay::show_say(agent_text.as_str());
                        emit_live(app_loop, "transcript", true, Some(provider_label), Some("agent"), Some(agent_text.as_str()), Some(false), None);
                    }
                }
                "output.transcript.stop" => {
                    let tid = ev.get("transcript_id").and_then(Value::as_str).unwrap_or("");
                    let src = duplex_sources
                        .remove(tid)
                        .or_else(|| ev.get("source").and_then(Value::as_str).map(ToOwned::to_owned))
                        .unwrap_or_default();
                    if src == "user" {
                        if let Some(said) = duplex_said.remove(tid) {
                            if !said.trim().is_empty() {
                                emit_live(app_loop, "transcript", true, Some(provider_label), Some("user"), Some(&said), Some(true), None);
                                // Exact Freefall `_spoken_stop()` on final utterance!
                                if is_full_duplex && desktop_audio::is_stop_utterance(&said) {
                                    heard_stop.store(true, Ordering::Release);
                                    desktop_audio::flush_player();
                                    agent_text.clear();
                                    cancel_all_running_tools(tool_handles);
                                    desktop_agent::stop_active_run("语音急停");
                                    emit_live(app_loop, "activity", true, Some(provider_label), Some("agent"), None, None, Some("interrupted"));
                                }
                            }
                        }
                        emit_live(app_loop, "activity", true, Some(provider_label), Some("user"), None, None, Some("speech_stopped"));
                    } else {
                        if !agent_text.trim().is_empty() {
                            emit_live(app_loop, "transcript", true, Some(provider_label), Some("agent"), Some(agent_text.as_str()), Some(true), None);
                        }
                        agent_text.clear();
                    }
                }
                "output.interrupted" => {
                    desktop_audio::flush_player();
                    agent_text.clear();
                    emit_live(app_loop, "activity", true, Some(provider_label), Some("agent"), None, None, Some("interrupted"));
                }
                "function_call" => {
                    let cid = ev.get("call_id").or_else(|| ev.get("id")).and_then(Value::as_str).unwrap_or("").to_string();
                    let name = ev.get("name").and_then(Value::as_str).unwrap_or("").to_string();
                    let args = match ev.get("arguments") {
                        Some(Value::String(s)) => serde_json::from_str::<Value>(s).unwrap_or_else(|_| json!({})),
                        Some(v) => v.clone(),
                        None => json!({}),
                    };
                    dispatch_live_tool(
                        protocol,
                        duplex_accepts_text,
                        app_loop.clone(),
                        out_tx.clone(),
                        cid,
                        name,
                        args,
                        confirm_risky,
                        planner_provider.clone(),
                        planner_model.clone(),
                        start_epoch,
                        last_act_ms.clone(),
                        last_tool_ms.clone(),
                        active_tools.clone(),
                        heard_stop.clone(),
                        denials.clone(),
                        act_lock.clone(),
                        refs.clone(),
                        answered.clone(),
                        tool_handles.clone(),
                        cancelled_calls.clone(),
                        barged_calls.clone(),
                        task_store.clone(),
                        None,
                    );
                }
                "step.start" => {
                    if let Some(step) = ev.get("step") {
                        if step.get("type").and_then(Value::as_str) == Some("function_call") {
                            let cid = step.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                            let name = step.get("name").and_then(Value::as_str).unwrap_or("").to_string();
                            let args = step.get("arguments").cloned().unwrap_or_else(|| json!({}));
                            dispatch_live_tool(
                                protocol,
                                duplex_accepts_text,
                                app_loop.clone(),
                                out_tx.clone(),
                                cid,
                                name,
                                args,
                                confirm_risky,
                                planner_provider.clone(),
                                planner_model.clone(),
                                start_epoch,
                                last_act_ms.clone(),
                                last_tool_ms.clone(),
                                active_tools.clone(),
                                heard_stop.clone(),
                                denials.clone(),
                                act_lock.clone(),
                                refs.clone(),
                                answered.clone(),
                                tool_handles.clone(),
                                cancelled_calls.clone(),
                                barged_calls.clone(),
                                task_store.clone(),
                                None,
                            );
                        }
                    }
                }
                "interaction.completed" | "interaction.cancelled" | "interaction.canceled" => {
                    return InboundOutcome::Closed;
                }
                "error" => {
                    let msg = ev.pointer("/error/message").and_then(Value::as_str).unwrap_or("Gemini Full-Duplex error");
                    emit_live(app_loop, "error", true, Some(provider_label), None, None, None, Some(msg));
                }
                _ => {}
            }
        }
        return InboundOutcome::Continue;
    }

    if protocol == LiveProtocol::GeminiBidi {
        // Control fields: sessionResumptionUpdate & goAway (`providers/gemini_live.py`)
        if let Some(sru) = val.get("sessionResumptionUpdate").or_else(|| val.get("session_resumption_update")) {
            if let Some(h) = sru
                .get("newHandle")
                .or_else(|| sru.get("new_handle"))
                .and_then(Value::as_str)
            {
                if !h.is_empty() {
                    *resumption_handle = Some(h.to_string());
                }
            }
        }
        if val.get("goAway").is_some() || val.get("go_away").is_some() {
            *go_away_received = true;
        }
        if let Some(err) = val.get("error") {
            let msg = err
                .get("message")
                .or_else(|| err.get("status"))
                .and_then(Value::as_str)
                .unwrap_or("Gemini Live error");
            emit_live(app_loop, "error", true, Some(provider_label), None, None, None, Some(msg));
        }

        // Server-driven tool call cancellation (`live/gemini.py:144-148`)
        if let Some(cancel) = val.get("toolCallCancellation").or_else(|| val.get("tool_call_cancellation")) {
            if let Some(ids) = cancel.get("ids").and_then(Value::as_array) {
                for id_v in ids {
                    if let Some(cid) = id_v.as_str() {
                        if let Ok(mut cc) = cancelled_calls.lock() {
                            cc.insert(cid.to_string());
                        }
                        if let Ok(mut map) = tool_handles.lock() {
                            if let Some((_, h)) = map.remove(cid) {
                                h.abort();
                            }
                        }
                    }
                }
            }
        }

        // Voice activity detection (`live/gemini.py:149-151`)
        if let Some(va) = val.get("voiceActivity") {
            let active = va.get("type").and_then(Value::as_str) == Some("ACTIVITY_START");
            if active {
                user_text.clear();
                heard_stop.store(false, Ordering::Release);
                emit_live(app_loop, "activity", true, Some(provider_label), Some("user"), None, None, Some("speech_started"));
            } else {
                emit_live(app_loop, "activity", true, Some(provider_label), Some("user"), None, None, Some("speech_stopped"));
            }
        }

        if let Some(sc) = val.get("serverContent").or_else(|| val.get("server_content")) {
            let interrupted = sc.get("interrupted").and_then(Value::as_bool) == Some(true);
            if interrupted {
                desktop_audio::flush_player();
                agent_text.clear();
                emit_live(app_loop, "activity", true, Some(provider_label), Some("agent"), None, None, Some("interrupted"));
            }
            if let Some(in_tx) = sc.get("inputTranscription").or_else(|| sc.get("input_transcription")) {
                if let Some(it) = in_tx.get("text").and_then(Value::as_str) {
                    let finished = in_tx.get("finished").and_then(Value::as_bool) == Some(true);
                    if finished {
                        *user_text = it.to_string();
                    } else {
                        user_text.push_str(it);
                    }
                    native_overlay::show_transcript(user_text.as_str());
                    emit_live(
                        app_loop,
                        "transcript",
                        true,
                        Some(provider_label),
                        Some("user"),
                        Some(user_text.as_str()),
                        Some(finished),
                        None,
                    );
                }
            }
            if !interrupted {
                if let Some(ot) = sc
                    .pointer("/outputTranscription/text")
                    .or_else(|| sc.pointer("/output_transcription/text"))
                    .and_then(Value::as_str)
                {
                    if !heard_stop.load(Ordering::Acquire) {
                        agent_text.push_str(ot);
                        native_overlay::show_say(agent_text.as_str());
                        emit_live(app_loop, "transcript", true, Some(provider_label), Some("agent"), Some(agent_text.as_str()), Some(false), None);
                    }
                }
            }
            if let Some(parts) = sc
                .pointer("/modelTurn/parts")
                .or_else(|| sc.pointer("/model_turn/parts"))
                .and_then(Value::as_array)
            {
                for p in parts {
                    // Skip internal thinking parts (`live/gemini.py:167`)!
                    if p.get("thought").and_then(Value::as_bool) == Some(true) {
                        continue;
                    }
                    if speak && !heard_stop.load(Ordering::Acquire) {
                        if let Some(b64) = p
                            .pointer("/inlineData/data")
                            .or_else(|| p.pointer("/inline_data/data"))
                            .and_then(Value::as_str)
                        {
                            if let Ok(pcm) = base64::engine::general_purpose::STANDARD.decode(b64.as_bytes()) {
                                let _ = desktop_audio::play_pcm24k(&pcm);
                            }
                        }
                    }
                    if !interrupted {
                        if let Some(t) = p.get("text").and_then(Value::as_str) {
                            if !heard_stop.load(Ordering::Acquire) {
                                agent_text.push_str(t);
                                native_overlay::show_say(agent_text.as_str());
                                emit_live(app_loop, "transcript", true, Some(provider_label), Some("agent"), Some(agent_text.as_str()), Some(false), None);
                            }
                        }
                    }
                }
            }
            let turn_complete = sc
                .get("turnComplete")
                .or_else(|| sc.get("turn_complete"))
                .and_then(Value::as_bool)
                == Some(true);
            let interaction_status = sc
                .get("interactionStatus")
                .or_else(|| sc.get("interaction_status"))
                .and_then(Value::as_str);
            if turn_complete && interaction_status != Some("IN_PROGRESS") {
                if !agent_text.trim().is_empty() {
                    emit_live(app_loop, "transcript", true, Some(provider_label), Some("agent"), Some(agent_text.as_str()), Some(true), None);
                }
                agent_text.clear();
                user_text.clear();
            }
        }
        if let Some(calls) = val.pointer("/toolCall/functionCalls").and_then(Value::as_array) {
            for call in calls {
                let cid = call.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                let name = call.get("name").and_then(Value::as_str).unwrap_or("").to_string();
                let args = call.get("args").cloned().unwrap_or_else(|| json!({}));
                dispatch_live_tool(
                    protocol,
                    false,
                    app_loop.clone(),
                    out_tx.clone(),
                    cid,
                    name,
                    args,
                    confirm_risky,
                    planner_provider.clone(),
                    planner_model.clone(),
                    start_epoch,
                    last_act_ms.clone(),
                    last_tool_ms.clone(),
                    active_tools.clone(),
                    heard_stop.clone(),
                    denials.clone(),
                    act_lock.clone(),
                    refs.clone(),
                    answered.clone(),
                    tool_handles.clone(),
                    cancelled_calls.clone(),
                    barged_calls.clone(),
                    task_store.clone(),
                    None,
                );
            }
        }
        return InboundOutcome::Continue;
    }

    if protocol == LiveProtocol::ElevenLabsLive {
        let mt = val.get("message_type").and_then(Value::as_str).unwrap_or("");
        match mt {
            "partial_transcript" => {
                if let Some(t) = val.get("text").and_then(Value::as_str) {
                    let clean = t.trim();
                    if !clean.is_empty() && !speech::is_tts_busy(Duration::from_millis(450)) {
                        *user_text = clean.to_string();
                        native_overlay::show_transcript(clean);
                        emit_live(
                            app_loop,
                            "transcript",
                            true,
                            Some(provider_label),
                            Some("user"),
                            Some(clean),
                            Some(false),
                            None,
                        );
                    }
                }
            }
            "committed_transcript" | "committed_transcript_with_timestamps" => {
                let raw = val.get("text").and_then(Value::as_str).unwrap_or("");
                let clean = speech::clean_stt_transcript(raw);
                user_text.clear();
                if clean.is_empty() {
                    return InboundOutcome::Continue;
                }
                log::info!(
                    "[desktop-live] elevenlabs committed={clean:?} running={}",
                    desktop_agent::is_running()
                );
                native_overlay::show_transcript(&clean);
                emit_live(
                    app_loop,
                    "transcript",
                    true,
                    Some(provider_label),
                    Some("user"),
                    Some(&clean),
                    Some(true),
                    None,
                );
                // Always allow instant stop / confirm / reject even while planner is running!
                let front = desktop_agent::frontmost_app_info()
                    .map(|(n, _)| n)
                    .unwrap_or_default();
                if let Some(instant) = desktop_agent::parse_instant_command_for_app(&clean, &front) {
                    match instant {
                        desktop_agent::InstantAction::Confirm(approved) => {
                            desktop_agent::resolve_pending_confirm(approved);
                            return InboundOutcome::Continue;
                        }
                        desktop_agent::InstantAction::Stop => {
                            let _ = speech::stop_local_tts();
                            desktop_audio::flush_player();
                            desktop_agent::stop_active_run("ElevenLabs 语音急停");
                            return InboundOutcome::Continue;
                        }
                        _ => {}
                    }
                }
                if desktop_audio::is_stop_utterance(&clean) {
                    let _ = speech::stop_local_tts();
                    desktop_audio::flush_player();
                    desktop_agent::stop_active_run("ElevenLabs 语音急停");
                    return InboundOutcome::Continue;
                }
                if !is_plausible_voice_utterance(&clean) {
                    log::info!("[desktop-live] elevenlabs ignored short noise={clean:?}");
                    return InboundOutcome::Continue;
                }
                if !speech::is_tts_busy(Duration::from_millis(350)) {
                    let app_bg = app_loop.clone();
                    let prov_bg = planner_provider.clone();
                    let model_bg = planner_model.clone();
                    let voice_bg = live_voice.clone();
                    let label_bg = provider_label.to_string();
                    tokio::spawn(async move {
                        // Freefall `VoicePipeline` bystander gate (`addressed_to_agent`):
                        // Reject ambient video/TV/bystander chatter before barging in or acting!
                        if crate::desktop_decider::has_remote_decider() {
                            if let Some((p, via)) =
                                crate::desktop_decider::decide_addressed_to_agent(&clean).await
                            {
                                if p < 0.50 {
                                    log::info!(
                                        "[desktop-live] elevenlabs ignored bystander speech p={p:.2} via={via} text={clean:?}"
                                    );
                                    return;
                                }
                            }
                        }
                        // True vocal barge-in: if a previous task is running, stop it and pivot immediately!
                        if desktop_agent::is_running() {
                            let _ = speech::stop_local_tts();
                            desktop_audio::flush_player();
                            desktop_agent::stop_active_run("语音插话打断，切换新指令");
                            tokio::time::sleep(Duration::from_millis(60)).await;
                        }
                        let res = desktop_agent::run_task(
                            app_bg.clone(),
                            DesktopAgentRunRequest {
                                text: clean,
                                provider: prov_bg,
                                model: model_bg,
                                mode: Some(desktop_agent::current_mode()),
                                speak_replies: Some(speak),
                                tts_mode: Some(if speak { "elevenlabs".into() } else { "off".into() }),
                                tts_voice: voice_bg,
                                tts_rate: Some(1.05),
                                confirm_risky: Some(confirm_risky),
                                confirm_timeout_secs: Some(10.0),
                                action_speed: Some("fast".into()),
                                use_ax_elements: Some(true),
                                stream_planner: Some(true),
                                fast_thinking_off: Some(true),
                                decider_mode: None,
                                capture_scope: None,
                                target_app_pid: None,
                                target_app_name: None,
                            },
                        )
                        .await;
                        if let Ok(v) = res {
                            if let Some(summary) = v.get("summary").and_then(Value::as_str) {
                                if !summary.trim().is_empty() {
                                    emit_live(
                                        &app_bg,
                                        "transcript",
                                        true,
                                        Some(&label_bg),
                                        Some("agent"),
                                        Some(summary),
                                        Some(true),
                                        None,
                                    );
                                }
                            }
                        }
                    });
                }
            }
            other if other.contains("error") => {
                let msg = val
                    .get("error")
                    .or_else(|| val.get("message"))
                    .and_then(Value::as_str)
                    .unwrap_or("ElevenLabs Scribe Realtime error");
                emit_live(
                    app_loop,
                    "error",
                    true,
                    Some(provider_label),
                    None,
                    None,
                    None,
                    Some(msg),
                );
            }
            _ => {}
        }
        return InboundOutcome::Continue;
    }

    if protocol == LiveProtocol::RimePrism {
        let ev_type = val.get("type").and_then(Value::as_str).unwrap_or("");
        match ev_type {
            "input_audio_buffer.speech_started" => {
                desktop_audio::flush_player();
                user_text.clear();
                agent_text.clear();
                heard_stop.store(false, Ordering::Release);
                // True barge-in: cancel in-flight tools, stop delegated planner, and cancel/truncate ONLY active audio message!
                barge_in_running_tools(
                    protocol,
                    out_tx,
                    tool_handles,
                    barged_calls,
                    answered,
                );
                if desktop_agent::is_running() {
                    desktop_agent::stop_active_run("Rime 语音插话打断");
                }
                if let Ok(mut w) = prism_waiting.lock() {
                    w.clear();
                }
                let _ = out_tx.try_send(Message::Text(json!({ "type": "response.cancel" }).to_string().into()));
                if !prism_item_id.is_empty() {
                    let trunc_id = std::mem::take(prism_item_id);
                    let trunc = json!({
                        "type": "conversation.item.truncate",
                        "item_id": trunc_id,
                        "content_index": 0,
                        "audio_end_ms": 0
                    });
                    let _ = out_tx.try_send(Message::Text(trunc.to_string().into()));
                }
                emit_live(app_loop, "activity", true, Some(provider_label), Some("user"), None, None, Some("speech_started"));
                emit_live(app_loop, "activity", true, Some(provider_label), Some("agent"), None, None, Some("interrupted"));
            }
            "input_audio_buffer.speech_stopped" => {
                emit_live(app_loop, "activity", true, Some(provider_label), Some("user"), None, None, Some("speech_stopped"));
            }
            "conversation.item.input_audio_transcription.completed" => {
                if let Some(t) = val.get("transcript").and_then(Value::as_str) {
                    let trimmed = t.trim();
                    if !trimmed.is_empty() {
                        *user_text = trimmed.to_string();
                        native_overlay::show_transcript(trimmed);
                        emit_live(app_loop, "transcript", true, Some(provider_label), Some("user"), Some(trimmed), Some(true), None);
                        if desktop_audio::is_stop_utterance(trimmed) {
                            heard_stop.store(true, Ordering::Release);
                            desktop_audio::flush_player();
                            cancel_all_running_tools(tool_handles);
                            desktop_agent::stop_active_run("Rime 语音急停");
                        }
                    }
                }
            }
            "response.output_item.added" => {
                // Only track assistant audio/message items for `conversation.item.truncate`!
                // Never store `function_call` item IDs (prevents Rime Prism `no reply "item_..."` error).
                let item_type = val.pointer("/item/type").and_then(Value::as_str).unwrap_or("");
                if item_type == "message" {
                    if let Some(id) = val.pointer("/item/id").and_then(Value::as_str) {
                        *prism_item_id = id.to_string();
                    }
                }
            }
            "response.audio.delta" if speak && !heard_stop.load(Ordering::Acquire) => {
                if let Some(b64) = val.get("delta").and_then(Value::as_str) {
                    if let Ok(pcm) = base64::engine::general_purpose::STANDARD.decode(b64.as_bytes()) {
                        let _ = desktop_audio::play_pcm24k(&pcm);
                    }
                }
            }
            "response.audio_transcript.delta" | "response.text.delta" => {
                if !heard_stop.load(Ordering::Acquire) {
                    if let Some(d) = val.get("delta").and_then(Value::as_str) {
                        agent_text.push_str(d);
                        native_overlay::show_say(agent_text.as_str());
                        emit_live(app_loop, "transcript", true, Some(provider_label), Some("agent"), Some(agent_text.as_str()), Some(false), None);
                    }
                }
            }
            "response.audio_transcript.done" | "response.text.done" => {
                if !heard_stop.load(Ordering::Acquire) {
                    let said = val
                        .get("transcript")
                        .or_else(|| val.get("text"))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim();
                    if !said.is_empty() {
                        *agent_text = said.to_string();
                        native_overlay::show_say(said);
                        emit_live(app_loop, "transcript", true, Some(provider_label), Some("agent"), Some(said), Some(true), None);
                    }
                }
            }
            "response.function_call_arguments.done" => {
                let cid = val.get("call_id").and_then(Value::as_str).unwrap_or("").to_string();
                let rid = val.get("response_id").and_then(Value::as_str).unwrap_or("").to_string();
                let name = val.get("name").and_then(Value::as_str).unwrap_or("").to_string();
                let args_str = val.get("arguments").and_then(Value::as_str).unwrap_or("{}");
                let args: Value = serde_json::from_str(args_str).unwrap_or_else(|_| json!({}));
                dispatch_live_tool(
                    protocol,
                    false,
                    app_loop.clone(),
                    out_tx.clone(),
                    cid,
                    name,
                    args,
                    confirm_risky,
                    planner_provider.clone(),
                    planner_model.clone(),
                    start_epoch,
                    last_act_ms.clone(),
                    last_tool_ms.clone(),
                    active_tools.clone(),
                    heard_stop.clone(),
                    denials.clone(),
                    act_lock.clone(),
                    refs.clone(),
                    answered.clone(),
                    tool_handles.clone(),
                    cancelled_calls.clone(),
                    barged_calls.clone(),
                    task_store.clone(),
                    Some(PrismToolCtx {
                        response_id: rid,
                        speak,
                        finished: prism_finished.clone(),
                        waiting: prism_waiting.clone(),
                    }),
                );
            }
            "response.done" => {
                let rid = val.pointer("/response/id").and_then(Value::as_str).unwrap_or("").to_string();
                let status = val.pointer("/response/status").and_then(Value::as_str).unwrap_or("completed").to_string();
                prism_item_id.clear();
                if status == "cancelled" {
                    desktop_audio::flush_player();
                    emit_live(app_loop, "activity", true, Some(provider_label), Some("agent"), None, None, Some("interrupted"));
                } else if !agent_text.trim().is_empty() {
                    emit_live(app_loop, "transcript", true, Some(provider_label), Some("agent"), Some(agent_text.as_str()), Some(true), None);
                }
                agent_text.clear();
                // Drain any waiting Rime Prism tool outputs matching this finished `response_id`!
                if !rid.is_empty() {
                    if let Ok(mut fin) = prism_finished.lock() {
                        if fin.len() >= 12 {
                            if let Some(old) = fin.keys().next().cloned() {
                                fin.remove(&old);
                            }
                        }
                        fin.insert(rid.clone(), status.clone());
                    }
                    let ready_items: Vec<PrismPendingTool> = prism_waiting
                        .lock()
                        .ok()
                        .map(|mut w| {
                            let mut matched = Vec::new();
                            let mut keep = Vec::new();
                            for item in w.drain(..) {
                                if item.response_id == rid {
                                    matched.push(item);
                                } else {
                                    keep.push(item);
                                }
                            }
                            *w = keep;
                            matched
                        })
                        .unwrap_or_default();
                    if status == "completed" && !ready_items.is_empty() {
                        let out_c = out_tx.clone();
                        let st = status.clone();
                        tokio::spawn(async move {
                            let last_idx = ready_items.len().saturating_sub(1);
                            for (idx, item) in ready_items.into_iter().enumerate() {
                                send_prism_tool_continuation(
                                    &out_c,
                                    &item.call_id,
                                    &item.response_id,
                                    &item.output,
                                    &st,
                                    item.speak,
                                    idx == last_idx,
                                )
                                .await;
                            }
                        });
                    }
                }
            }
            "error" => {
                let msg = val
                    .pointer("/error/message")
                    .or_else(|| val.pointer("/error/code"))
                    .and_then(Value::as_str)
                    .unwrap_or("Rime Prism error");
                emit_live(app_loop, "error", true, Some(provider_label), None, None, None, Some(msg));
            }
            _ => {}
        }
        return InboundOutcome::Continue;
    }

    // OpenAI Realtime (GA + beta event names) & Qwen Omni Realtime
    let ev_type = val.get("type").and_then(Value::as_str).unwrap_or("");
    match ev_type {
        "input_audio_buffer.speech_started" => {
            desktop_audio::flush_player();
            user_text.clear();
            agent_text.clear();
            heard_stop.store(false, Ordering::Release);
            barge_in_running_tools(
                protocol,
                out_tx,
                tool_handles,
                barged_calls,
                answered,
            );
            if desktop_agent::is_running() {
                desktop_agent::stop_active_run("语音插话打断");
            }
            emit_live(app_loop, "activity", true, Some(provider_label), Some("user"), None, None, Some("speech_started"));
            emit_live(app_loop, "activity", true, Some(provider_label), Some("agent"), None, None, Some("interrupted"));
        }
        "input_audio_buffer.speech_stopped" => {
            emit_live(app_loop, "activity", true, Some(provider_label), Some("user"), None, None, Some("speech_stopped"));
        }
        "conversation.item.input_audio_transcription.delta" => {
            if let Some(d) = val.get("delta").and_then(Value::as_str) {
                user_text.push_str(d);
                native_overlay::show_transcript(user_text.as_str());
                emit_live(app_loop, "transcript", true, Some(provider_label), Some("user"), Some(user_text.as_str()), Some(false), None);
            }
        }
        "conversation.item.input_audio_transcription.completed" => {
            if let Some(t) = val.get("transcript").and_then(Value::as_str) {
                *user_text = t.to_string();
                native_overlay::show_transcript(user_text.as_str());
                emit_live(app_loop, "transcript", true, Some(provider_label), Some("user"), Some(user_text.as_str()), Some(true), None);
                if desktop_audio::is_stop_utterance(user_text) {
                    heard_stop.store(true, Ordering::Release);
                    desktop_audio::flush_player();
                    cancel_all_running_tools(tool_handles);
                    desktop_agent::stop_active_run("语音急停");
                }
            }
        }
        "response.output_audio.delta" | "response.audio.delta"
            if speak && !heard_stop.load(Ordering::Acquire) =>
        {
            if let Some(b64) = val.get("delta").and_then(Value::as_str) {
                if let Ok(pcm) = base64::engine::general_purpose::STANDARD.decode(b64.as_bytes()) {
                    let _ = desktop_audio::play_pcm24k(&pcm);
                }
            }
        }
        "response.output_audio_transcript.delta"
        | "response.output_text.delta"
        | "response.audio_transcript.delta"
        | "response.text.delta" => {
            if !heard_stop.load(Ordering::Acquire) {
                if let Some(d) = val.get("delta").and_then(Value::as_str) {
                    agent_text.push_str(d);
                    native_overlay::show_say(agent_text.as_str());
                    emit_live(app_loop, "transcript", true, Some(provider_label), Some("agent"), Some(agent_text.as_str()), Some(false), None);
                }
            }
        }
        "response.done" => {
            if val.pointer("/response/status").and_then(Value::as_str) == Some("cancelled") {
                desktop_audio::flush_player();
                emit_live(app_loop, "activity", true, Some(provider_label), Some("agent"), None, None, Some("interrupted"));
            } else if !agent_text.trim().is_empty() {
                emit_live(app_loop, "transcript", true, Some(provider_label), Some("agent"), Some(agent_text.as_str()), Some(true), None);
            }
            agent_text.clear();
        }
        "response.output_item.done" if protocol == LiveProtocol::OpenAIRealtime => {
            if let Some(item) = val.get("item") {
                if item.get("type").and_then(Value::as_str) == Some("function_call")
                    && item.get("status").and_then(Value::as_str) == Some("completed")
                {
                    let cid = item.get("call_id").and_then(Value::as_str).unwrap_or("").to_string();
                    let name = item.get("name").and_then(Value::as_str).unwrap_or("").to_string();
                    let args_str = item.get("arguments").and_then(Value::as_str).unwrap_or("{}");
                    let args: Value = serde_json::from_str(args_str).unwrap_or_else(|_| json!({}));
                    dispatch_live_tool(
                        protocol,
                        false,
                        app_loop.clone(),
                        out_tx.clone(),
                        cid,
                        name,
                        args,
                        confirm_risky,
                        planner_provider.clone(),
                        planner_model.clone(),
                        start_epoch,
                        last_act_ms.clone(),
                        last_tool_ms.clone(),
                        active_tools.clone(),
                        heard_stop.clone(),
                        denials.clone(),
                        act_lock.clone(),
                        refs.clone(),
                        answered.clone(),
                        tool_handles.clone(),
                        cancelled_calls.clone(),
                        barged_calls.clone(),
                        task_store.clone(),
                        None,
                    );
                }
            }
        }
        "response.function_call_arguments.done" if protocol == LiveProtocol::QwenRealtime => {
            let cid = val.get("call_id").and_then(Value::as_str).unwrap_or("").to_string();
            let name = val.get("name").and_then(Value::as_str).unwrap_or("").to_string();
            let args_str = val.get("arguments").and_then(Value::as_str).unwrap_or("{}");
            let args: Value = serde_json::from_str(args_str).unwrap_or_else(|_| json!({}));
            dispatch_live_tool(
                protocol,
                false,
                app_loop.clone(),
                out_tx.clone(),
                cid,
                name,
                args,
                confirm_risky,
                planner_provider.clone(),
                planner_model.clone(),
                start_epoch,
                last_act_ms.clone(),
                last_tool_ms.clone(),
                active_tools.clone(),
                heard_stop.clone(),
                denials.clone(),
                act_lock.clone(),
                refs.clone(),
                answered.clone(),
                tool_handles.clone(),
                cancelled_calls.clone(),
                barged_calls.clone(),
                task_store.clone(),
                None,
            );
        }
        "error" => {
            let msg = val
                .pointer("/error/message")
                .or_else(|| val.pointer("/error/code"))
                .and_then(Value::as_str)
                .unwrap_or("Realtime error");
            emit_live(app_loop, "error", true, Some(provider_label), None, None, None, Some(msg));
        }
        _ => {}
    }
    InboundOutcome::Continue
}

fn cancel_all_running_tools(
    tool_handles: &Arc<Mutex<HashMap<String, (String, tokio::task::AbortHandle)>>>,
) {
    if let Ok(mut map) = tool_handles.lock() {
        for (_, (_, h)) in map.drain() {
            h.abort();
        }
    }
}

fn barge_in_running_tools(
    protocol: LiveProtocol,
    out_tx: &tokio::sync::mpsc::Sender<Message>,
    tool_handles: &Arc<Mutex<HashMap<String, (String, tokio::task::AbortHandle)>>>,
    barged_calls: &Arc<Mutex<HashSet<String>>>,
    answered: &Arc<Mutex<VecDeque<(String, Value)>>>,
) {
    let drained: Vec<(String, (String, tokio::task::AbortHandle))> = tool_handles
        .lock()
        .ok()
        .map(|mut m| m.drain().collect())
        .unwrap_or_default();
    for (cid, (orig_name, handle)) in drained {
        handle.abort();
        if let Ok(mut b) = barged_calls.lock() {
            b.insert(cid.clone());
        }
        if !cid.is_empty() {
            let res = json!({ "ok": false, "error": BARGED_IN_ERR });
            if let Ok(mut q) = answered.lock() {
                if !q.iter().any(|(k, _)| k == &cid) {
                    if q.len() >= 64 {
                        q.pop_front();
                    }
                    q.push_back((cid.clone(), res.clone()));
                }
            }
            let out_clone = out_tx.clone();
            tokio::spawn(async move {
                send_live_tool_response(protocol, &out_clone, &cid, &orig_name, &res).await;
            });
        }
    }
}

fn build_live_frame_messages(
    protocol: LiveProtocol,
    frame: &CapturedDesktopFrame,
    crop_box: Option<[u32; 4]>,
    openai_chain: &mut OpenAiImageChain,
) -> Vec<Value> {
    match protocol {
        LiveProtocol::GeminiBidi => {
            let b64 = base64::engine::general_purpose::STANDARD.encode(&frame.jpeg);
            vec![json!({
                "realtimeInput": {
                    "video": { "mimeType": "image/jpeg", "data": b64 }
                }
            })]
        }
        LiveProtocol::GeminiDuplex => {
            let b64 = base64::engine::general_purpose::STANDARD.encode(&frame.jpeg);
            vec![json!({
                "event_type": "input.video.append",
                "mime_type": "image/jpeg",
                "stream_id": "screen",
                "data": b64
            })]
        }
        LiveProtocol::ElevenLabsLive | LiveProtocol::RimePrism => Vec::new(),
        LiveProtocol::QwenRealtime => {
            let b64 = base64::engine::general_purpose::STANDARD.encode(&frame.jpeg);
            vec![json!({
                "type": "input_image_buffer.append",
                "image": b64
            })]
        }
        LiveProtocol::OpenAIRealtime => {
            if let Some(rect) = crop_box {
                if let Some((cropped_jpeg, _, _, [x0, y0, cw, ch])) =
                    desktop_capture::crop_jpeg_region(&frame.jpeg, rect, 24, None, 75)
                {
                    let b64 = base64::engine::general_purpose::STANDARD.encode(&cropped_jpeg);
                    let note = format!(
                        "Screen update: only the region x={x0} y={y0} w={cw} h={ch} of the {}x{} screen changed; this image is that region.",
                        frame.width, frame.height
                    );
                    return openai_chain.build_messages(&b64, Some(&note), true);
                }
            }
            let b64 = base64::engine::general_purpose::STANDARD.encode(&frame.jpeg);
            openai_chain.build_messages(&b64, None, false)
        }
    }
}

#[derive(Clone)]
struct PrismToolCtx {
    response_id: String,
    speak: bool,
    finished: Arc<Mutex<HashMap<String, String>>>,
    waiting: Arc<Mutex<Vec<PrismPendingTool>>>,
}

#[allow(clippy::too_many_arguments)]
fn dispatch_live_tool(
    protocol: LiveProtocol,
    duplex_accepts_text: bool,
    app: AppHandle,
    out_tx: tokio::sync::mpsc::Sender<Message>,
    call_id: String,
    name: String,
    args: Value,
    confirm_risky: bool,
    planner_provider: Option<String>,
    planner_model: Option<String>,
    start_epoch: Instant,
    last_act_ms: Arc<AtomicU64>,
    last_tool_ms: Arc<AtomicU64>,
    active_tools: Arc<AtomicU64>,
    heard_stop: Arc<AtomicBool>,
    denials: Arc<AtomicU64>,
    act_lock: Arc<tokio::sync::Mutex<()>>,
    refs: Arc<Mutex<HashMap<String, ResolvedTarget>>>,
    answered: Arc<Mutex<VecDeque<(String, Value)>>>,
    tool_handles: Arc<Mutex<HashMap<String, (String, tokio::task::AbortHandle)>>>,
    cancelled_calls: Arc<Mutex<HashSet<String>>>,
    barged_calls: Arc<Mutex<HashSet<String>>>,
    task_store: Arc<Mutex<LiveTaskStore>>,
    prism_ctx: Option<PrismToolCtx>,
) {
    // Dedup re-delivered call IDs on reconnect (Freefall `_answered` + running check)
    if !call_id.is_empty() {
        let already_running = tool_handles
            .lock()
            .ok()
            .is_some_and(|m| m.contains_key(&call_id));
        if already_running {
            return;
        }
        if let Some(cached) = answered
            .lock()
            .ok()
            .and_then(|q| q.iter().find(|(k, _)| k == &call_id).map(|(_, v)| v.clone()))
        {
            tokio::spawn(async move {
                send_live_tool_response(protocol, &out_tx, &call_id, &name, &cached).await;
            });
            return;
        }
    }

    let cid_key = call_id.clone();
    let cid_key_name = name.clone();
    let handles_inner = tool_handles.clone();
    let active_inner = active_tools.clone();
    let join = tokio::spawn(async move {
        struct ToolCountGuard(Arc<AtomicU64>);
        impl Drop for ToolCountGuard {
            fn drop(&mut self) {
                self.0.fetch_sub(1, Ordering::AcqRel);
            }
        }
        active_inner.fetch_add(1, Ordering::AcqRel);
        let _guard_cnt = ToolCountGuard(active_inner);
        last_tool_ms.store(start_epoch.elapsed().as_millis() as u64, Ordering::Release);

        if heard_stop.load(Ordering::Acquire) {
            let res = json!({ "ok": false, "error": HEARD_STOP_ERR });
            send_live_tool_response(protocol, &out_tx, &call_id, &name, &res).await;
            return;
        }

        let front_app = || {
            desktop_agent::frontmost_app_info()
                .map(|(n, _)| n)
                .unwrap_or_default()
        };

        let result = match name.as_str() {
            "act" | "draw" => {
                let is_draw = name == "draw";
                let lines: Vec<String> = match args.get("lines") {
                    Some(Value::Array(a)) => a
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToOwned::to_owned)
                        .collect(),
                    Some(Value::String(s)) => s
                        .lines()
                        .map(str::trim)
                        .filter(|l| !l.is_empty())
                        .map(ToOwned::to_owned)
                        .collect(),
                    _ => Vec::new(),
                };
                // CRITICAL SECURITY FIX (1:1 Freefall): `draw(...)` MUST ONLY accept draw verbs!
                let non_draw_line = if is_draw {
                    lines.iter().find(|l| {
                        let eff = l
                            .strip_prefix("ink ")
                            .or_else(|| l.strip_prefix("INK "))
                            .unwrap_or(l)
                            .trim();
                        let verb = eff.split_whitespace().next().unwrap_or("").to_ascii_lowercase();
                        !freefall_lines::draw::is_any_draw_verb(&verb)
                            && !matches!(verb.as_str(), "clear" | "erase" | "answer" | "point")
                    })
                } else {
                    None
                };
                if lines.is_empty() {
                    json!({ "ok": false, "error": "no lines" })
                } else if let Some(bad) = non_draw_line {
                    json!({
                        "ok": false,
                        "done": [],
                        "error": format!("draw tool refuses non-drawing command: {bad}")
                    })
                } else if lines.len() > ACT_LINE_LIMIT {
                    json!({
                        "ok": false,
                        "done": [],
                        "error": format!("act accepts at most {ACT_LINE_LIMIT} lines. No lines ran.")
                    })
                } else if !is_draw && desktop_capture::shared_ring().held_reason().is_some() {
                    json!({
                        "ok": false,
                        "done": [],
                        "error": "screen is held for a password or secure field; refused act"
                    })
                } else {
                    let snap_denials = denials.load(Ordering::Acquire);
                    let _guard = act_lock.lock().await;
                    if denials.load(Ordering::Acquire) != snap_denials {
                        json!({ "ok": false, "done": [], "error": QUEUED_AFTER_DENY_ERR })
                    } else {
                        let mode = desktop_agent::current_mode();
                        let is_exec = matches!(mode, DesktopMode::Drive | DesktopMode::Background);
                        // Hold ONE cross-process `ActingLock` across the entire `act` batch (1:1 Freefall)
                        let batch_lock_res = if !is_draw && is_exec {
                            crate::desktop_safety::ActingLock::try_acquire().map(Some)
                        } else {
                            Ok(None)
                        };
                        match batch_lock_res {
                            Err(e) => json!({ "ok": false, "done": [], "error": e }),
                            Ok(_batch_lock) => {
                                let mut done = Vec::new();
                                let mut err_msg: Option<String> = None;
                                for raw_line in lines {
                                    if heard_stop.load(Ordering::Acquire) {
                                        err_msg = Some(HEARD_STOP_ERR.to_string());
                                        break;
                                    }
                                    let (resolved, frame, ax_elems) = match resolve_semantic_line(
                                        &raw_line,
                                        &refs,
                                        planner_provider.as_deref(),
                                        planner_model.as_deref(),
                                        is_draw,
                                    )
                                    .await
                                    {
                                        Ok(r) => r,
                                        Err(e) => {
                                            err_msg = Some(e);
                                            break;
                                        }
                                    };
                                    emit_live(
                                        &app,
                                        "tool",
                                        true,
                                        None,
                                        None,
                                        Some(&raw_line),
                                        None,
                                        Some(if is_draw { "draw" } else { "act" }),
                                    );
                                    match desktop_agent::execute_single_live_line_with_lock(
                                        &app,
                                        &resolved,
                                        &frame,
                                        &ax_elems,
                                        mode,
                                        confirm_risky,
                                        false,
                                    )
                                    .await
                                    {
                                        Ok(status) => {
                                            done.push(status);
                                            last_act_ms.store(
                                                start_epoch.elapsed().as_millis() as u64,
                                                Ordering::Release,
                                            );
                                        }
                                        Err(e) => {
                                            if e.starts_with("denied") {
                                                denials.fetch_add(1, Ordering::AcqRel);
                                            }
                                            err_msg = Some(e);
                                            break;
                                        }
                                    }
                                }
                                let fa = front_app();
                                if let Some(e) = err_msg {
                                    json!({ "ok": false, "done": done, "error": e, "frontmostApp": fa })
                                } else {
                                    json!({ "ok": true, "done": done, "frontmostApp": fa })
                                }
                            }
                        }
                    }
                }
            }
            "find" => {
                let target = args.get("target").and_then(Value::as_str).unwrap_or("");
                let fa = front_app();
                if target.trim().is_empty() {
                    json!({ "ok": false, "error": "empty target", "frontmostApp": fa })
                } else if let Some((hit, frame, _)) = resolve_target_3tier(
                    target,
                    0.6,
                    planner_provider.as_deref(),
                    planner_model.as_deref(),
                )
                .await
                {
                    let (sx, sy) = frame.pixel_to_screen(hit.x, hit.y);
                    native_overlay::add_ink(
                        "circle",
                        Rect2 {
                            x: sx - 14.0,
                            y: sy - 14.0,
                            w: 28.0,
                            h: 28.0,
                        },
                        None,
                        Some(hit.label.clone()),
                        0.9,
                    );
                    let key = if let Ok(mut map) = refs.lock() {
                        let k = format!("t{}", map.len() + 1);
                        map.insert(k.clone(), hit.clone());
                        k
                    } else {
                        "t1".into()
                    };
                    json!({
                        "ok": true,
                        "found": true,
                        "ref": key,
                        "label": hit.label,
                        "via": hit.via,
                        "frontmostApp": fa
                    })
                } else {
                    json!({ "ok": true, "found": false, "target": target, "frontmostApp": fa })
                }
            }
            "check" => {
                let question = args.get("question").and_then(Value::as_str).unwrap_or("");
                if question.trim().is_empty() {
                    json!({ "ok": false, "error": "empty check question" })
                } else {
                    // Exact Freefall `live/agent.py:746-749`: wait up to 1.2 s for a frame
                    // captured > 150 ms after the last action before verifying!
                    let act_t = last_act_ms.load(Ordering::Acquire);
                    let ring = desktop_capture::shared_ring();
                    if act_t > 0 {
                        let target_at = start_epoch + Duration::from_millis(act_t + 150);
                        let deadline = Instant::now() + Duration::from_millis(1200);
                        loop {
                            if let Some(f) = ring.newest() {
                                if f.captured_at >= target_at {
                                    break;
                                }
                            }
                            let Some(rem) = deadline.checked_duration_since(Instant::now()) else {
                                break;
                            };
                            let (seq, _) = ring.stats();
                            if ring.wait_for_seq(seq, rem.min(Duration::from_millis(200))).await.is_none() {
                                break;
                            }
                        }
                    }
                    let frame_opt = match ring.newest() {
                        Some(f) => Some(f),
                        None => tokio::task::spawn_blocking(|| {
                            desktop_capture::grab_fresh_frame(Duration::from_millis(350))
                        })
                        .await
                        .ok()
                        .and_then(Result::ok),
                    };
                    if let Some(frame) = frame_opt {
                        verify_screen_check(
                            question,
                            &frame,
                            planner_provider.as_deref(),
                            planner_model.as_deref(),
                        )
                        .await
                    } else {
                        json!({ "ok": false, "error": "no screen frame" })
                    }
                }
            }
            "see" => {
                // Visual inspection tool for Speech-to-Speech Live engines (e.g., Rime Prism):
                // grabs the latest ScreenCaptureKit frame and queries the user's fast vision model!
                let question = args
                    .get("question")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("Describe what is currently on screen concisely.");
                let fa = front_app();
                let ring = desktop_capture::shared_ring();
                let frame_opt = match ring.newest() {
                    Some(f) => Some(f),
                    None => tokio::task::spawn_blocking(|| {
                        desktop_capture::grab_fresh_frame(Duration::from_millis(350))
                    })
                    .await
                    .ok()
                    .and_then(Result::ok),
                };
                if let Some(frame) = frame_opt {
                    let caps = desktop_agent::discover_capabilities();
                    let prov = planner_provider
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty() && !desktop_agent::is_excluded_provider(s))
                        .unwrap_or(&caps.default_provider);
                    let mdl = planner_model
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or(&caps.default_model);
                    let b64 = base64::engine::general_purpose::STANDARD.encode(&frame.jpeg);
                    let prompt = format!(
                        "Active app: {fa}.\nQuestion: {question}\nAnswer directly and concisely in <= 2 short sentences matching the question's language."
                    );
                    match tokio::time::timeout(
                        Duration::from_secs(12),
                        desktop_agent::single_shot_vision(
                            prov,
                            mdl,
                            "You are a fast screen reader assisting a live voice assistant. Be concise and accurate.",
                            &prompt,
                            &b64,
                            180,
                        ),
                    )
                    .await
                    {
                        Ok(Ok(desc)) => json!({ "ok": true, "answer": desc, "frontmostApp": fa }),
                        Ok(Err(e)) => json!({ "ok": false, "error": e, "frontmostApp": fa }),
                        Err(_) => json!({ "ok": false, "error": "vision timed out", "frontmostApp": fa }),
                    }
                } else {
                    json!({ "ok": false, "error": "no screen frame", "frontmostApp": fa })
                }
            }
            "say" => {
                let text = args.get("text").and_then(Value::as_str).unwrap_or("");
                native_overlay::show_say(text);
                json!({ "ok": true })
            }
            "task" => {
                let op = args.get("op").and_then(Value::as_str).unwrap_or("status");
                let text = args
                    .get("text")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string();
                match op {
                    "stop" => {
                        desktop_agent::stop_active_run("Live 语音停止任务");
                        json!({ "ok": true })
                    }
                    "add" => {
                        if text.is_empty() {
                            json!({ "ok": false, "error": "add needs text" })
                        } else {
                            let id = task_store
                                .lock()
                                .map(|mut s| s.add(text, "queued"))
                                .unwrap_or(1);
                            json!({ "ok": true, "task_id": id })
                        }
                    }
                    "status" => {
                        let tasks = task_store
                            .lock()
                            .map(|s| s.recent(8))
                            .unwrap_or_default();
                        json!({ "ok": true, "tasks": tasks })
                    }
                    "delegate" => {
                        if text.is_empty() {
                            json!({ "ok": false, "error": "delegate needs text" })
                        } else {
                            let tid = task_store
                                .lock()
                                .map(|mut s| s.add(text.clone(), "running"))
                                .unwrap_or(1);
                            let app_bg = app.clone();
                            let out_bg = out_tx.clone();
                            let store_bg = task_store.clone();
                            let d_join = tokio::spawn(async move {
                                let res = desktop_agent::run_task(
                                    app_bg,
                                    DesktopAgentRunRequest {
                                        text: text.clone(),
                                        provider: planner_provider,
                                        model: planner_model,
                                        mode: Some(desktop_agent::current_mode()),
                                        speak_replies: Some(false),
                                        tts_mode: Some("off".into()),
                                        tts_voice: None,
                                        tts_rate: None,
                                        confirm_risky: Some(confirm_risky),
                                        confirm_timeout_secs: Some(10.0),
                                        action_speed: Some("normal".into()),
                                        use_ax_elements: Some(true),
                                        stream_planner: Some(true),
                                        fast_thinking_off: Some(true),
                                        decider_mode: None,
                                        capture_scope: None,
                                        target_app_pid: None,
                                        target_app_name: None,
                                    },
                                )
                                .await;
                                let (state, summary) = match res {
                                    Ok(v) => (
                                        "done",
                                        v.get("summary")
                                            .and_then(Value::as_str)
                                            .unwrap_or("done")
                                            .to_string(),
                                    ),
                                    Err(e) => ("failed", format!("error: {e}")),
                                };
                                if let Ok(mut st) = store_bg.lock() {
                                    st.finish(tid, state, summary.clone());
                                }
                                let note = format!(
                                    "[Orbit note] Delegated task #{tid} ended ({state}): {summary}"
                                );
                                let note_msg = match protocol {
                                    LiveProtocol::GeminiBidi => Some(json!({
                                        "clientContent": {
                                            "turns": [{
                                                "role": "user",
                                                "parts": [{ "text": note }]
                                            }],
                                            "turnComplete": true
                                        }
                                    })),
                                    LiveProtocol::GeminiDuplex => {
                                        if duplex_accepts_text {
                                            Some(json!({
                                                "event_type": "input",
                                                "content": [{ "type": "text", "text": note }]
                                            }))
                                        } else {
                                            native_overlay::show_say(format!("后台任务完成：{summary}"));
                                            None
                                        }
                                    }
                                    _ => Some(json!({
                                        "type": "conversation.item.create",
                                        "item": {
                                            "type": "message",
                                            "role": "user",
                                            "content": [{ "type": "input_text", "text": note }]
                                        }
                                    })),
                                };
                                if let Some(m) = note_msg {
                                    let _ = out_bg.send(Message::Text(m.to_string().into())).await;
                                    if matches!(protocol, LiveProtocol::OpenAIRealtime | LiveProtocol::QwenRealtime) {
                                        let _ = out_bg
                                            .send(Message::Text(json!({ "type": "response.create" }).to_string().into()))
                                            .await;
                                    }
                                }
                            });
                            if let Ok(mut list) = delegate_handles().lock() {
                                list.push(d_join.abort_handle());
                            }
                            json!({
                                "ok": true,
                                "task_id": tid,
                                "state": "running",
                                "note": "the planner is working; you will get a note when it ends"
                            })
                        }
                    }
                    other => json!({ "ok": false, "error": format!("unknown task op {other}") }),
                }
            }
            other => json!({ "ok": false, "error": format!("unknown tool {other}") }),
        };

        last_tool_ms.store(start_epoch.elapsed().as_millis() as u64, Ordering::Release);

        // Clean up handle registration and skip replying if server explicitly cancelled this call
        let was_cancelled = !call_id.is_empty()
            && cancelled_calls
                .lock()
                .ok()
                .is_some_and(|mut s| s.remove(&call_id));
        let was_barged = !call_id.is_empty()
            && barged_calls
                .lock()
                .ok()
                .is_some_and(|mut s| s.remove(&call_id));
        if !call_id.is_empty() {
            if let Ok(mut map) = handles_inner.lock() {
                map.remove(&call_id);
            }
        }
        if was_cancelled || was_barged {
            return;
        }

        if !call_id.is_empty() {
            if let Ok(mut q) = answered.lock() {
                if q.len() >= 64 {
                    q.pop_front();
                }
                q.push_back((call_id.clone(), result.clone()));
            }
        }
        if protocol == LiveProtocol::RimePrism {
            if let Some(pctx) = prism_ctx {
                let output = result.to_string();
                let ready_status = pctx
                    .finished
                    .lock()
                    .ok()
                    .and_then(|fin| fin.get(&pctx.response_id).cloned());
                if let Some(status) = ready_status {
                    // Only trigger `tool_continuation` if no other tool calls are still in flight for this round!
                    let no_other_active = active_tools.load(Ordering::Acquire) <= 1;
                    send_prism_tool_continuation(
                        &out_tx,
                        &call_id,
                        &pctx.response_id,
                        &output,
                        &status,
                        pctx.speak,
                        no_other_active,
                    )
                    .await;
                } else if let Ok(mut w) = pctx.waiting.lock() {
                    w.push(PrismPendingTool {
                        call_id,
                        response_id: pctx.response_id,
                        output,
                        speak: pctx.speak,
                    });
                }
                return;
            }
        }
        send_live_tool_response(protocol, &out_tx, &call_id, &name, &result).await;
    });

    if !cid_key.is_empty() {
        if let Ok(mut map) = tool_handles.lock() {
            map.insert(cid_key, (cid_key_name, join.abort_handle()));
        }
    }
}

async fn send_live_tool_response(
    protocol: LiveProtocol,
    out_tx: &tokio::sync::mpsc::Sender<Message>,
    call_id: &str,
    name: &str,
    result: &Value,
) {
    let payload = match protocol {
        LiveProtocol::GeminiBidi => json!({
            "toolResponse": {
                "functionResponses": [{
                    "id": call_id,
                    "name": name,
                    "response": result
                }]
            }
        }),
        LiveProtocol::GeminiDuplex => {
            let mut ev = json!({
                "event_type": "function_result",
                "call_id": call_id,
                "name": name,
                "result": result
            });
            if result.get("ok").and_then(Value::as_bool) == Some(false) {
                ev["is_error"] = json!(true);
            }
            ev
        }
        LiveProtocol::OpenAIRealtime | LiveProtocol::QwenRealtime | LiveProtocol::RimePrism => json!({
            "type": "conversation.item.create",
            "item": {
                "type": "function_call_output",
                "call_id": call_id,
                "output": result.to_string()
            }
        }),
        LiveProtocol::ElevenLabsLive => return,
    };
    let _ = out_tx.send(Message::Text(payload.to_string().into())).await;
    if matches!(protocol, LiveProtocol::OpenAIRealtime | LiveProtocol::QwenRealtime) {
        let _ = out_tx
            .send(Message::Text(json!({ "type": "response.create" }).to_string().into()))
            .await;
    }
}

#[allow(clippy::too_many_arguments)]
fn emit_live(
    app: &AppHandle,
    kind: &str,
    active: bool,
    provider: Option<&str>,
    role: Option<&str>,
    text: Option<&str>,
    final_flag: Option<bool>,
    detail: Option<&str>,
) {
    match kind {
        "error" | "mic_stall" => {
            log::warn!(
                "[desktop-live] {kind} provider={:?} detail={:?} text={:?}",
                provider,
                detail,
                text
            );
        }
        "tool" => {
            log::info!(
                "[desktop-live] tool provider={:?} name={:?} text={:?}",
                provider,
                detail,
                text
            );
        }
        _ => {}
    }
    let _ = app.emit(
        LIVE_EVENT,
        LiveStatusEvent {
            kind: kind.into(),
            active,
            provider: provider.map(ToOwned::to_owned),
            role: role.map(ToOwned::to_owned),
            text: text.map(ToOwned::to_owned),
            final_flag,
            detail: detail.map(ToOwned::to_owned),
        },
    );
}

#[tauri::command]
pub async fn desktop_live_stop() -> Result<Value, String> {
    stop_live().await;
    Ok(json!({ "ok": true }))
}

// ============================================================================
// Native CoreAudio/WinMM Voice Session (Hands-Free VAD + PTT, Zero WKWebView!)
// ============================================================================

struct NativeVoiceState {
    _gen: u64,
    ptt_held: Arc<AtomicBool>,
    ptt_buf: Arc<Mutex<Vec<i16>>>,
    config: Arc<Mutex<NativeVoiceConfig>>,
    task: tokio::task::JoinHandle<()>,
}

static NATIVE_VOICE_GEN: AtomicU64 = AtomicU64::new(0);
static NATIVE_VOICE_SLOT: OnceLock<tokio::sync::Mutex<Option<NativeVoiceState>>> = OnceLock::new();

fn native_voice_slot() -> &'static tokio::sync::Mutex<Option<NativeVoiceState>> {
    NATIVE_VOICE_SLOT.get_or_init(|| tokio::sync::Mutex::new(None))
}

async fn stop_native_voice_internal() {
    NATIVE_VOICE_GEN.fetch_add(1, Ordering::AcqRel);
    desktop_audio::stop_mic();
    if let Some(st) = native_voice_slot().lock().await.take() {
        st.ptt_held.store(false, Ordering::Release);
        st.task.abort();
    }
}

/// Start native audio voice capture in Rust (immune to WKWebView App Nap & `ctx.resume()` bugs!):
/// - `kind == "live-vad"`: runs Freefall `EnergyVad` (320 ms pre-roll + 250 ms early STT + fan escape)
///   and dispatches recognized utterances directly to `desktop_agent::run_task`!
/// - `kind == "ptt"`: keeps warm mic ready or starts immediately on `ptt_down` with 0 ms cold-start!
#[tauri::command]
pub async fn desktop_native_voice_start(
    app: AppHandle,
    config: NativeVoiceConfig,
) -> Result<Value, String> {
    stop_live().await;
    stop_native_voice_internal().await;
    desktop_agent::init_overlay_hooks(&app);

    let is_live_vad = config.kind == "live-vad";
    log::info!(
        "[desktop-live] native voice starting kind={} stt={:?} tts={:?} planner={:?}/{:?}",
        config.kind,
        config.stt_mode,
        config.tts_mode,
        config.provider,
        config.model
    );
    let my_gen = NATIVE_VOICE_GEN.fetch_add(1, Ordering::AcqRel) + 1;
    let ptt_held = Arc::new(AtomicBool::new(!is_live_vad));
    let ptt_buf: Arc<Mutex<Vec<i16>>> =
        Arc::new(Mutex::new(Vec::with_capacity(WIRE_SAMPLE_RATE as usize * 8)));
    let cfg_arc = Arc::new(Mutex::new(config));

    let (pcm_tx, mut pcm_rx) = tokio::sync::mpsc::channel::<Vec<i16>>(256);
    let ptt_held_cb = ptt_held.clone();
    let ptt_buf_cb = ptt_buf.clone();

    desktop_audio::start_mic(Arc::new(move |samples: &[i16], level: f64| {
        native_overlay::set_mic_level(level);
        if !is_live_vad {
            if ptt_held_cb.load(Ordering::Acquire) {
                if let Ok(mut b) = ptt_buf_cb.lock() {
                    if b.len() < (WIRE_SAMPLE_RATE as usize) * 60 {
                        b.extend_from_slice(samples);
                    }
                }
            }
            return;
        }
        let _ = pcm_tx.try_send(samples.to_vec());
    }))?;

    native_overlay::set_mic_status(true, is_live_vad);
    native_overlay::set_buddy_state(
        BuddyState::Listening,
        Some(if is_live_vad {
            "正在听 · 直接说话即可".into()
        } else {
            "正在听 · 松开快捷键结束".into()
        }),
    );

    let app_loop = app.clone();
    let cfg_loop = cfg_arc.clone();
    let task = tokio::spawn(async move {
        let mut vad = EnergyVad::new(WIRE_SAMPLE_RATE);
        let mut early_task: Option<tokio::task::JoinHandle<Option<String>>> = None;
        let mut partial_task: Option<tokio::task::JoinHandle<Option<(String, f64, f64)>>> = None;
        let mut partial_pcm_buf: Vec<i16> = Vec::new();
        let mut last_partial_probe = Instant::now();
        let mut accept_partials = false;
        let mut stall_tick = tokio::time::interval(Duration::from_millis(300));
        loop {
            tokio::select! {
                _ = stall_tick.tick() => {
                    if NATIVE_VOICE_GEN.load(Ordering::Acquire) != my_gen {
                        break;
                    }
                    // Cross-platform MicStallWatch (macOS + Windows) with recovery & 12s auto-stop
                    if let Ok(mut w) = desktop_audio::mic_watch().lock() {
                        if w.take_recovered() {
                            native_overlay::show_say("麦克风音频已恢复");
                            emit_live(&app_loop, "mic_recovered", true, None, None, None, None, None);
                        } else if w.check_stalled() {
                            native_overlay::show_say("麦克风无音频输入，请检查系统麦克风权限或设备");
                            emit_live(&app_loop, "mic_stall", true, None, None, Some("麦克风无音频输入"), None, None);
                        } else if w.check_auto_stop() && !desktop_agent::has_pending_confirm() {
                            native_overlay::show_say("麦克风持续无输入，已自动停止监听");
                            desktop_audio::stop_mic();
                            native_overlay::set_mic_status(false, false);
                            break;
                        }
                    }
                    // Mid-utterance periodic partial STT + `decide_partial_intent` (`VoicePipeline` parity!)
                    if is_live_vad
                        && accept_partials
                        && partial_task.is_none()
                        && partial_pcm_buf.len() >= (WIRE_SAMPLE_RATE as usize) * 6 / 10
                        && last_partial_probe.elapsed() >= Duration::from_millis(750)
                    {
                        let cfg_snap = cfg_loop.lock().ok().map(|c| c.clone());
                        let stt_mode = cfg_snap.as_ref().and_then(|c| c.stt_mode.clone());
                        let allow_partial = cfg_snap
                            .as_ref()
                            .and_then(|c| c.early_transcribe)
                            .unwrap_or_else(|| speech::is_local_stt_mode(stt_mode.as_deref()));
                        if allow_partial && crate::desktop_decider::has_remote_decider() {
                            last_partial_probe = Instant::now();
                            let pcm_snap = partial_pcm_buf.clone();
                            partial_task = Some(tokio::spawn(async move {
                                let text = transcribe_pcm24k(&pcm_snap, stt_mode).await.ok()?;
                                let clean = text.trim();
                                if clean.is_empty() {
                                    return None;
                                }
                                let (p_stop, p_complete, _) =
                                    crate::desktop_decider::decide_partial_intent(clean).await?;
                                Some((clean.to_string(), p_stop, p_complete))
                            }));
                        }
                    }
                    if let Some(pt) = partial_task.as_ref() {
                        if pt.is_finished() {
                            if let Some(pt_owned) = partial_task.take() {
                                if let Ok(Some((partial_text, p_stop, _p_complete))) = pt_owned.await {
                                    if accept_partials && (p_stop >= 0.70 || desktop_audio::is_stop_utterance(&partial_text)) {
                                        accept_partials = false;
                                        vad.reset();
                                        partial_pcm_buf.clear();
                                        let _ = speech::stop_local_tts();
                                        desktop_audio::flush_player();
                                        desktop_agent::stop_active_run("已提前识别停止意图");
                                    }
                                }
                            }
                        }
                    }
                }
                maybe_pcm = pcm_rx.recv(), if is_live_vad => {
                    let Some(chunk) = maybe_pcm else { break };
                    if NATIVE_VOICE_GEN.load(Ordering::Acquire) != my_gen {
                        break;
                    }
                    let headphone_barge_in = cfg_loop
                        .lock()
                        .ok()
                        .and_then(|c| c.headphone_barge_in)
                        .unwrap_or(false);
                    if !headphone_barge_in && speech::is_tts_busy(Duration::from_millis(550)) {
                        vad.reset();
                        accept_partials = false;
                        partial_pcm_buf.clear();
                        if let Some(t) = early_task.take() {
                            t.abort();
                        }
                        if let Some(t) = partial_task.take() {
                            t.abort();
                        }
                        continue;
                    }
                    if accept_partials && partial_pcm_buf.len() < (WIRE_SAMPLE_RATE as usize) * 8 {
                        partial_pcm_buf.extend_from_slice(&chunk);
                    }
                    for ev in vad.feed(&chunk) {
                        match ev {
                            VadEvent::Start { pre_roll } => {
                                if let Some(t) = early_task.take() {
                                    t.abort();
                                }
                                if let Some(t) = partial_task.take() {
                                    t.abort();
                                }
                                accept_partials = true;
                                partial_pcm_buf = pre_roll;
                                last_partial_probe = Instant::now();
                                if headphone_barge_in || !desktop_agent::is_running() {
                                    let _ = speech::stop_local_tts();
                                    desktop_audio::flush_player();
                                    native_overlay::set_buddy_state(BuddyState::Listening, Some("正在听…".into()));
                                }
                            }
                            VadEvent::EarlyInvalidated => {
                                if let Some(t) = early_task.take() {
                                    t.abort();
                                }
                            }
                            VadEvent::Early { pcm } => {
                                let cfg = cfg_loop.lock().ok().map(|c| c.clone());
                                let stt_mode = cfg.as_ref().and_then(|c| c.stt_mode.clone());
                                let allow_early = cfg
                                    .as_ref()
                                    .and_then(|c| c.early_transcribe)
                                    .unwrap_or_else(|| speech::is_local_stt_mode(stt_mode.as_deref()));
                                if allow_early {
                                    early_task = Some(tokio::spawn(async move {
                                        transcribe_pcm24k(&pcm, stt_mode).await.ok().filter(|s| !s.is_empty())
                                    }));
                                }
                            }
                            VadEvent::NoiseEscaped => {
                                accept_partials = false;
                                partial_pcm_buf.clear();
                                if let Some(t) = early_task.take() {
                                    t.abort();
                                }
                                if let Some(t) = partial_task.take() {
                                    t.abort();
                                }
                            }
                            VadEvent::End { pcm } => {
                                accept_partials = false;
                                partial_pcm_buf.clear();
                                if let Some(t) = partial_task.take() {
                                    t.abort();
                                }
                                if pcm.len() < CHUNK_SAMPLES * 2 || !desktop_audio::heard_speech(&pcm, WIRE_SAMPLE_RATE) {
                                    if let Some(t) = early_task.take() {
                                        t.abort();
                                    }
                                    continue;
                                }
                                let cfg = cfg_loop.lock().ok().map(|c| c.clone());
                                let early = early_task.take();
                                let app_run = app_loop.clone();
                                tokio::spawn(async move {
                                    let stt_mode = cfg.as_ref().and_then(|c| c.stt_mode.clone());
                                    let text = if let Some(et) = early {
                                        match et.await.ok().flatten() {
                                            Some(t) if !t.is_empty() => t,
                                            _ => transcribe_pcm24k(&pcm, stt_mode).await.unwrap_or_default(),
                                        }
                                    } else {
                                        transcribe_pcm24k(&pcm, stt_mode).await.unwrap_or_default()
                                    };
                                    handle_native_transcript(app_run, text, cfg).await;
                                });
                            }
                        }
                    }
                }
            }
        }
    });

    *native_voice_slot().lock().await = Some(NativeVoiceState {
        _gen: my_gen,
        ptt_held,
        ptt_buf,
        config: cfg_arc,
        task,
    });
    Ok(json!({ "ok": true, "kind": if is_live_vad { "live-vad" } else { "ptt" } }))
}

/// Finish a native Push-to-Talk capture, transcribe & execute immediately.
#[tauri::command]
pub async fn desktop_native_ptt_finish(app: AppHandle) -> Result<Value, String> {
    let (pcm, cfg) = {
        let mut slot = native_voice_slot().lock().await;
        let Some(st) = slot.take() else {
            desktop_audio::stop_mic();
            return Ok(json!({ "ok": true, "empty": true }));
        };
        st.ptt_held.store(false, Ordering::Release);
        st.task.abort();
        desktop_audio::stop_mic();
        let pcm = st
            .ptt_buf
            .lock()
            .map(|mut b| std::mem::take(&mut *b))
            .unwrap_or_default();
        let cfg = st.config.lock().ok().map(|c| c.clone());
        (pcm, cfg)
    };
    native_overlay::set_mic_status(false, false);

    if pcm.len() < CHUNK_SAMPLES * 2 || !desktop_audio::heard_speech(&pcm, WIRE_SAMPLE_RATE) {
        native_overlay::set_buddy_state(BuddyState::Idle, Some("没听到有效语音".into()));
        return Ok(json!({ "ok": true, "empty": true }));
    }

    native_overlay::set_buddy_state(BuddyState::Thinking, Some("正在识别语音…".into()));
    let stt_mode = cfg.as_ref().and_then(|c| c.stt_mode.clone());
    let text = transcribe_pcm24k(&pcm, stt_mode).await?;
    if text.trim().is_empty() {
        native_overlay::set_buddy_state(BuddyState::Idle, Some("没听清，请重试".into()));
        return Ok(json!({ "ok": true, "empty": true }));
    }
    handle_native_transcript(app, text.clone(), cfg).await;
    Ok(json!({ "ok": true, "text": text }))
}

#[tauri::command]
pub async fn desktop_native_voice_stop() -> Result<Value, String> {
    stop_native_voice_internal().await;
    native_overlay::set_mic_status(false, false);
    Ok(json!({ "ok": true }))
}

async fn transcribe_pcm24k(pcm24k: &[i16], stt_mode: Option<String>) -> Result<String, String> {
    let pcm16k = desktop_audio::resample_pcm16(pcm24k, WIRE_SAMPLE_RATE, 16_000);
    let wav = desktop_audio::encode_wav_pcm16(&pcm16k, 16_000);
    let b64 = base64::engine::general_purpose::STANDARD.encode(&wav);
    match speech::transcribe_audio(b64, Some("audio/wav".into()), stt_mode).await {
        Ok(res) => {
            let txt = res
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            if !txt.is_empty() {
                return Ok(txt);
            }
            if let Some(local) = speech::try_transcribe_local_fallback(&wav).await {
                return Ok(local);
            }
            Ok(String::new())
        }
        Err(err) => {
            if let Some(local) = speech::try_transcribe_local_fallback(&wav).await {
                return Ok(local);
            }
            Err(err)
        }
    }
}

async fn handle_native_transcript(app: AppHandle, text: String, cfg: Option<NativeVoiceConfig>) {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return;
    }
    log::info!(
        "[desktop-live] native-stt text={trimmed:?} running={}",
        desktop_agent::is_running()
    );
    native_overlay::show_transcript(trimmed);
    emit_live(
        &app,
        "transcript",
        true,
        Some("native-stt"),
        Some("user"),
        Some(trimmed),
        Some(true),
        None,
    );

    let front = desktop_agent::frontmost_app_info()
        .map(|(n, _)| n)
        .unwrap_or_default();
    if let Some(instant) = desktop_agent::parse_instant_command_for_app(trimmed, &front) {
        match instant {
            desktop_agent::InstantAction::Confirm(approved) => {
                desktop_agent::resolve_pending_confirm(approved);
                return;
            }
            desktop_agent::InstantAction::Stop => {
                desktop_agent::stop_active_run("已语音停止");
                return;
            }
            _ => {}
        }
    }
    if desktop_audio::is_stop_utterance(trimmed) {
        let _ = speech::stop_local_tts();
        desktop_audio::flush_player();
        desktop_agent::stop_active_run("已语音停止");
        return;
    }

    let c = cfg.unwrap_or(NativeVoiceConfig {
        kind: "live-vad".into(),
        stt_mode: None,
        early_transcribe: None,
        provider: None,
        model: None,
        mode: None,
        speak_replies: None,
        tts_mode: None,
        tts_voice: None,
        tts_rate: None,
        confirm_risky: None,
        confirm_timeout_secs: None,
        action_speed: None,
        use_ax_elements: None,
        fast_thinking_off: None,
        headphone_barge_in: None,
        decider_mode: None,
        capture_scope: None,
        target_app_pid: None,
        target_app_name: None,
    });
    if let Some(dm) = c.decider_mode.as_deref() {
        crate::desktop_decider::set_decider_mode(crate::desktop_decider::DeciderMode::parse(dm));
    }
    // Freefall `VoicePipeline` bystander filter (`addressed_to_agent`):
    // In open-mic hands-free VAD mode, ignore ambient speech not addressed to Orbit!
    if c.kind == "live-vad" {
        if !is_plausible_voice_utterance(trimmed) {
            return;
        }
        if crate::desktop_decider::has_remote_decider() {
            match crate::desktop_decider::decide_addressed_to_agent(trimmed).await {
                Some((p, via)) if p < 0.50 => {
                    log::info!(
                        "[desktop-live] native-vad ignored bystander speech p={p:.2} via={via} text={trimmed:?}"
                    );
                    return;
                }
                None => {
                    log::info!(
                        "[desktop-live] native-vad bystander gate unavailable (fail-closed) text={trimmed:?}"
                    );
                    return;
                }
                _ => {}
            }
        }
    }
    // True vocal barge-in: if user speaks a new addressed command while a task is running, pivot immediately!
    if desktop_agent::is_running() {
        let _ = speech::stop_local_tts();
        desktop_audio::flush_player();
        desktop_agent::stop_active_run("语音插话打断，切换新指令");
        tokio::time::sleep(Duration::from_millis(60)).await;
    }

    let _ = desktop_agent::run_task(
        app,
        DesktopAgentRunRequest {
            text: trimmed.to_string(),
            provider: c.provider,
            model: c.model,
            mode: c.mode,
            speak_replies: c.speak_replies,
            tts_mode: c.tts_mode,
            tts_voice: c.tts_voice,
            tts_rate: c.tts_rate,
            confirm_risky: c.confirm_risky,
            confirm_timeout_secs: c.confirm_timeout_secs,
            action_speed: c.action_speed,
            use_ax_elements: c.use_ax_elements,
            stream_planner: Some(true),
            fast_thinking_off: c.fast_thinking_off,
            decider_mode: c.decider_mode,
            capture_scope: c.capture_scope,
            target_app_pid: c.target_app_pid,
            target_app_name: c.target_app_name,
        },
    )
    .await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ax_semantic_resolver_prefers_transient_layers_and_ordinals() {
        let elements = vec![
            AxElementItem {
                id: 1,
                role: "button".into(),
                name: "Submit".into(),
                layer: None,
                px: 100.0,
                py: 500.0,
                pw: 80.0,
                ph: 30.0,
                enabled: true,
                dialog: None,
                ancestor: None,
                identifier: None,
            },
            AxElementItem {
                id: 2,
                role: "button".into(),
                name: "Submit".into(),
                layer: Some("open dialog".into()),
                px: 400.0,
                py: 300.0,
                pw: 80.0,
                ph: 30.0,
                enabled: true,
                dialog: None,
                ancestor: None,
                identifier: None,
            },
            AxElementItem {
                id: 3,
                role: "link".into(),
                name: "Result Alpha".into(),
                layer: None,
                px: 200.0,
                py: 120.0,
                pw: 160.0,
                ph: 20.0,
                enabled: true,
                dialog: None,
                ancestor: None,
                identifier: None,
            },
            AxElementItem {
                id: 4,
                role: "link".into(),
                name: "Result Beta".into(),
                layer: None,
                px: 200.0,
                py: 180.0,
                pw: 160.0,
                ph: 20.0,
                enabled: true,
                dialog: None,
                ancestor: None,
                identifier: None,
            },
        ];
        // Transient dialog button wins over background button with identical name!
        let m1 = match_ax_target("Submit button", &elements).expect("should match Submit");
        assert_eq!(m1.x as i32, 440);
        // Ordinal "second result" picks Result Beta
        let m2 = match_ax_target("second result", &elements).expect("should match second result");
        assert_eq!(m2.label, "Result Beta");
    }

    #[test]
    fn live_fallback_and_gemini_setup_match_freefall() {
        let chain = live_fallback_specs("gemini-duplex:gemini-live-duplex-1");
        assert_eq!(chain[0], (LiveProtocol::GeminiDuplex, "gemini-live-duplex-1".into()));
        assert_eq!(chain[1], (LiveProtocol::GeminiBidi, "gemini-live-1".into()));
        assert_eq!(chain[2], (LiveProtocol::GeminiBidi, "gemini-4-live".into()));

        // Gemini Bidi MUST always request AUDIO modality + sessionResumption + outputAudioTranscription + voice
        let setup = build_gemini_bidi_setup("gemini-live-1", "sys", Some("Aoede"), Some("handle_abc"));
        assert_eq!(setup.pointer("/setup/generationConfig/responseModalities/0"), Some(&json!("AUDIO")));
        assert_eq!(
            setup.pointer("/setup/generationConfig/speechConfig/voiceConfig/prebuiltVoiceConfig/voiceName"),
            Some(&json!("Aoede"))
        );
        assert_eq!(setup.pointer("/setup/sessionResumption/handle"), Some(&json!("handle_abc")));
        assert!(setup.pointer("/setup/outputAudioTranscription").is_some());
    }

    #[test]
    fn openai_image_chain_retires_crops_before_base_on_rebase() {
        let mut chain = OpenAiImageChain::new();
        assert!(!chain.prefers_crops(), "must send full frame before any crop");
        let m1 = chain.build_messages("BASE", None, false);
        assert_eq!(m1.len(), 1);
        assert!(chain.prefers_crops());
        let m2 = chain.build_messages("CROP", Some("Screen update"), true);
        assert_eq!(m2.len(), 1);
        assert!(!chain.prefers_crops(), "keep_images=2 means next update must rebase");
        let m3 = chain.build_messages("NEWBASE", None, false);
        // Create NEWBASE + delete CROP (img_000002) first + delete BASE (img_000001) second!
        assert_eq!(m3.len(), 3);
        assert_eq!(m3[1]["item_id"], json!("img_000002"));
        assert_eq!(m3[2]["item_id"], json!("img_000001"));
        assert!(chain.prefers_crops());
    }

    #[test]
    fn proxy_url_parser_and_loopback_bypass() {
        assert!(is_loopback_host("127.0.0.1"));
        assert!(is_loopback_host("localhost"));
        assert!(!is_loopback_host("generativelanguage.googleapis.com"));
        assert_eq!(
            parse_http_proxy_url("http://127.0.0.1:7890"),
            Some(("127.0.0.1".into(), 7890, None))
        );
        assert_eq!(parse_http_proxy_url("socks5://127.0.0.1:7891"), None);
    }

    #[test]
    fn elevenlabs_and_rime_prism_protocol_parsing_and_setup() {
        assert_eq!(
            LiveProtocol::parse("elevenlabs-live:scribe-v2+flash-v2.5"),
            (LiveProtocol::ElevenLabsLive, "scribe-v2+flash-v2.5".into())
        );
        assert_eq!(
            LiveProtocol::parse("rime-prism:prism"),
            (LiveProtocol::RimePrism, "prism".into())
        );
        let setup = build_rime_prism_setup("base prompt", Some("brando"));
        assert_eq!(setup["type"], json!("session.update"));
        assert_eq!(setup.pointer("/session/voice"), Some(&json!("brando")));
        let fallback_marielle = build_rime_prism_setup("base prompt", Some("marielle"));
        assert_eq!(fallback_marielle.pointer("/session/voice"), Some(&json!("aurora")));
        let tools = setup.pointer("/session/tools").and_then(Value::as_array).unwrap();
        assert!(tools.iter().any(|t| t["name"] == json!("see")));
        assert!(tools.iter().any(|t| t["name"] == json!("act")));

        let ctx = format_prism_screen_context(
            "Safari",
            &[AxElementItem {
                id: 1,
                role: "button".into(),
                name: "Search".into(),
                layer: None,
                px: 10.0,
                py: 10.0,
                pw: 50.0,
                ph: 20.0,
                enabled: true,
                dialog: None,
                ancestor: None,
                identifier: None,
            }],
        );
        assert!(ctx.contains("Active app: Safari"));
        assert!(ctx.contains("Search"));
    }
}
