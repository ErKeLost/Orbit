//! Speech-to-text & optional text-to-speech for both the composer mic button
//! and the global Voice Companion (push-to-talk).
//!
//! Transports for STT (in order of Chinese + bilingual quality):
//!
//! * **`volcengine-speech`** — 火山引擎「豆包语音」大模型（Seed-ASR）：
//!   - Streaming V3 (`wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async`,
//!     default resource `volc.seedasr.sauc.duration`) for real-time push-to-talk subtitles.
//!   - Flash HTTP V3 (`https://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash`,
//!     default resource `volc.bigasr.auc_turbo`) for single-shot transcription & fallback.
//!   - Supports both the new single `X-Api-Key` header (recommended when `appid` is omitted
//!     or `authMode == "api-key"`) and legacy `X-Api-App-Key` + `X-Api-Access-Key`.
//! * **`ark-audio`** — 复用 Orbit 已保存的火山方舟 / 多模态 Provider Key，经
//!   `POST {baseUrl}/chat/completions` 发送 WAV `input_audio` 直接转写，零额外 Key。
//! * **`openai-compat`** — 任意 `POST {baseUrl}/audio/transcriptions` 端点（阶跃
//!   `step-asr`、OpenAI `gpt-4o-mini-transcribe`、DeepSeek ASR、或本机 `whisper.cpp`
//!   `http://127.0.0.1:8178/v1` 离线隐私服务，本地地址可无 Key）。
//!
//! Optional TTS (`ttsMode`: `"off"` | `"system"` | `"volcengine"`):
//! * `"system"` — macOS 原生 `say` 命令（免 Key、离线、可随时打断）。
//! * `"volcengine"` — 火山引擎豆包语音合成大模型 V3 单向流式
//!   (`https://openspeech.bytedance.com/api/v3/tts/unidirectional`, resource `seed-tts-2.0`)。
//!
//! Config contract (`~/.pi/agent/speech.json` + secrets in `auth.json`):
//! * Every key is optional — absent keeps default.
//! * A write is a patch — absent keeps, explicit `null` clears.
//! * No secrets in `speech.json` — tokens stay in `auth.json` (mode 0o600).

use base64::Engine;
use serde_json::{json, Map, Value};
use std::path::PathBuf;
use std::time::Duration;
use uuid::Uuid;

use crate::bridge;

/// The `auth.json` entry the volcengine speech transport reads its API Key / Access Token from.
pub const DEFAULT_PROVIDER_ID: &str = "volcengine-speech";

const OPENSPEECH_FLASH_V3_URL: &str = "https://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash";
#[cfg(desktop)]
const OPENSPEECH_STREAM_HOST: &str = "openspeech.bytedance.com";
#[cfg(desktop)]
const OPENSPEECH_STREAM_PATH: &str = "/api/v3/sauc/bigmodel_async";
const OPENSPEECH_TTS_V3_URL: &str = "https://openspeech.bytedance.com/api/v3/tts/unidirectional";

const DEFAULT_FLASH_RESOURCE_ID: &str = "volc.seedasr.auc_turbo";
const FALLBACK_FLASH_RESOURCE_ID: &str = "volc.bigasr.auc_turbo";
const DEFAULT_STREAM_RESOURCE_ID: &str = "volc.seedasr.sauc.duration";
const DEFAULT_ARK_AUDIO_MODEL: &str = "doubao-seed-2-0-mini-260428";
const DEFAULT_TTS_RESOURCE_ID: &str = "seed-tts-2.0";
const DEFAULT_TTS_SPEAKER: &str = "zh_female_vv_uranus_bigtts";
const DEFAULT_MODEL_NAME: &str = "bigmodel";
const DEFAULT_OPENAI_MODEL: &str = "step-asr";
const DEFAULT_ARK_PROVIDER: &str = "volcengine";

const TRANSPORTS: [&str; 9] = [
    "volcengine-speech",
    "elevenlabs-scribe",
    "ark-audio",
    "openai-compat",
    "qwen-omni",
    "gemini-audio",
    "groq-whisper",
    "deepseek-asr",
    "local-whisper",
];

const OPENAI_TTS_URL: &str = "https://api.openai.com/v1/audio/speech";
const GROQ_STT_BASE_URL: &str = "https://api.groq.com/openai/v1";
const DEEPSEEK_STT_BASE_URL: &str = "https://api.deepseek.com/v1";

const ELEVENLABS_STT_URL: &str = "https://api.elevenlabs.io/v1/speech-to-text";
#[cfg(desktop)]
const ELEVENLABS_DEFAULT_VOICE_ID: &str = "JBFqnCBsd6RMkjVDRZzb";
#[cfg(desktop)]
const ELEVENLABS_TTS_MODEL: &str = "eleven_flash_v2_5";
#[cfg(desktop)]
const RIME_CODA_URL: &str = "https://coda.api.rime.ai/";
#[cfg(desktop)]
const RIME_DEFAULT_SPEAKER: &str = "celeste";

fn speech_http_client() -> &'static reqwest::Client {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(Duration::from_secs(60))
            .connect_timeout(Duration::from_secs(8))
            .pool_idle_timeout(Duration::from_secs(90))
            .tcp_nodelay(true)
            .build()
            .expect("speech reqwest client")
    })
}

/// Hardened local-only client (`audio/stt.py:226`): NO redirects + NO HTTP proxy (`trust_env=False`).
fn local_whisper_http_client() -> &'static reqwest::Client {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(Duration::from_secs(45))
            .connect_timeout(Duration::from_secs(4))
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .tcp_nodelay(true)
            .build()
            .expect("local whisper reqwest client")
    })
}

const AUTH_MODES: [&str; 2] = ["api-key", "app-token"];
const TTS_MODES: [&str; 6] = ["off", "system", "volcengine", "elevenlabs", "rime", "openai"];

const KNOWN_KEYS: [&str; 17] = [
    "transport",
    "authMode",
    "appid",
    "provider",
    "baseUrl",
    "model",
    "resourceId",
    "streamResourceId",
    "streaming",
    "language",
    "modelName",
    "uid",
    "ttsMode",
    "ttsResourceId",
    "ttsSpeaker",
    "arkProvider",
    "arkModel",
];

/// A recording the console can plausibly bill for is minutes, not hours; past
/// this the request is a bug (a stuck recorder), so refuse before uploading.
const MAX_AUDIO_BASE64_CHARS: usize = 220_200_960; // 165 MB decoded

fn speech_config_path() -> Result<PathBuf, String> {
    Ok(bridge::agent_dir()?.join("speech.json"))
}

fn trimmed(value: &Value) -> Option<String> {
    let text = value.as_str()?.trim();
    (!text.is_empty()).then(|| text.to_owned())
}

fn http_url(value: &str) -> bool {
    match value
        .strip_prefix("https://")
        .or_else(|| value.strip_prefix("http://"))
    {
        Some(rest) => !rest.is_empty() && !rest.starts_with('/') && !rest.contains(char::is_whitespace),
        None => false,
    }
}

/// Strict literal loopback IP check (`127.0.0.1` / `::1` ONLY — refuses `localhost` hostname
/// to match Freefall `audio/stt.py:226` so `/etc/hosts` or DNS cannot redirect local audio off-device!).
fn is_literal_loopback_url(url: &str) -> bool {
    let rest = url
        .strip_prefix("http://")
        .or_else(|| url.strip_prefix("https://"))
        .unwrap_or("");
    if rest.is_empty() {
        return false;
    }
    let host = rest.split('/').next().unwrap_or("");
    let bare = host
        .strip_prefix('[')
        .and_then(|s| s.split(']').next())
        .unwrap_or_else(|| host.split(':').next().unwrap_or(""));
    matches!(bare, "127.0.0.1" | "::1")
}

fn is_loopback_url(url: &str) -> bool {
    let rest = url
        .strip_prefix("http://")
        .or_else(|| url.strip_prefix("https://"))
        .unwrap_or(url);
    let host = rest.split('/').next().unwrap_or("");
    let bare = host
        .strip_prefix('[')
        .and_then(|s| s.split(']').next())
        .unwrap_or_else(|| host.split(':').next().unwrap_or(""));
    matches!(bare, "127.0.0.1" | "localhost" | "::1")
}

/// True when the active STT transport keeps audio strictly on-device (used by `stt_early = "auto"`).
#[cfg(desktop)]
pub fn is_local_stt_mode(mode_override: Option<&str>) -> bool {
    let stored = read_stored();
    let t = mode_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| stored.get("transport").and_then(Value::as_str))
        .unwrap_or("");
    t == "local-whisper" || t.starts_with("local:")
}

fn valid_provider_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

fn normalized(stored: &Value) -> Value {
    let mut out = Map::new();
    if let Some(object) = stored.as_object() {
        for key in KNOWN_KEYS {
            let Some(raw) = object.get(key) else { continue };
            if key == "streaming" {
                if let Some(flag) = raw.as_bool() {
                    out.insert(key.into(), Value::Bool(flag));
                }
                continue;
            }
            if let Some(value) = trimmed(raw) {
                out.insert(key.into(), Value::String(value));
            }
        }
    }
    let configured = ["transport", "appid", "provider", "baseUrl", "authMode", "arkProvider"]
        .iter()
        .any(|key| out.contains_key(*key));
    out.insert("configured".into(), Value::Bool(configured));
    Value::Object(out)
}

fn read_stored() -> Value {
    speech_config_path()
        .ok()
        .and_then(|path| std::fs::read_to_string(path).ok())
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .map(|value| normalized(&value))
        .unwrap_or_else(|| normalized(&Value::Null))
}

fn read_agent_json(name: &str) -> Result<Value, String> {
    let dir = bridge::agent_dir()?;
    std::fs::read_to_string(dir.join(name))
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .or_else(|| Some(json!({})))
        .ok_or_else(|| format!("{name} 不是合法 JSON"))
}

fn auth_json() -> Result<Value, String> {
    read_agent_json("auth.json")
}

