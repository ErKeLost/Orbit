//! Real-Time Multimodal Live Engine + Native CoreAudio Voice Session Controller
//! modeled 1:1 on Freefall v0.3.0+ (`live/{agent,gemini,interactions,openai,qwen,resolve}.py`).
//!
//! Two seamlessly unified native voice modes (ZERO WKWebView audio!):
//! 1. **True Multimodal Live (`desktop_live_start`)**:
//!    Persistent WebSocket directly to Gemini Live (`gemini-live-1` / fallback),
//!    Gemini Full-Duplex (`gemini-live-duplex-1`), OpenAI Realtime, or Qwen Omni Realtime:
//!    - Continuous 24 kHz / 16 kHz PCM audio stream from CoreAudio (`desktop_audio`)
//!    - Adaptive change-gated screen video stream from ScreenCaptureKit (`desktop_capture`):
//!      idle 3.0 s / busy 1.0 s / **2.0 s post-action burst up to 2.5 fps** / password-hold safe
//!    - Real-time tool calling (`act`, `find`, `draw`, `say`, `task(delegate)`) with 3-tier
//!      semantic `@"target"` `Resolver` (AX fuzzy+ordinal+transient-first -> vision grounder)
//!    - Server-VAD + Full-Duplex `_barge_in()` + `_spoken_stop()` + `<10 ms` CoreAudio `flush_player()`
//! 2. **Native CoreAudio PTT / Hands-Free VAD (`desktop_native_voice_*`)**:
//!    Runs 100% in native Rust CoreAudio + Freefall `EnergyVad` (320 ms pre-roll, 250 ms
//!    speculative Early-STT, 500 ms hangover, fan noise escape) + `speech.rs` STT, completely
//!    eliminating WKWebView App Nap, `AudioContext.resume()`, and 22 Hz React re-render storms!

use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio_tungstenite::tungstenite::Message;

use crate::desktop_agent::{self, AxElementItem, DesktopAgentRunRequest};
use crate::desktop_audio::{
    self, EnergyVad, VadEvent, CHUNK_SAMPLES, WIRE_SAMPLE_RATE,
};
use crate::desktop_capture::{self, CapturedDesktopFrame};
use crate::native_overlay::{self, BuddyState, DesktopMode, Rect2};
use crate::speech;

pub const LIVE_EVENT: &str = "orbit:desktop-live-event";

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
    pub mode: Option<DesktopMode>,
    #[serde(default)]
    pub confirm_risky: Option<bool>,
    #[serde(default)]
    pub planner_provider: Option<String>,
    #[serde(default)]
    pub planner_model: Option<String>,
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
            // CJK characters count individually as tokens
            if ('\u{4E00}'..='\u{9FFF}').contains(&ch) {
                out.push(ch.to_string());
            }
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

fn parse_ordinal(target: &str) -> Option<isize> {
    let low = target.to_ascii_lowercase();
    for (pat, ord) in [
        ("first", 1), ("1st", 1), ("第一个", 1), ("第一条", 1), ("第一项", 1),
        ("second", 2), ("2nd", 2), ("第二个", 2), ("第二条", 2), ("第二项", 2),
        ("third", 3), ("3rd", 3), ("第三个", 3), ("第三条", 3), ("第三项", 3),
        ("fourth", 4), ("4th", 4), ("第四个", 4),
        ("fifth", 5), ("5th", 5), ("第五个", 5),
        ("last", -1), ("最后一个", -1), ("最后一条", -1),
    ] {
        if low.contains(pat) {
            return Some(ord);
        }
    }
    None
}

fn role_hint_matches(target: &str, role: &str) -> Option<bool> {
    let low = target.to_ascii_lowercase();
    let wants_field = ["field", "input", "box", "search", "输入框", "搜索框", "文本框"]
        .iter()
        .any(|w| low.contains(w));
    let wants_btn = ["button", "btn", "按钮"].iter().any(|w| low.contains(w));
    let wants_tab = ["tab", "标签"].iter().any(|w| low.contains(w));
    let wants_link = ["link", "链接"].iter().any(|w| low.contains(w));
    if !wants_field && !wants_btn && !wants_tab && !wants_link {
        return None;
    }
    let matched = (wants_field && matches!(role, "text_field" | "text_area" | "combo_box"))
        || (wants_btn && matches!(role, "button" | "menu_item" | "check_box" | "radio_button" | "switch"))
        || (wants_tab && role == "tab")
        || (wants_link && role == "link");
    Some(matched)
}

