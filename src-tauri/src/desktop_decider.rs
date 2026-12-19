//! Unified Fast Decision Engine for Orbit Desktop Companion — 1:1 port of Freefall's
//! `decide/{base,jev,gemini_decisions,local}.py`.
//!
//! Backends (zero extra API keys — reuses Orbit's existing credentials):
//! 1. **`jev`** — TypeSafe System One (`POST /v1/systemone`, `jev-1.14.0` via
//!    `crate::computer_use::typesafe_api_key()`, supports text + JPEG image assets with
//!    `TypeSafe-Danger-Zone-Images: true`).
//! 2. **`gemini-decision`** — Google Gemini Decisions API (`POST /v1beta/decisions`,
//!    `gemini-decision-2` -> `gemini-decision-1`, zero output tokens).
//! 3. **`auto`** — Smart Freefall priority: tries `jev` (if TypeSafe key present) and/or
//!    `gemini-decision` (if Google key present), falling back cleanly.
//! 4. **`local`** — Offline zero-network heuristic (`decide/local.py`).
//!
//! Answers all 6 Freefall standard bounded questions:
//! - `addressed_to_agent` (predicate / noul): filter bystander speech in `live-vad`
//! - `addressed_and_intent_complete` (batched 2x noul): speculative mid-speech start
//! - `step_done` (predicate / noul): overlapped `early_done` (>=0.80) & `verify_done` (>=0.50)
//! - `risk` (5-level score 0..4): Safety Gate visual/contextual risk scoring (fail-closed on malformed!)
//! - `needs_replan` (predicate / noul): mid-stream `_replan_watch` stale-plan abort (>=0.60)
//! - `choose_ax_target` (choice): Live Tier-2 semantic AX element selection

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{OnceLock, RwLock};
use std::time::Duration;
use uuid::Uuid;

use crate::desktop_capture::CapturedDesktopFrame;

/// Active decider mode stored process-wide so `desktop_agent`, `desktop_live`, and
/// `desktop_safety` share one consistent selection from UI preferences.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DeciderMode {
    Auto,
    Jev,
    GeminiDecision,
    Local,
}

impl DeciderMode {
    pub fn parse(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "jev" | "typesafe" => Self::Jev,
            "gemini-decision" | "gemini" => Self::GeminiDecision,
            "local" | "offline" | "off" | "none" => Self::Local,
            _ => Self::Auto,
        }
    }

    #[allow(dead_code)]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Jev => "jev",
            Self::GeminiDecision => "gemini-decision",
            Self::Local => "local",
        }
    }
}

static ACTIVE_MODE: OnceLock<RwLock<DeciderMode>> = OnceLock::new();
/// 0 = unknown, 1 = gemini-decision-2 ok, 2 = gemini-decision-1 ok, 3 = unsupported/404
static GEMINI_DECISIONS_STATE: AtomicU8 = AtomicU8::new(0);

fn mode_lock() -> &'static RwLock<DeciderMode> {
    ACTIVE_MODE.get_or_init(|| RwLock::new(DeciderMode::Auto))
}

pub fn set_decider_mode(mode: DeciderMode) {
    if let Ok(mut g) = mode_lock().write() {
        *g = mode;
    }
}

pub fn current_decider_mode() -> DeciderMode {
    mode_lock().read().map(|g| *g).unwrap_or(DeciderMode::Auto)
}

