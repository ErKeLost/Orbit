//! Provider catalogues: the models a configured provider exposes, the metadata
//! normalisation that turns every vendor's shape into one, and the writes into
//! Pi's own `models.json` / `auth.json`.
use serde_json::{json, Value};
use std::{
    fs,
    path::PathBuf,
    time::Duration,
};
use tauri::AppHandle;

use crate::bridge::{
    agent_dir, home_dir, read_json_file, settings_path, write_private_json, RuntimePaths,
};

fn valid_provider_id(provider: &str) -> bool {
    !provider.is_empty()
        && provider
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.'))
}

fn complete_model_cost(model: &mut Value) -> usize {
    let Some(cost) = model.get_mut("cost").and_then(Value::as_object_mut) else {
        return 0;
    };
    let mut changed = 0;
    for field in ["input", "output", "cacheRead", "cacheWrite"] {
        if !cost.contains_key(field) {
            cost.insert(field.into(), Value::from(0.0));
            changed += 1;
        }
    }
    if let Some(tiers) = cost.get_mut("tiers").and_then(Value::as_array_mut) {
        for tier in tiers {
            let Some(tier) = tier.as_object_mut() else {
                continue;
            };
            for field in ["input", "output", "cacheRead", "cacheWrite"] {
                if !tier.contains_key(field) {
                    tier.insert(field.into(), Value::from(0.0));
                    changed += 1;
                }
            }
        }
    }
    changed
}

pub(crate) fn repair_custom_model_costs(dir: &std::path::Path) -> Result<usize, String> {
    let path = dir.join("models.json");
    if !path.exists() {
        return Ok(0);
    }
    let mut config = read_json_file(path.clone(), "Pi models.json")?;
    let mut changed = 0;
    if let Some(providers) = config.get_mut("providers").and_then(Value::as_object_mut) {
        for provider in providers.values_mut() {
            if let Some(models) = provider.get_mut("models").and_then(Value::as_array_mut) {
                for model in models {
                    changed += complete_model_cost(model);
                }
            }
        }
    }
    if changed > 0 {
        let backup = dir.join("models.json.pi-gui.bak");
        if !backup.exists() {
            fs::copy(&path, backup).map_err(|e| format!("备份 Pi models.json 失败：{e}"))?;
        }
        fs::write(
            &path,
            serde_json::to_string_pretty(&config).map_err(|e| e.to_string())? + "\n",
        )
        .map_err(|e| format!("写入 Pi models.json 失败：{e}"))?;
    }
    Ok(changed)
}

async fn fetch_model_catalog(
    base_url: &str,
    models_url: Option<&str>,
    api_key: &str,
    api: &str,
    auth_header: bool,
) -> Result<Value, String> {
    let base_url = base_url.trim_end_matches('/');
    if !(base_url.starts_with("https://") || base_url.starts_with("http://")) {
        return Err("Base URL 必须是 HTTP(S) 地址".into());
    }
    let endpoint = models_url
        .filter(|value| !value.trim().is_empty())
        .map(|value| value.trim().to_string())
        .unwrap_or_else(|| format!("{base_url}/models"));
    if !(endpoint.starts_with("https://") || endpoint.starts_with("http://")) {
        return Err("模型列表接口必须是 HTTP(S) 地址".into());
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| e.to_string())?;
    let request = client.get(endpoint);
    let request = if api_key.is_empty() || !auth_header {
        request
    } else if api == "anthropic-messages" {
        request
            .header("x-api-key", api_key)
            .header("anthropic-version", "2023-06-01")
    } else {
        request.bearer_auth(api_key)
    };
    let response = request
        .send()
        .await
        .map_err(|e| format!("模型目录请求失败：{e}"))?
        .error_for_status()
        .map_err(|e| format!("模型目录返回错误：{e}"))?;
    response
        .json::<Value>()
        .await
        .map_err(|e| format!("模型目录响应不是有效 JSON：{e}"))
}

// ==================== 模型元数据归一化 ====================
// Provider metadata is authoritative. Catalogs fill missing fields before generic fallbacks.
const THINKING_LEVELS: [&str; 7] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

type ThinkingLevelMap = serde_json::Map<String, Value>;

#[derive(Default)]
struct ModelMeta {
    name: Option<String>,
    context_window: Option<u64>,
    max_output_tokens: Option<u64>,
    input_modalities: Option<Vec<String>>,
    output_modalities: Option<Vec<String>>,
    reasoning: Option<bool>,
    thinking_levels: Option<ThinkingLevelMap>,
    pricing: Option<serde_json::Map<String, Value>>,
}

fn meta_strings(value: Option<&Value>) -> Option<Vec<String>> {
    let items = value?.as_array().map(|items| {
        items
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect::<Vec<_>>()
    })?;
    (!items.is_empty()).then_some(items)
}

/// 十进制字面量精确移位："0.0000001" ×1e6 → 0.1（f64 乘法会产生 0.09999999999999999）。
/// 返回 None 表示不是纯十进制字面量，调用方回退到 parse + 乘法。
fn decimal_scaled(text: &str, places: usize) -> Option<f64> {
    let text = text.trim();
    let (negative, text) = match text.strip_prefix('-') {
        Some(rest) => (true, rest),
        None => (false, text),
    };
    let (int_part, frac_part) = match text.split_once('.') {
        Some((int_part, frac_part)) => (int_part, frac_part),
        None => (text, ""),
    };
    if !int_part
        .bytes()
        .chain(frac_part.bytes())
        .all(|byte| byte.is_ascii_digit())
        || int_part.is_empty() && frac_part.is_empty()
    {
        return None;
    }
    let mut digits = String::with_capacity(int_part.len() + frac_part.len() + places);
    digits.push_str(int_part);
    digits.push_str(frac_part);
    let point = int_part.len() + places;
    while digits.len() < point {
        digits.push('0');
    }
    let value = if point >= digits.len() {
        digits.parse::<f64>().ok()?
    } else {
        let (head, tail) = digits.split_at(point);
        format!("{head}.{tail}").parse::<f64>().ok()?
    };
    Some(if negative { -value } else { value })
}

/// OpenRouter per-token prices → USD per million tokens.
fn meta_pricing(
    pricing: &Value,
    rates: &[(&str, &str)],
) -> Option<serde_json::Map<String, Value>> {
    let object = pricing.as_object()?;
    let mut cost = serde_json::Map::from_iter(
        ["input", "output", "cacheRead", "cacheWrite"]
            .map(|field| (field.to_string(), Value::from(0.0))),
    );
    let mut known = false;
    for (source, target) in rates {
        let Some(raw) = object.get(*source) else {
            continue;
        };
        let value = match raw {
            Value::Number(number) => number.as_f64().map(|value| value * 1_000_000.0),
            Value::String(text) => decimal_scaled(text, 6)
                .or_else(|| text.parse::<f64>().ok().map(|value| value * 1_000_000.0)),
            _ => None,
        };
        if let Some(value) = value {
            cost.insert((*target).to_string(), Value::from(value));
            known = true;
        }
    }
    known.then_some(cost)
}

/// 目录条目里的模态字段：OpenRouter 用 architecture.{dir}_modalities，
/// 部分目录用顶层 {dir}_modalities 或 modalities.{dir}。
fn meta_modalities(item: &Value, direction: &str) -> Option<Vec<String>> {
    meta_strings(
        item.get("architecture")
            .and_then(|value| value.get(format!("{direction}_modalities"))),
    )
    .or_else(|| meta_strings(item.get(format!("{direction}_modalities"))))
    .or_else(|| {
        meta_strings(
            item.get("modalities")
                .and_then(|value| value.get(direction)),
        )
    })
}

/// capability_tags（部分中转站只提供 tags）推导模态。
fn meta_modalities_from_tags(item: &Value, direction: &str) -> Option<Vec<String>> {
    let tags = meta_strings(item.get("capability_tags"))?;
    let mut modalities = Vec::new();
    if tags
        .iter()
        .any(|tag| matches!(tag.as_str(), "chat" | "text" | "completion"))
    {
        modalities.push("text".to_string());
    }
    let image = if direction == "input" {
        tags.iter()
            .any(|tag| matches!(tag.as_str(), "vision" | "image" | "image_input"))
    } else {
        tags.iter().any(|tag| tag == "image_generation")
    };
    if image {
        modalities.push("image".to_string());
    }
    (!modalities.is_empty()).then_some(modalities)
}

/// A provider allowlist is complete. Null disables Pi's implicit levels.
fn advertised_thinking_levels(levels: impl Iterator<Item = String>) -> Option<ThinkingLevelMap> {
    let mut map = ThinkingLevelMap::new();
    for wire in levels {
        let level = if wire == "none" { "off" } else { wire.as_str() };
        if THINKING_LEVELS.contains(&level) {
            map.insert(level.to_owned(), json!(wire));
        }
    }
    if map.is_empty() {
        return None;
    }
    for level in THINKING_LEVELS {
        map.entry(level.to_owned()).or_insert(Value::Null);
    }
    Some(map)
}

/// provider 目录条目 → 规范元数据。
fn normalize_provider_model(item: &Value) -> ModelMeta {
    let mut meta = ModelMeta {
        name: item
            .get("name")
            .or_else(|| item.get("display_name"))
            .and_then(Value::as_str)
            .map(str::to_string),
        context_window: item
            .get("context_length")
            .or_else(|| item.get("context_window"))
            .or_else(|| item.get("max_input_tokens"))
            .and_then(Value::as_u64),
        max_output_tokens: item
            .get("max_output_tokens")
            .or_else(|| item.get("max_tokens"))
            .and_then(Value::as_u64),
        input_modalities: meta_modalities(item, "input")
            .or_else(|| meta_strings(item.get("modalities").and_then(|value| value.get("input"))))
            .or_else(|| meta_modalities_from_tags(item, "input")),
        output_modalities: meta_modalities(item, "output")
            .or_else(|| meta_modalities_from_tags(item, "output")),
        reasoning: item.get("reasoning").and_then(Value::as_bool),
        thinking_levels: None,
        pricing: item.get("pricing").and_then(|pricing| {
            meta_pricing(
                pricing,
                &[
                    ("prompt", "input"),
                    ("completion", "output"),
                    ("input_cache_read", "cacheRead"),
                    ("input_cache_write", "cacheWrite"),
                ],
            )
        }),
    };
    if meta.reasoning != Some(false) {
        meta.thinking_levels = item["thinkingLevelMap"].as_object().and_then(|levels| {
            let levels: ThinkingLevelMap = levels.iter()
                .filter(|(level, wire)| THINKING_LEVELS.contains(&level.as_str()) && (wire.is_string() || wire.is_null()))
                .map(|(level, wire)| (level.clone(), wire.clone()))
                .collect();
            (!levels.is_empty()).then_some(levels)
        }).or_else(|| {
            let advertised = meta_strings(item["reasoning"].get("supported_efforts"))
                .or_else(|| {
                    item["supported_reasoning_levels"].as_array().map(|levels| {
                        levels.iter()
                            .filter_map(|entry| entry.get("effort").or(Some(entry)).and_then(Value::as_str))
                            .map(str::to_owned)
                            .collect()
                    })
                })?;
            advertised_thinking_levels(advertised.into_iter())
        });
        if meta.thinking_levels.is_some() {
            meta.reasoning = Some(true);
        }
    }
    meta
}

