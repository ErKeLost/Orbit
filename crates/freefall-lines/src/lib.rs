//! Freefall's command lines in Rust (Rust brain phase 2a).
//!
//! The line grammar the planner writes (`click 10 20`, `type "hi"`,
//! `press cmd+t`, `box #3 "Search"` ...): parsing, validation, the canonical
//! line, element lines against the turn's table, the 0-1000 grid, key names
//! and draw lines. The Python parser stays the reference:
//! `tests/parity.rs` runs every line the Python test suite parsed, every
//! streamed session, and sweeps of code points, and requires the same result.

pub mod commands;
pub mod draw;
pub mod elements;
pub mod events;
pub mod keys;
pub mod links;
pub mod mapping;

pub use commands::{Command, Elements, LineParser, Parsed, Rejected, parse_line};