fn provider_profile_base_url(provider: &str) -> Option<String> {
    let providers = read_agent_json("pi-gui-providers.json").ok()?;
    providers
        .pointer(&format!("/providers/{provider}/baseUrl"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
}

fn provider_default_model(provider: &str) -> Option<String> {
    let providers = read_agent_json("pi-gui-providers.json").ok()?;
    providers
        .pointer(&format!("/providers/{provider}/defaultModel"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| {
            providers
                .pointer(&format!("/providers/{provider}/models/0/id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(ToOwned::to_owned)
        })
}

fn resolve_volcengine_auth(stored: &Value) -> Result<VolcAuth, String> {
    let token = auth_json()?
        .get(DEFAULT_PROVIDER_ID)
        .and_then(|entry| entry.get("key"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
        .ok_or_else(|| {
            "火山语音未配置凭据：请在 设置 → 语音 中填写豆包语音 API Key（或 Access Token）".to_string()
        })?;
    let explicit_mode = stored.get("authMode").and_then(Value::as_str);
    let appid = stored
        .get("appid")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(ToOwned::to_owned);
    match (explicit_mode, appid) {
        (Some("api-key"), _) | (None, None) => Ok(VolcAuth::ApiKey(token)),
        (Some("app-token"), Some(app)) | (None, Some(app)) => Ok(VolcAuth::AppToken { appid: app, token }),
        (Some("app-token"), None) => Err(
            "当前选择了旧版 AppID + Token 鉴权，但尚未填写 AppID（若使用新版单 Key，请切换为「单 API Key」模式）"
                .into(),
        ),
        _ => Ok(VolcAuth::ApiKey(token)),
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum VolcAuth {
    ApiKey(String),
    AppToken { appid: String, token: String },
}

fn has_provider_key(provider: &str) -> bool {
    auth_json()
        .ok()
        .and_then(|auth| bridge::stored_api_key(&auth, provider))
        .is_some()
}

pub fn has_volcengine_speech_key() -> bool {
    has_provider_key(DEFAULT_PROVIDER_ID)
}

pub fn has_elevenlabs_key() -> bool {
    any_provider_key("elevenlabs").is_some()
}

pub fn has_rime_key() -> bool {
    any_provider_key("rime").is_some()
}

fn models_provider_base_url(provider: &str) -> Option<String> {
    let models = read_agent_json("models.json").ok()?;
    let providers = models.get("providers")?.as_object()?;
    let entry = providers.get(provider).or_else(|| {
        let lower = provider.to_ascii_lowercase();
        providers
            .iter()
            .find(|(k, _)| k.to_ascii_lowercase() == lower)
            .map(|(_, v)| v)
    })?;
    entry
        .get("baseUrl")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(ToOwned::to_owned)
}

fn any_provider_key(provider: &str) -> Option<String> {
    let auth = auth_json().ok()?;
    bridge::stored_api_key(&auth, provider).or_else(|| {
        let lower = provider.to_ascii_lowercase();
        let key_name = auth
            .as_object()?
            .keys()
            .find(|k| k.to_ascii_lowercase() == lower)?
            .clone();
        bridge::stored_api_key(&auth, &key_name)
    })
}

/// Returns the stored speech config plus resolved credential readiness and
/// defaults so the Voice & Companion settings page renders one consistent state.
#[tauri::command]
pub async fn speech_config() -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let stored = read_stored();
        let has_volc_speech = has_provider_key(DEFAULT_PROVIDER_ID);
        let ark_provider = stored
            .get("arkProvider")
            .and_then(Value::as_str)
            .unwrap_or(DEFAULT_ARK_PROVIDER)
            .to_owned();
        let has_ark_key = has_provider_key(&ark_provider);
        let transport = stored
            .get("transport")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| {
                if !has_volc_speech && has_ark_key && stored.get("appid").is_none() {
                    "ark-audio".to_owned()
                } else {
                    "volcengine-speech".to_owned()
                }
            });
        let credential_provider = match transport.as_str() {
            "openai-compat" => stored
                .get("provider")
                .and_then(Value::as_str)
                .unwrap_or("stepfun")
                .to_owned(),
            "ark-audio" => ark_provider.clone(),
            _ => DEFAULT_PROVIDER_ID.to_owned(),
        };
        let has_credential = if transport == "openai-compat" {
            let base = stored
                .get("baseUrl")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
                .or_else(|| provider_profile_base_url(&credential_provider))
                .unwrap_or_default();
            has_provider_key(&credential_provider) || is_loopback_url(&base)
        } else {
            has_provider_key(&credential_provider)
        };
        let auth_mode = stored
            .get("authMode")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| {
                if stored.get("appid").is_some() {
                    "app-token".to_owned()
                } else {
                    "api-key".to_owned()
                }
            });
        let streaming = stored
            .get("streaming")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let tts_mode = stored
            .get("ttsMode")
            .and_then(Value::as_str)
            .unwrap_or("off")
            .to_owned();
        let mut config = stored;
        config["transport"] = Value::String(transport);
        config["authMode"] = Value::String(auth_mode);
        config["streaming"] = Value::Bool(streaming);
        config["ttsMode"] = Value::String(tts_mode);
        config["credentialProvider"] = Value::String(credential_provider);
        config["hasCredential"] = Value::Bool(has_credential);
        config["hasVolcSpeechKey"] = Value::Bool(has_volc_speech);
        config["hasArkKey"] = Value::Bool(has_ark_key);
        config["arkProvider"] = Value::String(ark_provider.clone());
        if config.get("arkModel").is_none() {
            if let Some(model) = provider_default_model(&ark_provider) {
                config["arkModel"] = Value::String(model);
            }
        }
        Ok(config)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn validate_patch(input: &Value) -> Result<Value, String> {
    let object = input
        .as_object()
        .ok_or_else(|| "语音配置必须是一个对象".to_string())?;
    let mut out = Map::new();
    for key in KNOWN_KEYS {
        if !object.contains_key(key) {
            continue;
        }
        let value = &object[key];
        if value.is_null() {
            out.insert(key.into(), Value::Null);
            continue;
        }
        if key == "streaming" {
            let flag = value
                .as_bool()
                .ok_or_else(|| "streaming 必须是布尔值".to_string())?;
            out.insert(key.into(), Value::Bool(flag));
            continue;
        }
        let text = trimmed(value).ok_or_else(|| format!("{key} 不能是空字符串；传 null 表示清除"))?;
        match key {
            "transport" if !TRANSPORTS.contains(&text.as_str()) => {
                return Err(format!("transport 只支持 {}，收到 {text}", TRANSPORTS.join(" / ")));
            }
            "authMode" if !AUTH_MODES.contains(&text.as_str()) => {
                return Err(format!("authMode 只支持 {}，收到 {text}", AUTH_MODES.join(" / ")));
            }
            "ttsMode" if !TTS_MODES.contains(&text.as_str()) => {
                return Err(format!("ttsMode 只支持 {}，收到 {text}", TTS_MODES.join(" / ")));
            }
            "provider" | "arkProvider" if !valid_provider_id(&text) => {
                return Err("provider ID 只能包含字母、数字、-、_、.".into());
            }
            "baseUrl" => {
                let base = text.trim_end_matches('/').to_owned();
                if !http_url(&base) {
                    return Err("baseUrl 必须是 http(s) 地址".into());
                }
                out.insert(key.into(), Value::String(base));
                continue;
            }
            _ => {}
        }
        out.insert(key.into(), Value::String(text));
    }
    Ok(Value::Object(out))
}

fn merge(stored: &Value, patch: &Value) -> Value {
    let mut out = stored.as_object().cloned().unwrap_or_default();
    out.remove("configured");
    if let Some(object) = patch.as_object() {
        for (key, value) in object {
            if value.is_null() {
                out.remove(key);
            } else {
                out.insert(key.clone(), value.clone());
            }
        }
    }
    Value::Object(out)
}

#[tauri::command]
pub async fn save_speech_config(config: Value) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let patch = validate_patch(&config)?;
        let merged = merge(&read_stored(), &patch);
        let path = speech_config_path()?;
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("无法创建 Pi 配置目录：{e}"))?;
        }
        if path.exists() {
            let _ = std::fs::copy(&path, path.with_extension("json.bak"));
        }
        std::fs::write(
            &path,
            serde_json::to_string_pretty(&merged).map_err(|e| e.to_string())? + "\n",
        )
        .map_err(|e| format!("写入 {} 失败：{e}", path.display()))?;
        Ok(normalized(&merged))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn save_speech_api_key(provider: Option<String>, api_key: Option<String>) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let provider = provider
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or(DEFAULT_PROVIDER_ID);
        if !valid_provider_id(provider) {
            return Err("Provider ID 只能包含字母、数字、-、_、.".into());
        }
        bridge::store_provider_api_key(provider, api_key.as_deref())?;
        let has_credential = has_provider_key(provider);
        Ok(json!({"provider": provider, "hasCredential": has_credential}))
    })
    .await
    .map_err(|e| e.to_string())?
}

fn audio_format(mime_type: &str) -> String {
    let base = mime_type.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    match base.as_str() {
        "audio/mp4" | "audio/m4a" | "audio/x-m4a" => "m4a".into(),
        "audio/aac" => "aac".into(),
        "audio/mpeg" | "audio/mp3" => "mp3".into(),
        "audio/wav" | "audio/x-wav" | "audio/wave" => "wav".into(),
        "audio/ogg" | "application/ogg" => "ogg".into(),
        "audio/flac" => "flac".into(),
        "audio/webm" => "webm".into(),
        other => other.strip_prefix("audio/").unwrap_or(other).to_owned(),
    }
}

/// Turn a recording into text via the configured transport.
#[tauri::command]
pub async fn transcribe_audio(
    audio_base64: String,
    mime_type: Option<String>,
    stt_mode: Option<String>,
) -> Result<Value, String> {
    if audio_base64.len() > MAX_AUDIO_BASE64_CHARS {
        return Err("录音太长，无法转写".into());
    }
    if audio_base64.is_empty() {
        return Err("录音是空的".into());
    }
    let stored = read_stored();
    let has_volc_speech = has_provider_key(DEFAULT_PROVIDER_ID);
    let ark_provider = stored
        .get("arkProvider")
        .and_then(Value::as_str)
        .unwrap_or(DEFAULT_ARK_PROVIDER);
    let explicit = stt_mode
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let transport = explicit
        .or_else(|| stored.get("transport").and_then(Value::as_str))
        .unwrap_or_else(|| {
            if has_volc_speech {
                "volcengine-speech"
            } else if any_provider_key("elevenlabs").is_some() {
                "elevenlabs-scribe"
            } else if any_provider_key(ark_provider).is_some() && stored.get("appid").is_none() {
                "ark-audio"
            } else if any_provider_key("qwen").is_some() {
                "qwen-omni"
            } else if any_provider_key("Google").is_some() {
                "gemini-audio"
            } else {
                "volcengine-speech"
            }
        });
    let mime = mime_type.as_deref().unwrap_or("audio/wav");
    let format = audio_format(mime);
    let client = speech_http_client();
    match transport {
        "elevenlabs-scribe" => transcribe_elevenlabs_scribe(client, &stored, audio_base64, mime, &format).await,
        "qwen-omni" => transcribe_qwen_omni(client, audio_base64, &format).await,
        "gemini-audio" => transcribe_gemini_audio(client, audio_base64, mime).await,
        "groq-whisper" => {
            let mut groq_stored = stored.clone();
            if let Some(obj) = groq_stored.as_object_mut() {
                obj.insert("provider".into(), json!("groq"));
                obj.insert("baseUrl".into(), json!(GROQ_STT_BASE_URL));
                obj.insert("model".into(), json!("whisper-large-v3-turbo"));
            }
            transcribe_openai_compat(client, &groq_stored, audio_base64, mime, &format).await
        }
        "deepseek-asr" => {
            let mut ds_stored = stored.clone();
            if let Some(obj) = ds_stored.as_object_mut() {
                obj.insert("provider".into(), json!("deepseek"));
                obj.insert("baseUrl".into(), json!(DEEPSEEK_STT_BASE_URL));
                obj.entry("model").or_insert_with(|| json!("deepseek-asr"));
            }
            transcribe_openai_compat(client, &ds_stored, audio_base64, mime, &format).await
        }
        "local-whisper" => {
            // 1:1 Freefall `audio/stt.py:226`: literal 127.0.0.1 / ::1 ONLY (no localhost!),
            // zero redirects, no_proxy!
            let custom_url = stored
                .get("baseUrl")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let effective_url = match custom_url {
                Some(u) if is_literal_loopback_url(u) => u.to_string(),
                Some(u) => {
                    return Err(format!(
                        "本机离线 Whisper 仅允许直连 127.0.0.1 或 [::1]（安全护栏已拒绝非字面回环地址：{u}）"
                    ));
                }
                None => "http://127.0.0.1:8178/v1".to_string(),
            };
            let mut local_stored = stored.clone();
            if let Some(obj) = local_stored.as_object_mut() {
                obj.insert("baseUrl".into(), json!(effective_url));
                obj.entry("model").or_insert_with(|| json!("whisper-1"));
            }
            transcribe_openai_compat(local_whisper_http_client(), &local_stored, audio_base64, mime, &format).await
        }
        "openai-compat" => transcribe_openai_compat(client, &stored, audio_base64, mime, &format).await,
        "ark-audio" => transcribe_ark_audio(client, &stored, audio_base64, &format).await,
        _ => transcribe_volcengine_flash(client, &stored, audio_base64, &format).await,
    }
}

/// 复用 Orbit 已配置的 ElevenLabs Key，调用官方 Scribe v2 (`POST /v1/speech-to-text`) 语音转写。
async fn transcribe_elevenlabs_scribe(
    client: &reqwest::Client,
    stored: &Value,
    audio_base64: String,
    mime: &str,
    format: &str,
) -> Result<Value, String> {
    let key = any_provider_key("elevenlabs")
        .ok_or_else(|| "未找到 Orbit 已保存的 ElevenLabs API Key".to_string())?;
    let audio = base64::engine::general_purpose::STANDARD
        .decode(audio_base64.as_bytes())
        .map_err(|e| format!("录音数据无法解码：{e}"))?;

    let ext = if format.is_empty() { "wav" } else { format };
    let boundary = format!("orbit-el-{}", Uuid::new_v4().simple());
    let mut body = Vec::with_capacity(audio.len() + 640);
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"model_id\"\r\n\r\nscribe_v2\r\n"
        )
        .as_bytes(),
    );
    if let Some(lang) = stored
        .get("language")
        .and_then(Value::as_str)
        .filter(|v| !v.is_empty() && *v != "auto")
    {
        let code = if lang.eq_ignore_ascii_case("zh") {
            "zho"
        } else if lang.eq_ignore_ascii_case("en") {
            "eng"
        } else {
            lang
        };
        body.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"language_code\"\r\n\r\n{code}\r\n"
            )
            .as_bytes(),
        );
    }
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"speech.{ext}\"\r\nContent-Type: {mime}\r\n\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(&audio);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());

    let response = client
        .post(ELEVENLABS_STT_URL)
        .header("xi-api-key", &key)
        .header(
            reqwest::header::CONTENT_TYPE,
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(body)
        .send()
        .await
        .map_err(|e| format!("ElevenLabs Scribe 语音转写请求失败：{e}"))?;
    let status = response.status();
    let raw = response.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format!(
            "ElevenLabs Scribe 语音转写失败（{status}）：{}",
            truncate(&raw)
        ));
    }
    let parsed: Value = serde_json::from_str(&raw)
        .map_err(|e| format!("解析 ElevenLabs Scribe 响应失败：{e}"))?;
    let raw_text = parsed.get("text").and_then(Value::as_str).unwrap_or("");
    let text = clean_stt_transcript(raw_text);
    Ok(json!({
        "text": text,
        "noSpeech": text.is_empty(),
        "transport": "elevenlabs-scribe",
        "model": "scribe_v2"
    }))
}

/// 复用 Orbit 已配置的 qwen Key，调用 qwen3.5-omni-flash 原生音频转写（国内直连）。
async fn transcribe_qwen_omni(
    client: &reqwest::Client,
    audio_base64: String,
    format: &str,
) -> Result<Value, String> {
    let key = any_provider_key("qwen")
        .ok_or_else(|| "未找到 Orbit 已保存的 qwen API Key".to_string())?;
    let base_url = models_provider_base_url("qwen")
        .unwrap_or_else(|| "https://dashscope.aliyuncs.com/compatible-mode/v1".into());
    let audio_fmt = if format.is_empty() { "wav" } else { format };
    let data_uri = format!("data:audio/{audio_fmt};base64,{audio_base64}");
    let body = json!({
        "model": "qwen3.5-omni-flash",
        "temperature": 0.0,
        "messages": [
            {
                "role": "system",
                "content": "你是逐字语音转写器。只输出用户说话的原始中文/英文文字并加合理标点；如果没有人声或只有噪音，只输出空字符串。绝对不要回答问题或添加任何解释。"
            },
            {
                "role": "user",
                "content": [
                    {
                        "type": "input_audio",
                        "input_audio": {
                            "data": data_uri,
                            "format": audio_fmt
                        }
                    },
                    {
                        "type": "text",
                        "text": "请逐字转写这段语音。"
                    }
                ]
            }
        ]
    });
    let url = format!("{}/chat/completions", base_url.trim_end_matches('/'));
    let response = client
        .post(&url)
        .bearer_auth(&key)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("通义千问语音转写请求失败：{e}"))?;
    let status = response.status();
    let raw = response.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format!(
            "通义千问语音转写返回错误 ({status})：{}",
            raw.chars().take(180).collect::<String>()
        ));
    }
    let parsed: Value = serde_json::from_str(&raw).map_err(|e| format!("解析通义千问语音响应失败：{e}"))?;
    let raw_text = parsed
        .pointer("/choices/0/message/content")
        .and_then(Value::as_str)
        .unwrap_or("");
    let text = clean_stt_transcript(raw_text);
    Ok(json!({ "text": text, "noSpeech": text.is_empty(), "transport": "qwen-omni" }))
}

