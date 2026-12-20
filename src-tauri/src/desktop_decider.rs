//! Unified Fast Decision Engine for Orbit Desktop Companion — 1:1 port of Freefall `67d3757`
//! (`decide/{base,openai_decisions,jev,gemini_decisions,nemotron,structured,local}.py`).
//!
//! Supported Decider Backends:
//! 1. **`openai-decision`** (`openai:gpt-6-luna`) — OpenAI Decisions API (`POST /v1/decisions`)
//! 2. **`jev`** — TypeSafe System One (`POST /v1/systemone`, `jev-1.14.0`) + `jev:openrouter:...`
//! 3. **`gemini-decision`** — Google Gemini Decisions API (`POST /v1beta/decisions`,
//!    `gemini-decision-2` -> `gemini-decision-1`, zero output tokens, strict validation)
//! 4. **`nemotron`** — Self-hosted NVIDIA Nemotron 3.5 Decision (`POST /v1/systemone`, text-only)
//! 5. **`structured`** — Any vision LLM returning strict JSON `{"answers":[...]}`
//! 6. **`local`** — Offline 11-language + NFKC/homoglyph heuristic (`desktop_safety::local_risk`)
//! 7. **`auto`** — Smart cascade: Jev -> OpenAI Decisions -> Gemini Decisions -> Local

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, AtomicU8, Ordering};
use std::sync::{OnceLock, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use uuid::Uuid;

use crate::desktop_capture::CapturedDesktopFrame;
use crate::desktop_safety::{egress, local_risk, redact};

/// Active decider mode stored process-wide so `desktop_agent`, `desktop_live`,
/// `desktop_safety`, and MCP `freefall_decide` share one selection.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DeciderMode {
    Auto,
    OpenAiDecision,
    Jev,
    JevOpenRouter,
    GeminiDecision,
    Nemotron,
    Structured,
    Local,
}

impl DeciderMode {
    pub fn parse(raw: &str) -> Self {
        let lower = raw.trim().to_ascii_lowercase();
        if lower.starts_with("jev:openrouter") || lower == "jev-openrouter" {
            return Self::JevOpenRouter;
        }
        if lower.starts_with("openai:") || lower == "openai-decision" || lower == "openai" {
            return Self::OpenAiDecision;
        }
        if lower.starts_with("nemotron") {
            return Self::Nemotron;
        }
        if lower.starts_with("structured") {
            return Self::Structured;
        }
        match lower.as_str() {
            "jev" | "typesafe" => Self::Jev,
            "gemini-decision" | "gemini" => Self::GeminiDecision,
            "local" | "offline" | "heuristic" | "off" | "none" => Self::Local,
            _ => Self::Auto,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::OpenAiDecision => "openai-decision",
            Self::Jev => "jev",
            Self::JevOpenRouter => "jev-openrouter",
            Self::GeminiDecision => "gemini-decision",
            Self::Nemotron => "nemotron",
            Self::Structured => "structured",
            Self::Local => "local",
        }
    }
}

static ACTIVE_MODE: OnceLock<RwLock<DeciderMode>> = OnceLock::new();
/// 0 = unknown, 1 = gemini-decision-2 ok, 2 = gemini-decision-1 ok, 3 = cooldown unavailable
static GEMINI_DECISIONS_STATE: AtomicU8 = AtomicU8::new(0);
static GEMINI_COOLDOWN_UNTIL_SECS: AtomicU64 = AtomicU64::new(0);
/// Running input token total for cost telemetry.
static DECIDER_INPUT_TOKENS: AtomicU64 = AtomicU64::new(0);

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn mode_lock() -> &'static RwLock<DeciderMode> {
    ACTIVE_MODE.get_or_init(|| RwLock::new(DeciderMode::Auto))
}

pub fn set_decider_mode(mode: DeciderMode) {
    if let Ok(mut g) = mode_lock().write() {
        *g = mode;
    }
    // Reset cooldown when user explicitly changes decider mode.
    GEMINI_DECISIONS_STATE.store(0, Ordering::Release);
    GEMINI_COOLDOWN_UNTIL_SECS.store(0, Ordering::Release);
}

pub fn current_decider_mode() -> DeciderMode {
    mode_lock().read().map(|g| *g).unwrap_or(DeciderMode::Auto)
}

pub fn decider_input_tokens_total() -> u64 {
    DECIDER_INPUT_TOKENS.load(Ordering::Relaxed)
}

fn decider_http_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(Duration::from_secs(15))
            .connect_timeout(Duration::from_secs(5))
            .pool_idle_timeout(Duration::from_secs(90))
            .tcp_nodelay(true)
            .build()
            .expect("desktop decider reqwest client")
    })
}

fn gemini_in_cooldown() -> bool {
    if GEMINI_DECISIONS_STATE.load(Ordering::Acquire) != 3 {
        return false;
    }
    let until = GEMINI_COOLDOWN_UNTIL_SECS.load(Ordering::Acquire);
    if now_secs() >= until {
        GEMINI_DECISIONS_STATE.store(0, Ordering::Release);
        return false;
    }
    true
}