impl ModelMeta {
    fn to_json(&self) -> Value {
        let mut value = serde_json::Map::new();
        if let Some(name) = &self.name {
            value.insert("name".into(), Value::from(name.as_str()));
        }
        if let Some(context_window) = self.context_window {
            value.insert("context_window".into(), Value::from(context_window));
        }
        if let Some(max_output_tokens) = self.max_output_tokens {
            value.insert("max_output_tokens".into(), Value::from(max_output_tokens));
        }
        if let Some(inputs) = &self.input_modalities {
            value.insert("input_modalities".into(), json!(inputs));
        }
        if let Some(outputs) = &self.output_modalities {
            value.insert("output_modalities".into(), json!(outputs));
        }
        if let Some(reasoning) = self.reasoning {
            value.insert("reasoning".into(), Value::from(reasoning));
        }
        if let Some(levels) = &self.thinking_levels {
            value.insert("thinking_levels".into(), Value::Object(levels.clone()));
        }
        if let Some(pricing) = &self.pricing {
            value.insert("pricing".into(), Value::Object(pricing.clone()));
        }
        Value::Object(value)
    }
}

fn normalized_identifier(value: &str) -> String {
    value
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|character| character.to_ascii_lowercase())
        .collect()
}

/// The packaged catalog is static for the lifetime of Orbit. Failed loads can be retried.
static PI_CATALOG: tokio::sync::OnceCell<Vec<Value>> = tokio::sync::OnceCell::const_new();

async fn pi_catalog(app: AppHandle) -> Result<&'static [Value], String> {
    PI_CATALOG.get_or_try_init(|| async move {
        match crate::provider_auth::query(app, "builtin-catalog", None).await? {
            Value::Array(models) if !models.is_empty() => Ok(models),
            _ => Err("Pi 内置模型目录不可用，请更新 Orbit 的 Pi runtime".into()),
        }
    }).await.map(Vec::as_slice)
}

fn pi_catalog_model<'a>(catalog: &'a [Value], provider: &str, api: &str, item: &Value) -> Option<&'a Value> {
    let id = item["id"].as_str()?;
    let kind = match item["type"].as_str() {
        Some("image" | "classifier" | "embedding" | "audio" | "video") => item["type"].as_str()?,
        _ => "chat",
    };
    let matching_kind = |entry: &&Value| entry["type"] == kind;
    let owner = item["owned_by"].as_str();
    let namespace = id.split_once('/').map(|(prefix, _)| prefix);
    let api_provider = match api {
        "openai-responses" | "openai-completions" => Some("openai"),
        "azure-openai-responses" => Some("azure"),
        "anthropic-messages" => Some("anthropic"),
        "google-generative-ai" => Some("google"),
        "mistral-conversations" => Some("mistral"),
        _ => None,
    };
    let short_id = id.rsplit('/').next().unwrap_or(id);
    for identity in [Some(provider), owner, namespace, api_provider].into_iter().flatten() {
        let identity = normalized_identifier(identity);
        if let Some(entry) = catalog.iter().filter(matching_kind).find(|entry| {
            (entry["id"] == id || entry["id"] == short_id)
                && entry["provider"].as_str().is_some_and(|name| normalized_identifier(name) == identity)
        }) {
            return Some(entry);
        }
    }
    let mut exact = catalog.iter().filter(matching_kind).filter(|entry| entry["id"] == id);
    if let Some(first) = exact.next() {
        // Shared IDs can have different token limits on different services.
        let fields = ["context_window", "max_output_tokens", "input_modalities", "output_modalities", "reasoning", "thinking_levels"];
        return exact.all(|entry| fields.iter().all(|&field| entry[field] == first[field])).then_some(first);
    }
    // Some gateways publish an alias ID alongside the full upstream display name.
    let owner = normalized_identifier(owner?);
    let name = normalized_identifier(item["display_name"].as_str().or_else(|| item["name"].as_str())?);
    if name.is_empty() {
        return None;
    }
    let mut aliases = catalog.iter().filter(matching_kind).filter(|entry| {
        entry["provider"].as_str().is_some_and(|provider| normalized_identifier(provider) == owner)
            && entry["name"].as_str().is_some_and(|display| normalized_identifier(display) == name)
    });
    let first = aliases.next()?;
    aliases.next().is_none().then_some(first)
}

#[derive(Default)]
struct CatalogDefaults<'a> {
    context_window: Option<u64>,
    pi: Option<&'a [Value]>,
}

async fn normalized_model_catalog(
    provider: &str,
    base_url: &str,
    models_url: Option<&str>,
    api_key: &str,
    api: &str,
    auth_header: bool,
    defaults: CatalogDefaults<'_>,
) -> Result<Value, String> {
    let raw = fetch_model_catalog(base_url, models_url, api_key, api, auth_header).await?;
    Ok(normalize_catalog(&raw, provider, api, defaults.context_window, defaults.pi))
}

fn reported_efforts(map: &Value) -> Option<Value> {
    let map = map.as_object()?;
    Some(json!(THINKING_LEVELS.into_iter().filter(|level| {
        map.get(*level).is_some_and(Value::is_string)
    }).collect::<Vec<_>>()))
}

pub(crate) fn normalize_catalog(
    raw: &Value,
    provider: &str,
    api: &str,
    context_window: Option<u64>,
    pi: Option<&[Value]>,
) -> Value {
    let Some(items) = raw.get("data").and_then(Value::as_array) else {
        return raw.clone();
    };
    let mut pi_matched = 0;
    let mut data = Vec::with_capacity(items.len());
    for item in items {
        let Some(id) = item.get("id").and_then(Value::as_str).filter(|id| !id.trim().is_empty()) else {
            continue;
        };
        let mut meta = normalize_provider_model(item);
        meta.context_window = meta.context_window.filter(|&value| value > 0);
        meta.max_output_tokens = meta.max_output_tokens.filter(|&value| value > 0);
        let mut entry = meta.to_json();
        if let Some(builtin) = pi.and_then(|catalog| pi_catalog_model(catalog, provider, api, item)) {
            for field in ["name", "context_window", "max_output_tokens", "input_modalities", "output_modalities", "reasoning"] {
                if entry.get(field).is_none() {
                    if let Some(value) = builtin.get(field) {
                        entry[field] = value.clone();
                    }
                }
            }
            if entry["reasoning"] == true && builtin["reasoning"] == true && entry.get("thinking_levels").is_none() {
                for field in ["thinking_levels", "effort_levels"] {
                    if let Some(value) = builtin.get(field) {
                        entry[field] = value.clone();
                    }
                }
            }
            pi_matched += 1;
        }
        if entry.get("context_window").is_none() {
            entry["context_window"] = json!(context_window.unwrap_or(128000));
        }
        entry["id"] = json!(id);
        if let Some(kind) = item["type"].as_str().filter(|kind| matches!(*kind, "chat" | "image")) {
            entry["type"] = json!(kind);
        }
        if provider == crate::magpie::PROVIDER_ID {
            let anthropic = item["native_endpoints"].as_array().is_some_and(|endpoints| endpoints.iter().any(|endpoint| endpoint == "/v1/messages") && !endpoints.iter().any(|endpoint| endpoint == "/v1/responses"));
            if let Some(levels) = crate::magpie::thinking_levels(item, anthropic) { entry["thinking_levels"] = levels; }
        }
        if entry["reasoning"] == false {
            entry["effort_levels"] = json!([]);
        } else if entry.get("effort_levels").is_none() {
            if let Some(levels) = reported_efforts(&entry["thinking_levels"]) {
                entry["effort_levels"] = levels;
            }
        }
        entry["raw"] = item.clone();
        data.push(entry);
    }
    json!({"object": "list", "data": data, "piMatched": pi_matched})
}

/// 规范条目 → Pi models.json 模型条目（sync 用）。Pi 会据此驱动上下文窗口与 token 预算。
pub(crate) fn pi_model_from_meta(entry: &Value, provider: &str, provider_base_url: Option<&str>) -> Option<Value> {
    let id = entry.get("id").and_then(Value::as_str)?.to_string();
    let mut model = json!({"id": id});
    for (source, target) in [("type", "type"), ("output_modalities", "outputModalities")] {
        if let Some(value) = entry.get(source) {
            model[target] = value.clone();
        }
    }
    if let Some(name) = entry.get("name").and_then(Value::as_str).filter(|name| !name.is_empty()) {
        model["name"] = Value::from(name);
    }
    let input = entry
        .get("input_modalities")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .filter(|value| *value == "text" || *value == "image")
                .map(Value::from)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    if !input.is_empty() {
        model["input"] = Value::Array(input);
    }
    if let Some(context) = entry
        .get("context_window")
        .and_then(Value::as_u64)
        .filter(|value| *value > 0)
    {
        model["contextWindow"] = Value::from(context);
    }
    if let Some(max_tokens) = entry
        .get("max_output_tokens")
        .and_then(Value::as_u64)
        .filter(|value| *value > 0)
    {
        model["maxTokens"] = Value::from(max_tokens);
    }
    if let Some(reasoning) = entry.get("reasoning").and_then(Value::as_bool) {
        model["reasoning"] = Value::from(reasoning);
    }
    if let Some(levels) = entry.get("thinking_levels").and_then(Value::as_object) {
        model["reasoning"] = Value::from(true);
        model["thinkingLevelMap"] = Value::Object(levels.clone());
    }
    if let Some(pricing) = entry.get("pricing").and_then(Value::as_object) {
        let mut cost = serde_json::Map::from_iter(
            ["input", "output", "cacheRead", "cacheWrite"]
                .map(|field| (field.to_string(), Value::from(0.0))),
        );
        for (key, value) in pricing {
            cost.insert(key.clone(), value.clone());
        }
        model["cost"] = Value::Object(cost);
    }
    if provider == crate::magpie::PROVIDER_ID {
        crate::magpie::apply_transport(&mut model, &entry["raw"], provider_base_url);
    }
    Some(model)
}

