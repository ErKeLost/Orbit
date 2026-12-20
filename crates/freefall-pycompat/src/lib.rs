//! How Python's `str` and `re` read text, for the Rust brain.
//!
//! The Python brain stays the reference while it is rebuilt in Rust
//! (the Rust brain plan in the dev repo). Its rules are written with
//! `re` patterns and `str` methods, which read characters differently from
//! Rust's `regex` and `str`: whitespace, word characters, digits of other
//! scripts, printable characters, case folding, `$`, rounding. This crate
//! gives the Rust brain Python's behaviour, from tables generated with the
//! Python the app ships (`pyclass.rs`).

pub mod pattern;
#[rustfmt::skip]
pub mod pyclass;
pub mod re;
pub mod text;