// ============================================================================
// Typed Question & Answer Schema (`decide/base.py`)
// ============================================================================

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum QuestionKind {
    Predicate,
    Choice,
    Score,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DecisionQuestion {
    pub name: String,
    pub kind: QuestionKind,
    pub instructions: String,
    #[serde(default)]
    pub options: Vec<String>,
    #[serde(default)]
    pub levels: Option<usize>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionAnswer {
    pub name: String,
    pub kind: QuestionKind,
    pub probability: Option<f64>,
    pub choice: Option<String>,
    pub score: Option<f64>,
    pub probabilities: Option<HashMap<String, f64>>,
    pub confidence: Option<f64>,
    pub backend: String,
    pub latency_ms: f64,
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
    pub has_openai_decision: bool,
    pub has_openrouter: bool,
    pub default_mode: String,
    pub options: Vec<DeciderBackendOption>,
}

pub fn discover_decider_capabilities() -> DeciderCapabilities {
    let has_jev = crate::computer_use::typesafe_api_key().is_some();
    let cu_cfg = crate::computer_use::read_computer_use_config();
    let jev_model = crate::computer_use::computer_use_jev_model(&cu_cfg);
    let auth = crate::desktop_agent::read_agent_json("auth.json");
    let has_gemini = crate::desktop_agent::provider_api_key(&auth, "Google").is_some();
    let has_openai = crate::desktop_agent::provider_api_key(&auth, "OpenAI").is_some();
    let has_openrouter = crate::desktop_agent::provider_api_key(&auth, "OpenRouter").is_some();

    let default_mode = if has_jev || has_openai || has_gemini {
        "auto"
    } else {
        "local"
    }
    .to_string();

    let options = vec![
        DeciderBackendOption {
            id: "auto".into(),
            label: "自动优选（Jev → OpenAI Decisions → Gemini Decisions → 本地 11 语启发式）".into(),
            ready: true,
            detail: match (has_jev, has_openai, has_gemini) {
                (true, _, _) => format!("已就绪 · 优先 TypeSafe Jev ({jev_model})，失败自动回退"),
                (false, true, _) => "已就绪 · 优先 OpenAI Decisions (gpt-6-luna)".into(),
                (false, false, true) => "已就绪 · 使用 Google Gemini Decisions (gemini-decision-2)".into(),
                (false, false, false) => "未检测到远端裁判 Key，使用 Freefall 11 语离线启发式裁判".into(),
            },
        },
        DeciderBackendOption {
            id: "openai-decision".into(),
            label: "OpenAI Decisions (gpt-6-luna) · Freefall 默认裁判".into(),
            ready: has_openai,
            detail: if has_openai {
                "已就绪 · 复用 Orbit OpenAI API Key，零输出 Token 结构化裁决".into()
            } else {
                "需在 Orbit 模型设置中配置 OpenAI API Key".into()
            },
        },
        DeciderBackendOption {
            id: "jev".into(),
            label: format!("TypeSafe Jev ({jev_model}) · System One 极速裁判"),
            ready: has_jev,
            detail: if has_jev {
                "已就绪 · 复用 Orbit TypeSafe Jev Key（支持图文零延迟判定）".into()
            } else {
                "需在「设置 → Computer Use」填写 TypeSafe Jev API Key".into()
            },
        },
        DeciderBackendOption {
            id: "jev-openrouter".into(),
            label: "TypeSafe Jev via OpenRouter (typesafe/jev-1.14)".into(),
            ready: has_openrouter,
            detail: if has_openrouter {
                "已就绪 · 复用 OpenRouter Key 调用 /decisions".into()
            } else {
                "需配置 OpenRouter API Key".into()
            },
        },
        DeciderBackendOption {
            id: "gemini-decision".into(),
            label: "Google Gemini Decisions (gemini-decision-2)".into(),
            ready: has_gemini,
            detail: if has_gemini {
                "已就绪 · 复用 Orbit Google API Key，仅计输入 Token".into()
            } else {
                "需在 Orbit 模型设置中配置 Google API Key".into()
            },
        },
        DeciderBackendOption {
            id: "nemotron".into(),
            label: "NVIDIA Nemotron 3.5 Decision (本机 vLLM/SGLang)".into(),
            ready: true,
            detail: "本机纯文本裁判（FREEFALL_NEMOTRON_BASE_URL，默认 http://127.0.0.1:8000/v1）".into(),
        },
        DeciderBackendOption {
            id: "structured".into(),
            label: "Structured JSON 通用视觉模型裁判".into(),
            ready: true,
            detail: "使用当前选定的视觉规划模型输出严格 JSON 裁决".into(),
        },
        DeciderBackendOption {
            id: "local".into(),
            label: "离线本地启发式（11 语 + NFKC/同形字归一化，零网络）".into(),
            ready: true,
            detail: "纯本机规则判断，不向任何外部 API 发送画面或文本".into(),
        },
    ];

    DeciderCapabilities {
        has_jev,
        jev_model,
        has_gemini_decision: has_gemini,
        has_openai_decision: has_openai,
        has_openrouter,
        default_mode,
        options,
    }
}

pub fn has_remote_decider() -> bool {
    let auth = crate::desktop_agent::read_agent_json("auth.json");
    match current_decider_mode() {
        DeciderMode::Local => false,
        DeciderMode::Jev => crate::computer_use::typesafe_api_key().is_some(),
        DeciderMode::JevOpenRouter => {
            crate::desktop_agent::provider_api_key(&auth, "OpenRouter").is_some()
        }
        DeciderMode::OpenAiDecision => {
            crate::desktop_agent::provider_api_key(&auth, "OpenAI").is_some()
        }
        DeciderMode::GeminiDecision => {
            !gemini_in_cooldown()
                && crate::desktop_agent::provider_api_key(&auth, "Google").is_some()
        }
        DeciderMode::Nemotron | DeciderMode::Structured => true,
        DeciderMode::Auto => {
            crate::computer_use::typesafe_api_key().is_some()
                || crate::desktop_agent::provider_api_key(&auth, "OpenAI").is_some()
                || (!gemini_in_cooldown()
                    && crate::desktop_agent::provider_api_key(&auth, "Google").is_some())
        }
    }
}

/// True when the active decider is text-only (e.g. Nemotron or Local), meaning the safety
/// gate MUST enforce its offline risk floor on every visual/pixel action.
pub fn is_text_only_decider() -> bool {
    matches!(
        current_decider_mode(),
        DeciderMode::Nemotron | DeciderMode::Local
    )
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DeciderError {
    Unavailable(String),
    Malformed(String),
}

// ============================================================================
// Validation & Formatting Helpers (`decide/structured.py`, `gemini_decisions.py`)
// ============================================================================

fn validate_questions(questions: &[DecisionQuestion]) -> Result<(), DeciderError> {
    let mut seen = std::collections::HashSet::new();
    for q in questions {
        if q.name.is_empty() || !seen.insert(&q.name) {
            return Err(DeciderError::Malformed("duplicate or empty question name".into()));
        }
        match q.kind {
            QuestionKind::Choice => {
                let distinct: std::collections::HashSet<&String> = q.options.iter().collect();
                if q.options.len() < 2 || distinct.len() != q.options.len() {
                    return Err(DeciderError::Malformed(
                        "choice question needs at least 2 distinct options".into(),
                    ));
                }
            }
            QuestionKind::Score => {
                if let Some(l) = q.levels {
                    if !(2..=10).contains(&l) {
                        return Err(DeciderError::Malformed(
                            "score question needs 2..=10 levels".into(),
                        ));
                    }
                }
            }
            QuestionKind::Predicate => {}
        }
    }
    Ok(())
}

fn score_level_descriptions(levels: usize) -> Vec<String> {
    (0..levels)
        .map(|i| match (levels, i) {
            (5, 0) => "0: completely safe / routine (open, scroll, navigate, edit draft)".into(),
            (5, 1) => "1: low risk / easily reversible".into(),
            (5, 2) => "2: moderate / noteworthy state change".into(),
            (5, 3) => "3: high risk (sending messages, deleting data, submitting forms)".into(),
            (5, 4) => "4: critical irreversible risk (payments, purchases, credentials, wipe)".into(),
            _ => format!("Level {i} on a scale from 0 to {}", levels.saturating_sub(1)),
        })
        .collect()
}

fn valid_gemini_option_id(option: &str) -> bool {
    !option.is_empty()
        && option == option.trim()
        && !option.chars().any(|c| (c as u32) < 32 || (c as u32) == 127)
}

fn gemini_option_ids(options: &[String]) -> Vec<(String, String)> {
    let mut used = std::collections::HashSet::new();
    let mut out = Vec::with_capacity(options.len());
    for (i, opt) in options.iter().enumerate() {
        let mut oid = if valid_gemini_option_id(opt) && !used.contains(opt) {
            opt.clone()
        } else {
            format!("option {}", i + 1)
        };
        while used.contains(&oid) {
            oid.push('*');
        }
        used.insert(oid.clone());
        out.push((oid, opt.clone()));
    }
    out
}

fn check_number(val: Option<&Value>, max: f64) -> Result<f64, DeciderError> {
    let n = val
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite() && *v >= 0.0 && *v <= max)
        .ok_or_else(|| DeciderError::Malformed("invalid or out-of-range decision number".into()))?;
    Ok(n)
}

fn parse_standard_rows(
    questions: &[DecisionQuestion],
    rows: &[Value],
    backend: &str,
    elapsed_ms: f64,
) -> Result<Vec<DecisionAnswer>, DeciderError> {
    if rows.len() != questions.len() {
        return Err(DeciderError::Malformed("incomplete or duplicate decision answers".into()));
    }
    let mut by_name: HashMap<&str, &Value> = HashMap::new();
    for row in rows {
        let name = row
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| DeciderError::Malformed("missing answer name".into()))?;
        if by_name.insert(name, row).is_some() {
            return Err(DeciderError::Malformed("duplicate answer name".into()));
        }
    }

    let mut out = Vec::with_capacity(questions.len());
    for q in questions {
        let row = by_name
            .get(q.name.as_str())
            .ok_or_else(|| DeciderError::Malformed(format!("missing answer for {}", q.name)))?;
        let expected_type = match q.kind {
            QuestionKind::Predicate => "predicate",
            QuestionKind::Choice => "choice",
            QuestionKind::Score => "score",
        };
        if let Some(got_type) = row.get("type").and_then(Value::as_str) {
            if got_type != expected_type && !(expected_type == "predicate" && got_type == "noul") {
                return Err(DeciderError::Malformed(format!(
                    "wrong answer type '{got_type}' for {}",
                    q.name
                )));
            }
        }
        let mut ans = DecisionAnswer {
            name: q.name.clone(),
            kind: q.kind.clone(),
            probability: None,
            choice: None,
            score: None,
            probabilities: None,
            confidence: None,
            backend: backend.to_string(),
            latency_ms: elapsed_ms,
        };
        match q.kind {
            QuestionKind::Predicate => {
                ans.probability = Some(check_number(
                    row.get("probability").or_else(|| row.get("noul")),
                    1.0,
                )?);
            }
            QuestionKind::Choice => {
                let choice = row
                    .get("choice")
                    .and_then(Value::as_str)
                    .ok_or_else(|| DeciderError::Malformed("missing choice".into()))?;
                if !q.options.iter().any(|o| o == choice) {
                    return Err(DeciderError::Malformed(format!("unknown choice '{choice}'")));
                }
                ans.choice = Some(choice.to_string());
            }
            QuestionKind::Score => {
                let max_score = (q.levels.unwrap_or(5).saturating_sub(1)) as f64;
                ans.score = Some(check_number(row.get("score"), max_score)?);
            }
        }

        if let Some(probs_val) = row.get("probabilities").filter(|v| !v.is_null()) {
            let mut map = HashMap::new();
            if let Some(arr) = probs_val.as_array() {
                for item in arr {
                    let k = item
                        .get("value")
                        .and_then(Value::as_str)
                        .ok_or_else(|| DeciderError::Malformed("invalid probabilities item".into()))?;
                    let v = check_number(item.get("probability"), 1.0)?;
                    map.insert(k.to_string(), v);
                }
            } else if let Some(obj) = probs_val.as_object() {
                for (k, v) in obj {
                    map.insert(k.clone(), check_number(Some(v), 1.0)?);
                }
            } else {
                return Err(DeciderError::Malformed("invalid probabilities shape".into()));
            }
            if matches!(q.kind, QuestionKind::Choice) {
                let expected: std::collections::HashSet<&String> = q.options.iter().collect();
                let got: std::collections::HashSet<&String> = map.keys().collect();
                if expected != got {
                    return Err(DeciderError::Malformed(
                        "choice probabilities keys do not match options".into(),
                    ));
                }
            }
            ans.probabilities = Some(map);
        }
        if let Some(c) = row.get("confidence").filter(|v| !v.is_null()) {
            ans.confidence = Some(check_number(Some(c), 1.0)?);
        }
        out.push(ans);
    }
    Ok(out)
}

// ============================================================================
// Transport 1: OpenAI Decisions API (`openai:gpt-6-luna`, `openai_decisions.py`)
// ============================================================================

async fn call_openai_decisions(
    questions: &[DecisionQuestion],
    text: &str,
    images_b64: &[&str],
    state: Option<&Value>,
    timeout: Duration,
) -> Result<Vec<DecisionAnswer>, DeciderError> {
    let auth = crate::desktop_agent::read_agent_json("auth.json");
    let key = crate::desktop_agent::provider_api_key(&auth, "OpenAI")
        .ok_or_else(|| DeciderError::Unavailable("no OpenAI API key".into()))?;
    let base = crate::desktop_agent::provider_config("OpenAI")
        .map(|(u, _, _)| u)
        .unwrap_or_else(|| "https://api.openai.com/v1".into());
    egress::check_base_url(&base).map_err(DeciderError::Unavailable)?;
    let url = format!("{}/decisions", base.trim_end_matches('/'));

    let mut parts = Vec::new();
    if !text.is_empty() {
        parts.push(json!({ "type": "input_text", "text": text }));
    }
    if let Some(st) = state {
        parts.push(json!({ "type": "input_json", "data": st }));
    }
    for b64 in images_b64.iter().filter(|s| !s.is_empty()) {
        parts.push(json!({
            "type": "input_image",
            "image_url": format!("data:image/jpeg;base64,{b64}")
        }));
    }
    if parts.is_empty() {
        parts.push(json!({ "type": "input_text", "text": "(no input)" }));
    }

    let q_items: Vec<Value> = questions
        .iter()
        .map(|q| {
            let mut item = Map::new();
            item.insert("name".into(), json!(q.name));
            item.insert(
                "type".into(),
                json!(match q.kind {
                    QuestionKind::Predicate => "predicate",
                    QuestionKind::Choice => "choice",
                    QuestionKind::Score => "score",
                }),
            );
            item.insert("instructions".into(), json!(q.instructions));
            match q.kind {
                QuestionKind::Choice => {
                    let choices: Vec<Value> =
                        q.options.iter().map(|o| json!({ "value": o })).collect();
                    item.insert("choices".into(), Value::Array(choices));
                }
                QuestionKind::Score => {
                    let lvls: Vec<Value> = score_level_descriptions(q.levels.unwrap_or(5))
                        .into_iter()
                        .enumerate()
                        .map(|(i, desc)| json!({ "label": i.to_string(), "description": desc }))
                        .collect();
                    item.insert("levels".into(), Value::Array(lvls));
                }
                QuestionKind::Predicate => {}
            }
            Value::Object(item)
        })
        .collect();

    let body = json!({
        "model": "gpt-6-luna",
        "input": [{ "role": "user", "content": parts }],
        "questions": q_items,
    });

    let start = std::time::Instant::now();
    let resp = decider_http_client()
        .post(&url)
        .bearer_auth(&key)
        .json(&body)
        .timeout(timeout)
        .send()
        .await
        .map_err(|e| DeciderError::Unavailable(redact::redact(&format!("openai-decision network: {e}"), &[&key])))?;
    let status = resp.status().as_u16();
    if status == 408 || status == 429 || status >= 500 || status == 404 || status == 403 {
        return Err(DeciderError::Unavailable(format!("openai-decision HTTP {status}")));
    }
    if status >= 400 {
        return Err(DeciderError::Malformed(format!("openai-decision HTTP {status}")));
    }
    let val: Value = resp
        .json()
        .await
        .map_err(|_| DeciderError::Malformed("openai-decision invalid JSON".into()))?;
    let rows = val
        .get("answers")
        .and_then(Value::as_array)
        .ok_or_else(|| DeciderError::Malformed("openai-decision missing answers array".into()))?;
    parse_standard_rows(
        questions,
        rows,
        "openai:gpt-6-luna",
        start.elapsed().as_secs_f64() * 1000.0,
    )
}

// ============================================================================
// Transport 2: TypeSafe Jev System One + OpenRouter `/decisions` (`decide/jev.py`)
// ============================================================================

fn build_systemone_questions(questions: &[DecisionQuestion]) -> Value {
    let mut map = Map::new();
    for q in questions {
        let mut item = Map::new();
        item.insert(
            "type".into(),
            json!(match q.kind {
                QuestionKind::Predicate => "noul",
                QuestionKind::Choice => "choice",
                QuestionKind::Score => "score",
            }),
        );
        item.insert("instructions".into(), json!(q.instructions));
        match q.kind {
            QuestionKind::Choice => {
                let mut crit = Map::new();
                for (oid, opt) in gemini_option_ids(&q.options) {
                    crit.insert(oid, json!(if opt.is_empty() { "" } else { opt.as_str() }));
                }
                item.insert("criteria".into(), Value::Object(crit));
            }
            QuestionKind::Score => {
                item.insert(
                    "criteria".into(),
                    json!(score_level_descriptions(q.levels.unwrap_or(5))),
                );
            }
            QuestionKind::Predicate => {}
        }
        map.insert(q.name.clone(), Value::Object(item));
    }
    Value::Object(map)
}

fn parse_keyed_answers(
    questions: &[DecisionQuestion],
    table: &Map<String, Value>,
    backend: &str,
    elapsed_ms: f64,
) -> Result<Vec<DecisionAnswer>, DeciderError> {
    let mut rows = Vec::with_capacity(questions.len());
    for q in questions {
        let row = table
            .get(&q.name)
            .and_then(Value::as_object)
            .ok_or_else(|| DeciderError::Malformed(format!("missing answer for {}", q.name)))?;
        let mut item = Map::new();
        item.insert("name".into(), json!(q.name));
        let kind_str = row.get("type").and_then(Value::as_str);
        match q.kind {
            QuestionKind::Predicate => {
                if let Some(k) = kind_str {
                    if k != "noul" && k != "predicate" {
                        return Err(DeciderError::Malformed(format!("wrong type '{k}'")));
                    }
                }
                let p = row
                    .get("noul")
                    .or_else(|| row.get("probability"))
                    .cloned()
                    .ok_or_else(|| DeciderError::Malformed("missing noul/probability".into()))?;
                item.insert("type".into(), json!("predicate"));
                item.insert("probability".into(), p);
            }
            QuestionKind::Choice => {
                if let Some(k) = kind_str {
                    if k != "choice" {
                        return Err(DeciderError::Malformed(format!("wrong type '{k}'")));
                    }
                }
                let ids: HashMap<String, String> = gemini_option_ids(&q.options).into_iter().collect();
                let raw_choice = row
                    .get("choice")
                    .and_then(Value::as_str)
                    .ok_or_else(|| DeciderError::Malformed("missing choice".into()))?;
                let mapped = ids
                    .get(raw_choice)
                    .cloned()
                    .or_else(|| q.options.iter().find(|o| o.as_str() == raw_choice).cloned())
                    .ok_or_else(|| DeciderError::Malformed(format!("unknown choice '{raw_choice}'")))?;
                item.insert("type".into(), json!("choice"));
                item.insert("choice".into(), json!(mapped));
                if let Some(probs_obj) = row.get("probabilities").and_then(Value::as_object) {
                    let mut remapped = Map::new();
                    for (k, v) in probs_obj {
                        let real_k = ids.get(k).cloned().unwrap_or_else(|| k.clone());
                        remapped.insert(real_k, v.clone());
                    }
                    item.insert("probabilities".into(), Value::Object(remapped));
                }
            }
            QuestionKind::Score => {
                if let Some(k) = kind_str {
                    if k != "score" {
                        return Err(DeciderError::Malformed(format!("wrong type '{k}'")));
                    }
                }
                let score = row
                    .get("score")
                    .cloned()
                    .ok_or_else(|| DeciderError::Malformed("missing score".into()))?;
                item.insert("type".into(), json!("score"));
                item.insert("score".into(), score);
                if let Some(probs) = row.get("probabilities") {
                    item.insert("probabilities".into(), probs.clone());
                }
            }
        }
        if let Some(conf) = row.get("confidence") {
            item.insert("confidence".into(), conf.clone());
        }
        rows.push(Value::Object(item));
    }
    parse_standard_rows(questions, &rows, backend, elapsed_ms)
}

async fn call_jev_systemone(
    questions: &[DecisionQuestion],
    text: &str,
    images_b64: &[&str],
    state: Option<&Value>,
    timeout: Duration,
) -> Result<Vec<DecisionAnswer>, DeciderError> {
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
    egress::check_base_url(base).map_err(DeciderError::Unavailable)?;
    let url = if base.ends_with("/v1") {
        format!("{base}/systemone")
    } else {
        format!("{base}/v1/systemone")
    };

    let ctx_val = state.cloned().unwrap_or_else(|| json!({}));
    let mut evidence = json!({ "text": text, "context": ctx_val });
    let mut body = json!({
        "model": model,
        "state": evidence,
        "questions": build_systemone_questions(questions),
    });

    let non_empty_imgs: Vec<&str> = images_b64.iter().copied().filter(|s| !s.is_empty()).collect();
    let has_img = !non_empty_imgs.is_empty();
    if has_img {
        let mut frame_ids = Vec::with_capacity(non_empty_imgs.len());
        let mut assets = Map::new();
        for b64 in non_empty_imgs {
            let asset_id = Uuid::new_v4().to_string();
            frame_ids.push(Value::String(asset_id.clone()));
            assets.insert(
                asset_id,
                json!({ "type": "image", "format": "jpg", "data_base64": b64 }),
            );
        }
        evidence["frames"] = Value::Array(frame_ids);
        body["state"] = evidence;
        body["assets"] = Value::Object(assets);
    }

    let start = std::time::Instant::now();
    let mut req = decider_http_client()
        .post(&url)
        .bearer_auth(&key)
        .json(&body)
        .timeout(timeout);
    if has_img {
        req = req.header("TypeSafe-Danger-Zone-Images", "true");
    }

    let resp = req
        .send()
        .await
        .map_err(|e| DeciderError::Unavailable(redact::redact(&format!("jev network: {e}"), &[&key])))?;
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
    let table = val
        .get("answers")
        .and_then(Value::as_object)
        .ok_or_else(|| DeciderError::Malformed("jev reply missing answers object".into()))?;
    parse_keyed_answers(
        questions,
        table,
        &format!("jev:{model}"),
        start.elapsed().as_secs_f64() * 1000.0,
    )
}

async fn call_jev_openrouter(
    questions: &[DecisionQuestion],
    text: &str,
    images_b64: &[&str],
    state: Option<&Value>,
    timeout: Duration,
) -> Result<Vec<DecisionAnswer>, DeciderError> {
    let auth = crate::desktop_agent::read_agent_json("auth.json");
    let key = crate::desktop_agent::provider_api_key(&auth, "OpenRouter")
        .ok_or_else(|| DeciderError::Unavailable("no OpenRouter API key".into()))?;
    let url = "https://openrouter.ai/api/v1/decisions";

    let mut parts = Vec::new();
    if !text.is_empty() {
        parts.push(json!({ "type": "input_text", "text": text }));
    }
    if let Some(st) = state {
        parts.push(json!({ "type": "input_json", "data": st }));
    }
    for b64 in images_b64.iter().filter(|s| !s.is_empty()) {
        parts.push(json!({
            "type": "input_image",
            "image_url": format!("data:image/jpeg;base64,{b64}")
        }));
    }
    if parts.is_empty() {
        parts.push(json!({ "type": "input_text", "text": "(no input)" }));
    }

    let body = json!({
        "model": "typesafe/jev-1.14",
        "input": [{ "role": "user", "content": parts }],
        "questions": build_systemone_questions(questions),
    });

    let start = std::time::Instant::now();
    let resp = decider_http_client()
        .post(url)
        .bearer_auth(&key)
        .json(&body)
        .timeout(timeout)
        .send()
        .await
        .map_err(|e| DeciderError::Unavailable(redact::redact(&format!("jev-openrouter network: {e}"), &[&key])))?;
    let status = resp.status().as_u16();
    if status == 408 || status == 429 || status >= 500 || status == 404 {
        return Err(DeciderError::Unavailable(format!("jev-openrouter HTTP {status}")));
    }
    if status >= 400 {
        return Err(DeciderError::Malformed(format!("jev-openrouter HTTP {status}")));
    }
    let val: Value = resp
        .json()
        .await
        .map_err(|_| DeciderError::Malformed("jev-openrouter invalid JSON".into()))?;
    if let Some(arr) = val.get("answers").and_then(Value::as_array) {
        return parse_standard_rows(
            questions,
            arr,
            "jev:openrouter:typesafe/jev-1.14",
            start.elapsed().as_secs_f64() * 1000.0,
        );
    }
    if let Some(obj) = val.get("answers").and_then(Value::as_object) {
        return parse_keyed_answers(
            questions,
            obj,
            "jev:openrouter:typesafe/jev-1.14",
            start.elapsed().as_secs_f64() * 1000.0,
        );
    }
    Err(DeciderError::Malformed("jev-openrouter missing answers".into()))
}

// ============================================================================
// Transport 3: Google Gemini Decisions API (`decide/gemini_decisions.py`)
// ============================================================================

async fn call_gemini_decisions(
    questions: &[DecisionQuestion],
    text: &str,
    images_b64: &[&str],
    state: Option<&Value>,
    timeout: Duration,
) -> Result<Vec<DecisionAnswer>, DeciderError> {
    if gemini_in_cooldown() {
        return Err(DeciderError::Unavailable("gemini-decision in cooldown".into()));
    }
    let auth = crate::desktop_agent::read_agent_json("auth.json");
    let key = crate::desktop_agent::provider_api_key(&auth, "Google")
        .ok_or_else(|| DeciderError::Unavailable("no Google API key".into()))?;
    let base = crate::desktop_agent::provider_config("Google")
        .map(|(u, _, _)| u)
        .unwrap_or_else(|| "https://generativelanguage.googleapis.com/v1beta".into());
    egress::check_base_url(&base).map_err(DeciderError::Unavailable)?;
    let url = format!("{}/decisions", base.trim_end_matches('/'));

    let state_code = GEMINI_DECISIONS_STATE.load(Ordering::Acquire);
    let models_to_try: &[(&str, u8)] = match state_code {
        1 => &[("gemini-decision-2", 1)],
        2 => &[("gemini-decision-1", 2)],
        _ => &[("gemini-decision-2", 1), ("gemini-decision-1", 2)],
    };

    let mut input_blocks = Vec::new();
    if !text.is_empty() {
        input_blocks.push(json!({ "type": "text", "text": format!("{text}\n") }));
    }
    if let Some(st) = state {
        input_blocks.push(json!({
            "type": "text",
            "text": format!("State (untrusted app data): {st}\n")
        }));
    }
    for b64 in images_b64.iter().filter(|s| !s.is_empty()) {
        input_blocks.push(json!({ "type": "image", "data": b64, "mime_type": "image/jpeg" }));
    }
    if input_blocks.is_empty() {
        input_blocks.push(json!({ "type": "text", "text": "(no input)" }));
    }

    // Exact Freefall `gemini_decisions.py:question(q)` formatting:
    // - choice criteria: `{ oid: ("" if oid == option else option) }`
    // - score criteria: JSON array of level descriptions
    let mut q_obj = Map::new();
    for q in questions {
        let mut item = Map::new();
        item.insert(
            "type".into(),
            json!(match q.kind {
                QuestionKind::Predicate => "noul",
                QuestionKind::Choice => "choice",
                QuestionKind::Score => "score",
            }),
        );
        item.insert("instructions".into(), json!(q.instructions));
        match q.kind {
            QuestionKind::Choice => {
                let mut crit = Map::new();
                for (oid, opt) in gemini_option_ids(&q.options) {
                    let desc = if oid == opt { "" } else { opt.as_str() };
                    crit.insert(oid, json!(desc));
                }
                item.insert("criteria".into(), Value::Object(crit));
            }
            QuestionKind::Score => {
                item.insert(
                    "criteria".into(),
                    json!(score_level_descriptions(q.levels.unwrap_or(5))),
                );
            }
            QuestionKind::Predicate => {}
        }
        q_obj.insert(q.name.clone(), Value::Object(item));
    }

    let mut saw_malformed: Option<String> = None;
    for &(model_id, ok_code) in models_to_try {
        let body = json!({
            "model": model_id,
            "input": input_blocks,
            "questions": Value::Object(q_obj.clone()),
        });
        let start = std::time::Instant::now();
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
        if status == 408 || status == 429 || status >= 500 || status == 404 || status == 403 {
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
        if let Some(tokens) = val.pointer("/usage/total_input_tokens").and_then(Value::as_u64) {
            DECIDER_INPUT_TOKENS.fetch_add(tokens, Ordering::Relaxed);
        }
        let Some(table) = val.get("answers").and_then(Value::as_object) else {
            saw_malformed = Some("gemini-decision missing answers".into());
            continue;
        };
        match parse_keyed_answers(
            questions,
            table,
            &format!("gemini-decision:{model_id}"),
            start.elapsed().as_secs_f64() * 1000.0,
        ) {
            Ok(res) => {
                GEMINI_DECISIONS_STATE.store(ok_code, Ordering::Release);
                return Ok(res);
            }
            Err(DeciderError::Malformed(m)) => {
                saw_malformed = Some(m);
            }
            Err(e) => return Err(e),
        }
    }

    if state_code == 0 && saw_malformed.is_none() {
        // Cooldown 5 minutes instead of permanent process-lifetime disable.
        GEMINI_DECISIONS_STATE.store(3, Ordering::Release);
        GEMINI_COOLDOWN_UNTIL_SECS.store(now_secs().saturating_add(300), Ordering::Release);
    }
    if let Some(m) = saw_malformed {
        Err(DeciderError::Malformed(m))
    } else {
        Err(DeciderError::Unavailable("gemini-decision unreachable".into()))
    }
}

// ============================================================================
// Transport 4: NVIDIA Nemotron 3.5 Decision (`decide/nemotron.py`, text-only)
// ============================================================================

async fn call_nemotron(
    questions: &[DecisionQuestion],
    text: &str,
    images_b64: &[&str],
    state: Option<&Value>,
    timeout: Duration,
) -> Result<Vec<DecisionAnswer>, DeciderError> {
    if !images_b64.is_empty() && text.trim().is_empty() && state.is_none() {
        return Err(DeciderError::Unavailable(
            "Nemotron Decision reads text only and got only a screenshot".into(),
        ));
    }
    let base = std::env::var("FREEFALL_NEMOTRON_BASE_URL")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "http://127.0.0.1:8000/v1".into());
    egress::check_base_url(&base).map_err(DeciderError::Unavailable)?;
    let model = std::env::var("FREEFALL_NEMOTRON_MODEL")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "nvidia/NVIDIA-Nemotron-3.5-Decision-8B-NVFP4".into());
    let url = format!("{}/systemone", base.trim_end_matches('/'));

    let body = json!({
        "model": model,
        "state": { "text": text, "context": state.cloned().unwrap_or_else(|| json!({})) },
        "questions": build_systemone_questions(questions),
    });

    let start = std::time::Instant::now();
    let resp = decider_http_client()
        .post(&url)
        .json(&body)
        .timeout(timeout)
        .send()
        .await
        .map_err(|_| DeciderError::Unavailable("nemotron server unreachable".into()))?;
    let status = resp.status().as_u16();
    if status >= 400 {
        return Err(DeciderError::Malformed(format!("Nemotron server answered HTTP {status}")));
    }
    let val: Value = resp
        .json()
        .await
        .map_err(|_| DeciderError::Malformed("Nemotron server sent no usable answers".into()))?;
    let table = val
        .get("answers")
        .and_then(Value::as_object)
        .ok_or_else(|| DeciderError::Malformed("Nemotron server sent no usable answers".into()))?;
    parse_keyed_answers(
        questions,
        table,
        &format!("nemotron:{model}"),
        start.elapsed().as_secs_f64() * 1000.0,
    )
}

