//! A command as the OS input events live mode would post. Port of
//! `freefall/act/events.py` (pure: dry runs and tests see exactly what
//! live mode posts); `tests/parity.rs` checks every plan the suite made.

use serde_json::{Map, Value};

use freefall_pycompat::text::{len, prefix, repr, round};

use crate::keys::{MODIFIERS, flags_for, key_code};
use crate::mapping::Mapping;

/// Pixels per scroll "line" in the screenshot space the model sees.
pub const SCROLL_PX_PER_LINE: f64 = 40.0;
/// Characters per `unicode` event.
pub const TYPE_CHUNK: usize = 20;

/// One input event (`OSEvent`).
#[derive(Debug, Clone, PartialEq)]
pub struct OsEvent {
    /// mouse_move, mouse_down, mouse_up, mouse_drag, key_down, key_up,
    /// scroll, unicode or sleep.
    pub kind: &'static str,
    pub x: Option<f64>,
    pub y: Option<f64>,
    pub button: String,
    pub click_state: i64,
    pub keycode: Option<u16>,
    pub key: Option<String>,
    pub flags: u64,
    pub text: Option<String>,
    pub dx: i64,
    pub dy: i64,
    pub ms: i64,
}

impl OsEvent {
    fn new(kind: &'static str) -> OsEvent {
        OsEvent {
            kind,
            x: None,
            y: None,
            button: "left".into(),
            click_state: 1,
            keycode: None,
            key: None,
            flags: 0,
            text: None,
            dx: 0,
            dy: 0,
            ms: 0,
        }
    }

    fn at(kind: &'static str, (x, y): (f64, f64), flags: u64) -> OsEvent {
        OsEvent {
            x: Some(x),
            y: Some(y),
            flags,
            ..OsEvent::new(kind)
        }
    }

    fn key(kind: &'static str, k: &str, flags: u64) -> Result<OsEvent, PlanError> {
        Ok(OsEvent {
            keycode: Some(key_code(k).ok_or(PlanError::Invalid)?),
            key: Some(k.to_string()),
            flags,
            ..OsEvent::new(kind)
        })
    }

    fn sleep(ms: i64) -> OsEvent {
        OsEvent {
            ms,
            ..OsEvent::new("sleep")
        }
    }

    /// `describe`: the event as dry runs and logs print it.
    pub fn describe(&self) -> String {
        let fl = if self.flags != 0 {
            format!(" flags=0x{:x}", self.flags)
        } else {
            String::new()
        };
        match self.kind {
            "mouse_move" | "mouse_down" | "mouse_up" | "mouse_drag" => {
                let extra = if self.kind != "mouse_move" {
                    format!(" {}", self.button)
                } else {
                    String::new()
                };
                let cs = if matches!(self.kind, "mouse_down" | "mouse_up") && self.click_state > 1 {
                    format!(" n={}", self.click_state)
                } else {
                    String::new()
                };
                let place = match (self.x, self.y) {
                    (Some(x), Some(y)) => format!("{x:.1},{y:.1}"),
                    _ => "cursor".into(),
                };
                format!("{}({place}){extra}{cs}{fl}", self.kind)
            }
            "key_down" | "key_up" => format!(
                "{}({}=0x{:02x}){fl}",
                self.kind,
                self.key.as_deref().unwrap_or("None"),
                self.keycode.unwrap_or(0)
            ),
            "scroll" => format!(
                "scroll({:.1},{:.1} dx={} dy={})",
                self.x.unwrap_or(0.0),
                self.y.unwrap_or(0.0),
                self.dx,
                self.dy
            ),
            "unicode" => {
                let t = self.text.as_deref().unwrap_or("");
                let more = if len(t) > 40 { "..." } else { "" };
                format!("unicode({}{more})", repr(prefix(t, 40)))
            }
            "sleep" => format!("sleep({}ms)", self.ms),
            other => other.to_string(),
        }
    }
}

/// Keys and the mouse button held by earlier lines (`HeldState`).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct HeldState {
    /// In press order.
    pub keys: Vec<String>,
    pub button: Option<String>,
}

impl HeldState {
    pub fn modifiers(&self) -> Vec<&str> {
        self.keys
            .iter()
            .map(String::as_str)
            .filter(|k| MODIFIERS.contains(k))
            .collect()
    }