fn provider_store_path(dir: &std::path::Path) -> PathBuf {
    dir.join("pi-gui-providers.json")
}

pub(crate) fn load_provider_store(dir: &std::path::Path) -> Result<Value, String> {
    let path = provider_store_path(dir);
    if path.exists() {
        read_json_file(path, "Orbit Provider 配置")
    } else {
        Ok(json!({"providers": {}}))
    }
}

pub(crate) fn write_provider_store(dir: &std::path::Path, store: &Value) -> Result<(), String> {
    // Old Orbit versions duplicated keys here. Every new write removes those
    // copies; auth.json is the only credential source.
    let mut store = store.clone();
    if let Some(entries) = store["providers"].as_object_mut() {
        for entry in entries.values_mut().filter_map(Value::as_object_mut) { entry.remove("apiKey"); }
    }
    write_private_json(&provider_store_path(dir), &store)
}

/// Write, or clear, one provider's key in Pi's `auth.json`.
///
/// The location, the entry shape and the file mode are one decision, so they
/// live in one function: the Providers page and the image page both store keys
/// here, and neither should be able to disagree with the other about what Pi
/// will later read.
///
/// `None` or blank deletes the entry. Callers that mean "leave it alone" say so
/// themselves — `save_provider` does, because clearing a key there is what
/// deleting the provider is for.
pub(crate) fn store_provider_api_key(provider: &str, api_key: Option<&str>) -> Result<(), String> {
    let dir = agent_dir()?;
    store_provider_api_key_in(&dir, provider, api_key)
}

fn ensure_api_key_editable(auth: &Value, provider: &str) -> Result<(), String> {
    if auth_type(auth, provider) == Some("oauth") {
        return Err("该 Provider 已使用 OAuth 订阅登录；请先在「订阅与账户」中退出，再改用 API Key".into());
    }
    Ok(())
}

fn store_provider_api_key_in(dir: &std::path::Path, provider: &str, api_key: Option<&str>) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|e| format!("无法创建 Pi 配置目录：{e}"))?;
    let auth_path = dir.join("auth.json");
    // Pi's proper-lockfile uses this same directory. Respect its lock so an
    // API-key save cannot erase a simultaneous OAuth refresh for another id.
    let lock_path = dir.join("auth.json.lock");
    let mut acquired = false;
    for _ in 0..100 {
        match fs::create_dir(&lock_path) {
            Ok(()) => { acquired = true; break; }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => std::thread::sleep(Duration::from_millis(20)),
            Err(error) => return Err(format!("无法锁定 Pi 凭据文件：{error}")),
        }
    }
    if !acquired { return Err("Pi 正在更新凭据，请稍后重试".into()); }
    struct CredentialLock(PathBuf);
    impl Drop for CredentialLock { fn drop(&mut self) { let _ = fs::remove_dir(&self.0); } }
    let _lock = CredentialLock(lock_path);
    let mut auth = if auth_path.exists() {
        read_json_file(auth_path.clone(), "Pi auth.json")?
    } else {
        json!({})
    };
    if !auth.is_object() { return Err("Pi auth.json 不是对象".into()); }
    ensure_api_key_editable(&auth, provider)?;
    match api_key.map(str::trim).filter(|key| !key.is_empty()) {
        Some(key) if crate::secrets::is_reference(key) => {
            let resolved = crate::secrets::resolve(key)?;
            crate::secrets::remember_ref(dir, provider, key)?;
            auth[provider] = json!({"type":"api_key","key":resolved});
        }
        Some(key) => {
            crate::secrets::forget_ref(dir, provider)?;
            auth[provider] = json!({"type":"api_key","key":key});
        }
        None => {
            let _ = crate::secrets::forget_ref(dir, provider);
            let Some(object) = auth.as_object_mut() else {
                return Err("Pi auth.json 不是对象".into());
            };
            object.remove(provider);
        }
    }
    write_private_json(&auth_path, &auth)
}

pub(crate) fn stored_api_key(auth: &Value, provider: &str) -> Option<String> {
    auth.get(provider)
        .and_then(|item| item.get("key"))
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
}

fn auth_type<'a>(auth: &'a Value, provider: &str) -> Option<&'a str> {
    auth.get(provider)
        .and_then(|entry| entry.get("type"))
        .and_then(Value::as_str)
}

fn supported_api(api: &str) -> bool {
    matches!(
        api,
        "openai-completions"
            | "openai-responses"
            | "anthropic-messages"
            | "google-generative-ai"
            | "azure-openai-responses"
            | "mistral-conversations"
    )
}

#[tauri::command]
pub async fn discover(app: AppHandle) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let home = home_dir()?;
        let runtime = RuntimePaths::resolve(&app, &home)?;
        let mut discovery = runtime.diagnostics(&home);
        #[cfg(desktop)]
        {
            let mut owners = match crate::session_worktrees::project_owners() {
                Ok(owners) => owners,
                Err(error) => {
                    log::warn!("无法读取工作树项目归属：{error}");
                    Vec::new()
                }
            };
            if let Ok(base) = crate::shadow_v3::app_base(&app) {
                owners.extend(crate::shadow_v3::project_owners(&base));
            }
            discovery["worktreeProjects"] = json!(owners);
        }
        Ok(discovery)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Read the actual Pi model registry, including globally configured extensions.
#[cfg(desktop)]
fn runtime_catalog(app: &AppHandle) -> Result<RuntimeCatalog, String> {
    let cwd = tempfile::tempdir().map_err(|error| error.to_string())?;
    let runtime = RuntimePaths::resolve(app, cwd.path())?;
    read_runtime_catalog(&runtime, cwd.path(), true)
}

type RuntimeCatalog = std::collections::BTreeMap<String, Vec<Value>>;

#[cfg(desktop)]
pub(crate) fn read_runtime_catalog(runtime: &RuntimePaths, cwd: &std::path::Path, extensions: bool) -> Result<RuntimeCatalog, String> {
    use std::io::{Seek, Write};
    use std::process::Stdio;

    let mut input = tempfile::tempfile().map_err(|error| error.to_string())?;
    input.write_all(b"{\"id\":\"orbit-catalog\",\"type\":\"get_available_models\"}\n")
        .and_then(|()| input.rewind()).map_err(|error| error.to_string())?;
    let mut command = runtime.command();
    if extensions { command.args(&runtime.launch_args); } else { command.arg("--no-extensions"); }
    command.current_dir(cwd).args(["--mode", "rpc", "--offline", "--no-session", "--no-tools", "--no-skills", "--no-context-files"]);
    command.env("NODE_PATH", &runtime.node_modules);
    let output = crate::channels::cli_process::run_command_with_stdin(&mut command, Stdio::from(input), Duration::from_secs(12))?;
    if output.timed_out { return Err("读取 Pi 运行时模型目录超时".into()); }
    parse_runtime_catalog(&output.stdout)
}

#[cfg(any(desktop, test))]
fn parse_runtime_catalog(stdout: &str) -> Result<RuntimeCatalog, String> {
    let response = stdout.lines().filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .find(|line| line["id"] == "orbit-catalog" && line["type"] == "response"
            && line["command"] == "get_available_models" && line["success"] == true);
    let models = response.as_ref().and_then(|value| value["data"]["models"].as_array())
        .ok_or("Pi 没有返回运行时模型目录，请检查扩展是否已加载")?;
    let mut catalog = RuntimeCatalog::new();
    for model in models {
        let Some(provider) = model["provider"].as_str().filter(|id| valid_provider_id(id)) else { continue };
        let Some(id) = model["id"].as_str().filter(|id| !id.is_empty()) else { continue };
        let entries = catalog.entry(provider.to_owned()).or_default();
        if entries.iter().any(|entry| entry["id"] == id) { continue; }
        // Return model metadata only. Extension models can carry headers or credentials.
        let mut display = model_catalog_display(model, &Value::Null);
        display["type"] = json!("chat");
        display["output_modalities"] = json!(["text"]);
        entries.push(display);
    }
    Ok(catalog)
}

async fn get_runtime_catalog(app: AppHandle) -> Result<RuntimeCatalog, String> {
    #[cfg(desktop)]
    { tauri::async_runtime::spawn_blocking(move || runtime_catalog(&app)).await.map_err(|error| error.to_string())? }
    #[cfg(not(desktop))]
    { let _ = app; Ok(RuntimeCatalog::new()) }
}

/// Query the OpenAI-compatible provider catalog configured in Pi's own files.
/// The API key is read and used only inside this process and is never returned.
#[tauri::command]
pub async fn list_provider_models(app: AppHandle, provider: String) -> Result<Value, String> {
    list_provider_models_with_overrides(app, provider, true).await
}

async fn list_provider_models_with_overrides(app: AppHandle, provider: String, apply_overrides: bool) -> Result<Value, String> {
    let dir = agent_dir()?;
    let models = read_json_file(dir.join("models.json"), "Pi models.json").unwrap_or_else(|_| json!({"providers": {}}));
    let auth = read_json_file(dir.join("auth.json"), "Pi auth.json").unwrap_or_else(|_| json!({}));
    if auth_type(&auth, &provider) == Some("oauth")
        || models["providers"][&provider]["baseUrl"].as_str().is_none()
    {
        return crate::provider_auth::query(app, "catalog", Some(provider)).await;
    }
    let provider_config = models
        .get("providers")
        .and_then(|items| items.get(&provider))
        .ok_or_else(|| format!("Pi 未配置 provider：{provider}"))?;
    let base_url = provider_config
        .get("baseUrl")
        .and_then(Value::as_str)
        .ok_or("该 provider 没有 baseUrl")?;
    let api = provider_config
        .get("api")
        .and_then(Value::as_str)
        .unwrap_or("openai-completions");
    let auth_header = provider_config
        .get("authHeader")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let models_url = provider_config.get("modelsUrl").and_then(Value::as_str);
    let store = load_provider_store(&dir)?;
    let context_window = store["providers"][&provider]["contextWindow"].as_u64();
    let pi = if provider != crate::magpie::PROVIDER_ID {
        Some(pi_catalog(app).await?)
    } else {
        None
    };
    let mut catalog = normalized_model_catalog(
        &provider,
        base_url,
        models_url,
        &stored_api_key(&auth, &provider).unwrap_or_default(),
        api,
        auth_header,
        CatalogDefaults { context_window, pi },
    )
    .await?;
    if apply_overrides {
        overlay_model_catalog(&mut catalog, &provider_config["modelOverrides"]);
    }
    Ok(catalog)
}

