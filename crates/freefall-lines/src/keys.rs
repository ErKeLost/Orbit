//! Key names: the canonical names the brain plans with, their aliases, and
//! `cmd+shift+t` combos, and the macOS key codes and modifier flags
//! `act.events` plans with. Port of `freefall/act/keys.py`.

use freefall_pycompat::text::{len, lower, strip};

/// Every canonical key name (the keys of `KEY_CODES` in keys.py).
pub const KEY_NAMES: &[&str] = &[
    "a",
    "s",
    "d",
    "f",
    "h",
    "g",
    "z",
    "x",
    "c",
    "v",
    "b",
    "q",
    "w",
    "e",
    "r",
    "y",
    "t",
    "o",
    "u",
    "i",
    "p",
    "l",
    "j",
    "k",
    "n",
    "m",
    "1",
    "2",
    "3",
    "4",
    "6",
    "5",
    "9",
    "7",
    "8",
    "0",
    "=",
    "+",
    "-",
    "]",
    "[",
    "'",
    ";",
    "\\",
    ",",
    "/",
    ".",
    "`",
    "return",
    "tab",
    "space",
    "delete",
    "escape",
    "forwarddelete",
    "home",
    "end",
    "pageup",
    "pagedown",
    "left",
    "right",
    "down",
    "up",
    "help",
    "capslock",
    "f1",
    "f2",
    "f3",
    "f4",
    "f5",
    "f6",
    "f7",
    "f8",
    "f9",
    "f10",
    "f11",
    "f12",
    "volumeup",
    "volumedown",
    "mute",
    "cmd",
    "shift",
    "option",
    "control",
    "fn",
    "rightcmd",
    "rightshift",
    "rightoption",
    "rightcontrol",
];

pub const ALIASES: &[(&str, &str)] = &[
    ("command", "cmd"),
    ("meta", "cmd"),
    ("super", "cmd"),
    ("win", "cmd"),
    ("⌘", "cmd"),
    ("rightwin", "rightcmd"),
    ("rightalt", "rightoption"),
    ("rightctrl", "rightcontrol"),
    ("alt", "option"),
    ("opt", "option"),
    ("⌥", "option"),
    ("ctrl", "control"),
    ("ctl", "control"),
    ("⌃", "control"),
    ("⇧", "shift"),
    ("enter", "return"),
    ("ret", "return"),
    ("↩", "return"),
    ("esc", "escape"),
    ("backspace", "delete"),
    ("bksp", "delete"),
    ("del", "forwarddelete"),
    ("pgup", "pageup"),
    ("pgdn", "pagedown"),
    ("page_up", "pageup"),
    ("page_down", "pagedown"),
    ("arrowleft", "left"),
    ("arrowright", "right"),
    ("arrowup", "up"),
    ("arrowdown", "down"),
    ("spacebar", "space"),
    ("minus", "-"),
    ("equal", "="),
    ("equals", "="),
    ("comma", ","),
    ("period", "."),
    ("slash", "/"),
    ("backslash", "\\"),
    ("semicolon", ";"),
    ("quote", "'"),
    ("backtick", "`"),
    ("grave", "`"),
    ("plus", "+"),
];

/// Modifier keys (the keys of `MODIFIER_FLAGS`).
pub const MODIFIERS: &[&str] = &[
    "shift",
    "control",
    "option",
    "cmd",
    "fn",
    "rightshift",
    "rightcontrol",
    "rightoption",
    "rightcmd",
];

/// The macOS virtual key code of each name in [`KEY_NAMES`], in the same
/// order (`KEY_CODES` in keys.py): what `act.events` posts.
pub const KEY_CODE_VALUES: &[u16] = &[
    0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 12, 13, 14, 15, 16, 17, 31, 32, 34, 35, 37, 38, 40, 45, 46, 18, 19, 20, 21, 22,
    23, 25, 26, 28, 29, 24, 24, 27, 30, 33, 39, 41, 42, 43, 44, 47, 50, 36, 48, 49, 51, 53, 117, 115, 119, 116, 121,
    123, 124, 125, 126, 114, 57, 122, 120, 99, 118, 96, 97, 98, 100, 101, 109, 103, 111, 72, 73, 74, 55, 56, 58, 59,
    63, 54, 60, 61, 62,
];

