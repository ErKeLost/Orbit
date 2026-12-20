//! Key names as the gate reads a client's report of held keys: port of
//! `_reported_name` in `freefall/server/dispatch.py`. The key tables and
//! `normalize_key` are the line parser's (`freefall_lines::keys`), and
//! `strip` and `lower` read characters as Python does
//! (`freefall_pycompat::text`). `tests/parity.rs` checks every name, alias
//! and swept code point against Python.

use freefall_lines::keys::normalize_key;
use freefall_pycompat::text::{lower, strip};

/// `_reported_name`: a client's held-key name as the gate names it.
/// mouse_left is the mouse; the Windows and Linux clients send ctrl, alt
/// and win, which are control, option and cmd; a side is dropped
/// (rightctrl is control). A name normalize_key does not know stays as
/// sent, stripped and lowercased. `windows_keys`: the brain reads key names
/// as on Windows, where the literal Delete key is forward delete.
pub fn reported_name(name: &str, windows_keys: bool) -> String {
    let k = lower(strip(name));
    if k.starts_with("mouse") {
        return "mouse".into();
    }
    crate::rules::unside(&normalize_key(&k, windows_keys).unwrap_or(k))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn client_names_become_gate_names() {
        for (sent, want) in [
            ("ctrl", "control"),
            ("alt", "option"),
            ("win", "cmd"),
            ("RightCtrl", "control"),
            (" rightalt ", "option"),
            ("mouse_left", "mouse"),
            ("Mouse", "mouse"),
            ("shift", "shift"),
            ("q", "q"),
            ("Weird Key", "weird key"),
            ("\u{1c}ctrl\u{1f}", "control"),
            ("X\u{1c89}", "x\u{1c89}"),
        ] {
            assert_eq!(reported_name(sent, false), want, "{sent:?}");
        }
        assert_eq!(reported_name("delete", true), "forwarddelete");
        assert_eq!(reported_name("delete", false), "delete");
    }
}