const EDITABLE_MODEL_FIELDS: [&str; 10] = [
    "contextWindow",
    "maxTokens",
    "name",
    "reasoning",
    "input",
    "outputModalities",
    "thinkingLevelMap",
    "cost",
    "supported_endpoint_types",
    "supported_parameters",
];

/// Only editable metadata is exposed; transport headers and compatibility flags
/// in modelOverrides must never leak into UI model metadata.
fn explicit_model_settings(overrides: &Value) -> Value {
    let mut settings = serde_json::Map::new();
    for field in EDITABLE_MODEL_FIELDS {
        if let Some(value) = overrides.get(field).filter(|value| !value.is_null()) {
            settings.insert(field.into(), value.clone());
        }
    }
    Value::Object(settings)
}

/// Merge an override object into a base object (Pi merges cost rates and
/// thinking-level maps key by key instead of replacing the base wholesale).
fn merge_override_object(base: Option<&Value>, patch: &Value) -> Value {
    let mut merged = base.and_then(Value::as_object).cloned().unwrap_or_default();
    if let Some(patch) = patch.as_object() {
        for (key, value) in patch {
            merged.insert(key.clone(), value.clone());
        }
    }
    Value::Object(merged)
}

/// Apply already-filtered explicit overrides to a display/normalized model
/// entry. `supported_endpoint_types` / `supported_parameters` are Orbit display
/// metadata that Pi tolerates in modelOverrides but does not consume.
fn apply_model_overrides(model: &mut Value, explicit: &Value) {
    let Some(fields) = explicit.as_object().filter(|fields| !fields.is_empty()) else {
        return;
    };
    let was_reasoning = model.get("reasoning").and_then(Value::as_bool);
    for (source, target) in [
        ("name", "name"),
        ("contextWindow", "context_window"),
        ("maxTokens", "max_output_tokens"),
        ("input", "input_modalities"),
        ("outputModalities", "output_modalities"),
        ("reasoning", "reasoning"),
    ] {
        if let Some(value) = fields.get(source) {
            model[target] = value.clone();
        }
    }
    for (source, target) in [("thinkingLevelMap", "thinking_levels"), ("cost", "pricing")] {
        if let Some(value) = fields.get(source) {
            model[target] = merge_override_object(model.get(target), value);
        }
    }
    for field in ["supported_endpoint_types", "supported_parameters"] {
        if let Some(value) = fields.get(field) {
            model[field] = value.clone();
        }
    }
    if model["reasoning"] == false {
        model["effort_levels"] = json!([]);
    } else if fields.contains_key("thinkingLevelMap")
        || (fields.get("reasoning").and_then(Value::as_bool) == Some(true) && was_reasoning == Some(false))
    {
        match reported_efforts(&model["thinking_levels"]) {
            Some(levels) => model["effort_levels"] = levels,
            None => {
                if let Some(object) = model.as_object_mut() {
                    object.remove("effort_levels");
                }
            }
        }
    }
}

fn overlay_model_catalog(catalog: &mut Value, overrides: &Value) {
    if let Some(models) = catalog.get_mut("data").and_then(Value::as_array_mut) {
        for model in models {
            let settings = model["id"].as_str().and_then(|id| overrides.get(id)).unwrap_or(&Value::Null);
            let explicit = explicit_model_settings(settings);
            apply_model_overrides(model, &explicit);
            model["overrides"] = explicit;
        }
    }
}

fn model_catalog_display(model: &Value, overrides: &Value) -> Value {
    let explicit = explicit_model_settings(overrides);
    let mut display = json!({"id": model["id"]});
    for (source, target) in [
        ("name", "name"), ("type", "type"), ("contextWindow", "context_window"),
        ("maxTokens", "max_output_tokens"), ("input", "input_modalities"),
        ("outputModalities", "output_modalities"), ("reasoning", "reasoning"),
        ("thinkingLevelMap", "thinking_levels"), ("cost", "pricing"),
        ("supported_endpoint_types", "supported_endpoint_types"),
        ("supported_parameters", "supported_parameters"),
    ] {
        if let Some(value) = model.get(source) {
            display[target] = value.clone();
        }
    }
    apply_model_overrides(&mut display, &explicit);
    if display["reasoning"] == false {
        display["effort_levels"] = json!([]);
    } else if let Some(levels) = reported_efforts(&display["thinking_levels"]) {
        display["effort_levels"] = levels;
    }
    display["overrides"] = explicit;
    display
}

fn build_provider_profiles(
    dir: &std::path::Path,
    models: &Value,
    auth: &Value,
    settings: &Value,
    store: &Value,
    native_profiles: &[Value],
) -> Vec<Value> {
    let default_provider = settings
        .get("defaultProvider")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let default_model = settings.get("defaultModel").and_then(Value::as_str);
    let mut ids = std::collections::BTreeSet::new();
    ids.extend(native_profiles.iter().filter_map(|profile| profile["id"].as_str().map(str::to_owned)));
    if let Some(providers) = models.get("providers").and_then(Value::as_object) {
        ids.extend(providers.keys().cloned());
    }
    if let Some(providers) = store.get("providers").and_then(Value::as_object) {
        ids.extend(providers.keys().cloned());
    }
    // Extensions (e.g. via settings.json `extensions`) register providers only
    // inside the live Pi process; they never appear in models.json or auth.json.
    // Carry an active defaultProvider forward as a dynamic profile so the UI
    // knows its default status and defaultModel even before Pi finishes booting.
    if let Some(provider) = default_provider.filter(|value| valid_provider_id(value)) {
        ids.insert(provider.to_owned());
    }
    ids.into_iter().map(|id| {
        let config = models.get("providers").and_then(|items| items.get(&id)).unwrap_or(&Value::Null);
        let saved = store.get("providers").and_then(|items| items.get(&id)).unwrap_or(&Value::Null);
        let native_profile = native_profiles.iter().find(|profile| profile["id"] == id);
        let dynamic = config.is_null() && saved.is_null() && native_profile.is_none();
        let native = auth_type(auth, &id) == Some("oauth") || config.get("baseUrl").is_none();
        let profile_models = if native {
            native_profile.and_then(|profile| profile.get("models")).cloned()
        } else {
            config["models"].as_array().map(|models| Value::Array(models.iter().map(|model| {
                let overrides = model["id"].as_str().and_then(|id| config["modelOverrides"].get(id));
                let mut display = model_catalog_display(model, overrides.unwrap_or(&Value::Null));
                if let Some(efforts) = native_profile.and_then(|profile| profile["models"].as_array())
                    .and_then(|items| items.iter().find(|item| item["id"] == model["id"]))
                    .and_then(|item| item.get("effort_levels"))
                {
                    display["effort_levels"] = efforts.clone();
                }
                display
            }).collect()))
        }.unwrap_or_else(|| json!([]));
        json!({
            "id": id,
            "name": saved.get("name").and_then(Value::as_str).or_else(|| config.get("name").and_then(Value::as_str)).or_else(|| native_profile.and_then(|profile| profile["name"].as_str())),
            "baseUrl": saved.get("baseUrl").and_then(Value::as_str).or_else(|| config.get("baseUrl").and_then(Value::as_str)),
            "modelsUrl": saved.get("modelsUrl").and_then(Value::as_str).or_else(|| config.get("modelsUrl").and_then(Value::as_str)),
            "api": saved.get("api").and_then(Value::as_str).or_else(|| config.get("api").and_then(Value::as_str)),
            "authHeader": saved.get("authHeader").and_then(Value::as_bool).or_else(|| config.get("authHeader").and_then(Value::as_bool)),
            "contextWindow": saved.get("contextWindow"),
            "isDefault": default_provider == Some(id.as_str()),
            "defaultModel": if default_provider == Some(id.as_str()) { default_model } else { saved.get("defaultModel").and_then(Value::as_str) },
            "models": profile_models,
            "native": native && native_profile.is_some(),
            "dynamic": dynamic,
            "hasApiKey": stored_api_key(auth, &id).is_some(),
            "secretRef": crate::secrets::ref_for(dir, &id),
            "authType": auth_type(auth, &id),
            "isOAuth": auth_type(auth, &id) == Some("oauth"),
            "modelCount": profile_models.as_array().map(Vec::len).unwrap_or(0)
        })
    }).collect()
}

#[tauri::command]
pub async fn list_provider_profiles(app: AppHandle) -> Result<Value, String> {
    let dir = agent_dir()?;
    let models = read_json_file(dir.join("models.json"), "Pi models.json")
        .unwrap_or_else(|_| json!({"providers": {}}));
    let auth = read_json_file(dir.join("auth.json"), "Pi auth.json").unwrap_or_else(|_| json!({}));
    let settings =
        read_json_file(dir.join("settings.json"), "Pi settings.json").unwrap_or_else(|_| json!({}));
    let store = load_provider_store(&dir).unwrap_or_else(|_| json!({"providers": {}}));
    // A missing login helper must not hide keys already stored in auth.json.
    // Package updates replace /usr/lib/Orbit; they must not be treated as a
    // credential reset. OAuth discovery can fail closed; API keys cannot.
    let (native, runtime) = tokio::join!(crate::provider_auth::query(app.clone(), "list", None), get_runtime_catalog(app));
    let native = native.unwrap_or_else(|_| json!({"profiles": []}));
    let native_profiles = native["profiles"].as_array().map(Vec::as_slice).unwrap_or_default();
    let mut profiles = build_provider_profiles(&dir, &models, &auth, &settings, &store, native_profiles);
    match runtime {
        Ok(runtime) => merge_runtime_catalog(&mut profiles, runtime),
        Err(error) => log::debug!("无法读取 Pi 运行时模型：{error}"),
    }
    Ok(Value::Array(profiles))
}

