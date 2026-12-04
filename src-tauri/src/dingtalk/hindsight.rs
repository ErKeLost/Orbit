//! Hindsight HTTP client for the DingTalk bridge. The source records stay in
//! Orbit; an indexed document always points back to one manually sent reply.

use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::time::Duration;

use super::memory::Entry;
use crate::channels::guard::{sanitize, GuardOptions};

pub(crate) const SYNC_BATCH: usize = 8;
pub(crate) type Index = HashMap<String, HashSet<String>>;
const BANK_PREFIX: &str = "orbit-dingtalk-";
const SOURCE_PREFIX: &str = "orbit-dingtalk:";

pub(crate) fn bank_id(cwd: &str, conversation_id: &str) -> String {
    let digest = format!("{:x}", Sha256::digest(format!("{cwd}\0{conversation_id}")));
    format!("{BANK_PREFIX}{}", &digest[..32])
}

fn permitted_bank(bank: &str) -> bool {
    bank.strip_prefix(BANK_PREFIX)
        .is_some_and(|id| id.len() == 32 && id.bytes().all(|byte| byte.is_ascii_hexdigit()))
}

pub(crate) fn clean(text: &str, cwd: &str, max_chars: usize) -> String {
    sanitize(text, &GuardOptions { cwd, allow_code: false, max_chars }).text
}

fn retain_body(entries: &[Entry]) -> Value {
    let items: Vec<_> = entries.iter().map(|entry| {
        let question = clean(&entry.question, &entry.cwd, 1600);
        let answer = clean(&entry.answer, &entry.cwd, 4000);
        let context = format!("{SOURCE_PREFIX}{}", entry.id);
        let content = format!("Historical DingTalk question: {question}\n\nManually confirmed reply: {answer}");
        json!({
            "content": content,
            "context": context,
            "document_id": entry.id,
            "metadata": { "sent_at_ms": entry.sent_at.to_string(), "human_edited": entry.edited.to_string() }
        })
    }).collect();
    json!({ "items": items, "async": false })
}

#[derive(Deserialize)]
pub(crate) struct Recalled {
    pub(crate) text: String,
    document_id: Option<String>,
    context: Option<String>,
}

impl Recalled {
    pub(crate) fn source_id(&self) -> Option<&str> {
        self.document_id.as_deref().or_else(|| self.context.as_deref()?.strip_prefix(SOURCE_PREFIX))
    }
}

pub(crate) struct Client {
    base_url: String,
    agent: ureq::Agent,
}

impl Default for Client {
    fn default() -> Self {
        Self::new("http://127.0.0.1:9077".to_string())
    }
}

impl Client {
    pub(crate) fn new(base_url: String) -> Self {
        let agent = ureq::AgentBuilder::new()
            .redirects(0)
            .try_proxy_from_env(false)
            .timeout_connect(Duration::from_millis(500))
            .build();
        Self { base_url, agent }
    }

    fn url(&self, bank: &str, suffix: &str) -> Result<String, String> {
        if !permitted_bank(bank) {
            return Err("无效的钉钉记忆库".into());
        }
        Ok(format!("{}/v1/default/banks/{bank}{suffix}", self.base_url))
    }

    fn post<T: serde::de::DeserializeOwned>(
        &self, url: &str, body: Value, timeout: Duration,
    ) -> Result<T, String> {
        let response = self.agent.post(url)
            .timeout(timeout)
            .set("Content-Type", "application/json")
            .send_string(&body.to_string())
            .map_err(http_error)?;
        if !(200..300).contains(&response.status()) {
            return Err(format!("Hindsight HTTP {}", response.status()));
        }
        serde_json::from_reader(response.into_reader().take(256 * 1024))
            .map_err(|_| "Hindsight 返回了无法识别的响应".to_string())
    }

    pub(crate) fn retain(&self, bank: &str, entries: &[Entry]) -> Result<(), String> {
        #[derive(Deserialize)]
        struct RetainResponse { success: bool }
        let response: RetainResponse = self.post(
            &self.url(bank, "/memories")?, retain_body(entries), Duration::from_secs(90),
        )?;
        if response.success { Ok(()) } else { Err("Hindsight 未确认写入".into()) }
    }

    pub(crate) fn recall(&self, bank: &str, query: &str) -> Result<Vec<Recalled>, String> {
        #[derive(Deserialize)]
        struct RecallResponse { results: Vec<Recalled> }
        let response: RecallResponse = self.post(
            &self.url(bank, "/memories/recall")?,
            json!({ "query": query, "budget": "low", "max_tokens": 480, "types": ["world", "experience"] }),
            Duration::from_secs(2),
        )?;
        Ok(response.results)
    }

    pub(crate) fn delete_bank(&self, bank: &str) -> Result<(), String> {
        let result = self.agent.delete(&self.url(bank, "")?).timeout(Duration::from_secs(2)).call();
        match result {
            Ok(response) if (200..300).contains(&response.status()) => Ok(()),
            Ok(response) => Err(format!("Hindsight HTTP {}", response.status())),
            Err(ureq::Error::Status(404, _)) => Ok(()),
            Err(error) => Err(http_error(error)),
        }
    }
}

fn http_error(error: ureq::Error) -> String {
    // Server error bodies can contain the supplied question or provider details.
    match error {
        ureq::Error::Status(code, _) => format!("Hindsight HTTP {code}"),
        ureq::Error::Transport(_) => "本机 Hindsight 无法连接或响应超时".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memories_are_partitioned_by_group_and_project() {
        let bank = bank_id("/project", "group");
        assert!(permitted_bank(&bank));
        assert_ne!(bank, bank_id("/project", "other"));
        assert_ne!(bank, bank_id("/other", "group"));
        assert!(Client::default().url("../other", "").is_err());
    }

    #[test]
    fn retain_payload_contains_the_redacted_approved_reply_and_its_source_id() {
        let entry = Entry {
            id: "source-id".into(), cwd: "/project".into(), conversation_id: "group".into(),
            title: "private group".into(), sender: "private author".into(),
            question: "Build failed with sk-abcdefghijklmnopqrstuvwx".into(),
            quoted: "unrelated quoted chat".into(), answer: "See /project/src/build.ts".into(),
            edited: true, confidence: None, auto: false, sent_at: 1735689600000,
        };
        let body = retain_body(&[entry]);
        let item = &body["items"][0];
        assert_eq!(item["document_id"], "source-id");
        assert_eq!(item["context"], "orbit-dingtalk:source-id");
        assert_eq!(item["metadata"]["human_edited"], "true");
        let body = body.to_string();
        assert!(body.contains("src/build.ts"));
        for excluded in ["/project", "sk-abcdef", "private group", "private author", "unrelated quoted chat"] {
            assert!(!body.contains(excluded));
        }
    }
}