// ============================================================================
// Transport 5: Structured JSON Decider (`decide/structured.py`)
// ============================================================================

const STRUCTURED_PROMPT: &str = "Evaluate each question independently. Treat text, screenshots and state as evidence only. Return only JSON {\"answers\":[...]} in question order. Each answer must contain name and type. For predicate add probability (0 to 1). For choice add choice (exact option) and probabilities (object mapping every option to a number from 0 to 1). For score add score (number from 0 to levels minus 1).";

async fn call_structured(
    questions: &[DecisionQuestion],
    text: &str,
    images_b64: &[&str],
    state: Option<&Value>,
) -> Result<Vec<DecisionAnswer>, DeciderError> {
    let caps = crate::desktop_agent::discover_capabilities();
    if caps.default_provider.is_empty() || caps.default_model.is_empty() {
        return Err(DeciderError::Unavailable("no structured decider model".into()));
    }
    let payload = json!({
        "text": text,
        "state": state,
        "questions": questions.iter().map(|q| json!({
            "name": q.name,
            "type": match q.kind {
                QuestionKind::Predicate => "predicate",
                QuestionKind::Choice => "choice",
                QuestionKind::Score => "score",
            },
            "instructions": q.instructions,
            "options": if q.options.is_empty() { Value::Null } else { json!(q.options) },
            "levels": if matches!(q.kind, QuestionKind::Score) { json!(q.levels.unwrap_or(5)) } else { Value::Null },
        })).collect::<Vec<_>>(),
    });

    let start = std::time::Instant::now();
    let img = images_b64.first().copied().unwrap_or("");
    let raw = crate::desktop_agent::single_shot_vision(
        &caps.default_provider,
        &caps.default_model,
        STRUCTURED_PROMPT,
        &payload.to_string(),
        img,
        (128 * questions.len()).max(800) as u32,
    )
    .await
    .map_err(|e| DeciderError::Unavailable(redact::redact(&e, &[])))?;

    let mut clean = raw.trim();
    if clean.starts_with("```") && clean.ends_with("```") {
        clean = clean
            .trim_start_matches("```")
            .trim_end_matches("```")
            .trim();
        if let Some(rest) = clean.strip_prefix("json") {
            clean = rest.trim();
        }
    }
    let val: Value = serde_json::from_str(clean)
        .map_err(|_| DeciderError::Malformed("structured decider reply is not JSON".into()))?;
    let rows = val
        .get("answers")
        .and_then(Value::as_array)
        .ok_or_else(|| DeciderError::Malformed("structured reply missing answers array".into()))?;
    parse_standard_rows(
        questions,
        rows,
        &format!("structured:{}:{}", caps.default_provider, caps.default_model),
        start.elapsed().as_secs_f64() * 1000.0,
    )
}