fn merge_runtime_catalog(profiles: &mut Vec<Value>, runtime: RuntimeCatalog) {
    for (id, models) in runtime {
        let count = models.len();
        if let Some(profile) = profiles.iter_mut().find(|profile| profile["id"] == id) {
            if profile["dynamic"] == true {
                profile["models"] = json!(models);
                profile["modelCount"] = json!(count);
            }
        } else {
            profiles.push(json!({"id": id, "dynamic": true, "native": false, "isDefault": false,
                "hasApiKey": false, "models": models, "modelCount": count}));
        }
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments, reason = "the Tauri command mirrors the provider form")]
pub async fn probe_provider_models(
    app: AppHandle,
    provider: String,
    base_url: String,
    api: String,
    api_key: Option<String>,
    auth_header: bool,
    models_url: Option<String>,
    context_window: Option<u64>,
) -> Result<Value, String> {
    if !valid_provider_id(&provider) {
        return Err("Provider ID 只能包含字母、数字、-、_、.".into());
    }
    if !supported_api(&api) {
        return Err("不支持的 Pi API 类型".into());
    }
    let dir = agent_dir()?;
    let auth = read_json_file(dir.join("auth.json"), "Pi auth.json").unwrap_or_else(|_| json!({}));
    let key = api_key
        .filter(|value| !value.trim().is_empty())
        .or_else(|| stored_api_key(&auth, &provider))
        .unwrap_or_default();
    let pi = if provider == crate::magpie::PROVIDER_ID { None } else { Some(pi_catalog(app).await?) };
    normalized_model_catalog(
        &provider,
        &base_url,
        models_url.as_deref(),
        &key,
        &api,
        auth_header,
        CatalogDefaults { context_window: context_window.filter(|value| *value > 0), pi },
    )
    .await
}

#[tauri::command]
#[allow(
    clippy::too_many_arguments,
    reason = "the Tauri command mirrors the provider form field by field"
)]
pub async fn save_provider(
    provider: String,
    name: Option<String>,
    base_url: String,
    models_url: Option<String>,
    api: String,
    api_key: Option<String>,
    auth_header: bool,
    context_window: Option<u64>,
) -> Result<Value, String> {
    if context_window == Some(0) {
        return Err("上下文长度必须大于 0".into());
    }
    if !valid_provider_id(&provider) {
        return Err("Provider ID 只能包含字母、数字、-、_、.".into());
    }
    if !supported_api(&api) {
        return Err("不支持的 Pi API 类型".into());
    }
    let dir = agent_dir()?;
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建 Pi 配置目录：{e}"))?;
    if api_key.as_deref().is_some_and(|key| !key.trim().is_empty()) {
        let auth_path = dir.join("auth.json");
        let auth = if auth_path.exists() { read_json_file(auth_path, "Pi auth.json")? } else { json!({}) };
        ensure_api_key_editable(&auth, &provider)?;
    }
    let path = dir.join("models.json");
    let mut config = if path.exists() {
        read_json_file(path.clone(), "Pi models.json")?
    } else {
        json!({"providers": {}})
    };
    let providers = config
        .get_mut("providers")
        .and_then(Value::as_object_mut)
        .ok_or("Pi models.json 缺少 providers 对象")?;
    let mut provider_config = providers
        .get(&provider)
        .cloned()
        .unwrap_or_else(|| json!({}));
    if !provider_config.is_object() {
        provider_config = json!({});
    }
    provider_config["baseUrl"] = Value::from(base_url.trim_end_matches('/'));
    if let Some(value) = models_url.as_ref().filter(|value| !value.trim().is_empty()) {
        provider_config["modelsUrl"] = Value::from(value.trim_end_matches('/'));
    } else {
        provider_config
            .as_object_mut()
            .map(|object| object.remove("modelsUrl"));
    }
    provider_config["api"] = Value::from(api.clone());
    provider_config["authHeader"] = Value::from(auth_header);
    if let Some(value) = name.as_ref().filter(|value| !value.trim().is_empty()) {
        provider_config["name"] = Value::from(value.as_str());
    }
    providers.insert(provider.clone(), provider_config);
    if path.exists() {
        let _ = fs::copy(&path, path.with_extension("json.bak"));
    }
    fs::write(
        &path,
        serde_json::to_string_pretty(&config).map_err(|e| e.to_string())? + "\n",
    )
    .map_err(|e| format!("写入 Pi models.json 失败：{e}"))?;
    if let Some(key) = api_key.as_ref().filter(|value| !value.trim().is_empty()) {
        // Deliberately not `store_provider_api_key(&provider, None)` for a blank
        // key: an empty field on the Providers page means "leave the stored key
        // alone", and clearing one there is what deleting the provider is for.
        store_provider_api_key(&provider, Some(key))?;
    }
    let mut store = load_provider_store(&dir)?;
    let providers = store
        .get_mut("providers")
        .and_then(Value::as_object_mut)
        .ok_or("Provider 配置缺少 providers 对象")?;
    let previous_default_model = providers
        .get(&provider)
        .and_then(|value| value.get("defaultModel"))
        .cloned();
    let normalized_models_url = models_url
        .as_deref()
        .map(|value| value.trim().trim_end_matches('/'))
        .filter(|value| !value.is_empty());
    let mut entry = json!({"name":name,"baseUrl":base_url.trim_end_matches('/'),"modelsUrl":normalized_models_url,"api":api,"authHeader":auth_header});
    entry["contextWindow"] = json!(context_window);
    if let Some(model) = previous_default_model {
        entry["defaultModel"] = model;
    }
    providers.insert(provider.clone(), entry);
    write_provider_store(&dir, &store)?;
    crate::pi_session::invalidate_standby();
    Ok(
        json!({"id":provider,"hasApiKey": read_json_file(dir.join("auth.json"), "Pi auth.json").ok().and_then(|auth| stored_api_key(&auth, &provider)).is_some()}),
    )
}

/// Persist Pi-native per-model overrides, not a UI-only token budget. Pi's
/// provider composer consumes these values when constructing its model registry.
#[tauri::command]
pub fn save_provider_model_settings(provider: String, model_id: String, settings: Value) -> Result<Value, String> {
    let result = save_provider_model_settings_in(&agent_dir()?, &provider, &model_id, &settings)?;
    crate::pi_session::invalidate_standby();
    Ok(result)
}

fn save_provider_model_settings_in(dir: &std::path::Path, provider: &str, model_id: &str, settings: &Value) -> Result<Value, String> {
    if !valid_provider_id(provider) || model_id.trim().is_empty() {
        return Err("Provider 和模型 ID 不能为空或无效".into());
    }
    let settings = settings.as_object().ok_or("模型配置必须是对象")?;
    let string_list = |field: &str, value: &Value, allowed: Option<&[&str]>| -> Result<Value, String> {
        if value.is_null() {
            return Ok(Value::Null);
        }
        let items = value.as_array().ok_or_else(|| format!("{field} 必须是字符串数组"))?;
        let mut cleaned: Vec<String> = Vec::new();
        for item in items {
            let text = item.as_str().map(str::trim).filter(|text| !text.is_empty())
                .ok_or_else(|| format!("{field} 不能包含空字符串"))?;
            if let Some(allowed) = allowed {
                if !allowed.contains(&text) {
                    return Err(format!("{field} 仅支持：{}", allowed.join("、")));
                }
            }
            if !cleaned.iter().any(|existing| existing == text) {
                cleaned.push(text.to_owned());
            }
        }
        if cleaned.is_empty() {
            return Err(format!("{field} 至少需要一项"));
        }
        Ok(json!(cleaned))
    };
    let mut validated = serde_json::Map::new();
    for (field, value) in settings {
        let value = match field.as_str() {
            "contextWindow" | "maxTokens" => {
                if !value.is_null() && !value.as_u64().is_some_and(|value| (1..=9_007_199_254_740_991).contains(&value)) {
                    return Err(format!("{field} 必须是大于 0 的安全整数"));
                }
                value.clone()
            }
            "name" => {
                if value.is_null() { Value::Null } else {
                    let name = value.as_str().map(str::trim).filter(|name| !name.is_empty()).ok_or("模型名称不能为空")?;
                    json!(name)
                }
            }
            "reasoning" => {
                if value.is_null() { Value::Null } else if let Some(flag) = value.as_bool() { Value::Bool(flag) } else {
                    return Err("Thinking / reasoning 必须是布尔值".into());
                }
            }
            "input" => string_list(field, value, Some(&["text", "image"]))?,
            "outputModalities" | "supported_endpoint_types" | "supported_parameters" => string_list(field, value, None)?,
            "thinkingLevelMap" => {
                if value.is_null() { Value::Null } else {
                    let levels = value.as_object().ok_or("Effort 档位必须是对象")?;
                    let mut cleaned = serde_json::Map::new();
                    for (level, wire) in levels {
                        if !THINKING_LEVELS.contains(&level.as_str()) {
                            return Err(format!("不支持的 Effort 档位：{level}"));
                        }
                        if wire.is_null() {
                            cleaned.insert(level.clone(), Value::Null);
                        } else if let Some(text) = wire.as_str().map(str::trim).filter(|text| !text.is_empty()) {
                            cleaned.insert(level.clone(), json!(text));
                        } else {
                            return Err(format!("Effort 档位 {level} 的值必须是非空字符串或 null"));
                        }
                    }
                    if cleaned.is_empty() {
                        return Err("Effort 档位映射不能为空".into());
                    }
                    Value::Object(cleaned)
                }
            }
            "cost" => {
                if value.is_null() { Value::Null } else {
                    let rates = value.as_object().ok_or("价格配置必须是对象")?;
                    let mut cleaned = serde_json::Map::new();
                    for (rate, amount) in rates {
                        if !["input", "output", "cacheRead", "cacheWrite", "imageOutput"].contains(&rate.as_str()) {
                            return Err(format!("不支持的计费字段：{rate}"));
                        }
                        if !amount.as_f64().is_some_and(|number| number.is_finite() && number >= 0.0) {
                            return Err(format!("价格 {rate} 必须是非负数"));
                        }
                        cleaned.insert(rate.clone(), amount.clone());
                    }
                    if cleaned.is_empty() {
                        return Err("价格配置至少填写一项".into());
                    }
                    Value::Object(cleaned)
                }
            }
            _ => return Err(format!("不支持的模型配置字段：{field}")),
        };
        validated.insert(field.clone(), value);
    }
    let path = dir.join("models.json");
    let mut config = read_json_file(path.clone(), "Pi models.json")?;
    let provider_config = config.get_mut("providers").and_then(Value::as_object_mut)
        .and_then(|providers| providers.get_mut(provider)).and_then(Value::as_object_mut)
        .ok_or_else(|| format!("Pi 未配置 provider：{provider}"))?;
    if !provider_config.get("baseUrl").is_some_and(Value::is_string) {
        return Err("当前仅支持编辑自定义 Provider 的模型配置".into());
    }
    if !provider_config.contains_key("modelOverrides") {
        provider_config.insert("modelOverrides".into(), json!({}));
    }
    let overrides = provider_config.get_mut("modelOverrides").and_then(Value::as_object_mut).ok_or("modelOverrides 必须是对象")?;
    let mut entry = overrides.get(model_id).cloned().unwrap_or_else(|| json!({}));
    let fields = entry.as_object_mut().ok_or("模型覆盖配置必须是对象")?;
    for (field, value) in validated {
        if value.is_null() { fields.remove(&field); } else { fields.insert(field, value); }
    }
    let explicit = explicit_model_settings(&entry);
    if entry.as_object().is_some_and(|entry| entry.is_empty()) {
        overrides.remove(model_id);
    } else {
        overrides.insert(model_id.to_owned(), entry);
    }
    let temporary = dir.join(format!(".models.json.{}.tmp", uuid::Uuid::new_v4()));
    let result = write_private_json(&temporary, &config).and_then(|()| {
        fs::rename(&temporary, &path).map_err(|error| format!("写入 Pi models.json 失败：{error}"))
    });
    if result.is_err() { let _ = fs::remove_file(&temporary); }
    result?;
    crate::pi_session::invalidate_standby();
    Ok(json!({"provider":provider,"modelId":model_id,"overrides":explicit}))
}