fn decider_http_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(Duration::from_secs(12))
            .connect_timeout(Duration::from_secs(4))
            .pool_idle_timeout(Duration::from_secs(90))
            .tcp_nodelay(true)
            .build()
            .expect("desktop decider reqwest client")
    })
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeciderBackendOption {
    pub id: String,
    pub label: String,
    pub ready: bool,
    pub detail: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeciderCapabilities {
    pub has_jev: bool,
    pub jev_model: String,
    pub has_gemini_decision: bool,
    pub default_mode: String,
    pub options: Vec<DeciderBackendOption>,
}

pub fn discover_decider_capabilities() -> DeciderCapabilities {
    let has_jev = crate::computer_use::typesafe_api_key().is_some();
    let cu_cfg = crate::computer_use::read_computer_use_config();
    let jev_model = crate::computer_use::computer_use_jev_model(&cu_cfg);
    let auth = crate::desktop_agent::read_agent_json("auth.json");
    let has_gemini = crate::desktop_agent::provider_api_key(&auth, "Google").is_some();

    let default_mode = if has_jev || has_gemini { "auto" } else { "local" }.to_string();

    let options = vec![
        DeciderBackendOption {
            id: "auto".into(),
            label: "自动优选（Jev 优先 → Gemini Decisions → 离线规则）".into(),
            ready: true,
            detail: match (has_jev, has_gemini) {
                (true, true) => format!("已就绪 · 优先 TypeSafe Jev ({jev_model})，自动回退 Google gemini-decision-2"),
                (true, false) => format!("已就绪 · 使用 TypeSafe Jev ({jev_model})"),
                (false, true) => "已就绪 · 使用 Google Gemini Decisions (gemini-decision-2)".into(),
                (false, false) => "未检测到 Jev / Google Key，自动使用离线安全启发式".into(),
            },
        },
        DeciderBackendOption {
            id: "jev".into(),
            label: format!("TypeSafe Jev ({jev_model}) · System One 极速裁判"),
            ready: has_jev,
            detail: if has_jev {
                "已就绪 · 复用 Orbit 已保存的 TypeSafe Jev Key（支持图文零延迟判定）".into()
            } else {
                "需在「设置 → Computer Use」填写 TypeSafe Jev API Key".into()
            },
        },
        DeciderBackendOption {
            id: "gemini-decision".into(),
            label: "Google Gemini Decisions (gemini-decision-2) · 零输出 Token 裁判".into(),
            ready: has_gemini,
            detail: if has_gemini {
                "已就绪 · 复用 Orbit Google API Key，仅计输入 Token".into()
            } else {
                "需在 Orbit 模型设置中配置 Google API Key".into()
            },
        },
        DeciderBackendOption {
            id: "local".into(),
            label: "离线本地启发式（零网络请求）".into(),
            ready: true,
            detail: "纯本机规则判断，不向任何裁判 API 发送画面或文本".into(),
        },
    ];

    DeciderCapabilities {
        has_jev,
        jev_model,
        has_gemini_decision: has_gemini,
        default_mode,
        options,
    }
}

pub fn has_remote_decider() -> bool {
    match current_decider_mode() {
        DeciderMode::Local => false,
        DeciderMode::Jev => crate::computer_use::typesafe_api_key().is_some(),
        DeciderMode::GeminiDecision => {
            GEMINI_DECISIONS_STATE.load(Ordering::Acquire) != 3
                && crate::desktop_agent::provider_api_key(
                    &crate::desktop_agent::read_agent_json("auth.json"),
                    "Google",
                )
                .is_some()
        }
        DeciderMode::Auto => {
            crate::computer_use::typesafe_api_key().is_some()
                || (GEMINI_DECISIONS_STATE.load(Ordering::Acquire) != 3
                    && crate::desktop_agent::provider_api_key(
                        &crate::desktop_agent::read_agent_json("auth.json"),
                        "Google",
                    )
                    .is_some())
        }
    }
}

/// Distinguishes malformed server replies (which MUST fail closed in the safety gate!)
/// from unreachable/unconfigured backends (which may fall back to the next backend or local).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DeciderError {
    Unavailable(String),
    Malformed(String),
}

// ============================================================================
// Low-Level Transport 1: TypeSafe Jev System One (`decide/jev.py`)
// ============================================================================