/// 复用 Orbit 已配置的 Google Key，调用 Gemini 2.5 Flash 原生 inlineData 音频转写。
async fn transcribe_gemini_audio(
    client: &reqwest::Client,
    audio_base64: String,
    mime: &str,
) -> Result<Value, String> {
    let key = any_provider_key("Google")
        .ok_or_else(|| "未找到 Orbit 已保存的 Google API Key".to_string())?;
    let base_url = models_provider_base_url("Google")
        .unwrap_or_else(|| "https://generativelanguage.googleapis.com/v1beta".into());
    let url = format!(
        "{}/models/gemini-2.5-flash:generateContent",
        base_url.trim_end_matches('/')
    );
    let body = json!({
        "contents": [{
            "role": "user",
            "parts": [
                {
                    "text": "Transcribe the spoken words verbatim in Chinese/English with punctuation. Output ONLY the exact transcript. If there is only silence or background noise, output an empty string."
                },
                {
                    "inlineData": {
                        "mimeType": mime,
                        "data": audio_base64
                    }
                }
            ]
        }],
        "generationConfig": { "temperature": 0.0, "maxOutputTokens": 256 }
    });
    let response = client
        .post(&url)
        .header("x-goog-api-key", &key)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Gemini 语音转写请求失败：{e}"))?;
    let status = response.status();
    let raw = response.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format!(
            "Gemini 语音转写返回错误 ({status})：{}",
            raw.chars().take(180).collect::<String>()
        ));
    }
    let parsed: Value = serde_json::from_str(&raw).map_err(|e| format!("解析 Gemini 语音响应失败：{e}"))?;
    let raw_text = parsed
        .pointer("/candidates/0/content/parts")
        .and_then(Value::as_array)
        .map(|parts| {
            parts
                .iter()
                .filter_map(|p| p.get("text").and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join("")
        })
        .unwrap_or_default();
    let text = clean_stt_transcript(&raw_text);
    Ok(json!({ "text": text, "noSpeech": text.is_empty(), "transport": "gemini-audio" }))
}

/// 火山豆包大模型录音文件极速版 V3：单次 POST，同时兼容单 X-Api-Key 与旧版 AppID+Token。
/// 火山豆包语音识别大模型 2.0 极速版 V3：优先 `volc.seedasr.auc_turbo`，未开通 2.0 时自动回退 `volc.bigasr.auc_turbo`。
async fn transcribe_volcengine_flash(
    client: &reqwest::Client,
    stored: &Value,
    audio_base64: String,
    format: &str,
) -> Result<Value, String> {
    let auth = resolve_volcengine_auth(stored)?;
    let explicit_res = stored
        .get("resourceId")
        .and_then(Value::as_str)
        .filter(|v| !v.is_empty());
    let primary_res = explicit_res.unwrap_or(DEFAULT_FLASH_RESOURCE_ID);
    let model_name = stored
        .get("modelName")
        .and_then(Value::as_str)
        .filter(|v| !v.is_empty())
        .unwrap_or(DEFAULT_MODEL_NAME);
    let uid = stored.get("uid").and_then(Value::as_str).unwrap_or("orbit");
    match send_volcengine_flash(client, &auth, primary_res, model_name, uid, &audio_base64, format).await {
        Ok(val) => Ok(val),
        Err(err) if explicit_res.is_none() && primary_res != FALLBACK_FLASH_RESOURCE_ID => {
            send_volcengine_flash(client, &auth, FALLBACK_FLASH_RESOURCE_ID, model_name, uid, &audio_base64, format)
                .await
                .map_err(|_| err)
        }
        Err(err) => Err(err),
    }
}

async fn send_volcengine_flash(
    client: &reqwest::Client,
    auth: &VolcAuth,
    resource_id: &str,
    model_name: &str,
    uid: &str,
    audio_base64: &str,
    format: &str,
) -> Result<Value, String> {
    let body = json!({
        "user": {"uid": uid},
        "audio": {"format": format, "data": audio_base64},
        "request": {
            "model_name": model_name,
            "enable_itn": true,
            "enable_punc": true,
        },
    });
    let mut req = client
        .post(OPENSPEECH_FLASH_V3_URL)
        .header("X-Api-Resource-Id", resource_id)
        .header("X-Api-Request-Id", Uuid::new_v4().to_string())
        .header("X-Api-Sequence", "-1");
    req = match auth {
        VolcAuth::ApiKey(key) => req.header("X-Api-Key", key),
        VolcAuth::AppToken { appid, token } => req
            .header("X-Api-App-Key", appid)
            .header("X-Api-Access-Key", token),
    };
    let response = req
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("火山语音识别请求失败：{e}"))?;
    let status = response.status();
    let api_code = response
        .headers()
        .get("x-api-status-code")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_owned();
    let api_message = response
        .headers()
        .get("x-api-message")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_owned();
    let text = response.text().await.unwrap_or_default();
    // 20000003 = silence / no speech detected
    if api_code == "20000003" {
        return Ok(json!({"text": "", "noSpeech": true, "transport": "volcengine-speech", "resourceId": resource_id}));
    }
    if !status.is_success() || (!api_code.is_empty() && api_code != "20000000") {
        let detail = if !api_message.is_empty() {
            format!("{api_code} {api_message}")
        } else {
            truncate(&text)
        };
        return Err(format!("火山语音识别失败（{status}）：{detail}"));
    }
    let parsed: Value = serde_json::from_str(&text)
        .map_err(|_| format!("火山语音识别返回了无法解析的内容：{}", truncate(&text)))?;
    if let Some(error) = parsed.get("message").and_then(Value::as_str).filter(|m| !m.is_empty()) {
        if parsed.pointer("/result/text").is_none() && parsed.pointer("/audio/text").is_none() {
            return Err(format!("火山语音识别失败：{error}"));
        }
    }
    let transcript = parsed
        .pointer("/result/text")
        .or_else(|| parsed.pointer("/audio/text"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_owned();
    Ok(json!({"text": transcript, "noSpeech": transcript.is_empty(), "transport": "volcengine-speech", "resourceId": resource_id}))
}

fn pick_volcengine_audio_model(provider: &str) -> Option<String> {
    let models = read_agent_json("models.json").ok()?;
    let list = models.pointer(&format!("/providers/{provider}/models"))?.as_array()?;
    for preferred in [
        "doubao-seed-2-0-mini-260428",
        "doubao-seed-2-1-lite-260915",
        "doubao-seed-2-0-lite-260428",
    ] {
        if list.iter().any(|m| m.get("id").and_then(Value::as_str) == Some(preferred)) {
            return Some(preferred.to_string());
        }
    }
    list.iter()
        .filter_map(|m| m.get("id").and_then(Value::as_str))
        .find(|id| id.contains("seed-2-0-mini") || id.contains("seed-2-1-lite") || id.contains("seed-2-0-lite"))
        .map(ToOwned::to_owned)
}

/// 复用 Orbit 已保存的火山方舟 Ark Key，经 Doubao-Seed 音频多模态极速直连转写（thinking: disabled，~600ms）。
/// Filters silence markers, non-speech tags, and LLM silence hallucinations (e.g. "空。", "[SILENCE]", "嗯。").
pub fn clean_stt_transcript(raw: &str) -> String {
    let mut s = raw
        .trim()
        .trim_matches(|c| matches!(c, '"' | '\'' | '“' | '”' | '「' | '」' | '`'))
        .trim()
        .to_string();
    // Strip bracketed/parenthesized non-speech tags like [SILENCE], [BLANK_AUDIO], (coughing)
    while let Some(start) = s.find('[') {
        if let Some(rel_end) = s[start..].find(']') {
            s.replace_range(start..=start + rel_end, " ");
        } else {
            break;
        }
    }
    while let Some(start) = s.find('(') {
        if let Some(rel_end) = s[start..].find(')') {
            s.replace_range(start..=start + rel_end, " ");
        } else {
            break;
        }
    }
    let normalized = s.split_whitespace().collect::<Vec<_>>().join(" ");
    let bare = normalized
        .trim_matches(|c: char| c.is_ascii_punctuation() || matches!(c, '。' | '，' | '！' | '？' | '、' | '…' | '·'))
        .trim();
    if bare.is_empty() {
        return String::new();
    }
    let lower = bare.to_ascii_lowercase();
    let is_hallucination = matches!(
        lower.as_str(),
        "silence"
            | "blank_audio"
            | "empty"
            | "none"
            | "no speech"
            | "nospeech"
            | "null"
            | "空"
            | "空字符串"
            | "无"
            | "无人声"
            | "静音"
            | "没有声音"
            | "无语音"
            | "背景噪音"
            | "噪音"
            | "嗯"
            | "啊"
            | "哦"
            | "呃"
            | "额"
            | "唉"
            | "哼"
            | "咳"
            | "喂"
    );
    if is_hallucination {
        String::new()
    } else {
        normalized
    }
}

async fn transcribe_ark_audio(
    client: &reqwest::Client,
    stored: &Value,
    audio_base64: String,
    format: &str,
) -> Result<Value, String> {
    let provider = stored
        .get("arkProvider")
        .and_then(Value::as_str)
        .unwrap_or(DEFAULT_ARK_PROVIDER);
    let base_url = stored
        .get("baseUrl")
        .and_then(Value::as_str)
        .filter(|v| !v.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| models_provider_base_url(provider))
        .or_else(|| provider_profile_base_url(provider))
        .unwrap_or_else(|| "https://ark.cn-beijing.volces.com/api/v3".to_owned());
    let model = stored
        .get("arkModel")
        .and_then(Value::as_str)
        .filter(|v| !v.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| pick_volcengine_audio_model(provider))
        .or_else(|| provider_default_model(provider))
        .unwrap_or_else(|| DEFAULT_ARK_AUDIO_MODEL.to_owned());
    let key = any_provider_key(provider)
        .ok_or_else(|| format!("未找到 {provider} 的 API Key，请先在设置 → Provider 中配置"))?;
    let lang_hint = stored
        .get("language")
        .and_then(Value::as_str)
        .filter(|v| !v.is_empty() && *v != "auto")
        .map(|l| format!(" Language hint: {l}."))
        .unwrap_or_default();
    let audio_fmt = if format.is_empty() { "wav" } else { format };
    let body = json!({
        "model": model,
        "temperature": 0.0,
        "thinking": { "type": "disabled" },
        "messages": [
            {
                "role": "system",
                "content": format!("你是中英文桌面语音指令逐字转写器。常见指令词汇：打开、关闭、计算器、浏览器、微信、钉钉、算一加一、点击、输入、滚动、搜索、停止、取消、返回。只输出用户清晰说出的原话；如果只有静音、呼吸、敲击或环境噪音，严格只输出 [SILENCE] ，绝不要编造词语或输出「空」。{lang_hint}")
            },
            {
                "role": "user",
                "content": [
                    {
                        "type": "input_audio",
                        "input_audio": {
                            "data": audio_base64,
                            "format": audio_fmt
                        }
                    },
                    {
                        "type": "text",
                        "text": "请逐字转写这段语音。无清晰人声只输出 [SILENCE]。"
                    }
                ]
            }
        ]
    });
    let url = format!("{}/chat/completions", base_url.trim_end_matches('/'));
    let response = client
        .post(&url)
        .bearer_auth(&key)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("火山方舟音频转写请求失败：{e}"))?;
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format!(
            "方舟音频转写失败（{status}）：{}。提示：若当前方舟模型不支持音频输入，请在 设置 → 语音 切换为「火山豆包语音 Seed-ASR」或支持音频的模型",
            truncate(&text)
        ));
    }
    let parsed: Value = serde_json::from_str(&text)
        .map_err(|_| format!("方舟音频转写返回了无法解析的内容：{}", truncate(&text)))?;
    let raw_transcript = parsed
        .pointer("/choices/0/message/content")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let transcript = clean_stt_transcript(raw_transcript);
    Ok(json!({"text": transcript, "noSpeech": transcript.is_empty(), "transport": "ark-audio", "model": model}))
}