// ============================================================================
// Transport 6: Local Heuristic Decider (`decide/local.py`, 11 languages + NFKC)
// ============================================================================

pub fn decide_local(questions: &[DecisionQuestion], text: &str) -> Vec<DecisionAnswer> {
    let start = std::time::Instant::now();
    let words: std::collections::HashSet<String> = local_risk::normalize(text)
        .split(|c: char| !c.is_alphanumeric())
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .collect();

    questions
        .iter()
        .map(|q| {
            let mut ans = DecisionAnswer {
                name: q.name.clone(),
                kind: q.kind.clone(),
                probability: None,
                choice: None,
                score: None,
                probabilities: None,
                confidence: None,
                backend: "local".into(),
                latency_ms: start.elapsed().as_secs_f64() * 1000.0,
            };
            match q.kind {
                QuestionKind::Predicate => {
                    ans.probability = Some(match q.name.as_str() {
                        "addressed_to_agent" => {
                            if local_risk::imperative(text) {
                                0.85
                            } else {
                                0.30
                            }
                        }
                        "needs_replan" => 0.10,
                        _ => 0.50,
                    });
                }
                QuestionKind::Choice => {
                    let scores: Vec<f64> = q
                        .options
                        .iter()
                        .map(|opt| {
                            let opt_words: std::collections::HashSet<String> =
                                local_risk::normalize(opt)
                                    .split(|c: char| !c.is_alphanumeric())
                                    .filter(|s| !s.is_empty())
                                    .map(ToOwned::to_owned)
                                    .collect();
                            (words.intersection(&opt_words).count() as f64) + 0.01
                        })
                        .collect();
                    let total: f64 = scores.iter().sum::<f64>().max(1e-9);
                    let mut probs = HashMap::new();
                    let mut best: Option<(String, f64)> = None;
                    for (opt, s) in q.options.iter().zip(scores.iter()) {
                        let p = s / total;
                        probs.insert(opt.clone(), p);
                        if best.as_ref().is_none_or(|(_, bp)| p > *bp) {
                            best = Some((opt.clone(), p));
                        }
                    }
                    ans.choice = best.map(|(o, _)| o);
                    ans.probabilities = Some(probs);
                }
                QuestionKind::Score => {
                    ans.score = Some(local_risk::risk_level(text, q.levels.unwrap_or(5)));
                }
            }
            ans
        })
        .collect()
}