/// Modifier flag bits (`MODIFIER_FLAGS` in keys.py); a right-hand key sets
/// the same bit as its left-hand twin.
pub const MODIFIER_FLAGS: &[(&str, u64)] = &[
    ("shift", 0x00020000),
    ("control", 0x00040000),
    ("option", 0x00080000),
    ("cmd", 0x00100000),
    ("fn", 0x00800000),
    ("rightshift", 0x00020000),
    ("rightcontrol", 0x00040000),
    ("rightoption", 0x00080000),
    ("rightcmd", 0x00100000),
];

/// The key code of a canonical key name.
pub fn key_code(k: &str) -> Option<u16> {
    KEY_NAMES.iter().position(|n| *n == k).map(|i| KEY_CODE_VALUES[i])
}

/// `flags_for`: the modifier flag bits of these keys (others add nothing).
pub fn flags_for<'a>(keys: impl IntoIterator<Item = &'a str>) -> u64 {
    keys.into_iter()
        .filter_map(|k| MODIFIER_FLAGS.iter().find(|(m, _)| *m == k).map(|(_, f)| *f))
        .fold(0, |a, f| a | f)
}

pub fn is_key(k: &str) -> bool {
    KEY_NAMES.contains(&k)
}

pub fn is_modifier(k: &str) -> bool {
    MODIFIERS.contains(&k)
}

/// The canonical key name, or None. `windows_keys`: the brain reads key
/// names as on Windows, where the literal Delete key is forward delete.
pub fn normalize_key(name: &str, windows_keys: bool) -> Option<String> {
    let k = lower(strip(name));
    if k.is_empty() {
        return None;
    }
    if len(&k) == 1 && is_key(&k) {
        return Some(k);
    }
    if windows_keys && k == "delete" {
        return Some("forwarddelete".into());
    }
    let k = ALIASES
        .iter()
        .find(|(a, _)| *a == k)
        .map_or(k.clone(), |(_, v)| v.to_string());
    is_key(&k).then_some(k)
}

/// "cmd+shift+t" -> ["cmd", "shift", "t"]; None if any key is unknown.
pub fn parse_combo(combo: &str, windows_keys: bool) -> Option<Vec<String>> {
    let text = strip(combo);
    if text == "+" {
        return None;
    }
    let joined = text.replace(' ', "");
    let mut parts: Vec<&str> = joined.split('+').collect();
    if parts.last() == Some(&"") && text.ends_with("++") {
        parts.truncate(parts.len().saturating_sub(2));
        parts.push("+");
    }
    let mut keys = vec![];
    for p in parts {
        if p.is_empty() {
            return None;
        }
        keys.push(normalize_key(p, windows_keys)?);
    }
    (!keys.is_empty()).then_some(keys)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_aliases_and_combos() {
        assert_eq!(normalize_key(" Ctrl ", false).as_deref(), Some("control"));
        assert_eq!(normalize_key("delete", true).as_deref(), Some("forwarddelete"));
        assert_eq!(normalize_key("delete", false).as_deref(), Some("delete"));
        assert_eq!(normalize_key("\u{212a}", false).as_deref(), Some("k"));
        assert_eq!(parse_combo("cmd+shift+t", false).unwrap(), ["cmd", "shift", "t"]);
        assert_eq!(parse_combo("cmd++", false).unwrap(), ["cmd", "+"]);
        assert!(parse_combo("+", false).is_none());
        assert!(parse_combo("cmd+nope", false).is_none());
    }
}
