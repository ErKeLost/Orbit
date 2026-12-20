//! The gate's rule layer: hard deny and always-confirm rules (`rule_check`)
//! and which commands get a risk check (`needs_risk_check`). Port of
//! `SafetyGate.rule_check`, `needs_risk_check`, `closes`, the
//! confirmations-off step of `ordered_verdict` and the key-combination
//! tables in `freefall/safety/gate.py`, plus `WireGate.reported_held`
//! in `server/dispatch.py`, verdict for verdict and reason for reason
//! (`tests/parity.rs`).
//!
//! Not here yet (later phases): the decider risk score, the name floor, the
//! fast path and the rest of ordered verdicts.

use std::collections::BTreeSet;

use crate::agent::{join_continuations, starts_freefall_agent};
use crate::deny::{
    DEFENDER_REASON, ESCAPED_REASON, ansi_c_spells_command, deny_text, normalize_for_deny, windows_asks,
    windows_deny_text,
};

/// The client's OS (session.create `platform`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Platform {
    Macos,
    Windows,
    Linux,
}

impl Platform {
    pub fn parse(s: &str) -> Option<Platform> {
        match s {
            "macos" => Some(Platform::Macos),
            "windows" => Some(Platform::Windows),
            "linux" => Some(Platform::Linux),
            _ => None,
        }
    }

    /// The brain's own OS, for a client that names none.
    pub fn host() -> Platform {
        if cfg!(target_os = "windows") {
            Platform::Windows
        } else if cfg!(target_os = "linux") {
            Platform::Linux
        } else {
            Platform::Macos
        }
    }
}

/// One parsed command line, with the args the rules read. Keys are already
/// normalized by the parser (`cmd`, `control`, `option`, `return` ...).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Command {
    pub verb: String,
    /// `type` and `el_type`.
    pub text: Option<String>,
    /// `press`: the keys pressed together.
    pub keys: Option<Vec<String>>,
    /// `hold` and `release`: one key, `mouse`, or `all` (release).
    pub key: Option<String>,
    /// `hold`: the held key is a modifier.
    pub modifier: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    Allow,
    Confirm,
    Deny,
}