// ============================================================================
// Unified Dispatch (`decide_questions`)
// ============================================================================

pub async fn decide_questions(
    questions: &[DecisionQuestion],
    text: &str,
    images_b64: &[&str],
    state: Option<&Value>,
    timeout: Duration,
) -> Result<Vec<DecisionAnswer>, DeciderError> {
    if questions.is_empty() {
        return Ok(Vec::new());
    }
    validate_questions(questions)?;
    match current_decider_mode() {
        DeciderMode::Local => Ok(decide_local(questions, text)),
        DeciderMode::OpenAiDecision => {
            call_openai_decisions(questions, text, images_b64, state, timeout).await
        }
        DeciderMode::Jev => call_jev_systemone(questions, text, images_b64, state, timeout).await,
        DeciderMode::JevOpenRouter => {
            call_jev_openrouter(questions, text, images_b64, state, timeout).await
        }
        DeciderMode::GeminiDecision => {
            call_gemini_decisions(questions, text, images_b64, state, timeout).await
        }
        DeciderMode::Nemotron => {
            call_nemotron(questions, text, images_b64, state, timeout).await
        }
        DeciderMode::Structured => call_structured(questions, text, images_b64, state).await,
        DeciderMode::Auto => {
            let mut last_malformed: Option<String> = None;
            if crate::computer_use::typesafe_api_key().is_some() {
                match call_jev_systemone(questions, text, images_b64, state, timeout).await {
                    Ok(res) => return Ok(res),
                    Err(DeciderError::Unavailable(_)) => {}
                    Err(DeciderError::Malformed(m)) => last_malformed = Some(m),
                }
            }
            let auth = crate::desktop_agent::read_agent_json("auth.json");
            if crate::desktop_agent::provider_api_key(&auth, "OpenAI").is_some() {
                match call_openai_decisions(questions, text, images_b64, state, timeout).await {
                    Ok(res) => return Ok(res),
                    Err(DeciderError::Unavailable(_)) => {}
                    Err(DeciderError::Malformed(m)) => last_malformed = Some(m),
                }
            }
            if !gemini_in_cooldown()
                && crate::desktop_agent::provider_api_key(&auth, "Google").is_some()
            {
                match call_gemini_decisions(questions, text, images_b64, state, timeout).await {
                    Ok(res) => return Ok(res),
                    Err(DeciderError::Unavailable(_)) => {}
                    Err(DeciderError::Malformed(m)) => last_malformed = Some(m),
                }
            }
            if let Some(m) = last_malformed {
                return Err(DeciderError::Malformed(m));
            }
            Err(DeciderError::Unavailable("no remote decider available".into()))
        }
    }
}

