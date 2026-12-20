//! The deny patterns stay linear on adversarial input in the Rust engine
//! (review of #321). Same list and rules as
//! tests/test_gate_backtracking.py: every prefix with every unit of
//! fixtures/backtracking.json, repeated n times and to the 2,000-character
//! cap. A search must not grow faster than linear, must not hit the
//! backtrack limit (an error, which denies where Python may allow), and in a
//! release build must finish in a few ms at the cap.

use std::path::PathBuf;
use std::time::Instant;

use freefall_gate::agent::{agent_search, starts_freefall_agent};
use freefall_gate::deny::{deny_text, normalize_for_deny, windows_asks, windows_deny_text};
use serde_json::Value;

/// Below this a timing is mostly noise, so growth is not judged on it.
const FLOOR_MS: f64 = 0.5;
/// Linear growth doubles the time when the input doubles; quadratic is 4x.
const MAX_RATIO: f64 = 3.0;
/// Release build on an M-series Mac: the slowest unit takes about 5 ms.
const CAP_MS: f64 = 15.0;
/// A search this slow at a small size is exponential: fail before larger ones.
const ABORT_MS: f64 = 500.0;

/// A check: Python deny_text after normalize_for_deny, windows_deny, or the
/// typed Freefall agent rule.
type Check = fn(&str) -> bool;

fn ms(check: Check, text: &str, runs: usize) -> f64 {
    (0..runs)
        .map(|_| {
            let start = Instant::now();
            check(text);
            start.elapsed().as_secs_f64() * 1000.0
        })
        .fold(f64::INFINITY, f64::min)
}

/// Best-of runs for each try: a pair or a cap time fails only when every
/// try fails (other work on the machine makes single timings noisy).
const TRIES: [usize; 3] = [5, 15, 31];

/// The two timings when the bigger text grows faster than linear on every try.
fn grows(check: Check, small: &str, big: &str) -> Option<(f64, f64)> {
    let mut last = None;
    for runs in TRIES {
        let (s, b) = (ms(check, small, runs), ms(check, big, runs));
        if !(b > FLOOR_MS && b > MAX_RATIO * s.max(FLOOR_MS / 2.0)) {
            return None;
        }
        last = Some((s, b));
    }
    last
}

/// The prefix and as many whole units as fit in `length` characters.
fn whole(prefix: &str, unit: &str, length: usize) -> String {
    let n = (length.saturating_sub(prefix.chars().count()) / unit.chars().count()).max(1);
    format!("{prefix}{}", unit.repeat(n))
}

fn deny(t: &str) -> bool {
    deny_text(&normalize_for_deny(t))
}

/// The typed Freefall agent rule (agent.rs): denies or asks, or neither.
fn agent(t: &str) -> bool {
    starts_freefall_agent(t).is_some()
}

#[test]
#[cfg_attr(
    debug_assertions,
    ignore = "timing: make ci-rust and test-gate-parity run it with --release"
)]
fn every_deny_pattern_stays_linear_on_adversarial_repeats() {
    let p = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/backtracking.json");
    let data: Value = serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap();
    let strs = |k: &str| -> Vec<String> {
        data[k]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_string())
            .collect()
    };
    let sizes: Vec<usize> = data["sizes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_u64().unwrap() as usize)
        .collect();
    let cap = data["cap"].as_u64().unwrap() as usize;
    let checks: [(&str, Check); 4] = [
        ("deny", deny),
        ("windows", windows_deny_text),
        ("windows_ask", windows_asks),
        ("agent", agent),
    ];
    let mut slow = vec![];
    let mut worst = (0.0, String::new());
    for prefix in strs("prefixes") {
        for unit in strs("units") {
            for (name, check) in checks {
                let label = format!("{name} {prefix:?} + {unit:?}");
                let text = |n: usize| format!("{prefix}{}", unit.repeat(n));
                if let Some(&n) = sizes.iter().find(|&&n| ms(check, &text(n), 1) > ABORT_MS) {
                    slow.push(format!("{label} x {n}: over {ABORT_MS} ms"));
                    continue;
                }
                let last = sizes.len() - 1;
                let mut pairs = vec![(text(sizes[last - 1]), text(sizes[last]), "x 40 to x 80")];
                let (half_text, cap_text) = (whole(&prefix, &unit, cap / 2), whole(&prefix, &unit, cap));
                // Only runs with the same answer compare: a match ends early.
                if check(&half_text) == check(&cap_text) {
                    pairs.push((half_text, cap_text.clone(), "half cap to cap"));
                }
                for (small, big, what) in pairs {
                    if let Some((s, b)) = grows(check, &small, &big) {
                        slow.push(format!("{label}: {what} {s:.2} -> {b:.2} ms"));
                    }
                }
                let at_cap = ms(check, &cap_text, TRIES[0]);
                if at_cap > worst.0 {
                    worst = (at_cap, label.clone());
                }
                if !cfg!(debug_assertions) && TRIES.iter().all(|&runs| ms(check, &cap_text, runs) > CAP_MS) {
                    slow.push(format!("{label}: {at_cap:.1} ms at the cap"));
                }
            }
        }
    }
    eprintln!("slowest at the cap: {:.2} ms, {}", worst.0, worst.1);
    assert!(slow.is_empty(), "{}", slow.join("\n"));
}

/// The backtrack limit is an error, which denies: none of these may hit it,
/// in the deny patterns or in the agent patterns (agent.rs).
#[test]
fn no_adversarial_repeat_reaches_the_backtrack_limit() {
    let p = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/backtracking.json");
    let data: Value = serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap();
    let cap = data["cap"].as_u64().unwrap() as usize;
    for prefix in data["prefixes"].as_array().unwrap() {
        for unit in data["units"].as_array().unwrap() {
            let t = whole(prefix.as_str().unwrap(), unit.as_str().unwrap(), cap);
            assert!(
                freefall_gate::deny::deny_search(&normalize_for_deny(&t)).is_ok(),
                "deny {t:?}"
            );
            assert!(freefall_gate::deny::windows_search(&t).is_ok(), "windows {t:?}");
            assert!(agent_search(&t).is_ok(), "agent {t:?}");
        }
    }
}