/// Tier-1 Freefall AX fuzzy + role + ordinal + transient-layer-first matcher (0 ms, free).
pub fn match_ax_target(target: &str, elements: &[AxElementItem]) -> Option<ResolvedTarget> {
    if elements.is_empty() || target.trim().is_empty() {
        return None;
    }
    const STOP: &[&str] = &[
        "the", "a", "an", "on", "in", "of", "to", "at", "for", "button", "field",
        "box", "input", "link", "tab", "first", "second", "third", "last", "1st", "2nd", "3rd",
        "的", "个", "条", "项", "按", "钮", "框", "第", "一", "二", "三",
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
        if s >= 0.45 {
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

/// Tier-2 Vision Grounder: asks Orbit's fastest configured VLM for `click X Y` on `frame`.
async fn ground_target_with_vlm(
    target: &str,
    frame: &CapturedDesktopFrame,
) -> Option<ResolvedTarget> {
    let caps = desktop_agent::discover_capabilities();
    let provider = &caps.default_provider;
    let model = &caps.default_model;
    let (base_url, api_kind, api_key) = desktop_agent::provider_config(provider)?;
    let coord_space = desktop_agent::CoordSpace::for_model(provider, model);
    let units = match coord_space {
        desktop_agent::CoordSpace::Norm1000 => "on a 0-1000 grid (0 0 top-left, 1000 1000 bottom-right)".to_string(),
        desktop_agent::CoordSpace::Pixels => format!("in screenshot pixels ({}x{})", frame.width, frame.height),
    };
    let prompt = format!(
        "Locate the center of: {target}.\nReply with ONE line only: `click X Y` {units}, or `say \"not found\"`."
    );
    let jpeg_b64 = base64::engine::general_purpose::STANDARD.encode(&frame.jpeg);
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(12))
        .build()
        .ok()?;
    let reply = if api_kind == "google-generative-ai" || provider.eq_ignore_ascii_case("google") {
        let url = format!("{base_url}/models/{model}:generateContent");
        let body = json!({
            "contents": [{
                "role": "user",
                "parts": [
                    { "text": prompt },
                    { "inlineData": { "mimeType": "image/jpeg", "data": jpeg_b64 } }
                ]
            }],
            "generationConfig": { "temperature": 0.0, "maxOutputTokens": 60, "thinkingConfig": { "thinkingBudget": 0 } }
        });
        let resp = client.post(&url).header("x-goog-api-key", &api_key).json(&body).send().await.ok()?;
        let val: Value = resp.json().await.ok()?;
        val.pointer("/candidates/0/content/parts/0/text")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    } else {
        let url = format!("{base_url}/chat/completions");
        let mut body = json!({
            "model": model,
            "temperature": 0.0,
            "max_tokens": 60,
            "messages": [
                { "role": "system", "content": "You are a GUI grounding model. Output one command line only." },
                {
                    "role": "user",
                    "content": [
                        { "type": "text", "text": prompt },
                        { "type": "image_url", "image_url": { "url": format!("data:image/jpeg;base64,{jpeg_b64}") } }
                    ]
                }
            ]
        });
        if provider.eq_ignore_ascii_case("volcengine") {
            body["thinking"] = json!({ "type": "disabled" });
        } else if provider.eq_ignore_ascii_case("qwen") {
            body["enable_thinking"] = json!(false);
        }
        let resp = client.post(&url).bearer_auth(&api_key).json(&body).send().await.ok()?;
        let val: Value = resp.json().await.ok()?;
        val.pointer("/choices/0/message/content")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    };

    for line in reply.lines() {
        if let Some(desktop_agent::Command::Click { x, y, .. }) =
            desktop_agent::parse_command_line_with_elements(line, &[])
        {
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

/// Fast visual yes/no verifier powering the Live `check(question)` tool (Freefall `live/agent.py`).
async fn verify_screen_check(question: &str, frame: &CapturedDesktopFrame) -> Value {
    let caps = desktop_agent::discover_capabilities();
    let provider = &caps.default_provider;
    let model = &caps.default_model;
    let Some((base_url, api_kind, api_key)) = desktop_agent::provider_config(provider) else {
        return json!({ "ok": false, "error": "no vision model configured" });
    };
    let prompt = format!(
        "Look at the screenshot and answer this yes/no question concisely.\n\
         Question: {question}\n\
         Start your reply with `YES` or `NO`, followed by a very short reason (<= 12 words)."
    );
    let jpeg_b64 = base64::engine::general_purpose::STANDARD.encode(&frame.jpeg);
    let Ok(client) = reqwest::Client::builder().timeout(Duration::from_secs(10)).build() else {
        return json!({ "ok": false, "error": "http client unavailable" });
    };
    let reply = if api_kind == "google-generative-ai" || provider.eq_ignore_ascii_case("google") {
        let url = format!("{base_url}/models/{model}:generateContent");
        let body = json!({
            "contents": [{
                "role": "user",
                "parts": [
                    { "text": prompt },
                    { "inlineData": { "mimeType": "image/jpeg", "data": jpeg_b64 } }
                ]
            }],
            "generationConfig": { "temperature": 0.0, "maxOutputTokens": 48, "thinkingConfig": { "thinkingBudget": 0 } }
        });
        let Ok(resp) = client.post(&url).header("x-goog-api-key", &api_key).json(&body).send().await else {
            return json!({ "ok": false, "error": "verifier request failed" });
        };
        let Ok(val) = resp.json::<Value>().await else {
            return json!({ "ok": false, "error": "invalid verifier response" });
        };
        val.pointer("/candidates/0/content/parts/0/text")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string()
    } else {
        let url = format!("{base_url}/chat/completions");
        let mut body = json!({
            "model": model,
            "temperature": 0.0,
            "max_tokens": 48,
            "messages": [
                { "role": "system", "content": "You are a fast screen verifier. Answer YES or NO first, then a brief reason." },
                {
                    "role": "user",
                    "content": [
                        { "type": "text", "text": prompt },
                        { "type": "image_url", "image_url": { "url": format!("data:image/jpeg;base64,{jpeg_b64}") } }
                    ]
                }
            ]
        });
        if provider.eq_ignore_ascii_case("volcengine") {
            body["thinking"] = json!({ "type": "disabled" });
        } else if provider.eq_ignore_ascii_case("qwen") {
            body["enable_thinking"] = json!(false);
        }
        let Ok(resp) = client.post(&url).bearer_auth(&api_key).json(&body).send().await else {
            return json!({ "ok": false, "error": "verifier request failed" });
        };
        let Ok(val) = resp.json::<Value>().await else {
            return json!({ "ok": false, "error": "invalid verifier response" });
        };
        val.pointer("/choices/0/message/content")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string()
    };
    let low = reply.to_ascii_lowercase();
    let yes = low.starts_with("yes") || low.starts_with("true") || reply.starts_with('是');
    json!({
        "ok": true,
        "yes": yes,
        "answer": if yes { "yes" } else { "no" },
        "detail": reply
    })
}

/// Resolve `@"target"` or `@tN` tokens inside a Live command line into frame pixel coords.
async fn resolve_semantic_line(
    line: &str,
    frame: &CapturedDesktopFrame,
    ax_elements: &[AxElementItem],
    refs: &Mutex<HashMap<String, ResolvedTarget>>,
) -> Result<String, String> {
    let re = regex::Regex::new(r#"@(?:"([^"]+)"|'([^']+)'|(t\d+)\b)"#).unwrap();
    let mut out = line.to_string();
    let matches: Vec<(String, Option<String>, Option<String>)> = re
        .captures_iter(line)
        .map(|c| {
            let full = c.get(0).map(|m| m.as_str().to_string()).unwrap_or_default();
            let desc = c.get(1).or_else(|| c.get(2)).map(|m| m.as_str().to_string());
            let ref_id = c.get(3).map(|m| m.as_str().to_string());
            (full, desc, ref_id)
        })
        .collect();

    for (full, desc, ref_id) in matches {
        let found = if let Some(d) = desc {
            let m = match_ax_target(&d, ax_elements);
            let resolved = match m {
                Some(hit) => Some(hit),
                None => ground_target_with_vlm(&d, frame).await,
            };
            let Some(hit) = resolved else {
                return Err(format!("屏幕上未找到目标「{d}」"));
            };
            if let Ok(mut map) = refs.lock() {
                let key = format!("t{}", map.len() + 1);
                map.insert(key, hit.clone());
            }
            hit
        } else if let Some(rid) = ref_id {
            let hit = refs.lock().ok().and_then(|m| m.get(&rid).cloned());
            let Some(hit) = hit else {
                return Err(format!("未知目标引用 {rid}"));
            };
            hit
        } else {
            continue;
        };
        let coords = format!("{} {}", found.x.round() as i32, found.y.round() as i32);
        out = out.replacen(&full, &coords, 1);
    }
    Ok(out)
}

// ============================================================================
// Persistent Multimodal Live WebSocket Session (Gemini / Duplex / OpenAI / Qwen)
// ============================================================================

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum LiveProtocol {
    GeminiBidi,
    GeminiDuplex,
    OpenAIRealtime,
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
            "openai-realtime" | "openai" => (
                Self::OpenAIRealtime,
                if model.is_empty() { "gpt-4o-realtime-preview".into() } else { model },
            ),
            "qwen-realtime" | "qwen" => (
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
            _ => 1.0,
        }
    }

    fn burst_fps(self) -> f64 {
        match self {
            Self::OpenAIRealtime => 2.5,
            _ => 1.0,
        }
    }

    fn is_full_duplex(self) -> bool {
        self == Self::GeminiDuplex
    }
}

const LIVE_SYSTEM_PROMPT: &str = "\
You are Orbit, a real-time voice and screen assistant on macOS (powered by Freefall's Live protocol). \
You hear the user continuously and watch their screen live (about 1 frame/sec, faster right after an action). \
Act with tools as soon as the request is clear; harmless steps need no permission. Keep spoken replies brief and natural in the user's language (usually Chinese) and never read out coordinates.\n\
Tools:\n\
- act(lines): run command lines in order (click @\"target\", double @\"target\", scroll @\"target\" 0 360, type \"text\", press cmd+l, open \"AppName\", wait 300). ALWAYS use @\"target\" description or @tN ref from find; NEVER invent raw pixel coordinates.\n\
- find(target): locate an element and return ref t1..tN.\n\
- check(question): ask a fast visual verifier a yes/no question about the current screen to confirm an outcome instead of guessing.\n\
- draw(lines): visually mark up the screen without clicking (box @\"target\" \"label\", circle @\"target\" 28, step 1 @\"target\" \"label\", answer \"...\", clear).\n\
- say(text): show a short message bubble on screen.\n\
- task(op, text): op=\"delegate\" hands complex multi-step jobs to the background planner while you keep talking; op=\"stop\" stops everything.";

fn live_tools_schema() -> Value {
    json!([
        {
            "name": "act",
            "description": "Run command lines in order: click @\"target\", double @\"target\", type \"text\", press KEY, scroll, open \"App\", wait MS. Use @\"description\" instead of coordinates.",
            "parameters": {
                "type": "object",
                "properties": {
                    "lines": { "type": "array", "items": { "type": "string" } }
                },
                "required": ["lines"]
            }
        },
        {
            "name": "find",
            "description": "Locate a visible UI element by description; returns a ref (t1, t2...) for act.",
            "parameters": {
                "type": "object",
                "properties": { "target": { "type": "string" } },
                "required": ["target"]
            }
        },
        {
            "name": "check",
            "description": "Ask a fast visual verifier a yes/no question about the current screen, e.g. 'Is the settings panel open?'.",
            "parameters": {
                "type": "object",
                "properties": { "question": { "type": "string" } },
                "required": ["question"]
            }
        },
        {
            "name": "draw",
            "description": "Draw annotations on screen without clicking (box, circle, arrow, step, answer, clear).",
            "parameters": {
                "type": "object",
                "properties": {
                    "lines": { "type": "array", "items": { "type": "string" } }
                },
                "required": ["lines"]
            }
        },
        {
            "name": "say",
            "description": "Show a short status bubble on screen.",
            "parameters": {
                "type": "object",
                "properties": { "text": { "type": "string" } },
                "required": ["text"]
            }
        },
        {
            "name": "task",
            "description": "Delegate a complex multi-step job to the background planner (op='delegate') or stop active work (op='stop').",
            "parameters": {
                "type": "object",
                "properties": {
                    "op": { "type": "string", "enum": ["delegate", "stop"] },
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

async fn connect_wss(
    host: &str,
    url: &str,
    headers: &[(&str, &str)],
) -> Result<WsSocket, String> {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;

    let tcp = tokio::time::timeout(
        Duration::from_secs(10),
        tokio::net::TcpStream::connect((host, 443u16)),
    )
    .await
    .map_err(|_| format!("连接 {host} 超时"))?
    .map_err(|e| format!("连接 {host} 失败：{e}"))?;
    tcp.set_nodelay(true).ok();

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

struct ActiveLiveHandle {
    _gen: u64,
    cancel_tx: tokio::sync::watch::Sender<bool>,
    task: tokio::task::JoinHandle<()>,
}

static LIVE_GEN: AtomicU64 = AtomicU64::new(0);
static LIVE_ACTIVE: AtomicBool = AtomicBool::new(false);
static LIVE_SLOT: OnceLock<tokio::sync::Mutex<Option<ActiveLiveHandle>>> = OnceLock::new();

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
    desktop_audio::stop_mic();
    desktop_audio::flush_player();
    if let Some(handle) = live_slot().lock().await.take() {
        let _ = handle.cancel_tx.send(true);
        handle.task.abort();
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
    let speak = request.speak.unwrap_or(false);
    let confirm_risky = request.confirm_risky.unwrap_or(true);
    let (protocol, model) = LiveProtocol::parse(&request.provider_spec);
    let auth = desktop_agent::read_agent_json("auth.json");

    // Resolve API key & WebSocket endpoint per vendor (Interactions API for GeminiDuplex!)
    let (host, url, headers_owned, effective_model): (String, String, Vec<(String, String)>, String) = match protocol {
        LiveProtocol::GeminiBidi => {
            let key = desktop_agent::provider_api_key(&auth, "Google")
                .ok_or_else(|| "未找到 Google API Key（请在 Orbit 模型设置中配置）".to_string())?;
            let host = "generativelanguage.googleapis.com".to_string();
            let url = format!(
                "wss://{host}/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent"
            );
            (host, url, vec![("x-goog-api-key".into(), key)], model.clone())
        }
        LiveProtocol::GeminiDuplex => {
            let key = desktop_agent::provider_api_key(&auth, "Google")
                .ok_or_else(|| "未找到 Google API Key（请在 Orbit 模型设置中配置）".to_string())?;
            let host = "generativelanguage.googleapis.com".to_string();
            // Exact Freefall `live/interactions.py` endpoint for `gemini-live-duplex-1`
            let url = format!("wss://{host}/v1beta/interactions/live");
            (host, url, vec![("x-goog-api-key".into(), key)], model.clone())
        }
        LiveProtocol::OpenAIRealtime => {
            let key = desktop_agent::provider_api_key(&auth, "openai")
                .ok_or_else(|| "未找到 OpenAI API Key（请在 Orbit 模型设置中配置）".to_string())?;
            let host = "api.openai.com".to_string();
            let url = format!("wss://{host}/v1/realtime?model={model}");
            (
                host,
                url,
                vec![
                    ("Authorization".into(), format!("Bearer {key}")),
                    ("OpenAI-Beta".into(), "realtime=v1".into()),
                ],
                model.clone(),
            )
        }
        LiveProtocol::QwenRealtime => {
            let key = desktop_agent::provider_api_key(&auth, "qwen")
                .ok_or_else(|| "未找到通义千问 (qwen) API Key（请在 Orbit 模型设置中配置）".to_string())?;
            let host = "dashscope.aliyuncs.com".to_string();
            let url = format!("wss://{host}/api-ws/v1/realtime?model={model}");
            (host, url, vec![("Authorization".into(), format!("Bearer {key}"))], model.clone())
        }
    };

    // Ensure ScreenCaptureKit continuous stream and native overlay are active
    native_overlay::show(&app)?;
    let _ = tokio::task::spawn_blocking(|| desktop_capture::start_stream(false)).await;
    let _ = crate::killswitch::companion_escape_watch(app.clone(), true);

    let header_refs: Vec<(&str, &str)> = headers_owned
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();

    // Connect & send protocol-specific setup frame
    let (ws, effective_model) = match protocol {
        LiveProtocol::GeminiDuplex => {
            // Freefall `live/interactions.py`: `interaction.create` -> `interaction.created`
            let mut sock = connect_wss(&host, &url, &header_refs).await?;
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
            let model_clean = effective_model.strip_prefix("models/").unwrap_or(&effective_model);
            let create_msg = json!({
                "event_type": "interaction.create",
                "model": model_clean,
                "store": false,
                "system_instruction": LIVE_SYSTEM_PROMPT,
                "tools": tools,
                "generation_config": {
                    "audio_config": { "input_stream": "audio/pcm;rate=16000" },
                    "thinking_level": "low"
                }
            });
            sock.send(Message::Text(create_msg.to_string().into()))
                .await
                .map_err(|e| format!("发送 Gemini Full-Duplex 初始化配置失败：{e}"))?;
            // Wait up to 8 s for interaction.created / interaction.connected
            match tokio::time::timeout(Duration::from_secs(8), sock.next()).await {
                Ok(Some(Ok(Message::Text(txt)))) => {
                    if let Ok(v) = serde_json::from_str::<Value>(&txt) {
                        if v.get("event_type").and_then(Value::as_str) == Some("error") {
                            return Err(format!("Gemini Full-Duplex 拒绝连接：{}", v["error"]));
                        }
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
                _ => {}
            }
            (sock, model_clean.to_string())
        }
        LiveProtocol::GeminiBidi => {
            let mut candidates = vec![effective_model.clone()];
            for fallback in [
                "gemini-2.5-flash-native-audio-preview-09-2025",
                "gemini-2.0-flash-live-001",
            ] {
                if !candidates.iter().any(|c| c == fallback) {
                    candidates.push(fallback.to_string());
                }
            }
            let mut last_err = String::new();
            let mut connected = None;
            for cand in candidates {
                let mut sock = match connect_wss(&host, &url, &header_refs).await {
                    Ok(s) => s,
                    Err(e) => {
                        last_err = e;
                        continue;
                    }
                };
                let model_path = if cand.starts_with("models/") {
                    cand.clone()
                } else {
                    format!("models/{cand}")
                };
                let setup_msg = json!({
                    "setup": {
                        "model": model_path,
                        "generationConfig": {
                            "responseModalities": if speak { json!(["AUDIO"]) } else { json!(["TEXT"]) },
                            "mediaResolution": "MEDIA_RESOLUTION_LOW"
                        },
                        "systemInstruction": { "parts": [{ "text": LIVE_SYSTEM_PROMPT }] },
                        "tools": [{ "functionDeclarations": live_tools_schema() }],
                        "realtimeInputConfig": {
                            "automaticActivityDetection": { "silenceDurationMs": 300 },
                            "activityHandling": "START_OF_ACTIVITY_INTERRUPTS"
                        },
                        "contextWindowCompression": { "slidingWindow": {} },
                        "inputAudioTranscription": {},
                        "outputAudioTranscription": {}
                    }
                });
                if let Err(e) = sock.send(Message::Text(setup_msg.to_string().into())).await {
                    last_err = format!("发送 Gemini Live 初始化配置失败：{e}");
                    continue;
                }
                // Wait up to 4 s for setupComplete; if server rejects model, fall back to next candidate
                match tokio::time::timeout(Duration::from_secs(4), sock.next()).await {
                    Ok(Some(Ok(Message::Text(txt)))) => {
                        if let Ok(v) = serde_json::from_str::<Value>(&txt) {
                            if v.get("setupComplete").is_some() {
                                connected = Some((sock, cand));
                                break;
                            }
                            if let Some(err) = v.get("error") {
                                last_err = format!("Gemini Live ({cand}) 拒绝连接：{err}");
                                continue;
                            }
                        }
                        connected = Some((sock, cand));
                        break;
                    }
                    Ok(Some(Ok(Message::Binary(bin)))) => {
                        if let Ok(v) = serde_json::from_slice::<Value>(&bin) {
                            if v.get("setupComplete").is_some() {
                                connected = Some((sock, cand));
                                break;
                            }
                            if let Some(err) = v.get("error") {
                                last_err = format!("Gemini Live ({cand}) 拒绝连接：{err}");
                                continue;
                            }
                        }
                        connected = Some((sock, cand));
                        break;
                    }
                    Ok(Some(Ok(Message::Close(frame)))) => {
                        let reason = frame
                            .as_ref()
                            .map(|f| format!("{} {}", f.code, f.reason))
                            .unwrap_or_else(|| "closed".into());
                        last_err = format!("Gemini Live ({cand}) 关闭连接：{reason}");
                        continue;
                    }
                    Ok(Some(Err(e))) => {
                        last_err = format!("Gemini Live ({cand}) 握手失败：{e}");
                        continue;
                    }
                    Ok(None) => {
                        last_err = format!("Gemini Live ({cand}) 连接提前断开");
                        continue;
                    }
                    Err(_) => {
                        connected = Some((sock, cand));
                        break;
                    }
                    _ => {
                        connected = Some((sock, cand));
                        break;
                    }
                }
            }
            connected.ok_or_else(|| {
                if last_err.is_empty() {
                    "无法连接 Gemini Live 服务".to_string()
                } else {
                    last_err
                }
            })?
        }
        LiveProtocol::OpenAIRealtime | LiveProtocol::QwenRealtime => {
            let mut sock = connect_wss(&host, &url, &header_refs).await?;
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
            let setup_msg = json!({
                "type": "session.update",
                "session": {
                    "modalities": if speak { json!(["text", "audio"]) } else { json!(["text"]) },
                    "instructions": LIVE_SYSTEM_PROMPT,
                    "input_audio_format": "pcm16",
                    "output_audio_format": "pcm16",
                    "turn_detection": {
                        "type": "server_vad",
                        "silence_duration_ms": 300,
                        "create_response": true,
                        "interrupt_response": true
                    },
                    "tools": tools
                }
            });
            sock.send(Message::Text(setup_msg.to_string().into()))
                .await
                .map_err(|e| format!("发送 Live 初始化配置失败：{e}"))?;
            (sock, effective_model)
        }
    };

    let my_gen = LIVE_GEN.fetch_add(1, Ordering::AcqRel) + 1;
    LIVE_ACTIVE.store(true, Ordering::Release);
    native_overlay::set_mic_status(true, true);
    native_overlay::set_buddy_state(
        BuddyState::Listening,
        Some(if protocol.is_full_duplex() {
            "全双工实时模式 · 随时说话或打断".into()
        } else {
            "实时 Live 已连接 · 边看边听".into()
        }),
    );

    // Bridge CoreAudio 24 kHz 40 ms PCM chunks into unbounded channel
    let (audio_tx, mut audio_rx) = tokio::sync::mpsc::channel::<Vec<i16>>(500);
    desktop_audio::start_mic(Arc::new(move |samples: &[i16], level: f64| {
        native_overlay::set_mic_level(level);
        let _ = audio_tx.try_send(samples.to_vec());
    }))?;

    let (cancel_tx, mut cancel_rx) = tokio::sync::watch::channel(false);
    let app_loop = app.clone();
    let provider_label = request.provider_spec.clone();
    let planner_provider = request.planner_provider.clone();
    let planner_model = request.planner_model.clone();

    let task = tokio::spawn(async move {
        let (mut ws_write, mut ws_read) = ws.split();
        let (out_tx, mut out_rx) = tokio::sync::mpsc::channel::<Message>(256);

        let last_voice_ms = Arc::new(AtomicU64::new(0));
        let last_act_ms = Arc::new(AtomicU64::new(0));
        let heard_stop = Arc::new(AtomicBool::new(false));
        let denials = Arc::new(AtomicU64::new(0));
        let act_lock = Arc::new(tokio::sync::Mutex::new(()));
        let refs: Arc<Mutex<HashMap<String, ResolvedTarget>>> = Arc::new(Mutex::new(HashMap::new()));
        let answered: Arc<Mutex<VecDeque<(String, Value)>>> = Arc::new(Mutex::new(VecDeque::with_capacity(64)));
        let start_epoch = Instant::now();

        // Task 1: WS Writer pump
        let writer = tokio::spawn(async move {
            while let Some(msg) = out_rx.recv().await {
                if ws_write.send(msg).await.is_err() {
                    break;
                }
            }
        });

        // Task 2: Audio pump (24kHz -> 16kHz for Gemini/Qwen, native 24kHz for OpenAI)
        let out_audio = out_tx.clone();
        let lv_audio = last_voice_ms.clone();
        let audio_pump = tokio::spawn(async move {
            let mut keepalive_tick = tokio::time::interval(Duration::from_millis(100));
            let mut last_sent = Instant::now();
            loop {
                tokio::select! {
                    maybe_pcm = audio_rx.recv() => {
                        let Some(pcm) = maybe_pcm else { break };
                        if desktop_audio::pcm_rms(&pcm) > 0.01 {
                            lv_audio.store(start_epoch.elapsed().as_millis() as u64, Ordering::Release);
                        }
                        let payload = match protocol {
                            LiveProtocol::GeminiBidi => {
                                let pcm16k = desktop_audio::resample_pcm16(&pcm, WIRE_SAMPLE_RATE, 16_000);
                                let b64 = base64::engine::general_purpose::STANDARD
                                    .encode(desktop_audio::samples_to_le_bytes(&pcm16k));
                                json!({
                                    "realtimeInput": {
                                        "audio": { "mimeType": "audio/pcm;rate=16000", "data": b64 }
                                    }
                                })
                            }
                            LiveProtocol::GeminiDuplex => {
                                let pcm16k = desktop_audio::resample_pcm16(&pcm, WIRE_SAMPLE_RATE, 16_000);
                                let b64 = base64::engine::general_purpose::STANDARD
                                    .encode(desktop_audio::samples_to_le_bytes(&pcm16k));
                                json!({ "event_type": "input.audio.append", "data": b64 })
                            }
                            LiveProtocol::OpenAIRealtime => {
                                let b64 = base64::engine::general_purpose::STANDARD
                                    .encode(desktop_audio::samples_to_le_bytes(&pcm));
                                json!({ "type": "input_audio_buffer.append", "audio": b64 })
                            }
                            LiveProtocol::QwenRealtime => {
                                let pcm16k = desktop_audio::resample_pcm16(&pcm, WIRE_SAMPLE_RATE, 16_000);
                                let b64 = base64::engine::general_purpose::STANDARD
                                    .encode(desktop_audio::samples_to_le_bytes(&pcm16k));
                                json!({ "type": "input_audio_buffer.append", "audio": b64 })
                            }
                        };
                        last_sent = Instant::now();
                        if out_audio.send(Message::Text(payload.to_string().into())).await.is_err() {
                            break;
                        }
                    }
                    _ = keepalive_tick.tick(), if protocol.is_full_duplex() => {
                        if last_sent.elapsed() >= Duration::from_millis(100) {
                            let zeros = vec![0u8; 3200]; // 100 ms silence @ 16 kHz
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

        // Task 3: Adaptive Frame Pump (idle 3s / active 1fps / 2s post-action burst 2.5fps!)
        let out_frame = out_tx.clone();
        let lv_frame = last_voice_ms.clone();
        let la_frame = last_act_ms.clone();
        let frame_pump = tokio::spawn(async move {
            let ring = desktop_capture::shared_ring();
            let mut last_seq = 0u64;
            let mut last_sent = Instant::now() - Duration::from_secs(10);
            let mut openai_items: VecDeque<String> = VecDeque::new();
            loop {
                let Some(_) = ring.wait_for_seq(last_seq, Duration::from_secs(5)).await else {
                    // Keepalive frame if idle > 60 s and not password-held
                    if last_sent.elapsed() >= Duration::from_secs(60) && ring.held_reason().is_none() {
                        if let Some(latest) = ring.newest() {
                            let msg = build_live_frame_message(protocol, &latest, &mut openai_items, &out_frame).await;
                            if let Some(m) = msg {
                                let _ = out_frame.send(Message::Text(m.to_string().into())).await;
                                last_sent = Instant::now();
                            }
                        }
                    }
                    continue;
                };
                // Adaptive pacing loop (wakes every 100 ms so speaking or act wakes early!)
                loop {
                    let now_ms = start_epoch.elapsed().as_millis() as u64;
                    let act_age_ms = now_ms.saturating_sub(la_frame.load(Ordering::Acquire));
                    let voice_age_ms = now_ms.saturating_sub(lv_frame.load(Ordering::Acquire));
                    let fast_gap = 1.0 / protocol.max_fps().max(0.1);
                    let gap_s = if la_frame.load(Ordering::Acquire) > 0 && act_age_ms < 2_000 {
                        // 2.0 s post-action burst!
                        fast_gap.min(1.0 / protocol.burst_fps().max(0.1))
                    } else if voice_age_ms < 1_000 || act_age_ms < 4_000 {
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
                let Some(newest) = ring.newest() else { continue };
                last_seq = newest.seq;
                if ring.held_reason().is_some() || !newest.changed {
                    continue;
                }
                if let Some(m) = build_live_frame_message(protocol, &newest, &mut openai_items, &out_frame).await {
                    if out_frame.send(Message::Text(m.to_string().into())).await.is_err() {
                        break;
                    }
                    last_sent = Instant::now();
                }
            }
        });

        // Task 4: Inbound Events + Tool Execution Dispatcher
        let mut agent_text = String::new();
        let mut user_text = String::new();
        let mut duplex_sources: HashMap<String, String> = HashMap::new();
        let mut duplex_said: HashMap<String, String> = HashMap::new();
        loop {
            tokio::select! {
                _ = cancel_rx.changed() => {
                    if *cancel_rx.borrow() {
                        break;
                    }
                }
                incoming = ws_read.next() => {
                    let Some(Ok(msg)) = incoming else { break };
                    let text_payload = match msg {
                        Message::Text(t) => t.to_string(),
                        Message::Binary(b) => String::from_utf8_lossy(&b).into_owned(),
                        Message::Close(_) => break,
                        _ => continue,
                    };
                    let Ok(val) = serde_json::from_str::<Value>(&text_payload) else { continue };

                    if protocol == LiveProtocol::GeminiDuplex {
                        // Freefall `live/interactions.py` event batch decoder
                        let events: Vec<&Value> = val
                            .get("events")
                            .and_then(Value::as_array)
                            .map(|arr| arr.iter().collect())
                            .unwrap_or_else(|| vec![&val]);
                        let mut closed = false;
                        for ev in events {
                            let kind = ev.get("event_type").and_then(Value::as_str).unwrap_or("");
                            match kind {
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
                                        // Full-duplex active barge-in when user starts speaking over agent!
                                        if desktop_audio::is_player_playing(Duration::from_secs(1)) {
                                            desktop_audio::flush_player();
                                            agent_text.clear();
                                        }
                                        emit_live(&app_loop, "activity", true, Some(&provider_label), Some("user"), None, None, Some("speech_started"));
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
                                        emit_live(&app_loop, "transcript", true, Some(&provider_label), Some("user"), Some(acc.as_str()), Some(false), None);
                                        if desktop_audio::is_stop_utterance(acc) {
                                            heard_stop.store(true, Ordering::Release);
                                            desktop_audio::flush_player();
                                            desktop_agent::stop_active_run("语音急停");
                                        } else {
                                            heard_stop.store(false, Ordering::Release);
                                        }
                                    } else if !heard_stop.load(Ordering::Acquire) {
                                        agent_text.push_str(txt);
                                        native_overlay::show_say(&agent_text);
                                        emit_live(&app_loop, "transcript", true, Some(&provider_label), Some("agent"), Some(&agent_text), Some(false), None);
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
                                                emit_live(&app_loop, "transcript", true, Some(&provider_label), Some("user"), Some(&said), Some(true), None);
                                            }
                                        }
                                    } else {
                                        if !agent_text.trim().is_empty() {
                                            emit_live(&app_loop, "transcript", true, Some(&provider_label), Some("agent"), Some(&agent_text), Some(true), None);
                                        }
                                        agent_text.clear();
                                    }
                                }
                                "output.interrupted" => {
                                    desktop_audio::flush_player();
                                    agent_text.clear();
                                    emit_live(&app_loop, "activity", true, Some(&provider_label), Some("agent"), None, None, Some("interrupted"));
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
                                        heard_stop.clone(),
                                        denials.clone(),
                                        act_lock.clone(),
                                        refs.clone(),
                                        answered.clone(),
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
                                                heard_stop.clone(),
                                                denials.clone(),
                                                act_lock.clone(),
                                                refs.clone(),
                                                answered.clone(),
                                            );
                                        }
                                    }
                                }
                                "interaction.completed" | "interaction.cancelled" | "interaction.canceled" => {
                                    closed = true;
                                }
                                "error" => {
                                    let msg = ev.pointer("/error/message").and_then(Value::as_str).unwrap_or("Gemini Full-Duplex error");
                                    emit_live(&app_loop, "error", true, Some(&provider_label), None, None, None, Some(msg));
                                }
                                _ => {}
                            }
                        }
                        if closed {
                            break;
                        }
                    } else if protocol == LiveProtocol::GeminiBidi {
                        if let Some(sc) = val.get("serverContent") {
                            if sc.get("interrupted").and_then(Value::as_bool) == Some(true) {
                                desktop_audio::flush_player();
                                agent_text.clear();
                                emit_live(&app_loop, "activity", true, Some(&provider_label), Some("agent"), None, None, Some("interrupted"));
                            }
                            if let Some(it) = sc.pointer("/inputTranscription/text").and_then(Value::as_str) {
                                user_text.push_str(it);
                                native_overlay::show_transcript(&user_text);
                                emit_live(&app_loop, "transcript", true, Some(&provider_label), Some("user"), Some(&user_text), Some(false), None);
                                if protocol.is_full_duplex() {
                                    // Full-duplex active barge-in when user talks over agent!
                                    if desktop_audio::is_player_playing(Duration::from_secs(1)) {
                                        desktop_audio::flush_player();
                                        agent_text.clear();
                                    }
                                    if desktop_audio::is_stop_utterance(&user_text) {
                                        heard_stop.store(true, Ordering::Release);
                                        desktop_audio::flush_player();
                                        desktop_agent::stop_active_run("语音急停");
                                    } else {
                                        heard_stop.store(false, Ordering::Release);
                                    }
                                }
                            }
                            if let Some(ot) = sc.pointer("/outputTranscription/text").and_then(Value::as_str) {
                                if !heard_stop.load(Ordering::Acquire) {
                                    agent_text.push_str(ot);
                                    native_overlay::show_say(&agent_text);
                                    emit_live(&app_loop, "transcript", true, Some(&provider_label), Some("agent"), Some(&agent_text), Some(false), None);
                                }
                            }
                            if let Some(parts) = sc.pointer("/modelTurn/parts").and_then(Value::as_array) {
                                for p in parts {
                                    if let Some(t) = p.get("text").and_then(Value::as_str) {
                                        if !heard_stop.load(Ordering::Acquire) {
                                            agent_text.push_str(t);
                                            native_overlay::show_say(&agent_text);
                                        }
                                    }
                                    if speak && !heard_stop.load(Ordering::Acquire) {
                                        if let Some(b64) = p.pointer("/inlineData/data").and_then(Value::as_str) {
                                            if let Ok(pcm) = base64::engine::general_purpose::STANDARD.decode(b64.as_bytes()) {
                                                let _ = desktop_audio::play_pcm24k(&pcm);
                                            }
                                        }
                                    }
                                }
                            }
                            if sc.get("turnComplete").and_then(Value::as_bool) == Some(true) {
                                if !agent_text.trim().is_empty() {
                                    emit_live(&app_loop, "transcript", true, Some(&provider_label), Some("agent"), Some(&agent_text), Some(true), None);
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
                                    heard_stop.clone(),
                                    denials.clone(),
                                    act_lock.clone(),
                                    refs.clone(),
                                    answered.clone(),
                                );
                            }
                        }
                    } else {
                        // OpenAI Realtime & Qwen Omni Realtime events
                        let ev_type = val.get("type").and_then(Value::as_str).unwrap_or("");
                        match ev_type {
                            "input_audio_buffer.speech_started" => {
                                desktop_audio::flush_player();
                                user_text.clear();
                                heard_stop.store(false, Ordering::Release);
                                emit_live(&app_loop, "activity", true, Some(&provider_label), Some("user"), None, None, Some("speech_started"));
                            }
                            "conversation.item.input_audio_transcription.completed" => {
                                if let Some(t) = val.get("transcript").and_then(Value::as_str) {
                                    user_text = t.to_string();
                                    native_overlay::show_transcript(&user_text);
                                    emit_live(&app_loop, "transcript", true, Some(&provider_label), Some("user"), Some(&user_text), Some(true), None);
                                    if desktop_audio::is_stop_utterance(&user_text) {
                                        heard_stop.store(true, Ordering::Release);
                                        desktop_audio::flush_player();
                                        desktop_agent::stop_active_run("语音急停");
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
                                        native_overlay::show_say(&agent_text);
                                    }
                                }
                            }
                            "response.done" => {
                                if val.pointer("/response/status").and_then(Value::as_str) == Some("cancelled") {
                                    desktop_audio::flush_player();
                                } else if !agent_text.trim().is_empty() {
                                    emit_live(&app_loop, "transcript", true, Some(&provider_label), Some("agent"), Some(&agent_text), Some(true), None);
                                }
                                agent_text.clear();
                            }
                            "response.function_call_arguments.done" => {
                                let cid = val.get("call_id").and_then(Value::as_str).unwrap_or("").to_string();
                                let name = val.get("name").and_then(Value::as_str).unwrap_or("").to_string();
                                let args_str = val.get("arguments").and_then(Value::as_str).unwrap_or("{}");
                                let args: Value = serde_json::from_str(args_str).unwrap_or_else(|_| json!({}));
                                dispatch_live_tool(
                                    protocol,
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
                                    heard_stop.clone(),
                                    denials.clone(),
                                    act_lock.clone(),
                                    refs.clone(),
                                    answered.clone(),
                                );
                            }
                            _ => {}
                        }
                    }
                }
            }
        }

        audio_pump.abort();
        frame_pump.abort();
        writer.abort();
        if LIVE_GEN.load(Ordering::Acquire) == my_gen {
            LIVE_ACTIVE.store(false, Ordering::Release);
            desktop_audio::stop_mic();
            native_overlay::set_mic_status(false, false);
            emit_live(&app_loop, "state", false, Some(&provider_label), None, None, None, Some("disconnected"));
        }
    });

    *live_slot().lock().await = Some(ActiveLiveHandle {
        _gen: my_gen,
        cancel_tx,
        task,
    });
    emit_live(&app, "state", true, Some(&request.provider_spec), None, None, None, Some("connected"));
    Ok(json!({
        "ok": true,
        "provider": request.provider_spec,
        "model": effective_model,
        "fullDuplex": protocol.is_full_duplex()
    }))
}

async fn build_live_frame_message(
    protocol: LiveProtocol,
    frame: &CapturedDesktopFrame,
    openai_items: &mut VecDeque<String>,
    out_tx: &tokio::sync::mpsc::Sender<Message>,
) -> Option<Value> {
    let b64 = base64::engine::general_purpose::STANDARD.encode(&frame.jpeg);
    match protocol {
        LiveProtocol::GeminiBidi => Some(json!({
            "realtimeInput": {
                "video": { "mimeType": "image/jpeg", "data": b64 }
            }
        })),
        LiveProtocol::GeminiDuplex => Some(json!({
            "event_type": "input.video.append",
            "mime_type": "image/jpeg",
            "stream_id": "screen",
            "data": b64
        })),
        LiveProtocol::QwenRealtime => Some(json!({
            "type": "input_image_buffer.append",
            "image": b64
        })),
        LiveProtocol::OpenAIRealtime => {
            // Freefall `keep_images = 2` pruning so 128K context never bloats!
            while openai_items.len() >= 2 {
                if let Some(old_id) = openai_items.pop_front() {
                    let del = json!({ "type": "conversation.item.delete", "item_id": old_id });
                    let _ = out_tx.send(Message::Text(del.to_string().into())).await;
                }
            }
            let item_id = format!("img_{}", frame.seq);
            openai_items.push_back(item_id.clone());
            Some(json!({
                "type": "conversation.item.create",
                "item": {
                    "id": item_id,
                    "type": "message",
                    "role": "user",
                    "content": [{
                        "type": "input_image",
                        "image_url": format!("data:image/jpeg;base64,{b64}")
                    }]
                }
            }))
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn dispatch_live_tool(
    protocol: LiveProtocol,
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
    heard_stop: Arc<AtomicBool>,
    denials: Arc<AtomicU64>,
    act_lock: Arc<tokio::sync::Mutex<()>>,
    refs: Arc<Mutex<HashMap<String, ResolvedTarget>>>,
    answered: Arc<Mutex<VecDeque<(String, Value)>>>,
) {
    tokio::spawn(async move {
        // Dedup re-delivered call IDs on reconnect (Freefall _answered cache)
        if !call_id.is_empty() {
            if let Some(cached) = answered
                .lock()
                .ok()
                .and_then(|q| q.iter().find(|(k, _)| k == &call_id).map(|(_, v)| v.clone()))
            {
                send_live_tool_response(protocol, &out_tx, &call_id, &name, &cached).await;
                return;
            }
        }
        if heard_stop.load(Ordering::Acquire) {
            let res = json!({ "ok": false, "error": "refused: user said stop" });
            send_live_tool_response(protocol, &out_tx, &call_id, &name, &res).await;
            return;
        }

        let result = match name.as_str() {
            "act" | "draw" => {
                let lines: Vec<String> = args
                    .get("lines")
                    .and_then(Value::as_array)
                    .map(|a| a.iter().filter_map(Value::as_str).map(ToOwned::to_owned).collect())
                    .unwrap_or_default();
                if lines.is_empty() || lines.len() > 12 {
                    json!({ "ok": false, "error": "act/draw requires 1..12 lines" })
                } else {
                    let snap_denials = denials.load(Ordering::Acquire);
                    let _guard = act_lock.lock().await;
                    if denials.load(Ordering::Acquire) != snap_denials {
                        json!({ "ok": false, "error": "skipped: earlier action was denied" })
                    } else {
                        let mode = desktop_agent::current_mode();
                        let mut done = Vec::new();
                        let mut err_msg: Option<String> = None;
                        for raw_line in lines {
                            let Ok(frame) = tokio::task::spawn_blocking(|| {
                                desktop_capture::grab_fresh_frame(Duration::from_millis(350))
                            })
                            .await
                            .unwrap_or_else(|e| Err(e.to_string())) else {
                                err_msg = Some("无法获取当前屏幕帧".into());
                                break;
                            };
                            let ax_elems = tokio::task::spawn_blocking({
                                let f = frame.clone();
                                move || {
                                    desktop_agent::frontmost_app_info()
                                        .and_then(|(app_n, pid)| pid.map(|p| desktop_agent::collect_ax_elements_for_frame(p, &app_n, &f)))
                                        .unwrap_or_default()
                                }
                            })
                            .await
                            .unwrap_or_default();
                            let resolved = match resolve_semantic_line(&raw_line, &frame, &ax_elems, &refs).await {
                                Ok(r) => r,
                                Err(e) => {
                                    err_msg = Some(e);
                                    break;
                                }
                            };
                            match desktop_agent::execute_single_live_line(
                                &app,
                                &resolved,
                                &frame,
                                &ax_elems,
                                mode,
                                confirm_risky,
                            )
                            .await
                            {
                                Ok(status) => {
                                    done.push(status);
                                    // Trigger 2.0 s post-action burst in the frame pump!
                                    last_act_ms.store(start_epoch.elapsed().as_millis() as u64, Ordering::Release);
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
                        if let Some(e) = err_msg {
                            json!({ "ok": false, "done": done, "error": e })
                        } else {
                            json!({ "ok": true, "done": done })
                        }
                    }
                }
            }
            "find" => {
                let target = args.get("target").and_then(Value::as_str).unwrap_or("");
                let frame_opt = tokio::task::spawn_blocking(|| {
                    desktop_capture::grab_fresh_frame(Duration::from_millis(350))
                })
                .await
                .ok()
                .and_then(Result::ok);
                if let Some(frame) = frame_opt {
                    let ax = tokio::task::spawn_blocking({
                        let f = frame.clone();
                        move || {
                            desktop_agent::frontmost_app_info()
                                .and_then(|(app_n, pid)| pid.map(|p| desktop_agent::collect_ax_elements_for_frame(p, &app_n, &f)))
                                .unwrap_or_default()
                        }
                    })
                    .await
                    .unwrap_or_default();
                    let found = match match_ax_target(target, &ax) {
                        Some(h) => Some(h),
                        None => ground_target_with_vlm(target, &frame).await,
                    };
                    if let Some(hit) = found {
                        let (sx, sy) = frame.pixel_to_screen(hit.x, hit.y);
                        native_overlay::add_ink(
                            "circle",
                            Rect2 { x: sx - 16.0, y: sy - 16.0, w: 32.0, h: 32.0 },
                            None,
                            Some(hit.label.clone()),
                            1.2,
                        );
                        let key = if let Ok(mut map) = refs.lock() {
                            let k = format!("t{}", map.len() + 1);
                            map.insert(k.clone(), hit.clone());
                            k
                        } else {
                            "t1".into()
                        };
                        json!({ "ok": true, "found": true, "ref": key, "label": hit.label, "via": hit.via })
                    } else {
                        json!({ "ok": true, "found": false, "target": target })
                    }
                } else {
                    json!({ "ok": false, "error": "no frame" })
                }
            }
            "check" => {
                let question = args.get("question").and_then(Value::as_str).unwrap_or("");
                if question.trim().is_empty() {
                    json!({ "ok": false, "error": "empty check question" })
                } else {
                    let frame_opt = tokio::task::spawn_blocking(|| {
                        desktop_capture::grab_fresh_frame(Duration::from_millis(350))
                    })
                    .await
                    .ok()
                    .and_then(Result::ok);
                    if let Some(frame) = frame_opt {
                        verify_screen_check(question, &frame).await
                    } else {
                        json!({ "ok": false, "error": "no frame" })
                    }
                }
            }
            "say" => {
                let text = args.get("text").and_then(Value::as_str).unwrap_or("");
                native_overlay::show_say(text);
                json!({ "ok": true })
            }
            "task" => {
                let op = args.get("op").and_then(Value::as_str).unwrap_or("stop");
                let text = args.get("text").and_then(Value::as_str).unwrap_or("").to_string();
                if op == "stop" {
                    desktop_agent::stop_active_run("Live 语音停止任务");
                    json!({ "ok": true })
                } else if op == "delegate" && !text.trim().is_empty() {
                    let app_bg = app.clone();
                    let out_bg = out_tx.clone();
                    tokio::spawn(async move {
                        let res = desktop_agent::run_task(
                            app_bg,
                            DesktopAgentRunRequest {
                                text: text.clone(),
                                provider: planner_provider,
                                model: planner_model,
                                mode: Some(desktop_agent::current_mode()),
                                speak_replies: Some(false),
                                tts_mode: Some("off".into()),
                                tts_rate: None,
                                confirm_risky: Some(confirm_risky),
                                confirm_timeout_secs: Some(10.0),
                                action_speed: Some("normal".into()),
                                use_ax_elements: Some(true),
                                stream_planner: Some(true),
                                fast_thinking_off: Some(true),
                            },
                        )
                        .await;
                        let summary = match res {
                            Ok(v) => v.get("summary").and_then(Value::as_str).unwrap_or("done").to_string(),
                            Err(e) => format!("error: {e}"),
                        };
                        let note_msg = match protocol {
                            LiveProtocol::GeminiBidi => Some(json!({
                                "clientContent": {
                                    "turns": [{
                                        "role": "user",
                                        "parts": [{ "text": format!("[Orbit note] Delegated task finished: {summary}") }]
                                    }],
                                    "turnComplete": true
                                }
                            })),
                            LiveProtocol::GeminiDuplex => {
                                // Gemini Full-Duplex takes no mid-session text turns (Freefall interactions.py)
                                native_overlay::show_say(format!("后台任务完成：{summary}"));
                                None
                            }
                            _ => Some(json!({
                                "type": "conversation.item.create",
                                "item": {
                                    "type": "message",
                                    "role": "user",
                                    "content": [{ "type": "input_text", "text": format!("[Orbit note] Delegated task finished: {summary}") }]
                                }
                            })),
                        };
                        if let Some(m) = note_msg {
                            let _ = out_bg.send(Message::Text(m.to_string().into())).await;
                        }
                    });
                    json!({ "ok": true, "note": "planner delegated in background; you will be notified on completion" })
                } else {
                    json!({ "ok": false, "error": "invalid task op" })
                }
            }
            other => json!({ "ok": false, "error": format!("unknown tool {other}") }),
        };

        if !call_id.is_empty() {
            if let Ok(mut q) = answered.lock() {
                if q.len() >= 64 {
                    q.pop_front();
                }
                q.push_back((call_id.clone(), result.clone()));
            }
        }
        send_live_tool_response(protocol, &out_tx, &call_id, &name, &result).await;
    });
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
        LiveProtocol::OpenAIRealtime | LiveProtocol::QwenRealtime => json!({
            "type": "conversation.item.create",
            "item": {
                "type": "function_call_output",
                "call_id": call_id,
                "output": result.to_string()
            }
        }),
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
// Native CoreAudio Voice Session (Hands-Free VAD + PTT, Zero WKWebView!)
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

/// Start native CoreAudio voice capture in Rust (immune to WKWebView App Nap & `ctx.resume()` bugs!):
/// - `kind == "live-vad"`: runs Freefall `EnergyVad` (320 ms pre-roll + 250 ms early STT + fan escape)
///   and dispatches recognized utterances directly to `desktop_agent::run_task`!
/// - `kind == "ptt"`: keeps warm CoreAudio mic ready or starts immediately on `ptt_down` with 0 ms cold-start!
#[tauri::command]
pub async fn desktop_native_voice_start(
    app: AppHandle,
    config: NativeVoiceConfig,
) -> Result<Value, String> {
    stop_live().await;
    stop_native_voice_internal().await;
    desktop_agent::init_overlay_hooks(&app);

    let is_live_vad = config.kind == "live-vad";
    let my_gen = NATIVE_VOICE_GEN.fetch_add(1, Ordering::AcqRel) + 1;
    let ptt_held = Arc::new(AtomicBool::new(!is_live_vad));
    let ptt_buf: Arc<Mutex<Vec<i16>>> = Arc::new(Mutex::new(Vec::with_capacity(WIRE_SAMPLE_RATE as usize * 8)));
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
        let mut stall_tick = tokio::time::interval(Duration::from_millis(300));
        loop {
            tokio::select! {
                _ = stall_tick.tick() => {
                    if NATIVE_VOICE_GEN.load(Ordering::Acquire) != my_gen {
                        break;
                    }
                    #[cfg(target_os = "macos")]
                    if let Ok(mut w) = desktop_audio::mic_watch().lock() {
                        if w.check_stalled() {
                            native_overlay::show_say("麦克风无音频输入，请检查系统麦克风权限或设备");
                            emit_live(&app_loop, "mic_stall", true, None, None, Some("麦克风无音频输入"), None, None);
                        }
                    }
                }
                maybe_pcm = pcm_rx.recv(), if is_live_vad => {
                    let Some(chunk) = maybe_pcm else { break };
                    if NATIVE_VOICE_GEN.load(Ordering::Acquire) != my_gen {
                        break;
                    }
                    // When confirmation pill is open, pause auto-STT during active speaker playback
                    // to guarantee TTS can NEVER self-approve a risky confirmation!
                    if desktop_audio::is_player_playing(Duration::from_millis(250)) {
                        continue;
                    }
                    for ev in vad.feed(&chunk) {
                        match ev {
                            VadEvent::Start { .. } => {
                                if let Some(t) = early_task.take() {
                                    t.abort();
                                }
                                let _ = speech::stop_local_tts();
                                native_overlay::set_buddy_state(BuddyState::Listening, Some("正在听…".into()));
                            }
                            VadEvent::EarlyInvalidated => {
                                if let Some(t) = early_task.take() {
                                    t.abort();
                                }
                            }
                            VadEvent::Early { pcm } => {
                                let cfg = cfg_loop.lock().ok().map(|c| c.clone());
                                if cfg.as_ref().and_then(|c| c.early_transcribe).unwrap_or(true) {
                                    let stt_mode = cfg.and_then(|c| c.stt_mode);
                                    early_task = Some(tokio::spawn(async move {
                                        transcribe_pcm24k(&pcm, stt_mode).await.ok().filter(|s| !s.is_empty())
                                    }));
                                }
                            }
                            VadEvent::NoiseEscaped => {
                                if let Some(t) = early_task.take() {
                                    t.abort();
                                }
                            }
                            VadEvent::End { pcm } => {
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

/// Finish a native CoreAudio Push-to-Talk capture, transcribe & execute immediately.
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
        let pcm = st.ptt_buf.lock().map(|mut b| std::mem::take(&mut *b)).unwrap_or_default();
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
    let res = speech::transcribe_audio(b64, Some("audio/wav".into()), stt_mode).await?;
    Ok(res
        .get("text")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string())
}

async fn handle_native_transcript(app: AppHandle, text: String, cfg: Option<NativeVoiceConfig>) {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return;
    }
    native_overlay::show_transcript(trimmed);
    emit_live(&app, "transcript", true, Some("native-stt"), Some("user"), Some(trimmed), Some(true), None);

    // Always allow stop / confirm / reject EVEN WHILE running!
    let front = desktop_agent::frontmost_app_info().map(|(n, _)| n).unwrap_or_default();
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
    if desktop_agent::is_running() {
        // Ignore stray room speech while a task is already running (only stop/confirm/reject interrupt!)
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
        tts_rate: None,
        confirm_risky: None,
        confirm_timeout_secs: None,
        action_speed: None,
        use_ax_elements: None,
        fast_thinking_off: None,
    });
    let _ = desktop_agent::run_task(
        app,
        DesktopAgentRunRequest {
            text: trimmed.to_string(),
            provider: c.provider,
            model: c.model,
            mode: c.mode,
            speak_replies: c.speak_replies,
            tts_mode: c.tts_mode,
            tts_rate: c.tts_rate,
            confirm_risky: c.confirm_risky,
            confirm_timeout_secs: c.confirm_timeout_secs,
            action_speed: c.action_speed,
            use_ax_elements: c.use_ax_elements,
            stream_planner: Some(true),
            fast_thinking_off: c.fast_thinking_off,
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
            },
        ];
        // Transient dialog button wins over background button with identical name!
        let m1 = match_ax_target("Submit button", &elements).expect("should match Submit");
        assert_eq!(m1.x as i32, 440);
        // Ordinal "second result" picks Result Beta
        let m2 = match_ax_target("second result", &elements).expect("should match second result");
        assert_eq!(m2.label, "Result Beta");
    }
}