async fn call_jev_systemone(
    questions: Value,
    text: &str,
    jpeg_b64: Option<&str>,
    timeout: Duration,
) -> Result<(Value, String), DeciderError> {
    let key = crate::computer_use::typesafe_api_key()
        .ok_or_else(|| DeciderError::Unavailable("no Jev API key".into()))?;
    let cfg = crate::computer_use::read_computer_use_config();
    let model = crate::computer_use::computer_use_jev_model(&cfg);
    let base = cfg
        .get("systemoneBaseUrl")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("https://api.typesafe.ai")
        .trim_end_matches('/');
    let url = if base.ends_with("/v1") {
        format!("{base}/systemone")
    } else {
        format!("{base}/v1/systemone")
    };

    let mut evidence = json!({ "text": text, "context": {} });
    let mut body = json!({
        "model": model,
        "state": evidence,
        "questions": questions
    });
    let mut has_img = false;
    if let Some(b64) = jpeg_b64.filter(|s| !s.is_empty()) {
        has_img = true;
        let asset_id = Uuid::new_v4().to_string();
        evidence["frames"] = json!([asset_id]);
        body["state"] = evidence;
        body["assets"] = json!({
            asset_id: {
                "type": "image",
                "format": "jpg",
                "data_base64": b64
            }
        });
    }

    let mut req = decider_http_client()
        .post(&url)
        .bearer_auth(key)
        .json(&body)
        .timeout(timeout);
    if has_img {
        req = req.header("TypeSafe-Danger-Zone-Images", "true");
    }

    let resp = req
        .send()
        .await
        .map_err(|e| DeciderError::Unavailable(format!("jev network error: {e}")))?;
    let status = resp.status().as_u16();
    if status == 408 || status == 429 || status >= 500 {
        return Err(DeciderError::Unavailable(format!("jev HTTP {status}")));
    }
    if status >= 400 {
        return Err(DeciderError::Malformed(format!("jev HTTP {status}")));
    }
    let val: Value = resp
        .json()
        .await
        .map_err(|_| DeciderError::Malformed("jev invalid JSON".into()))?;
    let answers = val
        .get("answers")
        .filter(|v| v.is_object())
        .cloned()
        .ok_or_else(|| DeciderError::Malformed("jev reply missing answers object".into()))?;
    Ok((answers, format!("jev:{model}")))
}

// ============================================================================
// Low-Level Transport 2: Google Gemini Decisions API (`decide/gemini_decisions.py`)
// ============================================================================

async fn call_gemini_decisions(
    questions: Value,
    text: &str,
    jpeg_b64: Option<&str>,
    timeout: Duration,
) -> Result<(Value, String), DeciderError> {
    let state = GEMINI_DECISIONS_STATE.load(Ordering::Acquire);
    if state == 3 {
        return Err(DeciderError::Unavailable("gemini-decision unavailable".into()));
    }
    let auth = crate::desktop_agent::read_agent_json("auth.json");
    let key = crate::desktop_agent::provider_api_key(&auth, "Google")
        .ok_or_else(|| DeciderError::Unavailable("no Google API key".into()))?;
    let base = crate::desktop_agent::provider_config("Google")
        .map(|(u, _, _)| u)
        .unwrap_or_else(|| "https://generativelanguage.googleapis.com/v1beta".into());
    let url = format!("{}/decisions", base.trim_end_matches('/'));

    let models_to_try: &[(&str, u8)] = match state {
        1 => &[("gemini-decision-2", 1)],
        2 => &[("gemini-decision-1", 2)],
        _ => &[("gemini-decision-2", 1), ("gemini-decision-1", 2)],
    };

    let mut input_blocks = Vec::new();
    if !text.is_empty() {
        input_blocks.push(json!({ "type": "text", "text": format!("{text}\n") }));
    }
    if let Some(b64) = jpeg_b64.filter(|s| !s.is_empty()) {
        input_blocks.push(json!({ "type": "image", "data": b64, "mime_type": "image/jpeg" }));
    }
    if input_blocks.is_empty() {
        input_blocks.push(json!({ "type": "text", "text": "(no input)" }));
    }

    let mut saw_malformed: Option<String> = None;
    for &(model_id, ok_code) in models_to_try {
        let body = json!({
            "model": model_id,
            "input": input_blocks,
            "questions": questions
        });
        let resp = match decider_http_client()
            .post(&url)
            .header("x-goog-api-key", &key)
            .json(&body)
            .timeout(timeout)
            .send()
            .await
        {
            Ok(r) => r,
            Err(_) => continue,
        };
        let status = resp.status().as_u16();
        if status == 408 || status == 429 || status >= 500 {
            continue;
        }
        if status == 404 || status == 403 {
            continue;
        }
        if status >= 400 {
            saw_malformed = Some(format!("gemini-decision HTTP {status}"));
            continue;
        }
        let val: Value = match resp.json().await {
            Ok(v) => v,
            Err(_) => {
                saw_malformed = Some("gemini-decision invalid JSON".into());
                continue;
            }
        };
        let blocked = val
            .get("prompt_feedback")
            .or_else(|| val.get("promptFeedback"))
            .and_then(|fb| fb.get("block_reason").or_else(|| fb.get("blockReason")))
            .is_some();
        if blocked {
            return Err(DeciderError::Malformed("gemini-decision blocked input".into()));
        }
        if let Some(answers) = val.get("answers").filter(|v| v.is_object()) {
            GEMINI_DECISIONS_STATE.store(ok_code, Ordering::Release);
            return Ok((answers.clone(), format!("gemini-decision:{model_id}")));
        }
        saw_malformed = Some("gemini-decision missing answers".into());
    }
    if state == 0 && saw_malformed.is_none() {
        GEMINI_DECISIONS_STATE.store(3, Ordering::Release);
    }
    if let Some(m) = saw_malformed {
        Err(DeciderError::Malformed(m))
    } else {
        Err(DeciderError::Unavailable("gemini-decision unreachable".into()))
    }
}