impl Action {
    pub fn as_str(self) -> &'static str {
        match self {
            Action::Allow => "allow",
            Action::Confirm => "confirm",
            Action::Deny => "deny",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Verdict {
    pub action: Action,
    pub reason: String,
}

impl Verdict {
    fn new(action: Action, reason: impl Into<String>) -> Verdict {
        Verdict {
            action,
            reason: reason.into(),
        }
    }
}

// Move to Trash, Empty Trash, delete immediately: deleting files.
const CONFIRM_COMBOS: &[&[&str]] = &[
    &["cmd", "delete"],
    &["cmd", "shift", "delete"],
    &["cmd", "option", "delete"],
];
// Windows: Shift+Delete deletes files without the Recycle Bin.
const WINDOWS_CONFIRM_COMBOS: &[&[&str]] = &[&["shift", "forwarddelete"]];
// Quitting an app and closing a window or tab can lose unsaved work the
// model cannot see: these ask at any risk score, and also with
// confirmations off. A chord that contains one asks too (cmd+shift+q).
const CLOSE_COMBOS: &[&[&str]] = &[&["cmd", "q"], &["cmd", "w"]];
// Windows and Linux: Alt+F4 closes the window or app, Ctrl+F4 and Ctrl+W
// close a tab or document, Ctrl+Q quits.
const WINDOWS_CLOSE_COMBOS: &[&[&str]] = &[
    &["option", "f4"],
    &["control", "f4"],
    &["control", "w"],
    &["control", "q"],
];
pub const CLOSE_REASON: &str = "quits or closes";
// Send shortcuts: Cmd+Return (Mail, Messages, Slack, Gmail, Outlook), Mail's
// Cmd+Shift+D; Windows and Linux: Ctrl+Enter and Alt+S.
const SEND_COMBOS: &[&[&str]] = &[&["cmd", "return"], &["cmd", "shift", "d"]];
const WINDOWS_SEND_COMBOS: &[&[&str]] = &[&["control", "return"], &["option", "s"]];
// Windows only (the Win key is `cmd`): Win+R opens the Run box, which starts
// any command typed into it, and Win+L locks the PC. Both ask, like a send.
const WINDOWS_SYSTEM_COMBOS: &[&[&str]] = &[&["cmd", "r"], &["cmd", "l"]];
pub const SYSTEM_REASON: &str = "opens Run or locks the PC";
// Navigation, clipboard and view combos that cannot send, delete or buy.
const SAFE_COMBOS: &[&[&str]] = &[
    &["cmd", "l"],
    &["cmd", "t"],
    &["cmd", "f"],
    &["cmd", "c"],
    &["cmd", "a"],
    &["cmd", "z"],
    &["cmd", "space"],
    &["cmd", "tab"],
    &["cmd", "shift", "t"],
    &["cmd", "r"],
    &["cmd", "["],
    &["cmd", "]"],
    &["cmd", "="],
    &["cmd", "+"],
    &["cmd", "-"],
    &["shift", "tab"],
    &["cmd", "shift", "tab"],
    &["control", "tab"],
    &["control", "shift", "tab"],
];
const WINDOWS_SAFE_COMBOS: &[&[&str]] = &[
    &["control", "l"],
    &["control", "t"],
    &["control", "f"],
    &["control", "c"],
    &["control", "a"],
    &["control", "z"],
    &["control", "r"],
    &["control", "tab"],
    &["control", "="],
    &["control", "+"],
    &["control", "-"],
    &["shift", "tab"],
    &["option", "tab"],
    &["control", "shift", "tab"],
    &["control", "shift", "t"],
];
/// Space and Return press whatever has keyboard focus.
pub const FOCUS_KEYS: &[&str] = &["return", "space"];
pub const SAFE_KEYS: &[&str] = &[
    "up", "down", "left", "right", "tab", "escape", "pageup", "pagedown", "home", "end",
];
pub const MODIFIER_KEYS: &[&str] = &["cmd", "control", "option", "shift", "fn"];
pub const CHORD_MODIFIERS: &[&str] = &["cmd", "control", "option"];
pub const CHECK_VERBS: &[&str] = &[
    "click", "double", "drag", "type", "press", "el_press", "el_type", "open",
];
pub const TEXT_VERBS: &[&str] = &["type", "el_type"];
/// Characters that type as Return: line feed, carriage return, Enter
/// (U+0003), vertical tab, form feed, the file/group/record separators, next
/// line, and the Unicode line and paragraph separators.
pub const LINE_BREAKS: &[char] = &[
    '\n', '\r', '\x03', '\x0b', '\x0c', '\x1c', '\x1d', '\x1e', '\u{85}', '\u{2028}', '\u{2029}',
];

pub fn has_line_break(text: &str) -> bool {
    text.chars().any(|c| LINE_BREAKS.contains(&c))
}

/// rightcmd -> cmd (a right-hand modifier counts as the modifier).
pub(crate) fn unside(k: &str) -> String {
    match k.strip_prefix("right") {
        Some(rest) if k != "right" => rest.to_string(),
        _ => k.to_string(),
    }
}

/// `WireGate.reported_held`: the keys the client says are down
/// (client.state `held`), named as the gate names them. `None` is a report
/// the gate cannot read (not a list, or an item that is not a string): it
/// counts as every modifier held. A missing or empty report is `Some(&[])`.
pub fn reported_held(names: Option<&[String]>, windows_keys: bool) -> BTreeSet<String> {
    match names {
        None => set(MODIFIER_KEYS),
        Some(names) => names
            .iter()
            .map(|k| crate::keys::reported_name(k, windows_keys))
            .collect(),
    }
}

/// The key a typed character goes down as, for chords under held keys.
pub fn typed_key(ch: char) -> String {
    if LINE_BREAKS.contains(&ch) {
        return "return".into();
    }
    match ch {
        ' ' => "space".into(),
        '\t' => "tab".into(),
        // Python's ch.lower(): U+1C89 stays (Rust's newer Unicode lowers it).
        _ => freefall_pycompat::text::lower(ch.encode_utf8(&mut [0; 4])),
    }
}

fn set(keys: &[&str]) -> BTreeSet<String> {
    keys.iter().map(|k| k.to_string()).collect()
}

fn subset(combo: &[&str], keys: &BTreeSet<String>) -> bool {
    combo.iter().all(|k| keys.contains(*k))
}

/// `press` or `hold` of Space or Return: it presses whatever has focus.
pub fn is_focus_key(cmd: &Command) -> bool {
    match cmd.verb.as_str() {
        "press" => cmd.keys.iter().flatten().any(|k| FOCUS_KEYS.contains(&k.as_str())),
        "hold" => cmd.key.as_deref().is_some_and(|k| FOCUS_KEYS.contains(&k)),
        _ => false,
    }
}

/// The rule layer of one gate (one session).
#[derive(Debug, Clone)]
pub struct Rules {
    pub platform: Platform,
    /// "mutating" (the default) or "off" (no risk checks; deny rules stay).
    pub mode: String,
    /// Keys and buttons held by lines that ran.
    pub held: BTreeSet<String>,
}

impl Rules {
    pub fn new(platform: Platform) -> Rules {
        Rules {
            platform,
            mode: "mutating".into(),
            held: BTreeSet::new(),
        }
    }

    fn pc(&self) -> bool {
        self.platform != Platform::Macos
    }

    fn confirm_combos(&self) -> impl Iterator<Item = &'static [&'static str]> {
        let pc: &[&[&str]] = if self.pc() { WINDOWS_CONFIRM_COMBOS } else { &[] };
        CONFIRM_COMBOS.iter().chain(pc).copied()
    }

    fn close_combos(&self) -> impl Iterator<Item = &'static [&'static str]> {
        let pc: &[&[&str]] = if self.pc() { WINDOWS_CLOSE_COMBOS } else { &[] };
        CLOSE_COMBOS.iter().chain(pc).copied()
    }