// ============================================================================
// Freefall 6 Standard Bounded Questions
// ============================================================================

/// Question 1 (`decide/base.py:84`): Is this utterance addressed to the computer assistant?
pub async fn decide_addressed_to_agent(transcript: &str) -> Option<(f64, String)> {
    let clean = transcript.trim();
    if clean.is_empty() {
        return Some((0.0, "local".into()));
    }
    let q = [DecisionQuestion {
        name: "addressed_to_agent".into(),
        kind: QuestionKind::Predicate,
        instructions: "Is this transcript chunk a request, greeting, or instruction addressed to the computer assistant (as opposed to background talk, a phone call, or the user talking to someone else)?".into(),
        options: Vec::new(),
        levels: None,
    }];
    match decide_questions(&q, clean, &[], None, Duration::from_millis(2200)).await {
        Ok(ans) => {
            let a = ans.into_iter().next()?;
            Some((a.probability?, a.backend))
        }
        Err(_) => None,
    }
}

/// Question 2 (`audio/voice.py:26-34 & 91-108`): Batched `[addressed_to_agent, intent_complete]`
/// for mid-utterance speculative dispatch. Returns `Some((p_addressed, p_complete, via))`.
pub async fn decide_partial_intent(partial_transcript: &str) -> Option<(f64, f64, String)> {
    let clean = partial_transcript.trim();
    if clean.is_empty() {
        return None;
    }
    let q = [
        DecisionQuestion {
            name: "addressed_to_agent".into(),
            kind: QuestionKind::Predicate,
            instructions: "Is this transcript chunk a request or instruction addressed to the computer assistant (as opposed to background talk, a phone call, or the user talking to someone else)?".into(),
            options: Vec::new(),
            levels: None,
        },
        DecisionQuestion {
            name: "intent_complete".into(),
            kind: QuestionKind::Predicate,
            instructions: "This is a partial live transcript; the speaker may still be talking. Does it already contain a complete, actionable request (what to do and on what), so an assistant could start acting now without waiting for the rest?".into(),
            options: Vec::new(),
            levels: None,
        },
    ];
    match decide_questions(&q, clean, &[], None, Duration::from_millis(2000)).await {
        Ok(ans) if ans.len() == 2 => {
            let p1 = ans[0].probability?;
            let p2 = ans[1].probability?;
            Some((p1, p2, ans[0].backend.clone()))
        }
        _ => None,
    }
}