#[tauri::command]
pub fn delete_provider(provider: String) -> Result<Value, String> {
    if !valid_provider_id(&provider) {
        return Err("Provider ID 只能包含字母、数字、-、_.".into());
    }
    let dir = agent_dir()?;
    let models_path = dir.join("models.json");
    let auth_path = dir.join("auth.json");
    let settings_path = settings_path(&dir);
    let mut models = models_path.exists().then(|| read_json_file(models_path.clone(), "Pi models.json")).transpose()?;
    let mut auth = auth_path.exists().then(|| read_json_file(auth_path.clone(), "Pi auth.json")).transpose()?;
    if let Some(auth) = &auth { ensure_api_key_editable(auth, &provider)?; }
    let mut store = load_provider_store(&dir)?;
    let mut settings = settings_path.exists().then(|| read_json_file(settings_path.clone(), "Pi settings.json")).transpose()?;
    let models_removed = models.as_mut().and_then(|value| value.get_mut("providers")).and_then(Value::as_object_mut).and_then(|items| items.remove(&provider)).is_some();
    let auth_removed = auth.as_mut().and_then(Value::as_object_mut).and_then(|items| items.remove(&provider)).is_some();
    let store_removed = store.get_mut("providers").and_then(Value::as_object_mut).and_then(|items| items.remove(&provider)).is_some();
    let default_removed = settings.as_ref().and_then(|value| value.get("defaultProvider")).and_then(Value::as_str) == Some(provider.as_str());
    if !(models_removed || auth_removed || store_removed || default_removed) {
        return Err(format!("Provider 不存在：{provider}"));
    }
    if default_removed {
        if let Some(object) = settings.as_mut().and_then(Value::as_object_mut) {
            object.remove("defaultProvider");
            object.remove("defaultModel");
        }
    }
    if models_removed {
        fs::write(&models_path, serde_json::to_string_pretty(&models).map_err(|e| e.to_string())? + "\n")
            .map_err(|e| format!("写入 Pi models.json 失败：{e}"))?;
    }
    if auth_removed {
        store_provider_api_key(&provider, None)?;
    }
    if store_removed { write_provider_store(&dir, &store)?; }
    if default_removed {
        fs::write(&settings_path, serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())? + "\n")
            .map_err(|e| format!("写入 Pi settings.json 失败：{e}"))?;
    }
    crate::pi_session::invalidate_standby();
    Ok(json!({"id": provider, "deleted": true}))
}

#[tauri::command]
pub async fn sync_provider_models(app: AppHandle, provider: String) -> Result<Value, String> {
    // Keep discovered defaults separate from manual overrides so clearing an
    // override restores the provider's original limits even after a refresh.
    let catalog = list_provider_models_with_overrides(app, provider.clone(), false).await?;
    let remote = catalog
        .get("data")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if remote.is_empty() {
        return Err("模型目录缺少 data 数组或没有模型".into());
    }
    let dir = agent_dir()?;
    let path = dir.join("models.json");
    let mut config = read_json_file(path.clone(), "Pi models.json").unwrap_or_else(|_| json!({"providers":{}}));
    let auth = read_json_file(dir.join("auth.json"), "Pi auth.json").unwrap_or_else(|_| json!({}));
    if auth_type(&auth, &provider) == Some("oauth") || config["providers"][&provider]["baseUrl"].as_str().is_none() {
        return Ok(json!({"provider":provider,"count":remote.len(),"previous":remote.len(),"firstModelId":remote.first().and_then(|model| model["id"].as_str()),"data":remote,"piMatched":0}));
    }
    let provider_base_url = config["providers"][&provider]["baseUrl"].as_str().map(str::to_owned);
    let provider_config = config
        .get_mut("providers")
        .and_then(Value::as_object_mut)
        .and_then(|items| items.get_mut(&provider))
        .ok_or_else(|| format!("Pi 未配置 provider：{provider}"))?;
    let previous = provider_config["models"].as_array().map_or(0, Vec::len);
    let models = remote.iter()
        .filter_map(|entry| pi_model_from_meta(entry, &provider, provider_base_url.as_deref()))
        .collect::<Vec<_>>();
    if models.is_empty() {
        return Err("模型目录没有可同步的模型".into());
    }
    let first_model_id = models.first().and_then(|model| model["id"].as_str()).map(str::to_owned);
    let count = models.len();
    provider_config["models"] = Value::Array(models);
    let backup = path.with_extension("json.bak");
    let _ = fs::copy(&path, backup);
    let temporary = dir.join(format!(".models.json.{}.tmp", uuid::Uuid::new_v4()));
    let result = write_private_json(&temporary, &config).and_then(|()| {
        fs::rename(&temporary, &path).map_err(|error| format!("写入 Pi models.json 失败：{error}"))
    });
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result?;
    crate::pi_session::invalidate_standby();
    Ok(json!({
        "provider": provider, "count": count, "previous": previous,
        "firstModelId": first_model_id, "data": remote, "piMatched": catalog["piMatched"],
    }))
}

fn set_default_model_in(
    dir: &std::path::Path,
    provider: String,
    model_id: String,
) -> Result<Value, String> {
    if !valid_provider_id(&provider) || model_id.trim().is_empty() {
        return Err("Provider 和模型 ID 不能为空".into());
    }
    let models_path = dir.join("models.json");
    let mut models = read_json_file(models_path.clone(), "Pi models.json")?;
    let provider_config = models
        .get_mut("providers")
        .and_then(Value::as_object_mut)
        .and_then(|providers| providers.get_mut(&provider))
        .ok_or_else(|| format!("Pi 未配置 provider：{provider}"))?;
    if !provider_config.get("models").is_some_and(Value::is_array) {
        provider_config["models"] = Value::Array(Vec::new());
    }
    let model_list = provider_config
        .get_mut("models")
        .and_then(Value::as_array_mut)
        .ok_or_else(|| format!("Pi provider 没有模型列表：{provider}"))?;
    let exists = model_list
        .iter()
        .any(|model| model.get("id").and_then(Value::as_str) == Some(model_id.as_str()));
    if !exists {
        let store = load_provider_store(dir)?;
        let mut model = json!({"id": model_id});
        if let Some(tokens) = store["providers"][&provider]["contextWindow"].as_u64() {
            model["contextWindow"] = json!(tokens);
        }
        model_list.push(model);
        fs::write(
            &models_path,
            serde_json::to_string_pretty(&models).map_err(|e| e.to_string())? + "\n",
        )
        .map_err(|e| format!("写入 Pi 自定义模型失败：{e}"))?;
    }

    persist_model_selection(dir, provider, model_id)
}

fn persist_model_selection(dir: &std::path::Path, provider: String, model_id: String) -> Result<Value, String> {
    let path = settings_path(dir);
    let mut settings = if path.exists() {
        read_json_file(path.clone(), "Pi settings.json")?
    } else {
        json!({})
    };
    if !settings.is_object() {
        settings = json!({});
    }
    settings["defaultProvider"] = Value::from(provider.clone());
    settings["defaultModel"] = Value::from(model_id.clone());
    fs::write(
        &path,
        serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())? + "\n",
    )
    .map_err(|e| format!("写入 Pi 默认模型失败：{e}"))?;
    let mut store = load_provider_store(dir)?;
    if let Some(entry) = store.get_mut("providers").and_then(Value::as_object_mut).and_then(|providers| providers.get_mut(&provider)) {
        entry["defaultModel"] = Value::from(model_id.clone());
        write_provider_store(dir, &store)?;
    }
    Ok(json!({"provider":provider,"id":model_id}))
}

fn validate_unlisted_default_model(
    is_oauth: bool,
    catalog_models: Option<&[Value]>,
    model_id: &str,
) -> Result<(), String> {
    match catalog_models {
        Some(items) if !items.is_empty() => {
            if items.iter().any(|item| item["id"] == model_id) {
                Ok(())
            } else {
                Err("Pi 没有返回这个 Provider 的模型".into())
            }
        }
        // `provider-auth.js` intentionally loads no Pi extensions. Dynamic
        // providers registered by an extension (or env-key providers outside
        // auth.json) therefore report an empty stored catalog, even after Pi's
        // live session already confirmed `set_model`. Persist them to
        // settings.json without touching models.json; keep strict validation
        // for OAuth accounts whose catalog must exist.
        _ if !is_oauth => Ok(()),
        _ => Err("Pi 没有返回这个 Provider 的模型".into()),
    }
}

#[tauri::command]
pub async fn set_default_model(app: AppHandle, provider: String, model_id: String) -> Result<Value, String> {
    let dir = agent_dir()?;
    if !valid_provider_id(&provider) || model_id.trim().is_empty() {
        return Err("Provider 和模型 ID 不能为空".into());
    }
    let models = read_json_file(dir.join("models.json"), "Pi models.json").unwrap_or_else(|_| json!({}));
    let auth = read_json_file(dir.join("auth.json"), "Pi auth.json").unwrap_or_else(|_| json!({}));
    let is_oauth = auth_type(&auth, &provider) == Some("oauth");
    if is_oauth || models["providers"].get(&provider).is_none() {
        let catalog = crate::provider_auth::query(app, "catalog-stored", Some(provider.clone())).await?;
        validate_unlisted_default_model(is_oauth, catalog["data"].as_array().map(Vec::as_slice), &model_id)?;
        let result = persist_model_selection(&dir, provider, model_id)?;
        crate::pi_session::invalidate_standby();
        return Ok(result);
    }
    let result = set_default_model_in(&dir, provider, model_id)?;
    crate::pi_session::invalidate_standby();
    Ok(result)
}