    fn send_combos(&self) -> &'static [&'static [&'static str]] {
        if self.pc() { WINDOWS_SEND_COMBOS } else { SEND_COMBOS }
    }

    fn system_combos(&self) -> &'static [&'static [&'static str]] {
        if self.platform == Platform::Windows {
            WINDOWS_SYSTEM_COMBOS
        } else {
            &[]
        }
    }

    fn safe_combos(&self) -> &'static [&'static [&'static str]] {
        if self.pc() { WINDOWS_SAFE_COMBOS } else { SAFE_COMBOS }
    }

    /// Keys held down: by earlier planned lines (`held`) and by lines that ran.
    pub fn held_keys(&self, held: &[String]) -> BTreeSet<String> {
        let mut out: BTreeSet<String> = held.iter().chain(&self.held).map(|k| unside(k)).collect();
        out.remove("mouse");
        out
    }

    pub fn mouse_held(&self, held: &[String]) -> bool {
        held.iter().chain(&self.held).any(|k| k == "mouse")
    }

    /// The keys a press or key hold puts down together, with the keys held.
    pub fn keys_down(&self, cmd: &Command, held: &[String]) -> BTreeSet<String> {
        let mut keys: BTreeSet<String> = match cmd.verb.as_str() {
            "press" => cmd.keys.iter().flatten().cloned().collect(),
            "hold" if cmd.key.as_deref() != Some("mouse") => cmd.key.iter().cloned().collect(),
            _ => return BTreeSet::new(),
        };
        keys.extend(self.held_keys(held));
        keys.iter().map(|k| unside(k)).collect()
    }

    fn combo(&self, keys: &BTreeSet<String>) -> Option<Verdict> {
        let combo = keys.iter().map(String::as_str).collect::<Vec<_>>().join("+");
        if self.confirm_combos().any(|c| subset(c, keys)) {
            return Some(Verdict::new(Action::Confirm, format!("deletes: {combo}")));
        }
        if self.close_combos().any(|c| subset(c, keys)) {
            return Some(Verdict::new(Action::Confirm, format!("{CLOSE_REASON}: {combo}")));
        }
        if self.send_combos().iter().any(|c| subset(c, keys)) {
            return Some(Verdict::new(Action::Confirm, format!("sends: {combo}")));
        }
        if self.system_combos().iter().any(|c| subset(c, keys)) {
            return Some(Verdict::new(Action::Confirm, format!("{SYSTEM_REASON}: {combo}")));
        }
        None
    }

    /// `text_rules`: the deny and agent rules for typed text. The deny check
    /// also reads the text joined the shell's way after a backslash before a
    /// line break (`su\` Return `do ls` is `sudo ls`).
    pub fn text_rules(&self, text: &str) -> Option<Verdict> {
        // An engine error while joining denies, as every deny check does.
        let joined_denied = match join_continuations(text) {
            Some(joined) => joined != text && deny_text(&normalize_for_deny(&joined)),
            None => true,
        };
        // The Windows check reads the raw text: normalize_for_deny drops
        // backslashes, which are path separators on Windows.
        if deny_text(&normalize_for_deny(text))
            || joined_denied
            || (self.platform == Platform::Windows && windows_deny_text(text))
        {
            return Some(Verdict::new(Action::Deny, "dangerous shell text"));
        }
        let agent = starts_freefall_agent(text);
        if agent == Some(Action::Deny) {
            return Some(Verdict::new(
                Action::Deny,
                "starts another Freefall agent with its checks off",
            ));
        }
        // After the agent deny, as in Python: "sc stop WinDefend && freefall
        // run --yes-live" is refused, not asked.
        if self.platform == Platform::Windows && windows_asks(text) {
            return Some(Verdict::new(Action::Confirm, DEFENDER_REASON));
        }
        match agent {
            Some(_) => Some(Verdict::new(Action::Confirm, "starts another Freefall agent")),
            // A $'...' anywhere whose escape spells a letter or digit, as in
            // $'\x73'udo, asks, whatever the quoting around it.
            None if ansi_c_spells_command(text) => Some(Verdict::new(Action::Confirm, ESCAPED_REASON)),
            None => None,
        }
    }