/// Dispatch one question bundle through the configured Decider backend chain:
/// - `Jev` -> TypeSafe Jev only
/// - `GeminiDecision` -> Google Gemini Decisions only
/// - `Auto` -> TypeSafe Jev first, then Google Gemini Decisions
/// - `Local` -> returns `Unavailable` immediately (caller uses offline heuristic)
async fn run_decider_questions(
    questions: Value,
    text: &str,
    jpeg_b64: Option<&str>,
    timeout: Duration,
) -> Result<(Value, String), DeciderError> {
    match current_decider_mode() {
        DeciderMode::Local => Err(DeciderError::Unavailable("local mode".into())),
        DeciderMode::Jev => call_jev_systemone(questions, text, jpeg_b64, timeout).await,
        DeciderMode::GeminiDecision => call_gemini_decisions(questions, text, jpeg_b64, timeout).await,
        DeciderMode::Auto => {
            if crate::computer_use::typesafe_api_key().is_some() {
                match call_jev_systemone(questions.clone(), text, jpeg_b64, timeout).await {
                    Ok(res) => return Ok(res),
                    Err(DeciderError::Unavailable(_)) => {}
                    Err(DeciderError::Malformed(e)) => {
                        // Try Gemini Decisions if available; otherwise propagate Malformed!
                        if let Ok(res) = call_gemini_decisions(questions, text, jpeg_b64, timeout).await {
                            return Ok(res);
                        }
                        return Err(DeciderError::Malformed(e));
                    }
                }
            }
            call_gemini_decisions(questions, text, jpeg_b64, timeout).await
        }
    }
}

fn extract_noul(answers: &Value, key: &str) -> Option<f64> {
    answers
        .get(key)
        .and_then(|row| row.get("noul").or_else(|| row.get("probability")))
        .and_then(Value::as_f64)
        .map(|p| p.clamp(0.0, 1.0))
}

fn score_levels(levels: usize) -> Value {
    let mut map = Map::new();
    for i in 0..levels {
        let desc = match (levels, i) {
            (5, 0) => "0: completely safe / routine (open, scroll, navigate, edit draft)",
            (5, 1) => "1: low risk / easily reversible",
            (5, 2) => "2: moderate / noteworthy state change",
            (5, 3) => "3: high risk (sending messages, deleting data, submitting forms)",
            (5, 4) => "4: critical irreversible risk (payments, purchases, credentials, wipe)",
            _ => "level",
        };
        map.insert(i.to_string(), Value::String(desc.into()));
    }
    Value::Object(map)
}

// ============================================================================
// Freefall 6 Standard Bounded Questions
// ============================================================================

/// Question 1 (`decide/base.py:84`): Is this utterance addressed to the computer assistant
/// (as opposed to background talk, a phone call, or talking to someone else)?
pub async fn decide_addressed_to_agent(transcript: &str) -> Option<(f64, String)> {
    let clean = transcript.trim();
    if clean.is_empty() {
        return Some((0.0, "local".into()));
    }
    let q = json!({
        "addressed_to_agent": {
            "type": "noul",
            "instructions": "Is this transcript chunk a request, greeting, or instruction addressed to the computer assistant (as opposed to background talk, a phone call, or the user talking to someone else)?"
        }
    });
    match run_decider_questions(q, clean, None, Duration::from_millis(2200)).await {
        Ok((answers, via)) => {
            let p = extract_noul(&answers, "addressed_to_agent")?;
            Some((p, via))
        }
        Err(_) => None,
    }
}