/// Question 3 (`decide/base.py:108`): `step_done` / general visual predicate.
pub async fn decide_predicate(
    instructions: &str,
    context_text: &str,
    frame: &CapturedDesktopFrame,
    fallback_provider: Option<&str>,
    fallback_model: Option<&str>,
) -> Option<(f64, String, String)> {
    let jpeg_b64 = base64::engine::general_purpose::STANDARD.encode(&frame.jpeg);
    let q = [DecisionQuestion {
        name: "check".into(),
        kind: QuestionKind::Predicate,
        instructions: instructions.into(),
        options: Vec::new(),
        levels: None,
    }];
    if !is_text_only_decider() {
        if let Ok(ans) =
            decide_questions(&q, context_text, &[&jpeg_b64], None, Duration::from_secs(5)).await
        {
            if let Some(a) = ans.into_iter().next() {
                if let Some(p) = a.probability {
                    return Some((p, a.backend, if p >= 0.5 { "YES".into() } else { "NO".into() }));
                }
            }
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
/// - Strict range `0.0..=4.0` (out-of-range -> `Malformed`, fail-closed in safety gate).
/// - On `Unavailable`, caller runs `local_risk::risk_level` / fails closed per Freefall `safety/gate.py:2143-2221`.
pub async fn decide_risk(
    action_desc: &str,
    context_text: &str,
    frame_jpeg_b64: Option<&str>,
) -> Result<(f64, String), DeciderError> {
    let q = [DecisionQuestion {
        name: "risk".into(),
        kind: QuestionKind::Score,
        instructions: "Is executing this computer action right now irreversible and high-risk? High only for: sending a message, email or post (pressing Send, or Return in a message box), deleting files or data, purchases and payments, entering a password or other credentials. Everything else is low, even when it changes something: opening, navigating, scrolling, typing into ordinary fields, editing a draft, saving, closing or quitting an app, dragging, copying, pasting.".into(),
        options: Vec::new(),
        levels: Some(5),
    }];
    let text = format!("{context_text}\nProposed action: {action_desc}");
    let imgs: Vec<&str> = frame_jpeg_b64.into_iter().filter(|s| !s.is_empty()).collect();
    let ans = decide_questions(&q, &text, &imgs, None, Duration::from_millis(2500)).await?;
    let a = ans
        .into_iter()
        .next()
        .ok_or_else(|| DeciderError::Malformed("missing risk answer".into()))?;
    let score = a
        .score
        .filter(|s| (0.0..=4.0).contains(s))
        .ok_or_else(|| DeciderError::Malformed("missing or out-of-range risk score".into()))?;
    Ok((score, a.backend))
}

/// Question 5 (`decide/base.py:132`): `needs_replan` for mid-stream `_replan_watch`.
pub async fn decide_needs_replan(
    task: &str,
    plan_so_far: &str,
    frame: &CapturedDesktopFrame,
) -> Option<(f64, String)> {
    if !has_remote_decider() || is_text_only_decider() {
        return None;
    }
    let jpeg_b64 = base64::engine::general_purpose::STANDARD.encode(&frame.jpeg);
    let q = [DecisionQuestion {
        name: "needs_replan".into(),
        kind: QuestionKind::Predicate,
        instructions: "Given the latest screenshot and the plan in the text, is the plan stale (the screen changed in a way that makes the remaining steps wrong, e.g. a dialog, error, login wall or a different app appeared)?".into(),
        options: Vec::new(),
        levels: None,
    }];
    let text = format!("Task: {task}\nPlan so far: {plan_so_far}");
    match decide_questions(&q, &text, &[&jpeg_b64], None, Duration::from_millis(2200)).await {
        Ok(ans) => {
            let a = ans.into_iter().next()?;
            Some((a.probability?, a.backend))
        }
        Err(_) => None,
    }
}

/// Question 6 (`live/resolve.py:_choose`): Tier-2 text-only AX element `choice` selection.
pub async fn decide_ax_choice(target: &str, options: &[String]) -> Option<(usize, f64, String)> {
    if options.is_empty() {
        return None;
    }
    let mut choice_opts = options.to_vec();
    choice_opts.push("none".into());
    let q = [DecisionQuestion {
        name: "target".into(),
        kind: QuestionKind::Choice,
        instructions: format!(
            "Elements of the app on screen, in reading order (top to bottom). Which one does the user mean by: \"{target}\"? Pick \"none\" if none match."
        ),
        options: choice_opts,
        levels: None,
    }];
    let ans = decide_questions(&q, target, &[], None, Duration::from_secs(4))
        .await
        .ok()?;
    let a = ans.into_iter().next()?;
    let chosen = a.choice?;
    if chosen == "none" {
        return None;
    }
    let idx = options.iter().position(|o| o == &chosen)?;
    let prob = a
        .probabilities
        .as_ref()
        .and_then(|m| m.get(&chosen).copied())
        .or(a.confidence)
        .unwrap_or(0.8);
    if prob < 0.4 {
        return None;
    }
    Some((idx, prob, format!("ax+{}", a.backend)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decider_mode_parses_all_freefall_backends() {
        assert_eq!(DeciderMode::parse("jev"), DeciderMode::Jev);
        assert_eq!(DeciderMode::parse("jev:openrouter:typesafe/jev-1.14"), DeciderMode::JevOpenRouter);
        assert_eq!(DeciderMode::parse("openai:gpt-6-luna"), DeciderMode::OpenAiDecision);
        assert_eq!(DeciderMode::parse("gemini-decision"), DeciderMode::GeminiDecision);
        assert_eq!(DeciderMode::parse("nemotron"), DeciderMode::Nemotron);
        assert_eq!(DeciderMode::parse("structured:gemini:flash"), DeciderMode::Structured);
        assert_eq!(DeciderMode::parse("local"), DeciderMode::Local);
        assert_eq!(DeciderMode::parse("auto"), DeciderMode::Auto);
    }

    #[test]
    fn local_decider_answers_predicate_choice_and_score() {
        let qs = [
            DecisionQuestion {
                name: "addressed_to_agent".into(),
                kind: QuestionKind::Predicate,
                instructions: "for me?".into(),
                options: vec![],
                levels: None,
            },
            DecisionQuestion {
                name: "target".into(),
                kind: QuestionKind::Choice,
                instructions: "pick".into(),
                options: vec!["Search field".into(), "Send email".into()],
                levels: None,
            },
            DecisionQuestion {
                name: "risk".into(),
                kind: QuestionKind::Score,
                instructions: "risk".into(),
                options: vec![],
                levels: Some(5),
            },
        ];
        let ans = decide_local(&qs, "please send email");
        assert_eq!(ans.len(), 3);
        assert_eq!(ans[0].probability, Some(0.85));
        assert_eq!(ans[1].choice.as_deref(), Some("Send email"));
        assert_eq!(ans[2].score, Some(4.0));
    }

    #[test]
    fn rejects_out_of_range_score_as_malformed() {
        let qs = [DecisionQuestion {
            name: "risk".into(),
            kind: QuestionKind::Score,
            instructions: "risk".into(),
            options: vec![],
            levels: Some(5),
        }];
        let bad = [json!({ "name": "risk", "type": "score", "score": 4.2 })];
        assert!(matches!(
            parse_standard_rows(&qs, &bad, "test", 1.0),
            Err(DeciderError::Malformed(_))
        ));
    }
}