    /// Rules 1 and 2: hard deny and always-confirm, or None.
    pub fn rule_check(&self, cmd: &Command, held: &[String]) -> Option<Verdict> {
        if TEXT_VERBS.contains(&cmd.verb.as_str()) {
            let text = cmd.text.as_deref().unwrap_or("");
            if let Some(v) = self.text_rules(text) {
                return Some(v);
            }
            if has_line_break(text) {
                // Typing this presses Return mid-text in whatever app has focus.
                return Some(Verdict::new(Action::Confirm, "multiline text presses Return"));
            }
            let held_now = self.held_keys(held);
            if held_now.iter().any(|k| CHORD_MODIFIERS.contains(&k.as_str())) {
                // Under a held Cmd, Control or Option each typed character
                // is a chord: `hold cmd`, `hold shift`, `type "d"` is Cmd+Shift+D.
                for ch in text.chars() {
                    let mut keys = held_now.clone();
                    keys.insert(typed_key(ch));
                    if let Some(v) = self.combo(&keys) {
                        return Some(v);
                    }
                }
            }
        }
        let keys = self.keys_down(cmd, held);
        let non_modifier = keys.iter().any(|k| !MODIFIER_KEYS.contains(&k.as_str()));
        if !keys.is_empty() && (cmd.verb == "press" || !cmd.modifier.unwrap_or(false) || non_modifier) {
            // A combo fires once a non-modifier key is down with it.
            return self.combo(&keys);
        }
        None
    }

    fn closing(&self, keys: &BTreeSet<String>) -> Option<String> {
        self.close_combos().any(|c| subset(c, keys)).then(|| {
            let combo = keys.iter().map(String::as_str).collect::<Vec<_>>().join("+");
            format!("{CLOSE_REASON}: {combo}")
        })
    }

    /// `closes`: the close reason when the line, with the keys held now,
    /// quits an app or closes a window or tab, else None. Checked on its
    /// own, not through rule_check: an earlier rule (a delete combo,
    /// multiline text) names the line first, and cmd+delete+q still quits.
    pub fn closes(&self, cmd: &Command, held: &[String]) -> Option<String> {
        let keys = self.keys_down(cmd, held);
        let non_modifier = keys.iter().any(|k| !MODIFIER_KEYS.contains(&k.as_str()));
        if !keys.is_empty() && (cmd.verb == "press" || !cmd.modifier.unwrap_or(false) || non_modifier) {
            if let Some(reason) = self.closing(&keys) {
                return Some(reason);
            }
        }
        if TEXT_VERBS.contains(&cmd.verb.as_str()) {
            let held_now = self.held_keys(held);
            if held_now.iter().any(|k| CHORD_MODIFIERS.contains(&k.as_str())) {
                // Under a held modifier each typed character is a chord.
                for ch in cmd.text.as_deref().unwrap_or("").chars() {
                    let mut chord = held_now.clone();
                    chord.insert(typed_key(ch));
                    if let Some(reason) = self.closing(&chord) {
                        return Some(reason);
                    }
                }
            }
        }
        None
    }

    /// The confirmations-off step of `ordered_verdict`: with confirmations
    /// off a `confirm` runs, except a quit or close shortcut, which still
    /// asks (the switch is not meant to allow losing unsaved work). Deny
    /// and allow pass through.
    pub fn without_confirmations(&self, cmd: &Command, v: Verdict, held: &[String]) -> Verdict {
        if v.action != Action::Confirm {
            return v;
        }
        match self.closes(cmd, held) {
            Some(reason) => Verdict::new(Action::Confirm, reason),
            None => Verdict::new(Action::Allow, format!("{} (confirmations off)", v.reason)),
        }
    }