    pub fn flags(&self) -> u64 {
        flags_for(self.modifiers())
    }

    /// The held mouse button, if any. Python tests `if held.button`, so an
    /// empty name is not a held button (and stays in place, as in Python).
    pub fn held_button(&self) -> Option<&str> {
        self.button.as_deref().filter(|b| !b.is_empty())
    }

    pub fn describe(&self) -> String {
        let mut parts: Vec<String> = self.keys.clone();
        if let Some(b) = self.held_button() {
            parts.push(format!("mouse:{b}"));
        }
        if parts.is_empty() {
            "none".into()
        } else {
            parts.join(", ")
        }
    }
}

/// Why a command has no plan.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlanError {
    /// A pointer command without a frame mapping (Python's ValueError).
    NoMapping,
    /// An argument the command must carry is missing or has the wrong type,
    /// or a key has no key code (Python's KeyError or TypeError).
    Invalid,
}

fn num(a: &Map<String, Value>, k: &str) -> Result<f64, PlanError> {
    a.get(k).and_then(Value::as_f64).ok_or(PlanError::Invalid)
}

fn int(a: &Map<String, Value>, k: &str, default: i64) -> Result<i64, PlanError> {
    match a.get(k) {
        None => Ok(default),
        Some(v) => v.as_i64().ok_or(PlanError::Invalid),
    }
}

fn button(a: &Map<String, Value>) -> Result<String, PlanError> {
    match a.get("button") {
        None => Ok("left".into()),
        Some(v) => v.as_str().map(str::to_string).ok_or(PlanError::Invalid),
    }
}

/// Python's `-round(d / 40)` with the step to ±1 for a small non-zero
/// delta: CGEvent line units, negative is down.
fn scroll_lines(d: f64) -> i64 {
    if d == 0.0 {
        return 0;
    }
    match -round(d / SCROLL_PX_PER_LINE) {
        0 if d > 0.0 => -1,
        0 => 1,
        n => n,
    }
}