/// OpenAI-compatible `/audio/transcriptions`: multipart form (supports OpenAI,
/// stepfun, DeepSeek, or local loopback whisper.cpp server without a key).
async fn transcribe_openai_compat(
    client: &reqwest::Client,
    stored: &Value,
    audio_base64: String,
    mime: &str,
    format: &str,
) -> Result<Value, String> {
    let provider = stored
        .get("provider")
        .and_then(Value::as_str)
        .unwrap_or("stepfun");
    let base_url = stored
        .get("baseUrl")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| provider_profile_base_url(provider))
        .ok_or_else(|| {
            format!("语音识别未配置：找不到 {provider} 的 API 地址 —— 在 Provider 页保存它，或在语音设置里填 baseUrl")
        })?;
    let model = stored
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or(DEFAULT_OPENAI_MODEL);
    let key = auth_json()?
        .get(provider)
        .and_then(|entry| entry.get("key"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned);
    if key.is_none() && !is_loopback_url(&base_url) {
        return Err(format!("语音识别未配置：{provider} 还没有保存 API Key —— 在 Provider 页填一次即可"));
    }
    let audio = base64::engine::general_purpose::STANDARD
        .decode(audio_base64.as_bytes())
        .map_err(|e| format!("录音数据无法解码：{e}"))?;

    let boundary = format!("orbit-speech-{}", Uuid::new_v4().simple());
    let mut body = Vec::with_capacity(audio.len() + 640);
    body.extend_from_slice(
        format!("--{boundary}\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\n{model}\r\n").as_bytes(),
    );
    if let Some(lang) = stored
        .get("language")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|v| !v.is_empty() && *v != "auto")
    {
        body.extend_from_slice(
            format!("--{boundary}\r\nContent-Disposition: form-data; name=\"language\"\r\n\r\n{lang}\r\n").as_bytes(),
        );
    }
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"recording.{format}\"\r\nContent-Type: {mime}\r\n\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(&audio);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());

    let url = format!("{}/audio/transcriptions", base_url.trim_end_matches('/'));
    let mut req = client
        .post(&url)
        .header("Content-Type", format!("multipart/form-data; boundary={boundary}"));
    if let Some(k) = key {
        req = req.header("Authorization", format!("Bearer {k}"));
    }
    let response = req
        .body(body)
        .send()
        .await
        .map_err(|e| format!("语音识别请求失败：{e}"))?;
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    if !status.is_success() {
        if text.contains("no speech") {
            return Ok(json!({"text": "", "noSpeech": true, "transport": "openai-compat"}));
        }
        return Err(format!("语音识别失败（{status}）：{}", truncate(&text)));
    }
    let parsed: Value = serde_json::from_str(&text)
        .map_err(|_| format!("语音识别返回了无法解析的内容：{}", truncate(&text)))?;
    let transcript = parsed
        .get("text")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_owned();
    Ok(json!({"text": transcript, "noSpeech": transcript.is_empty(), "transport": "openai-compat", "model": model}))
}

// ---------------------------------------------------------------------------
// Volcengine SAUC V3 Binary Framing Protocol (shared & unit-tested everywhere)
// ---------------------------------------------------------------------------

/// Encodes a Volcengine SAUC V3 binary frame (version=1, 4-byte header).
/// `msg_type`: 0x1 = full client request (JSON), 0x2 = audio-only request (PCM).
/// `flags`: 0x0 = normal, 0x2 = last audio packet.
pub fn encode_sauc_frame(msg_type: u8, flags: u8, serialization: u8, payload: &[u8]) -> Result<Vec<u8>, String> {
    use flate2::{write::GzEncoder, Compression};
    use std::io::Write;
    let mut gz = GzEncoder::new(Vec::new(), Compression::fast());
    gz.write_all(payload).map_err(|e| format!("压缩音频帧失败：{e}"))?;
    let compressed = gz.finish().map_err(|e| format!("完成压缩失败：{e}"))?;
    let header = [
        0x11u8, // version 1, header size 1 (4 bytes)
        ((msg_type & 0x0f) << 4) | (flags & 0x0f),
        ((serialization & 0x0f) << 4) | 0x01, // gzip compression
        0x00u8,
    ];
    let len = u32::try_from(compressed.len()).map_err(|_| "帧过大".to_string())?;
    let mut out = Vec::with_capacity(8 + compressed.len());
    out.extend_from_slice(&header);
    out.extend_from_slice(&len.to_be_bytes());
    out.extend_from_slice(&compressed);
    Ok(out)
}

#[derive(Debug, PartialEq, Eq)]
pub enum SaucServerFrame {
    Result { text: String, definite: bool, is_last: bool },
    Error { code: u32, message: String },
    Ignore,
}

/// Decodes one Volcengine SAUC V3 binary response frame.
pub fn decode_sauc_frame(data: &[u8]) -> Result<SaucServerFrame, String> {
    use flate2::read::GzDecoder;
    use std::io::Read;

    if data.len() < 4 {
        return Err("SAUC 响应帧过短".into());
    }
    let header_bytes = ((data[0] & 0x0f) as usize) * 4;
    if header_bytes < 4 || data.len() < header_bytes {
        return Err("SAUC 响应头长度非法".into());
    }
    let msg_type = data[1] >> 4;
    let flags = data[1] & 0x0f;
    let serialization = data[2] >> 4;
    let compression = data[2] & 0x0f;
    let mut cursor = header_bytes;

    if msg_type == 0x0f {
        if data.len() < cursor + 8 {
            return Err("SAUC 错误帧截断".into());
        }
        let code = u32::from_be_bytes([data[cursor], data[cursor + 1], data[cursor + 2], data[cursor + 3]]);
        cursor += 4;
        let msg_len = u32::from_be_bytes([data[cursor], data[cursor + 1], data[cursor + 2], data[cursor + 3]]) as usize;
        cursor += 4;
        let raw = &data[cursor..data.len().min(cursor + msg_len)];
        let message = if compression == 0x01 {
            let mut dec = GzDecoder::new(raw);
            let mut s = String::new();
            let _ = dec.read_to_string(&mut s);
            s
        } else {
            String::from_utf8_lossy(raw).into_owned()
        };
        return Ok(SaucServerFrame::Error { code, message });
    }

    if msg_type != 0x09 {
        return Ok(SaucServerFrame::Ignore);
    }

    // flags bit 0 (0x01) indicates a 4-byte sequence number precedes payload length;
    // flags bit 1 (0x02) indicates the final packet for the stream.
    let has_sequence = (flags & 0x01) != 0;
    let is_last = (flags & 0x02) != 0;
    if has_sequence {
        if data.len() < cursor + 4 {
            return Err("SAUC 响应缺少序列号".into());
        }
        cursor += 4;
    }
    if data.len() < cursor + 4 {
        return Ok(SaucServerFrame::Ignore);
    }
    let payload_len = u32::from_be_bytes([data[cursor], data[cursor + 1], data[cursor + 2], data[cursor + 3]]) as usize;
    cursor += 4;
    let slice = &data[cursor..data.len().min(cursor + payload_len)];
    let payload = if compression == 0x01 {
        let mut dec = GzDecoder::new(slice);
        let mut buf = Vec::new();
        dec.read_to_end(&mut buf).map_err(|e| format!("解压 SAUC 响应失败：{e}"))?;
        buf
    } else {
        slice.to_vec()
    };
    if serialization != 0x01 || payload.is_empty() {
        return Ok(SaucServerFrame::Result { text: String::new(), definite: is_last, is_last });
    }
    let parsed: Value = serde_json::from_slice(&payload).map_err(|e| format!("解析 SAUC JSON 失败：{e}"))?;
    let text = parsed
        .pointer("/result/text")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_owned();
    let definite = is_last
        || parsed
            .pointer("/result/utterances")
            .and_then(Value::as_array)
            .map(|items| items.last().and_then(|u| u.get("definite")).and_then(Value::as_bool).unwrap_or(false))
            .unwrap_or(false);
    Ok(SaucServerFrame::Result { text, definite, is_last })
}

// ---------------------------------------------------------------------------
// Desktop Streaming ASR (Volcengine SAUC V3 over OpenSSL WebSocket)
// ---------------------------------------------------------------------------

#[cfg(desktop)]
mod stream {
    use super::*;
    use futures_util::{SinkExt, StreamExt};
    use std::pin::Pin;
    use tokio_tungstenite::tungstenite::Message;

    type Socket = tokio_tungstenite::WebSocketStream<tokio_openssl::SslStream<tokio::net::TcpStream>>;

    enum StreamCmd {
        Audio(Vec<u8>),
        Finish(tokio::sync::oneshot::Sender<Result<String, String>>),
        Cancel,
    }

    struct LiveStream {
        id: u64,
        tx: tokio::sync::mpsc::Sender<StreamCmd>,
    }

    static NEXT_STREAM_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    static LIVE_STREAM: std::sync::LazyLock<tokio::sync::Mutex<Option<LiveStream>>> =
        std::sync::LazyLock::new(|| tokio::sync::Mutex::new(None));