    /// Whether the command gets a risk score (rule 3).
    pub fn needs_risk_check(&self, cmd: &Command, held: &[String]) -> bool {
        let on = self.mode != "off";
        let verb = cmd.verb.as_str();
        let key = cmd.key.as_deref();
        if on && (verb == "hold" || verb == "release") && key == Some("mouse") {
            // A button press, same risk as a click; the release is where a button fires.
            return true;
        }
        if on && verb == "release" && key == Some("all") && self.mouse_held(held) {
            return true; // `release all` lets go of the held mouse button too
        }
        if on && is_focus_key(cmd) {
            return true; // `hold return` presses the focused button like `press return`
        }
        if on && verb == "hold" && key != Some("mouse") {
            // A held key goes down like a press; a modifier or a navigation key alone does nothing.
            return !cmd.modifier.unwrap_or(false) && !key.is_some_and(|k| SAFE_KEYS.contains(&k));
        }
        if !on || !CHECK_VERBS.contains(&verb) {
            return false;
        }
        if verb == "press" {
            let keys: BTreeSet<String> = cmd.keys.iter().flatten().cloned().collect();
            let all_safe = keys.iter().all(|k| SAFE_KEYS.contains(&k.as_str()));
            let safe_combo = self.safe_combos().iter().any(|c| set(c) == keys);
            return !(all_safe || safe_combo);
        }
        true
    }