/// `plan_events`: one command as input events. Hold and release update
/// `held`.
pub fn plan_events(
    verb: &str,
    a: &Map<String, Value>,
    mapping: Option<&Mapping>,
    held: &mut HeldState,
) -> Result<Vec<OsEvent>, PlanError> {
    let f = held.flags();
    let pointer = matches!(verb, "move" | "click" | "double" | "scroll" | "drag");
    let m = match (pointer, mapping) {
        (true, None) => return Err(PlanError::NoMapping),
        (_, m) => m,
    };
    match verb {
        "move" => {
            let p = m.unwrap().to_global(num(a, "x")?, num(a, "y")?);
            Ok(vec![match held.held_button() {
                // Moving with a held button is a drag.
                Some(b) => OsEvent {
                    button: b.to_string(),
                    ..OsEvent::at("mouse_drag", p, f)
                },
                None => OsEvent::at("mouse_move", p, f),
            }])
        }
        "click" | "double" => {
            let p = m.unwrap().to_global(num(a, "x")?, num(a, "y")?);
            let b = button(a)?;
            let count = if verb == "double" { 2 } else { int(a, "count", 1)? };
            let mut evs = vec![OsEvent::at("mouse_move", p, f)];
            for n in 1..=count {
                for kind in ["mouse_down", "mouse_up"] {
                    evs.push(OsEvent {
                        button: b.clone(),
                        click_state: n,
                        ..OsEvent::at(kind, p, f)
                    });
                }
            }
            Ok(evs)
        }
        "drag" => {
            let m = m.unwrap();
            let (x1, y1) = m.to_global(num(a, "x1")?, num(a, "y1")?);
            let (x2, y2) = m.to_global(num(a, "x2")?, num(a, "y2")?);
            let mut evs = vec![
                OsEvent::at("mouse_move", (x1, y1), f),
                OsEvent::at("mouse_down", (x1, y1), f),
                OsEvent::sleep(50),
            ];
            let steps = 8;
            for i in 1..=steps {
                let t = i as f64;
                let p = (x1 + (x2 - x1) * t / steps as f64, y1 + (y2 - y1) * t / steps as f64);
                evs.push(OsEvent::at("mouse_drag", p, f));
                evs.push(OsEvent::sleep(12));
            }
            evs.push(OsEvent::at("mouse_up", (x2, y2), f));
            Ok(evs)
        }
        "scroll" => {
            let p = m.unwrap().to_global(num(a, "x")?, num(a, "y")?);
            // Pixel deltas in screenshot space: positive dy moves the
            // content down the page (scroll down).
            let (dx, dy) = (num(a, "dx")?, num(a, "dy")?);
            Ok(vec![
                OsEvent::at("mouse_move", p, f),
                OsEvent {
                    dx: scroll_lines(dx),
                    dy: scroll_lines(dy),
                    ..OsEvent::at("scroll", p, f)
                },
            ])
        }
        "type" => {
            let text = a.get("text").and_then(Value::as_str).ok_or(PlanError::Invalid)?;
            let chars: Vec<char> = text.chars().collect();
            Ok(chars
                .chunks(TYPE_CHUNK)
                .map(|c| OsEvent {
                    text: Some(c.iter().collect()),
                    flags: f,
                    ..OsEvent::new("unicode")
                })
                .collect())
        }
        "press" => {
            let keys: Vec<&str> = a
                .get("keys")
                .and_then(Value::as_array)
                .ok_or(PlanError::Invalid)?
                .iter()
                .map(|k| k.as_str().ok_or(PlanError::Invalid))
                .collect::<Result<_, _>>()?;
            let mods: Vec<&str> = keys.iter().copied().filter(|k| MODIFIERS.contains(k)).collect();
            let mains: Vec<&str> = keys.iter().copied().filter(|k| !MODIFIERS.contains(k)).collect();
            let flags = f | flags_for(mods.iter().copied());
            let mut evs = vec![];
            let mut acc = f;
            for m in &mods {
                acc |= flags_for([*m]);
                evs.push(OsEvent::key("key_down", m, acc)?);
            }
            for k in &mains {
                evs.push(OsEvent::key("key_down", k, flags)?);
                evs.push(OsEvent::key("key_up", k, flags)?);
            }
            for m in mods.iter().rev() {
                acc &= !flags_for([*m]) | f;
                evs.push(OsEvent::key("key_up", m, acc)?);
            }
            Ok(evs)
        }
        "hold" | "release" => {
            let k = a.get("key").and_then(Value::as_str).ok_or(PlanError::Invalid)?;
            match (verb, k) {
                ("hold", "mouse") => {
                    if held.held_button().is_some() {
                        return Ok(vec![]);
                    }
                    let b = button(a)?;
                    held.button = Some(b.clone());
                    Ok(vec![OsEvent {
                        button: b,
                        flags: f,
                        ..OsEvent::new("mouse_down")
                    }])
                }
                ("release", "mouse") => Ok(match held.held_button() {
                    None => vec![],
                    Some(_) => vec![OsEvent {
                        button: held.button.take().unwrap_or_default(),
                        flags: f,
                        ..OsEvent::new("mouse_up")
                    }],
                }),
                ("hold", k) => {
                    if held.keys.iter().any(|h| h == k) {
                        return Ok(vec![]);
                    }
                    // Python reads the key code after adding the key.
                    let code = key_code(k).ok_or(PlanError::Invalid);
                    held.keys.push(k.to_string());
                    code?;
                    Ok(vec![OsEvent::key("key_down", k, held.flags())?])
                }
                (_, "all") => release_all(held),
                (_, k) => {
                    let Some(i) = held.keys.iter().position(|h| h == k) else {
                        return Ok(vec![]);
                    };
                    held.keys.remove(i);
                    Ok(vec![OsEvent::key("key_up", k, held.flags())?])
                }
            }
        }
        "wait" => Ok(vec![OsEvent::sleep(
            a.get("ms").and_then(Value::as_i64).ok_or(PlanError::Invalid)?,
        )]),
        // say, done, note, task, inspect: no input.
        _ => Ok(vec![]),
    }
}

/// `release_all`: let go of the mouse button and every held key, newest
/// key first.
pub fn release_all(held: &mut HeldState) -> Result<Vec<OsEvent>, PlanError> {
    let mut evs = vec![];
    if held.held_button().is_some() {
        evs.push(OsEvent {
            button: held.button.take().unwrap_or_default(),
            ..OsEvent::new("mouse_up")
        });
    }
    while let Some(k) = held.keys.pop() {
        evs.push(OsEvent::key("key_up", &k, held.flags())?);
    }
    Ok(evs)
}