#[cfg(test)]
mod default_model_tests {
    use super::*;

    #[test]
    fn model_settings_save_and_reset_preserve_other_configuration() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("models.json");
        let original = json!({"providers":{"custom":{"baseUrl":"https://example.test/v1","apiKey":"env:KEY","headers":{"X-Test":"keep"},"models":[{"id":"model","contextWindow":128000}],"modelOverrides":{"model":{"compat":{"supportsStore":false},"headers":{"secret":"keep"}},"other":{"contextWindow":4000}}},"another":{"baseUrl":"https://other.test"}}});
        write_private_json(&path, &original).unwrap();
        let auth = b"{\"custom\":{\"type\":\"api_key\",\"key\":\"keep\"}}";
        fs::write(dir.path().join("auth.json"), auth).unwrap();
        let result = save_provider_model_settings_in(dir.path(), "custom", "model", &json!({"contextWindow":1000000,"maxTokens":32000,"name":" My Model "})).unwrap();
        assert_eq!(result["overrides"], json!({"contextWindow":1000000,"maxTokens":32000,"name":"My Model"}));
        let saved = read_json_file(path.clone(), "models").unwrap();
        assert_eq!(saved["providers"]["custom"]["models"], original["providers"]["custom"]["models"]);
        assert_eq!(saved["providers"]["custom"]["apiKey"], "env:KEY");
        assert_eq!(saved["providers"]["another"], original["providers"]["another"]);
        let reset = save_provider_model_settings_in(dir.path(), "custom", "model", &json!({"contextWindow":null,"maxTokens":null,"name":null})).unwrap();
        assert_eq!(reset["overrides"], json!({}));
        assert_eq!(read_json_file(path, "models").unwrap(), original);
        assert_eq!(fs::read(dir.path().join("auth.json")).unwrap(), auth);
    }

    #[test]
    fn model_settings_reject_invalid_limits_without_writing() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("models.json");
        write_private_json(&path, &json!({"providers":{"custom":{"baseUrl":"https://example.test","models":[{"id":"model"}]}}})).unwrap();
        let original = fs::read(&path).unwrap();
        for settings in [json!({"contextWindow":0}),json!({"contextWindow":-1}),json!({"maxTokens":1.5}),json!({"contextWindow":"100000"}),json!({"contextWindow":9007199254740992u64}),json!({"name":" "}),json!({"headers":{"X":"unsafe"}})] {
            assert!(save_provider_model_settings_in(dir.path(), "custom", "model", &settings).is_err(), "{settings}");
            assert_eq!(fs::read(&path).unwrap(), original);
        }
        assert!(save_provider_model_settings_in(dir.path(), "unknown", "model", &json!({"contextWindow":100})).is_err());
        save_provider_model_settings_in(dir.path(), "custom", "model", &json!({"contextWindow":9007199254740991u64})).unwrap();
    }

    #[test]
    fn model_settings_save_all_editable_metadata_and_clear() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("models.json");
        let original = json!({"providers":{"custom":{"baseUrl":"https://example.test/v1","models":[{"id":"model","contextWindow":128000,"maxTokens":8000,"reasoning":true,"input":["text"],"cost":{"input":1,"output":2,"cacheRead":0,"cacheWrite":0},"thinkingLevelMap":{"high":"high","low":null}}],"modelOverrides":{"model":{"headers":{"secret":"keep"}}}}}});
        write_private_json(&path, &original).unwrap();
        let settings = json!({
            "name":" Local ",
            "contextWindow":200000,
            "maxTokens":16000,
            "reasoning":true,
            "input":["text","image"],
            "outputModalities":["text","image"],
            "thinkingLevelMap":{"off":"none","low":"low","high":"high","max":null},
            "cost":{"input":0.5,"output":1.5,"cacheRead":0.1,"cacheWrite":0.2},
            "supported_endpoint_types":["openai","anthropic"],
            "supported_parameters":["tools","temperature"]
        });
        let result = save_provider_model_settings_in(dir.path(), "custom", "model", &settings).unwrap();
        assert_eq!(result["overrides"]["name"], "Local");
        assert_eq!(result["overrides"]["input"], json!(["text","image"]));
        assert_eq!(result["overrides"]["thinkingLevelMap"]["off"], "none");
        assert_eq!(result["overrides"]["cost"]["input"], 0.5);
        assert_eq!(result["overrides"]["supported_parameters"], json!(["tools","temperature"]));
        let saved = read_json_file(path.clone(), "models").unwrap();
        let entry = &saved["providers"]["custom"]["modelOverrides"]["model"];
        assert_eq!(entry["headers"], json!({"secret":"keep"}), "transport fields stay untouched");
        assert_eq!(result["overrides"].get("headers"), None, "transport fields never leak into UI metadata");
        let display = model_catalog_display(&saved["providers"]["custom"]["models"][0], entry);
        assert_eq!(display["name"], "Local");
        assert_eq!(display["context_window"], 200000);
        assert_eq!(display["max_output_tokens"], 16000);
        assert_eq!(display["input_modalities"], json!(["text","image"]));
        assert_eq!(display["output_modalities"], json!(["text","image"]));
        assert_eq!(display["reasoning"], true);
        assert_eq!(display["thinking_levels"]["high"], "high");
        assert_eq!(display["thinking_levels"]["medium"], Value::Null);
        assert_eq!(display["effort_levels"], json!(["off","low","high"]));
        assert_eq!(display["pricing"]["input"], 0.5);
        assert_eq!(display["pricing"]["cacheWrite"], 0.2);
        assert_eq!(display["supported_endpoint_types"], json!(["openai","anthropic"]));
        assert_eq!(display["supported_parameters"], json!(["tools","temperature"]));
        let clear = json!({
            "name":null,"contextWindow":null,"maxTokens":null,"reasoning":null,"input":null,
            "outputModalities":null,"thinkingLevelMap":null,"cost":null,
            "supported_endpoint_types":null,"supported_parameters":null
        });
        let reset = save_provider_model_settings_in(dir.path(), "custom", "model", &clear).unwrap();
        assert_eq!(reset["overrides"], json!({}));
        let saved = read_json_file(path, "models").unwrap();
        assert_eq!(saved["providers"]["custom"]["modelOverrides"]["model"], json!({"headers":{"secret":"keep"}}));
    }

    #[test]
    fn model_settings_reject_invalid_extended_metadata_without_writing() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("models.json");
        write_private_json(&path, &json!({"providers":{"custom":{"baseUrl":"https://example.test","models":[{"id":"model"}]}}})).unwrap();
        let original = fs::read(&path).unwrap();
        for settings in [
            json!({"reasoning":"yes"}),
            json!({"input":["audio"]}),
            json!({"input":[]}),
            json!({"outputModalities":[""]}),
            json!({"thinkingLevelMap":{"ultra":"x"}}),
            json!({"thinkingLevelMap":{"high":1}}),
            json!({"thinkingLevelMap":{}}),
            json!({"cost":{"input":-1}}),
            json!({"cost":{"mystery":1}}),
            json!({"cost":{}}),
            json!({"supported_parameters":["tools",""]}),
            json!({"supported_endpoint_types":"openai"}),
        ] {
            assert!(save_provider_model_settings_in(dir.path(), "custom", "model", &settings).is_err(), "{settings}");
            assert_eq!(fs::read(&path).unwrap(), original);
        }
    }

    #[test]
    fn model_catalog_overrides_apply_without_leaking_transport_or_mutating_raw() {
        let overrides = json!({"contextWindow":1000000,"maxTokens":32000,"name":"Custom name","headers":{"secret":"hidden"},"compat":{"supportsStore":false}});
        let display = model_catalog_display(&json!({"id":"model","contextWindow":128000,"maxTokens":8000,"name":"Original"}), &overrides);
        assert_eq!(display["context_window"], 1000000);
        assert_eq!(display["max_output_tokens"], 32000);
        assert_eq!(display["overrides"], json!({"contextWindow":1000000,"maxTokens":32000,"name":"Custom name"}));
        assert!(display.get("headers").is_none());
        let mut catalog = json!({"data":[{"id":"model","context_window":128000,"raw":{"context_window":128000}}]});
        let raw = catalog["data"][0]["raw"].clone();
        overlay_model_catalog(&mut catalog, &json!({"model":overrides}));
        assert_eq!(catalog["data"][0]["context_window"], 1000000);
        assert_eq!(catalog["data"][0]["raw"], raw);
        let reset = model_catalog_display(&json!({"id":"model","contextWindow":128000}), &Value::Null);
        assert_eq!(reset["context_window"], 128000);
        assert_eq!(reset["overrides"], json!({}));
        let extended = json!({"reasoning":false,"outputModalities":["text"],"cost":{"output":2.5},"supported_endpoint_types":["openai"]});
        let base = json!({"id":"model","reasoning":true,"thinking_levels":{"high":"high"},"effort_levels":["high"],"pricing":{"input":1,"output":1},"raw":{"supported_endpoint_types":["raw"]}});
        let mut catalog = json!({"data":[base]});
        overlay_model_catalog(&mut catalog, &json!({"model": extended}));
        let model = &catalog["data"][0];
        assert_eq!(model["reasoning"], false);
        assert_eq!(model["effort_levels"], json!([]));
        assert_eq!(model["output_modalities"], json!(["text"]));
        assert_eq!(model["pricing"], json!({"input":1,"output":2.5}));
        assert_eq!(model["supported_endpoint_types"], json!(["openai"]));
        assert_eq!(model["raw"], json!({"supported_endpoint_types":["raw"]}));
    }

    #[test]
    fn key_edits_preserve_oauth_and_other_credentials() {
        let dir = std::env::temp_dir().join(format!("orbit-auth-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("auth.json");
        let original = json!({"anthropic":{"type":"oauth","access":"test-access","refresh":"test-refresh","expires":1},"other":{"type":"api_key","key":"old"}});
        write_private_json(&path, &original).unwrap();
        assert!(store_provider_api_key_in(&dir, "anthropic", Some("replacement")).is_err());
        assert!(store_provider_api_key_in(&dir, "anthropic", None).is_err());
        assert_eq!(read_json_file(path.clone(), "auth").unwrap(), original);
        store_provider_api_key_in(&dir, "other", Some("new")).unwrap();
        let changed = read_json_file(path.clone(), "auth").unwrap();
        assert_eq!(changed["anthropic"], original["anthropic"]);
        assert_eq!(changed["other"]["key"], "new");
        assert!(!dir.join("auth.json.lock").exists());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn native_defaults_do_not_create_custom_models_and_store_has_no_keys() {
        let dir = std::env::temp_dir().join(format!("orbit-native-model-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        write_provider_store(&dir, &json!({"providers":{"custom":{"apiKey":"legacy-secret","defaultModel":"a"}}})).unwrap();
        persist_model_selection(&dir, "anthropic".into(), "native-model".into()).unwrap();
        assert!(!dir.join("models.json").exists());
        let store = load_provider_store(&dir).unwrap();
        assert!(store["providers"]["custom"].get("apiKey").is_none());
        assert_eq!(store["providers"]["custom"]["defaultModel"], "a");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn persists_default_model_without_losing_other_settings() {
        let dir = std::env::temp_dir().join(format!("pi-gui-model-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("models.json"),
            r#"{"providers":{"llmgate":{"models":[{"id":"codex-auto-review"}]}}}"#,
        )
        .unwrap();
        fs::write(
            dir.join("settings.json"),
            r#"{"theme":"dark","defaultProvider":"jamerly","defaultModel":"old"}"#,
        )
        .unwrap();

        set_default_model_in(&dir, "llmgate".into(), "codex-auto-review".into()).unwrap();
        let settings = read_json_file(dir.join("settings.json"), "settings").unwrap();
        assert_eq!(settings["defaultProvider"], "llmgate");
        assert_eq!(settings["defaultModel"], "codex-auto-review");
        assert_eq!(settings["theme"], "dark");

        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn adds_a_manually_entered_default_model_to_the_provider() {
        let dir =
            std::env::temp_dir().join(format!("pi-gui-manual-model-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("models.json"),
            r#"{"providers":{"relay":{"baseUrl":"https://example.com/v1"}}}"#,
        )
        .unwrap();

        set_default_model_in(&dir, "relay".into(), "private-model-v2".into()).unwrap();
        let models = read_json_file(dir.join("models.json"), "models").unwrap();
        assert_eq!(
            models["providers"]["relay"]["models"][0]["id"],
            "private-model-v2"
        );
        let settings = read_json_file(dir.join("settings.json"), "settings").unwrap();
        assert_eq!(settings["defaultProvider"], "relay");
        assert_eq!(settings["defaultModel"], "private-model-v2");

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn dynamic_default_provider_is_included_without_static_config() {
        let dir = std::env::temp_dir().join(format!("orbit-dynamic-profile-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let models = json!({"providers": {"deepseek": {"baseUrl": "https://api.deepseek.com/v1", "models": []}}});
        let auth = json!({"deepseek": {"type": "api_key", "key": "secret"}});
        let settings = json!({"defaultProvider": "opencode", "defaultModel": "claude-sonnet-5-5"});
        let store = json!({"providers": {"deepseek": {"name": "deepseek", "baseUrl": "https://api.deepseek.com/v1"}}});

        let profiles = build_provider_profiles(&dir, &models, &auth, &settings, &store, &[]);
        let opencode = profiles.iter().find(|p| p["id"] == "opencode").expect("dynamic default provider present");
        assert_eq!(opencode["dynamic"], true);
        assert_eq!(opencode["native"], false);
        assert_eq!(opencode["isDefault"], true);
        assert_eq!(opencode["defaultModel"], "claude-sonnet-5-5");

        let deepseek = profiles.iter().find(|p| p["id"] == "deepseek").expect("static provider present");
        assert_eq!(deepseek["dynamic"], false);
        assert_eq!(deepseek["isDefault"], false);

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn unlisted_model_validation_allows_dynamic_providers_but_guards_oauth() {
        let catalog = vec![json!({"id": "claude-sonnet-4"})];
        assert!(validate_unlisted_default_model(true, Some(&catalog), "claude-sonnet-4").is_ok());
        assert!(validate_unlisted_default_model(true, Some(&catalog), "wrong-model").is_err());
        assert!(validate_unlisted_default_model(true, Some(&[]), "any-model").is_err());
        assert!(validate_unlisted_default_model(false, Some(&[]), "gemini-4-neon").is_ok());
        assert!(validate_unlisted_default_model(false, Some(&catalog), "wrong-model").is_err());
    }
}

#[cfg(test)]
mod custom_model_cost_tests {
    use super::*;

    #[test]
    fn repairs_incomplete_costs_that_make_pi_reject_models_json() {
        let dir = std::env::temp_dir().join(format!("pi-gui-cost-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("models.json"), r#"{"providers":{"relay":{"models":[{"id":"a","input":["text","image"],"cost":{"input":1,"output":2}},{"id":"b","input":["text","image"],"cost":{"input":1,"output":2,"cacheRead":3,"cacheWrite":4}}]}}}"#).unwrap();

        assert_eq!(repair_custom_model_costs(&dir).unwrap(), 2);
        let config = read_json_file(dir.join("models.json"), "models").unwrap();
        let models = config["providers"]["relay"]["models"].as_array().unwrap();
        assert_eq!(
            models[0]["cost"],
            json!({"input":1,"output":2,"cacheRead":0.0,"cacheWrite":0.0})
        );
        assert_eq!(
            models[1]["cost"],
            json!({"input":1,"output":2,"cacheRead":3,"cacheWrite":4})
        );
        assert!(dir.join("models.json.pi-gui.bak").exists());
        assert_eq!(repair_custom_model_costs(&dir).unwrap(), 0);

        fs::remove_dir_all(dir).unwrap();
    }
}

#[cfg(test)]
mod metadata_tests {
    use super::*;

    #[test]
    fn normalizes_catalog_field_aliases() {
        // OpenRouter 风格：context_length、architecture.input_modalities、per-token 字符串价格
        let item = json!({
            "id": "z-ai/glm-4.6",
            "context_length": 204800,
            "pricing": {"prompt": "0.0000006", "completion": "0.0000022", "input_cache_read": "0.0000001"},
            "architecture": {"input_modalities": ["text", "image"], "output_modalities": ["text"]},
            "reasoning": {"supported_efforts": ["low", "high"]}
        });
        let meta = normalize_provider_model(&item);
        assert_eq!(meta.context_window, Some(204800));
        assert_eq!(
            meta.input_modalities.as_deref(),
            Some(["text".to_string(), "image".to_string()].as_slice())
        );
        assert_eq!(meta.reasoning, Some(true));
        let json = meta.to_json();
        assert_eq!(json["pricing"]["input"], 0.6);
        assert_eq!(json["pricing"]["output"], 2.2);
        assert_eq!(json["pricing"]["cacheRead"], 0.1);
        assert_eq!(json["thinking_levels"]["high"], "high");

        // Vercel Gateway 风格：context_window/max_tokens、modalities 对象
        let item = json!({
            "id": "glm-5.2",
            "context_window": 1000000,
            "max_tokens": 128000,
            "modalities": {"input": ["text", "image"], "output": ["text"]}
        });
        let meta = normalize_provider_model(&item);
        assert_eq!(meta.context_window, Some(1000000));
        assert_eq!(meta.max_output_tokens, Some(128000));
        assert_eq!(
            meta.input_modalities.as_deref(),
            Some(["text".to_string(), "image".to_string()].as_slice())
        );
    }

    #[test]
    fn fills_gateway_ids_from_pi_without_replacing_advertised_metadata() {
        let raw = json!({"data": [
            {"id": "gpt-6.2-sol", "owned_by": "openai"},
            {"id": "alias", "owned_by": "openai", "display_name": "GPT-6.2 (Sol)", "context_window": 300000, "reasoning": false},
            {"id": "unknown"},
        ]});
        let builtin = json!({
            "id": "gpt-6.2-sol", "provider": "openai", "type": "chat", "name": "GPT-6.2 Sol",
            "context_window": 272000, "max_output_tokens": 128000,
            "input_modalities": ["text", "image"], "output_modalities": ["text"],
            "reasoning": true, "thinking_levels": {"off": null, "minimal": null,"low":"low","medium":"medium","high":"high","xhigh":"xhigh","max":"max"},
            "effort_levels": ["low", "medium", "high", "xhigh", "max"],
        });
        let catalog = normalize_catalog(&raw, "dcloud", "openai-responses", Some(512000), Some(&[builtin]));
        assert_eq!(catalog["piMatched"], 2);
        let models = catalog["data"].as_array().unwrap();
        assert_eq!(models[0]["effort_levels"], json!(["low", "medium", "high", "xhigh", "max"]));
        assert_eq!(pi_model_from_meta(&models[0], "dcloud", None).unwrap()["thinkingLevelMap"]["max"], "max");
        assert_eq!(models[1]["context_window"], 300000);
        assert_eq!(models[1]["effort_levels"], json!([]));
        assert_eq!(models[2]["context_window"], 512000);
        assert!(models[2].get("thinking_levels").is_none());
    }

    #[test]
    fn pi_model_from_meta_drives_pi_context() {
        let entry = json!({
            "id": "glm-5",
            "name": "GLM-5",
            "context_window": 204800,
            "max_output_tokens": 131072,
            "input_modalities": ["text"],
            "output_modalities": ["text"],
            "reasoning": true,
            "pricing": {"input": 1.0, "output": 3.2, "cacheRead": 0.2, "cacheWrite": 0.0}
        });
        let model = pi_model_from_meta(&entry, "test", None).unwrap();
        assert_eq!(model["id"], "glm-5");
        assert_eq!(model["name"], "GLM-5");
        assert_eq!(model["contextWindow"], 204800);
        assert_eq!(model["maxTokens"], 131072);
        assert_eq!(model["input"], json!(["text"]));
        assert_eq!(model["reasoning"], true);
        assert_eq!(
            model["cost"],
            json!({"input": 1.0, "output": 3.2, "cacheRead": 0.2, "cacheWrite": 0.0})
        );
        // thinking_levels 非空时开启 reasoning 并写入映射
        let entry = json!({"id": "m", "reasoning": false, "thinking_levels": {"low": "low", "high": "high"}});
        let model = pi_model_from_meta(&entry, "test", None).unwrap();
        assert_eq!(model["reasoning"], true);
        assert_eq!(model["thinkingLevelMap"]["high"], "high");
    }

    #[test]
    fn pi_model_from_meta_omits_non_positive_limits() {
        let entry = json!({
            "id": "image-model",
            "context_window": 0,
            "max_output_tokens": 0,
            "input_modalities": ["text", "image"]
        });
        let model = pi_model_from_meta(&entry, "test", None).unwrap();
        assert!(model.get("contextWindow").is_none());
        assert!(model.get("maxTokens").is_none());
    }
}