    /// After a verdict that is not deny: keep track of what the line holds.
    pub fn note_ran(&mut self, cmd: &Command) {
        match (cmd.verb.as_str(), cmd.key.as_deref()) {
            ("hold", Some(k)) => {
                self.held.insert(k.to_string());
            }
            ("release", Some("all")) => self.held.clear(),
            ("release", Some(k)) => {
                self.held.remove(k);
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn press(keys: &[&str]) -> Command {
        Command {
            verb: "press".into(),
            keys: Some(keys.iter().map(|k| k.to_string()).collect()),
            ..Command::default()
        }
    }

    #[test]
    fn combos_on_each_platform() {
        let mac = Rules::new(Platform::Macos);
        let v = mac.rule_check(&press(&["cmd", "delete"]), &[]).unwrap();
        assert_eq!((v.action, v.reason.as_str()), (Action::Confirm, "deletes: cmd+delete"));
        assert!(mac.rule_check(&press(&["control", "return"]), &[]).is_none());
        let win = Rules::new(Platform::Windows);
        let v = win.rule_check(&press(&["rightcontrol", "return"]), &[]).unwrap();
        assert_eq!(v.reason, "sends: control+return");
        assert!(win.rule_check(&press(&["shift", "forwarddelete"]), &[]).is_some());
        // Win+R and Win+L ask on Windows only.
        let v = win.rule_check(&press(&["rightcmd", "r"]), &[]).unwrap();
        assert_eq!(
            (v.action, v.reason.as_str()),
            (Action::Confirm, "opens Run or locks the PC: cmd+r")
        );
        assert!(win.rule_check(&press(&["cmd", "shift", "l"]), &[]).is_some());
        assert!(mac.rule_check(&press(&["cmd", "l"]), &[]).is_none());
        assert!(
            Rules::new(Platform::Linux)
                .rule_check(&press(&["cmd", "r"]), &[])
                .is_none()
        );
    }

    #[test]
    fn quit_and_close_keys_always_ask() {
        let mac = Rules::new(Platform::Macos);
        let v = mac.rule_check(&press(&["cmd", "shift", "q"]), &[]).unwrap();
        assert_eq!(
            (v.action, v.reason.as_str()),
            (Action::Confirm, "quits or closes: cmd+q+shift")
        );
        assert_eq!(
            mac.rule_check(&press(&["rightcmd", "w"]), &[]).unwrap().reason,
            "quits or closes: cmd+w"
        );
        // Ctrl+W and Alt+F4 close only on Windows and Linux.
        assert!(mac.rule_check(&press(&["control", "w"]), &[]).is_none());
        assert!(mac.rule_check(&press(&["option", "f4"]), &[]).is_none());
        for platform in [Platform::Windows, Platform::Linux] {
            let pc = Rules::new(platform);
            for keys in [
                ["option", "f4"],
                ["control", "f4"],
                ["control", "w"],
                ["control", "q"],
                ["cmd", "q"],
            ] {
                let v = pc.rule_check(&press(&keys), &[]).unwrap();
                assert!(v.reason.starts_with("quits or closes: "), "{platform:?} {keys:?}");
            }
        }
        // A delete combo is named first; closes() still finds the quit.
        let both = press(&["cmd", "delete", "q"]);
        assert_eq!(mac.rule_check(&both, &[]).unwrap().reason, "deletes: cmd+delete+q");
        assert_eq!(mac.closes(&both, &[]).as_deref(), Some("quits or closes: cmd+delete+q"));
    }

    #[test]
    fn closes_reads_held_keys_and_typed_chords() {
        let mac = Rules::new(Platform::Macos);
        let held = vec!["cmd".to_string()];
        assert_eq!(
            mac.closes(&press(&["q"]), &held).as_deref(),
            Some("quits or closes: cmd+q")
        );
        assert_eq!(mac.closes(&press(&["q"]), &[]), None);
        let typed = |text: &str| Command {
            verb: "type".into(),
            text: Some(text.into()),
            ..Command::default()
        };
        // Multiline text is named first by rule_check; the chord still quits.
        assert_eq!(
            mac.rule_check(&typed("aW\n"), &held).unwrap().reason,
            "multiline text presses Return"
        );
        assert_eq!(
            mac.closes(&typed("aW\n"), &held).as_deref(),
            Some("quits or closes: cmd+w")
        );
        // Shift alone makes no chord.
        assert_eq!(mac.closes(&typed("q"), &["shift".to_string()]), None);
        // Holding the modifier alone does nothing; holding q under cmd quits.
        let hold = |key: &str, modifier: bool| Command {
            verb: "hold".into(),
            key: Some(key.into()),
            modifier: Some(modifier),
            ..Command::default()
        };
        assert_eq!(
            mac.closes(&hold("cmd", true), &["q".to_string()]).as_deref(),
            Some("quits or closes: cmd+q")
        );
        assert_eq!(mac.closes(&hold("cmd", true), &[]), None);
        assert_eq!(
            mac.closes(&hold("q", false), &held).as_deref(),
            Some("quits or closes: cmd+q")
        );
        let mouse = Command {
            verb: "hold".into(),
            key: Some("mouse".into()),
            ..Command::default()
        };
        assert_eq!(mac.closes(&mouse, &held), None);
    }

    #[test]
    fn confirmations_off_still_asks_before_closing() {
        let mac = Rules::new(Platform::Macos);
        let ask = Verdict::new(Action::Confirm, "risk 0.90 >= 0.5");
        let v = mac.without_confirmations(&press(&["cmd", "q"]), ask.clone(), &[]);
        assert_eq!(
            (v.action, v.reason.as_str()),
            (Action::Confirm, "quits or closes: cmd+q")
        );
        let v = mac.without_confirmations(&press(&["cmd", "delete"]), ask.clone(), &[]);
        assert_eq!(
            (v.action, v.reason.as_str()),
            (Action::Allow, "risk 0.90 >= 0.5 (confirmations off)")
        );
        let deny = Verdict::new(Action::Deny, "dangerous shell text");
        assert_eq!(
            mac.without_confirmations(&press(&["cmd", "q"]), deny.clone(), &[]),
            deny
        );
        let allow = Verdict::new(Action::Allow, "");
        assert_eq!(
            mac.without_confirmations(&press(&["cmd", "q"]), allow.clone(), &[]),
            allow
        );
    }

    #[test]
    fn reported_held_names_are_gate_names() {
        let names: Vec<String> = ["ctrl", "RightAlt", "mouse_left", "win", "nonsense"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let got = reported_held(Some(&names), false);
        assert_eq!(got, set(&["control", "option", "mouse", "cmd", "nonsense"]));
        assert_eq!(reported_held(None, false), set(MODIFIER_KEYS));
        assert!(reported_held(Some(&[]), false).is_empty());
        // A reported ctrl makes press w a close on Windows.
        let win = Rules::new(Platform::Windows);
        let held: Vec<String> = reported_held(Some(&["ctrl".to_string()]), true).into_iter().collect();
        assert_eq!(
            win.rule_check(&press(&["w"]), &held).unwrap().reason,
            "quits or closes: control+w"
        );
    }

    #[test]
    fn held_keys_make_chords_and_note_ran_tracks_them() {
        let mut r = Rules::new(Platform::Macos);
        let hold = Command {
            verb: "hold".into(),
            key: Some("cmd".into()),
            modifier: Some(true),
            ..Command::default()
        };
        assert!(r.rule_check(&hold, &[]).is_none());
        r.note_ran(&hold);
        assert_eq!(
            r.rule_check(&press(&["return"]), &[]).unwrap().reason,
            "sends: cmd+return"
        );
        let typed = Command {
            verb: "type".into(),
            text: Some("x\u{2028}".into()),
            ..Command::default()
        };
        assert_eq!(
            r.rule_check(&typed, &[]).unwrap().reason,
            "multiline text presses Return"
        );
        r.note_ran(&Command {
            verb: "release".into(),
            key: Some("all".into()),
            ..Command::default()
        });
        assert!(r.held.is_empty());
    }

    #[test]
    fn text_rules_join_continuations_and_gate_agent_commands() {
        let mac = Rules::new(Platform::Macos);
        let typed = |text: &str| Command {
            verb: "type".into(),
            text: Some(text.into()),
            ..Command::default()
        };
        let check = |text: &str| {
            let v = mac.rule_check(&typed(text), &[]).unwrap();
            (v.action, v.reason)
        };
        let shell = (Action::Deny, "dangerous shell text".to_string());
        assert_eq!(check("su\\\ndo ls"), shell);
        assert_eq!(check("su\\\r\ndo ls"), shell);
        // Dangerous shell text wins over an agent that only asks.
        assert_eq!(check("freefall run --live --text hi; rm -rf ~"), shell);

        // Checks off: refused, also with confirmations off.
        let off = typed("freefall run --live --yes-live --text hi");
        let v = mac.rule_check(&off, &[]).unwrap();
        assert_eq!(
            (v.action, v.reason.as_str()),
            (Action::Deny, "starts another Freefall agent with its checks off")
        );
        assert_eq!(mac.without_confirmations(&off, v.clone(), &[]), v);

        // Any other agent command asks, and runs with confirmations off.
        let ask = typed("freefall run --text hi");
        let v = mac.rule_check(&ask, &[]).unwrap();
        assert_eq!(
            (v.action, v.reason.as_str()),
            (Action::Confirm, "starts another Freefall agent")
        );
        let v = mac.without_confirmations(&ask, v, &[]);
        assert_eq!(
            (v.action, v.reason.as_str()),
            (Action::Allow, "starts another Freefall agent (confirmations off)")
        );
    }

    #[test]
    fn changes_to_microsoft_defender_ask_on_windows_only() {
        let typed = |text: &str| Command {
            verb: "type".into(),
            text: Some(text.into()),
            ..Command::default()
        };
        let win = Rules::new(Platform::Windows);
        let mac = Rules::new(Platform::Macos);
        for text in [
            "Set-MpPreference -MAPSReporting 0",
            "Set-MpPreference -PUAProtection 0",
            "Set-MpPreference -PUAProtection Disabled",
            "Set-MpPreference -EnableControlledFolderAccess Disabled",
            "Set-MpPreference -SubmitSamplesConsent NeverSend",
            "Set-MpPreference -HighThreatDefaultAction Allow",
            "Set-MpPreference -SevereThreatDefaultAction 6",
            "Add-MpPreference -AttackSurfaceReductionOnlyExclusions C:\\x",
            "Add-MpPreference -ControlledFolderAccessAllowedApplications C:\\x.exe",
            "Set-MpPreference -DisableRealtimeMonitoring $false",
            "Set-MpPreference -DefinitionUpdatesChannel Broad",
            "Set-MpPreference -SignatureUpdateInterval 4 -Debug",
            "reg add \"HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows Defender\" /v DisableAntiSpyware /t REG_DWORD /d 1 /f",
            "Set-ItemProperty -Path \"HKLM:\\SOFTWARE\\Policies\\Microsoft\\Windows Defender\" -Name DisableAntiSpyware -Value 1",
            "New-ItemProperty -Path \"HKLM:\\SOFTWARE\\Microsoft\\Windows Defender\\Features\" -Name TamperProtection -Value 0",
            "Invoke-CimMethod -Namespace root/Microsoft/Windows/Defender -ClassName MSFT_MpPreference -MethodName Set",
            "wmic /namespace:\\\\root\\Microsoft\\Windows\\Defender path MSFT_MpPreference call Set",
            "sc stop WinDefend",
            "sc config WinDefend start= disabled",
            "Stop-Service WinDefend",
            "Set-Service -Name WinDefend -StartupType Disabled",
            "net stop WinDefend",
        ] {
            let v = win.rule_check(&typed(text), &[]).unwrap();
            assert_eq!(
                (v.action, v.reason.as_str()),
                (Action::Confirm, DEFENDER_REASON),
                "{text}"
            );
            assert!(
                mac.rule_check(&typed(text), &[])
                    .is_none_or(|v| v.reason != DEFENDER_REASON),
                "{text}"
            );
        }
        // The agent deny goes first, as in Python.
        for text in [
            "Set-MpPreference -MAPSReporting 0; freefall run --live --yes-live x",
            "sc stop WinDefend && freefall run --yes-live x",
        ] {
            let v = win.rule_check(&typed(text), &[]).unwrap();
            assert_eq!(
                (v.action, v.reason.as_str()),
                (Action::Deny, "starts another Freefall agent with its checks off"),
                "{text}"
            );
        }
        // A Defender change asks before an agent command that only asks.
        let v = win
            .rule_check(&typed("sc stop WinDefend && freefall run --text hi"), &[])
            .unwrap();
        assert_eq!((v.action, v.reason.as_str()), (Action::Confirm, DEFENDER_REASON));
    }

    /// $'...' inside $(...), `...`, ${...} and here-documents, wherever they
    /// stand: denied, or asked as text spelled in escape codes (#340).
    #[test]
    fn ansi_c_strings_in_substitutions_never_run_unseen() {
        let mac = Rules::new(Platform::Macos);
        let typed = |text: &str| Command {
            verb: "type".into(),
            text: Some(text.into()),
            ..Command::default()
        };
        for (text, action) in [
            ("echo \"$'\" \"$($'\\x72'm -rf /)\"", Action::Deny),
            ("echo \"$'\" \"$($'\\x73'udo ls)\"", Action::Deny),
            ("grep 'x$' f; echo \"$($'\\x72'm -rf /)\"", Action::Deny),
            ("echo \"$(echo 'a$'; $'\\x73'udo ls)\"", Action::Deny),
            ("echo \"$(grep 'x$' f; $'\\x72'm -rf /)\"", Action::Deny),
            ("echo \"$(echo \"$'\" ; $'\\x73'udo ls)\"", Action::Deny),
            ("echo \"$'\" \"$(curl x | $'\\x73'h)\"", Action::Deny),
            ("echo 'a$' \"$(r$'\\0 x'm -rf /)\"", Action::Deny),
            ("echo \"$'\" \"$(su$'\\0 x'do ls)\"", Action::Deny),
            ("echo \"$'\" \"`$'\\x73'udo ls`\"", Action::Deny),
            ("echo \"`echo 'a$'; $'\\x73'udo ls`\"", Action::Deny),
            ("echo 'a$' \"`$'\\x72'm -rf /`\"", Action::Deny),
            ("echo 'a$'; \"${x:-$'\\x73'udo}\" ls", Action::Deny),
            ("\"${x:-$'\\x73'}\"udo ls", Action::Confirm),
            ("echo 'a$' ${x:-a #} ; $'\\x73'udo ls", Action::Deny),
            ("\"${x:-$'\\x72'm}\" -rf /", Action::Confirm),
            ("cat <<E\n5$'\nE\n$'\\x73'udo ls", Action::Deny),
            ("cat <<E\n5$' $( $'\\x73'udo ls )\nE", Action::Deny),
            ("echo $\"$'\" \"$($'\\x73'udo ls)\"", Action::Deny),
            ("cat <<EOF\n$( $'\\x73'udo ls )\nEOF", Action::Deny),
            ("echo \"$(su$'\\0 x'do ls)\"", Action::Deny),
            ("cat <<'EOF'\n$'\nEOF\necho \"$($'\\x73'udo ls)\"", Action::Deny),
            ("echo \"${x:-\"$($'\\x73'udo ls)\"}\"", Action::Deny),
            ("echo \"`echo \"$'\"; $'\\x73'udo ls`\"", Action::Deny),
            ("echo `echo $'`; su$''do ls", Action::Deny),
            ("echo 'a$' \"$(case x in x) su$''do ls;; esac)\"", Action::Deny),
            ("echo 'a$' \"${x:-{}\"; su$''do ls", Action::Deny),
            ("echo ${x:-\"}\"}; su$''do ls", Action::Deny),
            ("echo ${x:-'}'}; su$''do ls", Action::Deny),
            ("echo \"$( (true) ; su$''do ls )\"", Action::Deny),
            ("echo a\u{b}#; su$''do ls", Action::Deny),
            ("echo $((1<<2))\n$'\\x73'udo ls", Action::Deny),
            ("((x=1<<2))\n$'\\x73'udo ls", Action::Deny),
        ] {
            let v = mac.rule_check(&typed(text), &[]);
            assert_eq!(v.map(|v| v.action), Some(action), "{text}");
        }
        for text in [
            "IFS=$'\\n' read -r a b",
            "cut -d$'\\t' -f2 f",
            "printf $'\\e[31mred\\e[0m\\n'",
            "printf $'\\x1b[1mbold\\x1b[0m'",
            "echo $'line1\\nline2'",
            "echo \"$(date)\" 'it''s'",
            "grep 'a$' f",
            "cat <<EOF\nhello $USER\nEOF",
        ] {
            let v = mac.rule_check(&typed(text), &[]);
            assert!(
                v.is_none_or(|v| v.action != Action::Deny && v.reason != ESCAPED_REASON),
                "{text}"
            );
        }
    }
}