    fn cached_ssl_connector() -> Result<&'static openssl::ssl::SslConnector, String> {
        use openssl::ssl::{SslConnector, SslMethod};
        static CONNECTOR: std::sync::OnceLock<Result<SslConnector, String>> = std::sync::OnceLock::new();
        CONNECTOR
            .get_or_init(|| {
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

    async fn connect_sauc(auth: &VolcAuth, resource_id: &str) -> Result<Socket, String> {
        use tokio_tungstenite::tungstenite::client::IntoClientRequest;

        let tcp = tokio::time::timeout(
            Duration::from_secs(8),
            tokio::net::TcpStream::connect((OPENSPEECH_STREAM_HOST, 443u16)),
        )
        .await
        .map_err(|_| "连接火山流式语音超时".to_string())?
        .map_err(|e| format!("连接火山流式语音失败：{e}"))?;
        tcp.set_nodelay(true).ok();
        let ssl = cached_ssl_connector()?
            .configure()
            .map_err(|e| e.to_string())?
            .into_ssl(OPENSPEECH_STREAM_HOST)
            .map_err(|e| e.to_string())?;
        let mut tls = tokio_openssl::SslStream::new(ssl, tcp).map_err(|e| e.to_string())?;
        tokio::time::timeout(Duration::from_secs(8), Pin::new(&mut tls).connect())
            .await
            .map_err(|_| "火山流式语音 TLS 握手超时".to_string())?
            .map_err(|e| format!("火山流式语音 TLS 握手失败：{e}"))?;

        let mut request = format!("wss://{OPENSPEECH_STREAM_HOST}{OPENSPEECH_STREAM_PATH}")
            .into_client_request()
            .map_err(|e| format!("构建流式语音请求失败：{e}"))?;
        let headers = request.headers_mut();
        headers.insert(
            "X-Api-Resource-Id",
            resource_id.parse().map_err(|e| format!("无效 Resource ID：{e}"))?,
        );
        headers.insert(
            "X-Api-Connect-Id",
            Uuid::new_v4()
                .to_string()
                .parse()
                .map_err(|e| format!("无效 Connect ID：{e}"))?,
        );
        match auth {
            VolcAuth::ApiKey(key) => {
                headers.insert("X-Api-Key", key.parse().map_err(|e| format!("无效 API Key：{e}"))?);
            }
            VolcAuth::AppToken { appid, token } => {
                headers.insert("X-Api-App-Key", appid.parse().map_err(|e| format!("无效 AppID：{e}"))?);
                headers.insert(
                    "X-Api-Access-Key",
                    token.parse().map_err(|e| format!("无效 Access Token：{e}"))?,
                );
            }
        }
        let (socket, _) = tokio_tungstenite::client_async(request, tls).await.map_err(|e| match e {
            tokio_tungstenite::tungstenite::Error::Http(resp) => {
                format!("火山流式语音拒绝连接（HTTP {}），请检查 API Key 与流式 Resource ID", resp.status())
            }
            other => format!("火山流式语音升级失败：{other}"),
        })?;
        Ok(socket)
    }

    async fn clear_stream(id: u64) {
        let mut live = LIVE_STREAM.lock().await;
        if live.as_ref().is_some_and(|s| s.id == id) {
            *live = None;
        }
    }

    pub async fn start(on_event: tauri::ipc::Channel<Value>) -> Result<Value, String> {
        let stored = read_stored();
        let auth = resolve_volcengine_auth(&stored)?;
        let resource_id = stored
            .get("streamResourceId")
            .and_then(Value::as_str)
            .filter(|v| !v.is_empty())
            .unwrap_or(DEFAULT_STREAM_RESOURCE_ID)
            .to_owned();
        let uid = stored
            .get("uid")
            .and_then(Value::as_str)
            .unwrap_or("orbit")
            .to_owned();
        let model_name = stored
            .get("modelName")
            .and_then(Value::as_str)
            .unwrap_or(DEFAULT_MODEL_NAME)
            .to_owned();

        let (tx, mut rx) = tokio::sync::mpsc::channel::<StreamCmd>(128);
        let (ready_tx, ready_rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
        let id = NEXT_STREAM_ID.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        {
            let mut live = LIVE_STREAM.lock().await;
            if let Some(prev) = live.take() {
                let _ = prev.tx.try_send(StreamCmd::Cancel);
            }
            *live = Some(LiveStream { id, tx });
        }

        let handle = tauri::async_runtime::spawn(async move {
            let mut socket = match connect_sauc(&auth, &resource_id).await {
                Ok(s) => s,
                Err(error) => {
                    let _ = ready_tx.send(Err(error.clone()));
                    let _ = on_event.send(json!({ "kind": "error", "message": error }));
                    clear_stream(id).await;
                    return;
                }
            };
            let init_payload = json!({
                "user": { "uid": uid },
                "audio": {
                    "format": "pcm",
                    "codec": "raw",
                    "rate": 16000,
                    "bits": 16,
                    "channel": 1
                },
                "request": {
                    "model_name": model_name,
                    "enable_itn": true,
                    "enable_punc": true,
                    "enable_ddc": true,
                    "show_utterances": true
                }
            });
            let init_frame = match serde_json::to_vec(&init_payload)
                .map_err(|e| e.to_string())
                .and_then(|bytes| encode_sauc_frame(0x01, 0x00, 0x01, &bytes))
            {
                Ok(f) => f,
                Err(error) => {
                    let _ = ready_tx.send(Err(error.clone()));
                    let _ = on_event.send(json!({ "kind": "error", "message": error }));
                    clear_stream(id).await;
                    return;
                }
            };
            if let Err(error) = socket.send(Message::Binary(init_frame.into())).await {
                let msg = format!("发送初始化帧失败：{error}");
                let _ = ready_tx.send(Err(msg.clone()));
                let _ = on_event.send(json!({ "kind": "error", "message": msg }));
                clear_stream(id).await;
                return;
            }
            let _ = ready_tx.send(Ok(()));
            let _ = on_event.send(json!({ "kind": "ready" }));

            let mut latest_text = String::new();
            let mut finish_reply: Option<tokio::sync::oneshot::Sender<Result<String, String>>> = None;
            let mut finishing = false;

            loop {
                tokio::select! {
                    cmd = rx.recv() => {
                        match cmd {
                            Some(StreamCmd::Audio(pcm)) if !finishing => {
                                if let Ok(frame) = encode_sauc_frame(0x02, 0x00, 0x00, &pcm) {
                                    if let Err(error) = socket.send(Message::Binary(frame.into())).await {
                                        let msg = format!("音频发送失败：{error}");
                                        let _ = on_event.send(json!({ "kind": "error", "message": msg }));
                                        break;
                                    }
                                }
                            }
                            Some(StreamCmd::Audio(_)) => {}
                            Some(StreamCmd::Finish(done)) if !finishing => {
                                finishing = true;
                                finish_reply = Some(done);
                                if let Ok(last_frame) = encode_sauc_frame(0x02, 0x02, 0x00, &[]) {
                                    if let Err(error) = socket.send(Message::Binary(last_frame.into())).await {
                                        if let Some(d) = finish_reply.take() {
                                            let _ = d.send(Err(format!("发送结束帧失败：{error}")));
                                        }
                                        break;
                                    }
                                }
                            }
                            Some(StreamCmd::Finish(done)) => {
                                let _ = done.send(Ok(latest_text.clone()));
                            }
                            Some(StreamCmd::Cancel) | None => {
                                let _ = socket.close(None).await;
                                break;
                            }
                        }
                    }
                    incoming = socket.next() => {
                        match incoming {
                            Some(Ok(Message::Binary(bytes))) => {
                                match decode_sauc_frame(&bytes) {
                                    Ok(SaucServerFrame::Result { text, definite, is_last }) => {
                                        if !text.is_empty() {
                                            latest_text = text.clone();
                                            let _ = on_event.send(json!({
                                                "kind": if is_last { "final" } else { "partial" },
                                                "text": text,
                                                "definite": definite,
                                            }));
                                        }
                                        if is_last {
                                            if let Some(done) = finish_reply.take() {
                                                let _ = done.send(Ok(latest_text.clone()));
                                            }
                                            break;
                                        }
                                    }
                                    Ok(SaucServerFrame::Error { code, message }) => {
                                        let err = format!("火山流式识别错误（{code}）：{message}");
                                        let _ = on_event.send(json!({ "kind": "error", "message": err }));
                                        if let Some(done) = finish_reply.take() {
                                            let _ = done.send(Err(err));
                                        }
                                        break;
                                    }
                                    Ok(SaucServerFrame::Ignore) => {}
                                    Err(error) => {
                                        let _ = on_event.send(json!({ "kind": "error", "message": error }));
                                    }
                                }
                            }
                            Some(Ok(Message::Ping(p))) => {
                                let _ = socket.send(Message::Pong(p)).await;
                            }
                            Some(Ok(Message::Close(_))) | None => {
                                if let Some(done) = finish_reply.take() {
                                    let _ = done.send(Ok(latest_text.clone()));
                                }
                                break;
                            }
                            Some(Err(error)) => {
                                let err = format!("流式识别连接中断：{error}");
                                let _ = on_event.send(json!({ "kind": "error", "message": err }));
                                if let Some(done) = finish_reply.take() {
                                    let _ = done.send(Err(err));
                                }
                                break;
                            }
                            _ => {}
                        }
                    }
                }
            }
            if let Some(done) = finish_reply.take() {
                let _ = done.send(Ok(latest_text));
            }
            let _ = on_event.send(json!({ "kind": "closed" }));
            clear_stream(id).await;
        });

        match tokio::time::timeout(Duration::from_secs(10), ready_rx).await {
            Ok(Ok(Ok(()))) => Ok(json!({ "ok": true, "transport": "volcengine-stream" })),
            Ok(Ok(Err(error))) => Err(error),
            _ => {
                handle.abort();
                clear_stream(id).await;
                Err("连接火山流式语音超时".into())
            }
        }
    }

    pub async fn audio(audio_base64: String) -> Result<(), String> {
        let pcm = base64::engine::general_purpose::STANDARD
            .decode(audio_base64.as_bytes())
            .map_err(|e| format!("音频块解码失败：{e}"))?;
        let tx = LIVE_STREAM
            .lock()
            .await
            .as_ref()
            .map(|s| s.tx.clone())
            .ok_or_else(|| "流式语音未连接".to_string())?;
        tx.try_send(StreamCmd::Audio(pcm))
            .map_err(|_| "流式语音缓冲已满或已断开".to_string())
    }

    pub async fn finish() -> Result<Value, String> {
        let tx = LIVE_STREAM
            .lock()
            .await
            .as_ref()
            .map(|s| s.tx.clone())
            .ok_or_else(|| "流式语音未连接".to_string())?;
        let (done_tx, done_rx) = tokio::sync::oneshot::channel();
        tx.send(StreamCmd::Finish(done_tx))
            .await
            .map_err(|_| "流式语音已关闭".to_string())?;
        match tokio::time::timeout(Duration::from_secs(6), done_rx).await {
            Ok(Ok(Ok(text))) => Ok(json!({ "text": text, "noSpeech": text.trim().is_empty() })),
            Ok(Ok(Err(error))) => Err(error),
            _ => {
                let _ = cancel().await;
                Err("等待最终识别结果超时".into())
            }
        }
    }

    pub async fn cancel() -> Result<(), String> {
        if let Some(live) = LIVE_STREAM.lock().await.take() {
            let _ = live.tx.try_send(StreamCmd::Cancel);
        }
        Ok(())
    }
}

#[cfg(desktop)]
#[tauri::command]
pub async fn speech_stream_start(on_event: tauri::ipc::Channel<Value>) -> Result<Value, String> {
    stream::start(on_event).await
}

#[cfg(desktop)]
#[tauri::command]
pub async fn speech_stream_audio(audio_base64: String) -> Result<(), String> {
    stream::audio(audio_base64).await
}

#[cfg(desktop)]
#[tauri::command]
pub async fn speech_stream_finish() -> Result<Value, String> {
    stream::finish().await
}

#[cfg(desktop)]
#[tauri::command]
pub async fn speech_stream_cancel() -> Result<(), String> {
    stream::cancel().await
}

// ---------------------------------------------------------------------------
// Optional TTS (macOS native `say` or Volcengine Seed-TTS V3)
// ---------------------------------------------------------------------------

#[cfg(any(target_os = "macos", target_os = "windows"))]
static SAY_CHILD: std::sync::Mutex<Option<std::process::Child>> = std::sync::Mutex::new(None);
#[cfg(any(target_os = "macos", target_os = "windows"))]
static LAST_SAY_ENDED_AT: std::sync::Mutex<Option<std::time::Instant>> = std::sync::Mutex::new(None);
static TTS_GEN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
#[cfg(desktop)]
static STREAM_TTS_ACTIVE: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

#[cfg(desktop)]
struct StreamTtsGuard;
#[cfg(desktop)]
impl StreamTtsGuard {
    fn enter() -> Self {
        STREAM_TTS_ACTIVE.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        Self
    }
}
#[cfg(desktop)]
impl Drop for StreamTtsGuard {
    fn drop(&mut self) {
        let _ = STREAM_TTS_ACTIVE.fetch_update(
            std::sync::atomic::Ordering::AcqRel,
            std::sync::atomic::Ordering::Acquire,
            |v| Some(v.saturating_sub(1)),
        );
    }
}

/// True while OS native TTS (`/usr/bin/say` on macOS, PowerShell SAPI on Windows)
/// is still running OR within `tail` after it naturally finished (room acoustic reverb tail).
pub fn is_local_tts_speaking(tail: Duration) -> bool {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        if let Ok(mut guard) = SAY_CHILD.lock() {
            if let Some(child) = guard.as_mut() {
                match child.try_wait() {
                    Ok(None) => return true,
                    Ok(Some(_)) | Err(_) => {
                        *guard = None;
                        if let Ok(mut ended) = LAST_SAY_ENDED_AT.lock() {
                            *ended = Some(std::time::Instant::now());
                        }
                    }
                }
            }
        }
        if let Ok(ended) = LAST_SAY_ENDED_AT.lock() {
            if let Some(t) = *ended {
                if t.elapsed() < tail {
                    return true;
                }
            }
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = tail;
    }
    false
}

/// True while ANY Orbit speech output is active or draining its acoustic tail:
/// - in-flight streaming cloud TTS (ElevenLabs / Rime / Volcengine)
/// - active CoreAudio / WinMM 24 kHz PCM playback (+ `tail`)
/// - active OS native TTS (`/usr/bin/say` / SAPI) (+ `tail`)
///
/// Used by `desktop_live` to gate speaker-to-mic acoustic echo so Orbit never
/// hears its own voice, cuts itself off after 2 words, or enters self-talk loops.
pub fn is_tts_busy(tail: Duration) -> bool {
    if is_local_tts_speaking(tail) {
        return true;
    }
    #[cfg(desktop)]
    {
        if STREAM_TTS_ACTIVE.load(std::sync::atomic::Ordering::Acquire) > 0 {
            return true;
        }
        if crate::desktop_audio::is_player_playing(tail) {
            return true;
        }
    }
    false
}

pub fn stop_local_tts() -> Result<(), String> {
    TTS_GEN.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
    #[cfg(desktop)]
    crate::desktop_audio::flush_player();
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        if let Ok(mut ended) = LAST_SAY_ENDED_AT.lock() {
            *ended = None;
        }
        let taken = SAY_CHILD.lock().ok().and_then(|mut g| g.take());
        if let Some(mut child) = taken {
            // Kill & reap off the mutex/main thread so stop never blocks UI or Tokio workers.
            std::thread::spawn(move || {
                let _ = child.kill();
                let _ = child.wait();
            });
        }
    }
    Ok(())
}

/// Speak via native OS TTS (`say` on macOS, `System.Speech` SAPI on Windows) with speed
/// multiplier `0.6..1.8` (1.0 ≈ normal speed).
pub fn speak_with_rate(text: &str, rate: f64) {
    let sentence: String = text.trim().chars().take(180).collect();
    if sentence.is_empty() {
        return;
    }
    #[cfg(target_os = "macos")]
    {
        let _ = stop_local_tts();
        let wpm = (205.0 * rate.clamp(0.6, 1.8)).round() as u32;
        if let Ok(child) = std::process::Command::new("/usr/bin/say")
            .args(["-r", &wpm.to_string(), "--", &sentence])
            .spawn()
        {
            if let Ok(mut guard) = SAY_CHILD.lock() {
                *guard = Some(child);
            }
        }
    }
    #[cfg(target_os = "windows")]
    {
        let _ = stop_local_tts();
        // SAPI Rate is -10..=10 (0 = 1.0x). Pass text via env var to prevent script injection.
        let sapi_rate = ((rate.clamp(0.6, 1.8) - 1.0) * 6.0).round().clamp(-10.0, 10.0) as i32;
        let ps_script = format!(
            "Add-Type -AssemblyName System.Speech; \
             $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; \
             $s.Rate = {sapi_rate}; \
             $s.Speak($env:ORBIT_TTS_TEXT)"
        );
        let mut cmd = std::process::Command::new("powershell.exe");
        cmd.args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", &ps_script])
            .env("ORBIT_TTS_TEXT", &sentence);
        crate::hide_window_console(&mut cmd);
        if let Ok(child) = cmd.spawn() {
            if let Ok(mut guard) = SAY_CHILD.lock() {
                *guard = Some(child);
            }
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = rate;
    }
}

/// Speak using the configured or overridden TTS mode (`"off"` | `"system"` | `"volcengine"` | `"elevenlabs"` | `"rime"`).
/// When `"volcengine"`, `"elevenlabs"`, or `"rime"` is active on desktop, streams 24 kHz PCM straight into CoreAudio/WinMM
/// (`desktop_audio::play_pcm24k`) with instant barge-in cancellation; falls back to OS speech if streaming fails before first audio plays.
pub fn speak_with_mode_voice_and_rate(
    text: &str,
    mode_override: Option<&str>,
    voice_override: Option<&str>,
    rate: f64,
) {
    let sentence: String = text.trim().chars().take(240).collect();
    if sentence.is_empty() {
        return;
    }
    let mode = mode_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| {
            read_stored()
                .get("ttsMode")
                .and_then(Value::as_str)
                .unwrap_or("system")
                .to_owned()
        });
    if mode == "off" {
        return;
    }
    if mode == "system" {
        speak_with_rate(&sentence, rate);
        return;
    }
    #[cfg(desktop)]
    {
        let _ = stop_local_tts();
        let my_gen = TTS_GEN.load(std::sync::atomic::Ordering::Acquire);
        let guard = StreamTtsGuard::enter();
        let voice_owned = voice_override
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        tauri::async_runtime::spawn(async move {
            let _guard = guard;
            let res = match mode.as_str() {
                "elevenlabs" => {
                    stream_elevenlabs_tts_to_coreaudio(&sentence, voice_owned.as_deref(), rate, my_gen).await
                }
                "rime" => stream_rime_tts_to_coreaudio(&sentence, voice_owned.as_deref(), rate, my_gen).await,
                "openai" => stream_openai_tts_to_coreaudio(&sentence, voice_owned.as_deref(), rate, my_gen).await,
                _ => stream_volcengine_tts_to_coreaudio(&sentence, voice_owned.as_deref(), rate, my_gen).await,
            };
            if let Err(err) = res {
                if TTS_GEN.load(std::sync::atomic::Ordering::Acquire) == my_gen {
                    log::warn!("[speech] {mode} streaming TTS failed ({err}), falling back to system say");
                    speak_with_rate(&sentence, rate);
                }
            }
        });
    }
    #[cfg(not(desktop))]
    {
        let _ = voice_override;
        speak_with_rate(&sentence, rate);
    }
}

/// Align raw streaming HTTP PCM16LE chunks to 2-byte sample boundaries so odd-length
/// network packets never swap endianness and cause static bursts.
#[cfg(any(desktop, test))]
fn align_pcm16_chunk(rem: &mut Option<u8>, chunk: &[u8]) -> Vec<u8> {
    if chunk.is_empty() {
        return Vec::new();
    }
    let mut out = Vec::with_capacity(chunk.len() + usize::from(rem.is_some()));
    if let Some(b) = rem.take() {
        out.push(b);
    }
    out.extend_from_slice(chunk);
    if out.len() % 2 == 1 {
        *rem = out.pop();
    }
    out
}

/// Stream ElevenLabs Flash v2.5 (`eleven_flash_v2_5`, ~75ms TTFB, full Chinese + English)
/// raw 24 kHz PCM straight into CoreAudio/WinMM (`desktop_audio::play_pcm24k`).
#[cfg(desktop)]
async fn stream_elevenlabs_tts_to_coreaudio(
    sentence: &str,
    voice_override: Option<&str>,
    rate: f64,
    my_gen: u64,
) -> Result<(), String> {
    let key = any_provider_key("elevenlabs")
        .ok_or_else(|| "未找到 Orbit 已保存的 ElevenLabs API Key".to_string())?;
    let stored = read_stored();
    let valid_el_id = |v: &str| v.len() >= 10 && v.chars().all(|c| c.is_ascii_alphanumeric());
    let voice_id = voice_override
        .map(str::trim)
        .filter(|v| valid_el_id(v))
        .or_else(|| {
            stored
                .get("ttsSpeaker")
                .and_then(Value::as_str)
                .filter(|v| valid_el_id(v))
        })
        .unwrap_or(ELEVENLABS_DEFAULT_VOICE_ID);
    // ElevenLabs `voice_settings.speed` accepts 0.7..=1.2 per official docs
    let speed = rate.clamp(0.7, 1.2);
    let url = format!(
        "https://api.elevenlabs.io/v1/text-to-speech/{voice_id}/stream?output_format=pcm_24000&optimize_streaming_latency=3"
    );
    let body = json!({
        "text": sentence,
        "model_id": ELEVENLABS_TTS_MODEL,
        "voice_settings": {
            "stability": 0.5,
            "similarity_boost": 0.75,
            "speed": speed
        }
    });
    let mut resp = speech_http_client()
        .post(&url)
        .header("xi-api-key", &key)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("ElevenLabs 流式语音合成失败：{e}"))?;
    let status = resp.status();
    if !status.is_success() {
        let raw = resp.text().await.unwrap_or_default();
        return Err(format!("ElevenLabs 语音合成失败（{status}）：{}", truncate(&raw)));
    }
    let mut rem: Option<u8> = None;
    let mut played_any = false;
    while let Some(chunk) = resp.chunk().await.map_err(|e| e.to_string())? {
        if TTS_GEN.load(std::sync::atomic::Ordering::Acquire) != my_gen {
            return Ok(());
        }
        let aligned = align_pcm16_chunk(&mut rem, &chunk);
        if !aligned.is_empty() {
            crate::desktop_audio::play_pcm24k(&aligned)?;
            played_any = true;
        }
    }
    if !played_any {
        return Err("ElevenLabs 流式语音合成未返回 PCM 数据".into());
    }
    Ok(())
}

/// Stream Rime Coda (`https://coda.api.rime.ai/`, `Accept: audio/pcm`, `samplingRate: 24000`)
/// raw 24 kHz PCM straight into CoreAudio/WinMM (`desktop_audio::play_pcm24k`).
#[cfg(desktop)]
async fn stream_rime_tts_to_coreaudio(
    sentence: &str,
    voice_override: Option<&str>,
    rate: f64,
    my_gen: u64,
) -> Result<(), String> {
    let key = any_provider_key("rime")
        .ok_or_else(|| "未找到 Orbit 已保存的 Rime API Key".to_string())?;
    let speaker = voice_override
        .map(str::trim)
        .filter(|v| !v.is_empty() && v.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-')))
        .unwrap_or(RIME_DEFAULT_SPEAKER);
    // Rime `speedAlpha`: < 1.0 is faster, > 1.0 is slower
    let speed_alpha = (1.0 / rate.clamp(0.6, 1.8)).clamp(0.5, 1.8);
    let body = json!({
        "modelId": "coda",
        "speaker": speaker,
        "text": sentence,
        "samplingRate": 24000,
        "speedAlpha": speed_alpha
    });
    let mut resp = speech_http_client()
        .post(RIME_CODA_URL)
        .header("Authorization", format!("Bearer {key}"))
        .header("Accept", "audio/pcm")
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Rime 流式语音合成失败：{e}"))?;
    let status = resp.status();
    if !status.is_success() {
        let raw = resp.text().await.unwrap_or_default();
        return Err(format!("Rime 语音合成失败（{status}）：{}", truncate(&raw)));
    }
    let mut rem: Option<u8> = None;
    let mut played_any = false;
    while let Some(chunk) = resp.chunk().await.map_err(|e| e.to_string())? {
        if TTS_GEN.load(std::sync::atomic::Ordering::Acquire) != my_gen {
            return Ok(());
        }
        let aligned = align_pcm16_chunk(&mut rem, &chunk);
        if !aligned.is_empty() {
            crate::desktop_audio::play_pcm24k(&aligned)?;
            played_any = true;
        }
    }
    if !played_any {
        return Err("Rime 流式语音合成未返回 PCM 数据".into());
    }
    Ok(())
}

#[cfg(desktop)]
async fn stream_volcengine_tts_to_coreaudio(
    sentence: &str,
    voice_override: Option<&str>,
    rate: f64,
    my_gen: u64,
) -> Result<(), String> {
    let stored = read_stored();
    let auth = resolve_volcengine_auth(&stored)?;
    let resource_id = stored
        .get("ttsResourceId")
        .and_then(Value::as_str)
        .filter(|v| !v.is_empty())
        .unwrap_or(DEFAULT_TTS_RESOURCE_ID);
    let speaker = voice_override
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .or_else(|| stored.get("ttsSpeaker").and_then(Value::as_str).filter(|v| !v.is_empty()))
        .unwrap_or(DEFAULT_TTS_SPEAKER);
    // Volcengine V3 speech_rate: -50 (0.5x) .. 0 (1.0x) .. +100 (2.0x)
    let speech_rate = ((rate.clamp(0.6, 1.8) - 1.0) * 100.0).round() as i32;
    let body = json!({
        "user": { "uid": stored.get("uid").and_then(Value::as_str).unwrap_or("orbit") },
        "req_params": {
            "text": sentence,
            "speaker": speaker,
            "audio_params": {
                "format": "pcm",
                "sample_rate": 24000,
                "speech_rate": speech_rate
            }
        }
    });
    let mut req = speech_http_client()
        .post(OPENSPEECH_TTS_V3_URL)
        .header("X-Api-Resource-Id", resource_id)
        .header("X-Api-Request-Id", Uuid::new_v4().to_string());
    req = match &auth {
        VolcAuth::ApiKey(key) => req.header("X-Api-Key", key),
        VolcAuth::AppToken { appid, token } => req
            .header("X-Api-App-Key", appid)
            .header("X-Api-Access-Key", token),
    };
    let mut resp = req
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("火山流式语音合成失败：{e}"))?;
    let status = resp.status();
    if !status.is_success() {
        let raw = resp.text().await.unwrap_or_default();
        return Err(format!("火山语音合成失败（{status}）：{}", truncate(&raw)));
    }
    let mut buf: Vec<u8> = Vec::with_capacity(8192);
    let mut played_any = false;
    while let Some(chunk) = resp.chunk().await.map_err(|e| e.to_string())? {
        if TTS_GEN.load(std::sync::atomic::Ordering::Acquire) != my_gen {
            return Ok(());
        }
        buf.extend_from_slice(&chunk);
        while let Some(nl) = buf.iter().position(|&b| b == b'\n') {
            let line_bytes: Vec<u8> = buf.drain(..=nl).collect();
            let line = String::from_utf8_lossy(&line_bytes);
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Ok(obj) = serde_json::from_str::<Value>(trimmed) {
                if let Some(code) = obj.get("code").and_then(Value::as_i64) {
                    if code != 0 && code != 20000000 {
                        let msg = obj.get("message").and_then(Value::as_str).unwrap_or("合成失败");
                        return Err(format!("火山语音合成错误（{code}）：{msg}"));
                    }
                }
                if let Some(b64) = obj.get("data").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                    if let Ok(pcm) = base64::engine::general_purpose::STANDARD.decode(b64.as_bytes()) {
                        if TTS_GEN.load(std::sync::atomic::Ordering::Acquire) != my_gen {
                            return Ok(());
                        }
                        crate::desktop_audio::play_pcm24k(&pcm)?;
                        played_any = true;
                    }
                }
            }
        }
    }
    if !played_any {
        return Err("火山流式语音合成未返回 PCM 数据".into());
    }
    Ok(())
}

