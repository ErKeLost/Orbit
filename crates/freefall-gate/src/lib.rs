//! Freefall's safety gate in Rust (Rust brain phase 1).
//!
//! This crate holds the parts of `freefall/safety/gate.py` that are pure
//! rules: the hard deny rules on typed text, the always-confirm key
//! combinations, and which commands get a risk check. The Python gate stays
//! the reference: `tests/parity.rs` runs every input the Python test suite
//! fed the gate (plus sweeps of key combinations and code points) and
//! requires the same verdict and reason. Regenerate the fixture with
//! `make parity-fixtures` (dev repo) after any change to the Python gate.

pub mod agent;
pub mod deny;
pub mod keys;
#[rustfmt::skip]
pub mod pypatterns;
pub mod rules;

/// Python's character tables and the pattern translator (shared crate).
pub use freefall_pycompat::{pattern, pyclass};

pub use deny::{deny_text, normalize_for_deny, windows_deny_text};
pub use rules::{Action, Command, Platform, Rules, Verdict};
