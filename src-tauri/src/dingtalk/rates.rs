//! Hourly limits outlive inbox cleanup and the optional memory ledger. Persist only the
//! binding, Orbit record ID and timestamps. The inbox seeds older installations and also
//! recovers a delivery whose receipt was saved before the rate window was written.
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

use super::model::{status, Record};

pub(super) const HOUR_MS: i64 = 3_600_000;

#[derive(Default, Serialize, Deserialize)]
pub(super) struct Window(HashMap<String, Slot>);

#[derive(Serialize, Deserialize)]
struct Slot {
    binding: String,
    received_at: i64,
    sent_at: Option<i64>,
}

impl Window {
    pub fn expire(&mut self, now: i64) {
        let since = now - HOUR_MS;
        self.0.retain(|_, slot| slot.received_at >= since || slot.sent_at.is_some_and(|at| at >= since));
    }

    pub fn observe(&mut self, record: &Record, now: i64) {
        if record.binding_id.is_empty() || matches!(record.status.as_str(), status::IGNORED | status::UNBOUND) { return; }
        let sent_at = record.sent_at.filter(|_| record.auto && record.status == status::SENT);
        let since = now - HOUR_MS;
        if record.received_at < since && !sent_at.is_some_and(|at| at >= since) { return; }
        let slot = self.0.entry(record.id.clone()).or_insert_with(|| Slot {
            binding: record.binding_id.clone(), received_at: record.received_at, sent_at: None,
        });
        if sent_at.is_some() { slot.sent_at = sent_at; }
    }

    pub fn runs(&self, binding: &str, now: i64) -> usize {
        self.0.values().filter(|s| s.binding == binding && s.received_at >= now - HOUR_MS).count()
    }

    pub fn sent(&self, binding: &str, now: i64) -> usize {
        self.0.values().filter(|s| s.binding == binding && s.sent_at.is_some_and(|at| at >= now - HOUR_MS)).count()
    }

    pub fn delivered(&self, id: &str) -> bool {
        self.0.get(id).is_some_and(|s| s.sent_at.is_some())
    }
}