/// Stream OpenAI `gpt-4o-mini-tts` raw 24 kHz PCM straight into CoreAudio/WinMM (1:1 Freefall OpenAI TTS).
#[cfg(desktop)]
async fn stream_openai_tts_to_coreaudio(
    sentence: &str,
    voice_override: Option<&str>,
    rate: f64,
    my_gen: u64,
) -> Result<(), String> {
    let key = any_provider_key("openai")
        .or_else(|| std::env::var("OPENAI_API_KEY").ok())
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| "未找到 OpenAI API Key".to_string())?;
    let voice = voice_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("coral");
    let body = json!({
        "model": "gpt-4o-mini-tts",
        "input": sentence,
        "voice": voice,
        "response_format": "pcm",
        "speed": rate.clamp(0.5, 2.0),
    });
    let mut resp = speech_http_client()
        .post(OPENAI_TTS_URL)
        .bearer_auth(&key)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("OpenAI TTS 请求失败：{e}"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let raw = resp.text().await.unwrap_or_default();
        return Err(format!("OpenAI TTS 失败（{status}）：{}", truncate(&raw)));
    }
    let mut rem: Option<u8> = None;
    let mut played_any = false;
    while let Some(chunk) = resp.chunk().await.map_err(|e| e.to_string())? {
        if TTS_GEN.load(std::sync::atomic::Ordering::Acquire) != my_gen {
            return Ok(());
        }
        let aligned = align_pcm16_chunk(&mut rem, &chunk);
        if !aligned.is_empty() {
            crate::desktop_audio::play_pcm24k(&aligned)?;
            played_any = true;
        }
    }
    if !played_any {
        return Err("OpenAI TTS 未返回音频数据".into());
    }
    Ok(())
}

// ============================================================================
// Freefall Local Speech Model Manager (`parakeet:v3`, `canary:180m-flash`, `whisper:small`, `whisper:turbo`)
// ============================================================================

#[cfg(desktop)]
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalSpeechModelInfo {
    pub id: String,
    pub label: String,
    pub size_mb: u32,
    pub languages: String,
    pub installed: bool,
    pub path: String,
    pub download_url: String,
}

#[cfg(desktop)]
fn local_speech_models_dir() -> Result<PathBuf, String> {
    let dir = bridge::home_dir()?.join(".orbit").join("models").join("speech");
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建离线语音模型目录失败：{e}"))?;
    Ok(dir)
}

#[cfg(desktop)]
fn local_speech_catalog() -> Vec<(&'static str, &'static str, u32, &'static str, &'static str, &'static str)> {
    vec![
        (
            "whisper:small",
            "Whisper Small (GGML · 多语种均衡)",
            466,
            "中/英/日/韩等 99 语种",
            "ggml-small.bin",
            "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin",
        ),
        (
            "whisper:turbo",
            "Whisper Large v3 Turbo Q5 (GGML · 高精度)",
            547,
            "中/英/日/韩等 99 语种",
            "ggml-large-v3-turbo-q5_0.bin",
            "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin",
        ),
        (
            "parakeet:v3",
            "NVIDIA Parakeet TDT 0.6B v3 (极速离线)",
            640,
            "25 欧洲语种 · 英文极速",
            "parakeet-tdt-0.6b-v3.onnx",
            "https://huggingface.co/istupakov/parakeet-tdt-0.6b-v3-onnx/resolve/main/encoder-model.int8.onnx",
        ),
        (
            "canary:180m-flash",
            "NVIDIA Canary 180M Flash (轻量离线)",
            195,
            "英/德/法/西 · 轻量低延迟",
            "canary-180m-flash.onnx",
            "https://huggingface.co/istupakov/canary-180m-flash-onnx/resolve/main/encoder-model.int8.onnx",
        ),
    ]
}

#[cfg(desktop)]
#[tauri::command]
pub fn desktop_speech_models_list() -> Result<Value, String> {
    let dir = local_speech_models_dir()?;
    let models: Vec<LocalSpeechModelInfo> = local_speech_catalog()
        .into_iter()
        .map(|(id, label, size_mb, langs, file, url)| {
            let path = dir.join(file);
            let installed = path.metadata().map(|m| m.len() > 1024).unwrap_or(false);
            LocalSpeechModelInfo {
                id: id.into(),
                label: label.into(),
                size_mb,
                languages: langs.into(),
                installed,
                path: path.to_string_lossy().to_string(),
                download_url: url.into(),
            }
        })
        .collect();
    Ok(json!({ "models": models }))
}