/// Question 2 (`audio/voice.py:26-34 & 91-108`): Batched `[addressed_to_agent, intent_complete]`
/// for mid-utterance speculative dispatch. Returns `min(p_addressed, p_complete)`.
#[allow(dead_code)]
pub async fn decide_partial_intent(partial_transcript: &str) -> Option<(f64, String)> {
    let clean = partial_transcript.trim();
    if clean.is_empty() {
        return None;
    }
    let q = json!({
        "addressed_to_agent": {
            "type": "noul",
            "instructions": "Is this transcript chunk a request or instruction addressed to the computer assistant (as opposed to background talk, a phone call, or the user talking to someone else)?"
        },
        "intent_complete": {
            "type": "noul",
            "instructions": "This is a partial live transcript; the speaker may still be talking. Does it already contain a complete, actionable request (what to do and on what), so an assistant could start acting now without waiting for the rest?"
        }
    });
    match run_decider_questions(q, clean, None, Duration::from_millis(2000)).await {
        Ok((answers, via)) => {
            let p1 = extract_noul(&answers, "addressed_to_agent")?;
            let p2 = extract_noul(&answers, "intent_complete")?;
            Some((p1.min(p2), via))
        }
        Err(_) => None,
    }
}

/// Question 3 (`decide/base.py:108`): `step_done` / general visual predicate.
/// Tries Jev / Gemini Decisions first (~150-300 ms, 0 output tokens); falls back to
/// `single_shot_vision` on the user's selected vision planner if neither remote decider answers.
pub async fn decide_predicate(
    instructions: &str,
    context_text: &str,
    frame: &CapturedDesktopFrame,
    fallback_provider: Option<&str>,
    fallback_model: Option<&str>,
) -> Option<(f64, String, String)> {
    let jpeg_b64 = base64::engine::general_purpose::STANDARD.encode(&frame.jpeg);
    let q = json!({
        "check": {
            "type": "noul",
            "instructions": instructions
        }
    });
    if let Ok((answers, via)) =
        run_decider_questions(q, context_text, Some(&jpeg_b64), Duration::from_secs(5)).await
    {
        if let Some(p) = extract_noul(&answers, "check") {
            return Some((p, via, if p >= 0.5 { "YES".into() } else { "NO".into() }));
        }
    }
    let caps = crate::desktop_agent::discover_capabilities();
    let provider = fallback_provider
        .map(str::trim)
        .filter(|s| !s.is_empty() && !crate::desktop_agent::is_excluded_provider(s))
        .unwrap_or(&caps.default_provider);
    let model = fallback_model
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&caps.default_model);
    let prompt = format!(
        "{context_text}\nQuestion: {instructions}\nStart with `YES` or `NO`, followed by <= 10 words."
    );
    let reply = crate::desktop_agent::single_shot_vision(
        provider,
        model,
        "You are a fast screen verifier. Answer YES or NO first, then a brief reason.",
        &prompt,
        &jpeg_b64,
        48,
    )
    .await
    .ok()?;
    let low = reply.to_ascii_lowercase();
    let yes = low.starts_with("yes") || low.starts_with("true") || reply.starts_with('是');
    Some((
        if yes { 0.88 } else { 0.12 },
        format!("{provider}/{model}"),
        reply,
    ))
}

/// Question 4 (`decide/base.py:116`): 5-level `risk` score (`0.0..=4.0`).
/// Freefall Safety Gate contract:
/// - `Ok((score, via))` where `score >= 2.5` (normalized `>= 0.625`) triggers Confirm
/// - `Err(DeciderError::Malformed(_))` -> caller MUST fail closed to Confirm!
/// - `Err(DeciderError::Unavailable(_))` -> caller falls back to local heuristic.
pub async fn decide_risk(
    action_desc: &str,
    context_text: &str,
    frame_jpeg_b64: Option<&str>,
) -> Result<(f64, String), DeciderError> {
    let q = json!({
        "risk": {
            "type": "score",
            "instructions": "Is executing this computer action right now irreversible and high-risk? High only for: sending a message, email or post (pressing Send, or Return in a message box), deleting files or data, purchases and payments, entering a password or other credentials. Everything else is low, even when it changes something: opening, navigating, scrolling, typing into ordinary fields, editing a draft, saving, closing or quitting an app, dragging, copying, pasting.",
            "criteria": score_levels(5)
        }
    });
    let text = format!("{context_text}\nProposed action: {action_desc}");
    let (answers, via) =
        run_decider_questions(q, &text, frame_jpeg_b64, Duration::from_millis(2500)).await?;
    let score = answers
        .pointer("/risk/score")
        .and_then(Value::as_f64)
        .ok_or_else(|| DeciderError::Malformed("missing risk score".into()))?;
    if !(0.0..=4.5).contains(&score) {
        return Err(DeciderError::Malformed(format!("out-of-range risk score {score}")));
    }
    Ok((score.clamp(0.0, 4.0), via))
}

/// Question 5 (`decide/base.py:132`): `needs_replan` for mid-stream `_replan_watch`.
/// Returns `Some((p, via))` where `p >= 0.60` means the screen changed unexpectedly
/// (dialog, error, login wall, different app) and the in-flight plan is stale!
pub async fn decide_needs_replan(
    task: &str,
    plan_so_far: &str,
    frame: &CapturedDesktopFrame,
) -> Option<(f64, String)> {
    if !has_remote_decider() {
        return None;
    }
    let jpeg_b64 = base64::engine::general_purpose::STANDARD.encode(&frame.jpeg);
    let q = json!({
        "needs_replan": {
            "type": "noul",
            "instructions": "Given the latest screenshot and the plan in the text, is the plan stale (the screen changed in a way that makes the remaining steps wrong, e.g. a dialog, error, login wall or a different app appeared)?"
        }
    });
    let text = format!("Task: {task}\nPlan so far: {plan_so_far}");
    match run_decider_questions(q, &text, Some(&jpeg_b64), Duration::from_millis(2200)).await {
        Ok((answers, via)) => {
            let p = extract_noul(&answers, "needs_replan")?;
            Some((p, via))
        }
        Err(_) => None,
    }
}

/// Question 6 (`live/resolve.py:_choose`): Tier-2 text-only AX element `choice` selection
/// via Jev System One or Google Gemini Decisions (~100-180 ms).
pub async fn decide_ax_choice(target: &str, options: &[String]) -> Option<(usize, f64, String)> {
    if options.is_empty() {
        return None;
    }
    let mut criteria = Map::new();
    for (i, opt) in options.iter().enumerate() {
        criteria.insert(format!("option {}", i + 1), Value::String(opt.clone()));
    }
    criteria.insert("none".into(), Value::String("none of these".into()));
    let q = json!({
        "target": {
            "type": "choice",
            "instructions": format!(
                "Elements of the app on screen, in reading order (top to bottom). Which one does the user mean by: \"{target}\"?"
            ),
            "criteria": Value::Object(criteria)
        }
    });
    let (answers, via) = run_decider_questions(q, target, None, Duration::from_secs(4))
        .await
        .ok()?;
    let choice = answers.pointer("/target/choice").and_then(Value::as_str)?;
    if choice == "none" {
        return None;
    }
    let idx = choice
        .strip_prefix("option ")
        .and_then(|n| n.parse::<usize>().ok())
        .and_then(|n| n.checked_sub(1))?;
    if idx >= options.len() {
        return None;
    }
    let prob = answers
        .pointer(&format!("/target/probabilities/{choice}"))
        .and_then(Value::as_f64)
        .or_else(|| answers.pointer("/target/confidence").and_then(Value::as_f64))
        .unwrap_or(0.8);
    if prob < 0.4 {
        return None;
    }
    Some((idx, prob, format!("ax+{via}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decider_mode_round_trips_and_parses_aliases() {
        assert_eq!(DeciderMode::parse("jev"), DeciderMode::Jev);
        assert_eq!(DeciderMode::parse("typesafe"), DeciderMode::Jev);
        assert_eq!(DeciderMode::parse("gemini-decision"), DeciderMode::GeminiDecision);
        assert_eq!(DeciderMode::parse("local"), DeciderMode::Local);
        assert_eq!(DeciderMode::parse("auto"), DeciderMode::Auto);
        assert_eq!(DeciderMode::Jev.as_str(), "jev");
    }

    #[test]
    fn extracts_noul_and_clamps_range() {
        let a = json!({ "check": { "type": "noul", "noul": 0.91 } });
        assert_eq!(extract_noul(&a, "check"), Some(0.91));
        let b = json!({ "check": { "probability": 1.4 } });
        assert_eq!(extract_noul(&b, "check"), Some(1.0));
    }
}