#[cfg(desktop)]
#[tauri::command]
pub async fn desktop_speech_model_install(id: String) -> Result<Value, String> {
    let dir = local_speech_models_dir()?;
    let (_, _, _, _, file, url) = local_speech_catalog()
        .into_iter()
        .find(|(mid, ..)| *mid == id)
        .ok_or_else(|| format!("未知离线语音模型：{id}"))?;
    let dest = dir.join(file);
    let tmp = dir.join(format!("{file}.part"));
    let mut resp = speech_http_client()
        .get(url)
        .send()
        .await
        .map_err(|e| format!("下载离线语音模型失败：{e}"))?;
    if !resp.status().is_success() {
        return Err(format!("下载失败（HTTP {}）", resp.status()));
    }
    let mut out = std::fs::File::create(&tmp).map_err(|e| format!("写入模型文件失败：{e}"))?;
    let mut total: u64 = 0;
    use std::io::Write as _;
    while let Some(chunk) = resp.chunk().await.map_err(|e| format!("下载中断：{e}"))? {
        out.write_all(&chunk).map_err(|e| format!("写入模型数据失败：{e}"))?;
        total = total.saturating_add(chunk.len() as u64);
    }
    out.flush().map_err(|e| format!("刷新模型文件失败：{e}"))?;
    drop(out);
    std::fs::rename(&tmp, &dest).map_err(|e| format!("保存模型文件失败：{e}"))?;
    Ok(json!({
        "ok": true,
        "id": id,
        "bytes": total,
        "path": dest.to_string_lossy().to_string(),
    }))
}

#[cfg(desktop)]
#[tauri::command]
pub fn desktop_speech_model_remove(id: String) -> Result<Value, String> {
    let dir = local_speech_models_dir()?;
    let (_, _, _, _, file, _) = local_speech_catalog()
        .into_iter()
        .find(|(mid, ..)| *mid == id)
        .ok_or_else(|| format!("未知离线语音模型：{id}"))?;
    let dest = dir.join(file);
    if dest.exists() {
        std::fs::remove_file(&dest).map_err(|e| format!("删除模型失败：{e}"))?;
    }
    Ok(json!({ "ok": true, "id": id }))
}

/// Optional offline CLI transcription fallback (`whisper-cli` + installed local model)
/// for Freefall 3-tier PTT fallback (configured STT -> local model -> OS fallback).
#[cfg(desktop)]
pub async fn try_transcribe_local_fallback(wav_bytes: &[u8]) -> Option<String> {
    let dir = local_speech_models_dir().ok()?;
    let model_path = ["ggml-large-v3-turbo-q5_0.bin", "ggml-small.bin"]
        .iter()
        .map(|f| dir.join(f))
        .find(|p| p.metadata().map(|m| m.len() > 1024).unwrap_or(false))?;
    let wav_tmp = std::env::temp_dir().join(format!("orbit-ptt-{}.wav", Uuid::new_v4().simple()));
    std::fs::write(&wav_tmp, wav_bytes).ok()?;
    let out = tokio::task::spawn_blocking(move || {
        let res = std::process::Command::new("whisper-cli")
            .args([
                "-m",
                &model_path.to_string_lossy(),
                "-f",
                &wav_tmp.to_string_lossy(),
                "-nt",
                "--no-prints",
            ])
            .output();
        let _ = std::fs::remove_file(&wav_tmp);
        res.ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
    })
    .await
    .ok()
    .flatten()?;
    let clean = clean_stt_transcript(&out);
    (!clean.is_empty()).then_some(clean)
}

#[tauri::command]
pub async fn speech_stop_speak() -> Result<(), String> {
    stop_local_tts()
}

/// Speaks a short Chinese/English summary using the configured TTS mode:
/// - `"off"` -> `{ mode: "off" }`
/// - `"system"` -> macOS native `say` (no key, instant interrupt) -> `{ mode: "system" }`
/// - `"volcengine"` -> Volcengine Seed-TTS V3 streaming PCM directly into CoreAudio on desktop
#[tauri::command]
pub async fn speech_speak(
    text: String,
    mode_override: Option<String>,
    voice_override: Option<String>,
    rate: Option<f64>,
) -> Result<Value, String> {
    let sentence: String = text.trim().chars().take(300).collect();
    if sentence.is_empty() {
        return Ok(json!({ "mode": "off" }));
    }
    let stored = read_stored();
    let mode = mode_override
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .or_else(|| stored.get("ttsMode").and_then(Value::as_str))
        .unwrap_or("off");
    if mode == "off" {
        return Ok(json!({ "mode": "off" }));
    }
    if mode == "system" {
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        {
            speak_with_rate(&sentence, rate.unwrap_or(1.0));
            return Ok(json!({ "mode": "system" }));
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        return Err("系统原生播报目前支持 macOS 与 Windows".into());
    }
    #[cfg(desktop)]
    {
        let _ = stop_local_tts();
        let my_gen = TTS_GEN.load(std::sync::atomic::Ordering::Acquire);
        let _guard = StreamTtsGuard::enter();
        match mode {
            "elevenlabs" => {
                stream_elevenlabs_tts_to_coreaudio(
                    &sentence,
                    voice_override.as_deref(),
                    rate.unwrap_or(1.0),
                    my_gen,
                )
                .await?;
            }
            "rime" => {
                stream_rime_tts_to_coreaudio(
                    &sentence,
                    voice_override.as_deref(),
                    rate.unwrap_or(1.0),
                    my_gen,
                )
                .await?;
            }
            _ => {
                stream_volcengine_tts_to_coreaudio(
                    &sentence,
                    voice_override.as_deref(),
                    rate.unwrap_or(1.0),
                    my_gen,
                )
                .await?;
            }
        }
        Ok(json!({ "mode": "streamed", "engine": mode }))
    }
    #[cfg(not(desktop))]
    {
        let _ = (rate, voice_override);
        Err("流式语音播报目前仅支持桌面端".into())
    }
}

/// List selectable character voices / personas for a Live or TTS engine:
/// - `"gemini"` -> 8 official Gemini Live voices (native Chinese + English)
/// - `"rime-prism"` -> 4 flagship Prism personas + Rime Coda voices (excluding `marielle` per Rime docs)
/// - `"rime"` -> curated Rime Coda speakers + live catalog from `users.rime.ai/data/voices/all-v2.json`
/// - `"elevenlabs"` -> live account voices from `GET /v1/voices` (cached 10 min) with curated premade fallback
/// - `"openai"` -> 8 official OpenAI Realtime voices
/// - `"volcengine"` -> Volcengine Seed-TTS 2.0 speakers
#[tauri::command]
pub async fn speech_list_voices(engine: String) -> Result<Value, String> {
    let eng = engine.trim().to_ascii_lowercase();
    let voices = match eng.as_str() {
        "gemini" | "gemini-live" | "gemini-duplex" => vec![
            json!({ "id": "Aoede", "label": "Aoede · 轻快自然女声", "description": "原生中英双语 · 温和松弛、最像真人聊天" }),
            json!({ "id": "Puck", "label": "Puck · 活泼俏皮男声", "description": "原生中英双语 · 语调轻快有活力" }),
            json!({ "id": "Kore", "label": "Kore · 沉稳干练女声", "description": "原生中英双语 · 清晰利落、适合办公操控" }),
            json!({ "id": "Zephyr", "label": "Zephyr · 明亮清透女声", "description": "原生中英双语 · 声线清脆有朝气" }),
            json!({ "id": "Charon", "label": "Charon · 理性磁性男声", "description": "原生中英双语 · 沉着稳重、讲解清晰" }),
            json!({ "id": "Fenrir", "label": "Fenrir · 热情表现力男声", "description": "原生中英双语 · 情绪饱满、互动感强" }),
            json!({ "id": "Leda", "label": "Leda · 温柔知性女声", "description": "原生中英双语 · 柔声细腻、陪伴感强" }),
            json!({ "id": "Orus", "label": "Orus · 稳重低沉男声", "description": "原生中英双语 · 低音质感、节奏沉稳" }),
        ],
        "openai" | "openai-realtime" => vec![
            json!({ "id": "coral", "label": "Coral · 温暖明快女声", "description": "自然拟人 · OpenAI Realtime 推荐" }),
            json!({ "id": "ballad", "label": "Ballad · 温柔叙事声线", "description": "柔和有情感 · 聊天陪伴感强" }),
            json!({ "id": "ash", "label": "Ash · 清爽干练男声", "description": "吐字清晰 · 效率执行感强" }),
            json!({ "id": "verse", "label": "Verse · 富有表现力声线", "description": "语调自然抑扬 · 适合交互对话" }),
            json!({ "id": "sage", "label": "Sage · 知性平和女声", "description": "耐心冷静 · 适合讲解与指路" }),
            json!({ "id": "alloy", "label": "Alloy · 均衡中性声线", "description": "经典平衡音色" }),
            json!({ "id": "echo", "label": "Echo · 柔和沉稳男声", "description": "低沉平稳" }),
            json!({ "id": "shimmer", "label": "Shimmer · 清亮柔和女声", "description": "温和明亮" }),
        ],
        "volcengine" => vec![
            json!({ "id": "zh_female_vv_uranus_bigtts", "label": "Vivi · 活泼自然女声", "description": "豆包 Seed-TTS 2.0 · 中英双语自然拟人" }),
            json!({ "id": "zh_female_xiaohe_uranus_bigtts", "label": "小禾 · 亲切甜美女声", "description": "豆包 Seed-TTS 2.0 · 温柔日常对话" }),
            json!({ "id": "zh_male_m191_uranus_bigtts", "label": "云舟 · 沉稳质感男声", "description": "豆包 Seed-TTS 2.0 · 清晰干练" }),
            json!({ "id": "zh_male_taocheng_uranus_bigtts", "label": "陶诚 · 温和阳光男声", "description": "豆包 Seed-TTS 2.0 · 自然亲和" }),
        ],
        "rime-prism" | "rime" => {
            let is_prism = eng == "rime-prism";
            let mut out = if is_prism {
                vec![
                    json!({ "id": "aurora", "label": "Aurora · 活力自然女声（Prism 精选）", "description": "自然气口与情绪 · 英语对话体验极佳" }),
                    json!({ "id": "astra", "label": "Astra · 温暖清晰女声（Prism 默认）", "description": "亲切清晰 · 响应顺滑" }),
                    json!({ "id": "brando", "label": "Brando · 沉稳磁感男声（Prism 精选）", "description": "低沉松弛 · 拟人度高" }),
                    json!({ "id": "wawona", "label": "Wawona · 柔和亲切声线（Prism 精选）", "description": "舒缓柔和 · 聊天感自然" }),
                    json!({ "id": "celeste", "label": "Celeste · 清新年轻女声（Coda）", "description": "美式自然口语 · 轻快流畅" }),
                ]
            } else {
                vec![
                    json!({ "id": "celeste", "label": "Celeste · 清新年轻女声（Coda 默认）", "description": "Rime Coda 旗舰模型 · 拟人度极高" }),
                    json!({ "id": "aurora", "label": "Aurora · 活力自然女声", "description": "Rime Coda · 自然流畅" }),
                    json!({ "id": "astra", "label": "Astra · 温暖清晰女声", "description": "Rime Coda · 亲切清晰" }),
                    json!({ "id": "brando", "label": "Brando · 沉稳磁感男声", "description": "Rime Coda · 磁性沉稳" }),
                    json!({ "id": "wawona", "label": "Wawona · 柔和亲切声线", "description": "Rime Coda · 柔和自然" }),
                ]
            };
            if let Some(extra) = fetch_rime_coda_voices_cached().await {
                let mut seen: std::collections::HashSet<String> = out
                    .iter()
                    .filter_map(|v| v.get("id").and_then(Value::as_str).map(ToOwned::to_owned))
                    .collect();
                for name in extra {
                    if is_prism && name.eq_ignore_ascii_case("marielle") {
                        continue;
                    }
                    if seen.insert(name.clone()) {
                        let mut chars = name.chars();
                        let display = match chars.next() {
                            Some(first) => format!("{}{}", first.to_uppercase(), chars.as_str()),
                            None => name.clone(),
                        };
                        out.push(json!({
                            "id": name,
                            "label": format!("{display} · Rime Coda 角色"),
                            "description": "Rime 官方 Coda 拟人声线（英语极佳）"
                        }));
                        if out.len() >= 48 {
                            break;
                        }
                    }
                }
            }
            out
        }
        "elevenlabs" | "elevenlabs-live" => fetch_elevenlabs_voices_cached().await,
        _ => vec![
            json!({ "id": "default", "label": "系统默认语音", "description": "跟随操作系统默认 TTS 语音" }),
        ],
    };
    Ok(json!({ "engine": eng, "voices": voices }))
}

async fn fetch_rime_coda_voices_cached() -> Option<Vec<String>> {
    use std::sync::{Mutex, OnceLock};
    type VoiceCache = Mutex<Option<(std::time::Instant, Vec<String>)>>;
    static CACHE: OnceLock<VoiceCache> = OnceLock::new();
    let slot = CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = slot.lock() {
        if let Some((at, ref list)) = *guard {
            if at.elapsed() < Duration::from_secs(600) {
                return Some(list.clone());
            }
        }
    }
    let resp = speech_http_client()
        .get("https://users.rime.ai/data/voices/all-v2.json")
        .timeout(Duration::from_secs(5))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let doc: Value = resp.json().await.ok()?;
    let list: Vec<String> = doc
        .pointer("/coda/eng")
        .and_then(Value::as_array)?
        .iter()
        .filter_map(Value::as_str)
        .map(ToOwned::to_owned)
        .collect();
    if !list.is_empty() {
        if let Ok(mut guard) = slot.lock() {
            *guard = Some((std::time::Instant::now(), list.clone()));
        }
    }
    Some(list)
}

async fn fetch_elevenlabs_voices_cached() -> Vec<Value> {
    use std::sync::{Mutex, OnceLock};
    type VoiceCache = Mutex<Option<(std::time::Instant, Vec<Value>)>>;
    static CACHE: OnceLock<VoiceCache> = OnceLock::new();
    let slot = CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = slot.lock() {
        if let Some((at, ref list)) = *guard {
            if at.elapsed() < Duration::from_secs(600) && !list.is_empty() {
                return list.clone();
            }
        }
    }
    if let Some(key) = any_provider_key("elevenlabs") {
        if let Ok(resp) = speech_http_client()
            .get("https://api.elevenlabs.io/v1/voices")
            .header("xi-api-key", &key)
            .timeout(Duration::from_secs(6))
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(doc) = resp.json::<Value>().await {
                    if let Some(arr) = doc.get("voices").and_then(Value::as_array) {
                        let mut list = Vec::new();
                        for v in arr.iter().take(60) {
                            let Some(id) = v.get("voice_id").and_then(Value::as_str) else { continue };
                            let name = v.get("name").and_then(Value::as_str).unwrap_or(id);
                            let cat = v.get("category").and_then(Value::as_str).unwrap_or("");
                            let labels = v.get("labels").and_then(Value::as_object);
                            let mut parts: Vec<String> = Vec::new();
                            if let Some(l) = labels {
                                for k in ["gender", "accent", "descriptive", "use_case"] {
                                    if let Some(val) = l.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()) {
                                        parts.push(val.to_string());
                                    }
                                }
                            }
                            if parts.is_empty() && !cat.is_empty() {
                                parts.push(cat.to_string());
                            }
                            let desc = if parts.is_empty() {
                                "ElevenLabs Flash v2.5 · 中英多语种超拟人".to_string()
                            } else {
                                format!("{} · Flash v2.5 中英多语种", parts.join(" · "))
                            };
                            list.push(json!({
                                "id": id,
                                "label": name,
                                "description": desc
                            }));
                        }
                        if !list.is_empty() {
                            if let Ok(mut guard) = slot.lock() {
                                *guard = Some((std::time::Instant::now(), list.clone()));
                            }
                            return list;
                        }
                    }
                }
            }
        }
    }
    vec![
        json!({ "id": "JBFqnCBsd6RMkjVDRZzb", "label": "George · 温暖英伦男声", "description": "ElevenLabs Flash v2.5 · 中英多语种自然拟人" }),
        json!({ "id": "21m00Tcm4TlvDq8ikWAM", "label": "Rachel · 柔和知性女声", "description": "ElevenLabs Flash v2.5 · 经典温暖声线" }),
        json!({ "id": "EXAVITQu4vr4xnSDxMaL", "label": "Sarah · 亲切自然女声", "description": "ElevenLabs Flash v2.5 · 对话感极强" }),
        json!({ "id": "IKne3meq5aSn9XLyUdCD", "label": "Charlie · 随性阳光男声", "description": "ElevenLabs Flash v2.5 · 轻松自然" }),
        json!({ "id": "cgSgspJ2msm6clMCkdW9", "label": "Jessica · 活泼表现力女声", "description": "ElevenLabs Flash v2.5 · 情绪丰富" }),
        json!({ "id": "TX3LPaxmHKxFdv7VOQHJ", "label": "Liam · 清爽年轻男声", "description": "ElevenLabs Flash v2.5 · 利落清晰" }),
    ]
}

/// Connectivity test for Settings: sends a tiny 0.3s silent 16kHz WAV through the
/// active STT backend so the user gets immediate confirmation that credentials &
/// resource IDs work without needing a live microphone.
#[tauri::command]
pub async fn speech_test(stt_mode: Option<String>) -> Result<Value, String> {
    let wav = build_silent_wav(16_000, 4_800);
    let b64 = base64::engine::general_purpose::STANDARD.encode(&wav);
    let started = std::time::Instant::now();
    let result = transcribe_audio(b64, Some("audio/wav".into()), stt_mode).await?;
    Ok(json!({
        "ok": true,
        "latencyMs": started.elapsed().as_millis() as u64,
        "transport": result.get("transport").cloned().unwrap_or(json!("unknown")),
        "noSpeech": result.get("noSpeech").cloned().unwrap_or(json!(true)),
    }))
}

fn build_silent_wav(sample_rate: u32, samples: u32) -> Vec<u8> {
    let data_bytes = samples * 2;
    let riff_size = 36 + data_bytes;
    let mut buf = Vec::with_capacity(44 + data_bytes as usize);
    buf.extend_from_slice(b"RIFF");
    buf.extend_from_slice(&riff_size.to_le_bytes());
    buf.extend_from_slice(b"WAVE");
    buf.extend_from_slice(b"fmt ");
    buf.extend_from_slice(&16u32.to_le_bytes());
    buf.extend_from_slice(&1u16.to_le_bytes()); // PCM
    buf.extend_from_slice(&1u16.to_le_bytes()); // mono
    buf.extend_from_slice(&sample_rate.to_le_bytes());
    buf.extend_from_slice(&(sample_rate * 2).to_le_bytes());
    buf.extend_from_slice(&2u16.to_le_bytes());
    buf.extend_from_slice(&16u16.to_le_bytes());
    buf.extend_from_slice(b"data");
    buf.extend_from_slice(&data_bytes.to_le_bytes());
    buf.resize(44 + data_bytes as usize, 0);
    buf
}

fn truncate(text: &str) -> String {
    if text.len() <= 400 {
        text.to_owned()
    } else {
        let mut cut = 400;
        while cut > 0 && !text.is_char_boundary(cut) {
            cut -= 1;
        }
        format!("{}…", &text[..cut])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn saved(stored: &Value, patch: Value) -> Value {
        let merged = merge(stored, &validate_patch(&patch).expect("patch should validate"));
        normalized(&merged)
    }

    fn refused(patch: Value) -> String {
        validate_patch(&patch).expect_err("patch should be refused")
    }

    #[test]
    fn an_empty_patch_changes_nothing() {
        let stored = normalized(&json!({"appid": "a1"}));
        assert_eq!(saved(&stored, json!({})), stored);
    }

    #[test]
    fn a_write_is_a_patch_so_one_field_cannot_delete_another() {
        let stored = normalized(&json!({"appid": "a1", "provider": "stepfun"}));
        let after = saved(&stored, json!({"model": "step-asr"}));
        assert_eq!(after["appid"], json!("a1"));
        assert_eq!(after["provider"], json!("stepfun"));
        assert_eq!(after["model"], json!("step-asr"));
    }

    #[test]
    fn null_clears_and_absence_keeps() {
        let stored = saved(&normalized(&json!({"appid": "a1", "uid": "me"})), json!({}));
        let cleared = saved(&stored, json!({"uid": null}));
        assert!(cleared.get("uid").is_none());
        assert_eq!(cleared["appid"], json!("a1"));
    }

    #[test]
    fn only_known_keys_survive_a_read() {
        let stored = normalized(&json!({"appid": "a1", "apiKey": "nope", "extra": true}));
        assert!(stored.get("apiKey").is_none());
        assert!(stored.get("extra").is_none());
    }

    #[test]
    fn configured_reflects_whether_any_transport_was_named() {
        assert_eq!(normalized(&Value::Null)["configured"], json!(false));
        assert_eq!(normalized(&json!({"transport": "openai-compat"}))["configured"], json!(true));
        assert_eq!(normalized(&json!({"transport": "ark-audio"}))["configured"], json!(true));
        assert_eq!(normalized(&json!({"appid": "a1"}))["configured"], json!(true));
        assert_eq!(normalized(&json!({"model": "step-asr"}))["configured"], json!(false));
    }

    #[test]
    fn new_v3_and_tts_fields_validate_cleanly() {
        let after = saved(
            &json!({}),
            json!({
                "transport": "volcengine-speech",
                "authMode": "api-key",
                "streaming": true,
                "ttsMode": "volcengine",
                "streamResourceId": "volc.seedasr.sauc.duration",
                "language": "zh"
            }),
        );
        assert_eq!(after["authMode"], json!("api-key"));
        assert_eq!(after["streaming"], json!(true));
        assert_eq!(after["ttsMode"], json!("volcengine"));
        assert_eq!(after["language"], json!("zh"));
    }

    #[test]
    fn an_unknown_transport_is_refused_by_name() {
        assert!(refused(json!({"transport": "websocket"})).contains("只支持"));
    }

    #[test]
    fn a_provider_id_is_a_key_in_auth_json_so_it_is_checked() {
        assert!(refused(json!({"provider": "has space"})).contains("只能包含"));
    }

    #[test]
    fn a_base_url_is_stored_without_its_trailing_slash() {
        let after = saved(&json!({}), json!({"baseUrl": "https://api.stepfun.com/v1/"}));
        assert_eq!(after["baseUrl"], json!("https://api.stepfun.com/v1"));
    }

    #[test]
    fn empty_strings_are_refused_because_null_is_how_you_clear() {
        assert!(refused(json!({"appid": "  "})).contains("传 null 表示清除"));
    }

    #[test]
    fn recorder_mimes_map_onto_api_format_names() {
        assert_eq!(audio_format("audio/mp4;codecs=aac"), "m4a");
        assert_eq!(audio_format("audio/webm;codecs=opus"), "webm");
        assert_eq!(audio_format("audio/wav"), "wav");
        assert_eq!(audio_format("audio/mpeg"), "mp3");
        assert_eq!(audio_format("audio/ogg"), "ogg");
    }

    #[test]
    fn an_unknown_audio_mime_falls_through_to_its_suffix() {
        assert_eq!(audio_format("audio/something-odd"), "something-odd");
        assert_eq!(audio_format(""), "");
    }

    #[test]
    fn error_bodies_are_truncated_on_a_char_boundary() {
        let cut = truncate(&"汉".repeat(500));
        assert!(cut.len() <= 404, "truncated body must stay small: {}", cut.len());
        assert!(cut.ends_with('…'));
        assert!(std::str::from_utf8(cut.as_bytes()).is_ok());
        assert_eq!(truncate("short"), "short");
    }

    #[test]
    fn sauc_v3_frames_round_trip_partial_final_and_error() {
        use flate2::{write::GzEncoder, Compression};
        use std::io::Write;

        let encoded = encode_sauc_frame(0x01, 0x00, 0x01, br#"{"hello":"world"}"#).expect("encode");
        assert_eq!(encoded[0], 0x11);
        assert_eq!(encoded[1], 0x10);
        assert_eq!(encoded[2], 0x11);

        // Simulate a server full response with positive seq (flags=0x01) + gzip JSON
        let body = r#"{"result":{"text":"打开计算器","utterances":[{"definite":false}]}}"#.as_bytes();
        let mut gz = GzEncoder::new(Vec::new(), Compression::fast());
        gz.write_all(body).unwrap();
        let comp = gz.finish().unwrap();
        let mut server = vec![0x11, 0x91, 0x11, 0x00];
        server.extend_from_slice(&1u32.to_be_bytes()); // seq = 1
        server.extend_from_slice(&(comp.len() as u32).to_be_bytes());
        server.extend_from_slice(&comp);
        assert_eq!(
            decode_sauc_frame(&server).unwrap(),
            SaucServerFrame::Result { text: "打开计算器".into(), definite: false, is_last: false }
        );

        // Final frame (flags=0x03: has seq + last packet)
        server[1] = 0x93;
        assert_eq!(
            decode_sauc_frame(&server).unwrap(),
            SaucServerFrame::Result { text: "打开计算器".into(), definite: true, is_last: true }
        );

        // Error frame (msg_type = 0x0f, plain text)
        let msg = b"invalid resource";
        let mut err = vec![0x11, 0xf0, 0x00, 0x00];
        err.extend_from_slice(&45000001u32.to_be_bytes());
        err.extend_from_slice(&(msg.len() as u32).to_be_bytes());
        err.extend_from_slice(msg);
        assert_eq!(
            decode_sauc_frame(&err).unwrap(),
            SaucServerFrame::Error { code: 45000001, message: "invalid resource".into() }
        );
    }

    #[test]
    fn loopback_detection_allows_local_whisper_without_key() {
        assert!(is_loopback_url("http://127.0.0.1:8178/v1"));
        assert!(is_loopback_url("http://localhost:8178/v1"));
        assert!(is_loopback_url("http://[::1]:8178/v1"));
        assert!(!is_loopback_url("https://api.openai.com/v1"));
    }

    #[test]
    fn clean_stt_drops_silence_hallucinations_but_keeps_real_commands() {
        assert_eq!(clean_stt_transcript("空。"), "");
        assert_eq!(clean_stt_transcript("空"), "");
        assert_eq!(clean_stt_transcript("[SILENCE]"), "");
        assert_eq!(clean_stt_transcript("[BLANK_AUDIO]"), "");
        assert_eq!(clean_stt_transcript("嗯。"), "");
        assert_eq!(clean_stt_transcript("停"), "停");
        assert_eq!(clean_stt_transcript("关闭计算器。"), "关闭计算器。");
    }

    #[test]
    fn elevenlabs_and_rime_modes_validate_and_align_odd_pcm_chunks() {
        let el = saved(
            &json!({}),
            json!({ "transport": "elevenlabs-scribe", "ttsMode": "elevenlabs" }),
        );
        assert_eq!(el["transport"], json!("elevenlabs-scribe"));
        assert_eq!(el["ttsMode"], json!("elevenlabs"));
        let rime = saved(&json!({}), json!({ "ttsMode": "rime" }));
        assert_eq!(rime["ttsMode"], json!("rime"));

        let mut rem = None;
        let a = align_pcm16_chunk(&mut rem, &[1, 2, 3]);
        assert_eq!(a, vec![1, 2]);
        assert_eq!(rem, Some(3));
        let b = align_pcm16_chunk(&mut rem, &[4, 5, 6]);
        assert_eq!(b, vec![3, 4, 5, 6]);
        assert_eq!(rem, None);
    }
}
