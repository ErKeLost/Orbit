//! Accessibility element tables from the client (`ax.elements`). Port of
//! `freefall/elements.py`: validating a table, the prompt lines and the
//! state text the planner and the gate read, and the store's newest table.
//! `tests/parity.rs` checks every table the suite parsed and every store it
//! fed against Python.
//!
//! The store's waits (`next_table`, `wait_for`) are async session plumbing
//! and come with the session (phase 6).
//!
//! Privacy: elements whose centre is outside the frame are dropped, so
//! nothing the screenshot does not show reaches a model through the table.

use serde_json::{Map, Value};

use std::collections::HashSet;

use freefall_pycompat::text::{is_format_char, is_printable, is_printable_char, len, lower, prefix, round, squash};

use crate::commands::{element_name, quote};

/// What the prompt may carry; the client sends at most this many.
pub const MAX_ELEMENTS: usize = 150;
/// A longer table is refused outright.
pub const MAX_WIRE_ELEMENTS: usize = 300;
pub const MAX_TEXT: usize = 200;
pub const PROMPT_VALUE_CHARS: usize = 60;
/// The text fields kept from each element, in Python's order.
pub const TEXT_KEYS: &[&str] = &[
    "title",
    "label",
    "placeholder",
    "id",
    "value",
    "help",
    "ancestor",
    "dialog",
];
/// The open menu, popover, sheet or dialog an element sits in.
pub const LAYERS: &[&str] = &["menu", "popover", "sheet", "dialog"];

/// `_clean_text`: one line of printable text, at most 200 characters, or
/// None when empty or not a string. Format characters (zero-width space
/// and joiners, soft hyphen, direction marks) are dropped, other
/// non-printable characters become spaces, so "Se\u{200b}nd" reads as Send.
pub fn clean_text(v: Option<&Value>) -> Option<String> {
    let v = v?.as_str()?;
    let printable: String;
    let v = if is_printable(v) {
        v
    } else {
        printable = v
            .chars()
            .filter_map(|c| {
                if is_printable_char(c) {
                    Some(c)
                } else if is_format_char(c) {
                    None
                } else {
                    Some(' ')
                }
            })
            .collect();
        &printable
    };
    let out = prefix(&squash(v), MAX_TEXT).to_string();
    (!out.is_empty()).then_some(out)
}

/// `_int`: a JSON integer (not a float, not a bool) in the i32 range.
fn int(v: Option<&Value>) -> Option<i64> {
    let n = v?.as_i64()?;
    (-(1 << 31)..(1 << 31)).contains(&n).then_some(n)
}

/// `element_role`: AXButton -> button, AXTextField -> textfield.
pub fn element_role(el: &Map<String, Value>) -> String {
    let r = el.get("role").and_then(Value::as_str).unwrap_or("");
    let r = lower(r.strip_prefix("AX").unwrap_or(r));
    if r.is_empty() { "element".into() } else { r }
}

/// A validated table (`ElementTable`). Elements keep the client's order.
#[derive(Debug, Clone, PartialEq)]
pub struct ElementTable {
    /// The client's id for this table; element commands carry it back.
    pub table: String,
    pub frame_seq: i64,
    /// The frame size the rects are in.
    pub width: i64,
    pub height: i64,
    pub elements: Vec<(i64, Map<String, Value>)>,
    pub truncated: bool,
}

fn get_int(el: &Map<String, Value>, k: &str) -> i64 {
    el.get(k).and_then(Value::as_i64).unwrap_or(0)
}

impl ElementTable {
    pub fn get(&self, n: i64) -> Option<&Map<String, Value>> {
        self.elements.iter().find(|(k, _)| *k == n).map(|(_, el)| el)
    }

    pub fn len(&self) -> usize {
        self.elements.len()
    }

    pub fn is_empty(&self) -> bool {
        self.elements.is_empty()
    }

    pub fn fits(&self, width: i64, height: i64) -> bool {
        (self.width, self.height) == (width, height)
    }

    /// `lines`: compact prompt lines, `#2 button "Search" @734,144`. The
    /// point is the element's centre in the space the model writes
    /// (`pixels`, or `norm1000` for the 0-1000 grid).
    pub fn lines(&self, space: &str, limit: usize) -> Vec<String> {
        let mut out = vec![];
        for (n, el) in self.elements.iter().take(limit) {
            let (mut cx, mut cy) = (
                get_int(el, "x") + get_int(el, "w").div_euclid(2),
                get_int(el, "y") + get_int(el, "h").div_euclid(2),
            );
            if space == "norm1000" {
                cx = round(cx as f64 * 1000.0 / self.width.max(1) as f64);
                cy = round(cy as f64 * 1000.0 / self.height.max(1) as f64);
            }
            let name = element_name(&Value::Object(el.clone()));
            let mut line = format!("#{n} {}", element_role(el));
            if !name.is_empty() {
                line += &format!(" {}", quote(prefix(&name, PROMPT_VALUE_CHARS)));
            }
            if let Some(value) = el.get("value").and_then(Value::as_str)
                && !value.is_empty()
                && value != name
            {
                line += &format!(" = {}", quote(prefix(value, PROMPT_VALUE_CHARS)));
            }
            if el.get("enabled") == Some(&Value::Bool(false)) {
                line += " (disabled)";
            }
            if let Some(layer) = el.get("layer").and_then(Value::as_str)
                && !layer.is_empty()
            {
                line += &format!(" (in open {layer})");
            }
            out.push(format!("{line} @{cx},{cy}"));
        }
        out
    }

    /// `state_text`: names and values for a decision question.
    pub fn state_text(&self, limit: usize) -> String {
        let mut parts = vec![];
        for (_, el) in self.elements.iter().take(limit) {
            let name = element_name(&Value::Object(el.clone()));
            let value = el.get("value").and_then(Value::as_str).unwrap_or("");
            if name.is_empty() && value.is_empty() {
                continue;
            }
            let mut s = if name.is_empty() {
                element_role(el)
            } else {
                format!("{} {}", element_role(el), quote(prefix(&name, 40)))
            };
            if !value.is_empty() && value != name {
                s += &format!(" = {}", quote(prefix(value, PROMPT_VALUE_CHARS)));
            }
            parts.push(s);
        }
        parts.join("; ")
    }
}

/// `parse_table`: validate an `ax.elements` payload, keeping the elements
/// whose centre lies inside the frame, at most MAX_ELEMENTS in the client's
/// order. The error is Python's ValueError text.
pub fn parse_table(data: &Map<String, Value>) -> Result<ElementTable, &'static str> {
    let table = match data.get("table") {
        Some(Value::String(t)) if (1..=64).contains(&len(t)) && is_printable(t) => t.clone(),
        _ => return Err("invalid element table id"),
    };
    let seq = match int(data.get("frame_seq")) {
        Some(s) if s >= 0 => s,
        _ => return Err("invalid element table frame_seq"),
    };
    let (w, h) = match data.get("frame").and_then(Value::as_array).map(Vec::as_slice) {
        Some([a, b]) => match (int(Some(a)), int(Some(b))) {
            (Some(w), Some(h)) if w > 0 && h > 0 => (w, h),
            _ => return Err("invalid element table frame size"),
        },
        _ => return Err("invalid element table frame size"),
    };
    let els = match data.get("elements").and_then(Value::as_array) {
        Some(els) if els.len() <= MAX_WIRE_ELEMENTS => els,
        _ => return Err("invalid or oversized element list"),
    };
    let mut out: Vec<(i64, Map<String, Value>)> = vec![];
    let mut seen: HashSet<i64> = HashSet::new();
    for e in els {
        let e = e.as_object().ok_or("invalid element")?;
        let n = int(e.get("n"));
        let role = clean_text(e.get("role"));
        let b: Vec<Option<i64>> = ["x", "y", "w", "h"].iter().map(|k| int(e.get(*k))).collect();
        let (Some(n), Some(role), [Some(x), Some(y), Some(ew), Some(eh)]) = (n, role, b.as_slice()) else {
            return Err("invalid element");
        };
        let (x, y, ew, eh) = (*x, *y, *ew, *eh);
        if n < 1 || !seen.insert(n) {
            return Err("invalid element");
        }
        let (cx, cy) = (x + ew.div_euclid(2), y + eh.div_euclid(2));
        if ew <= 0 || eh <= 0 || !((0..w).contains(&cx) && (0..h).contains(&cy)) {
            continue; // not on the frame: the model cannot see it
        }
        let mut el = Map::new();
        el.insert("role".into(), Value::String(prefix(&role, 64).to_string()));
        for (k, v) in [("x", x), ("y", y), ("w", ew), ("h", eh)] {
            el.insert(k.into(), Value::from(v));
        }
        for k in TEXT_KEYS {
            if let Some(v) = clean_text(e.get(*k)) {
                el.insert((*k).into(), Value::String(v));
            }
        }
        if e.get("enabled") == Some(&Value::Bool(false)) {
            el.insert("enabled".into(), Value::Bool(false));
        }
        if let Some(Value::String(layer)) = e.get("layer")
            && LAYERS.contains(&layer.as_str())
        {
            el.insert("layer".into(), Value::String(layer.clone()));
        }
        out.push((n, el));
        if out.len() >= MAX_ELEMENTS {
            break;
        }
    }
    let capped = out.len() >= MAX_ELEMENTS && els.len() > out.len();
    Ok(ElementTable {
        table,
        frame_seq: seq,
        width: w,
        height: h,
        elements: out,
        truncated: data.get("truncated") == Some(&Value::Bool(true)) || capped,
    })
}

/// A JSON value as Python compares it with an int: numbers by value, a
/// bool as 0 or 1.
fn py_number(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64(),
        Value::Bool(b) => Some(f64::from(u8::from(*b))),
        _ => None,
    }
}

/// The newest table from the client (`ElementStore`, without its waits).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ElementStore {
    pub latest: Option<ElementTable>,
    pub received: i64,
}

impl ElementStore {
    pub fn put(&mut self, table: ElementTable) {
        self.latest = Some(table);
        self.received += 1;
    }

    /// `receive`: a full table, or `unchanged: true` saying the table it
    /// names still holds for a newer frame. A malformed table is refused
    /// and leaves the store as it was.
    pub fn receive(&mut self, data: &Map<String, Value>) -> Result<(), &'static str> {
        if data.get("unchanged") == Some(&Value::Bool(true)) {
            if let Some(t) = &mut self.latest
                && data.get("table").and_then(Value::as_str) == Some(t.table.as_str())
                && let Some(seq) = int(data.get("frame_seq"))
                && let Some([a, b]) = data.get("frame").and_then(Value::as_array).map(Vec::as_slice)
                && py_number(a) == Some(t.width as f64)
                && py_number(b) == Some(t.height as f64)
            {
                t.frame_seq = t.frame_seq.max(seq);
                self.received += 1;
            }
            return Ok(());
        }
        self.put(parse_table(data)?);
        Ok(())
    }

    pub fn clear(&mut self) {
        self.latest = None;
    }

    pub fn for_frame(&self, width: i64, height: i64) -> Option<&ElementTable> {
        self.latest.as_ref().filter(|t| t.fits(width, height))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn obj(v: Value) -> Map<String, Value> {
        v.as_object().unwrap().clone()
    }

    #[test]
    fn a_table_drops_offscreen_elements_and_format_characters() {
        let t = parse_table(&obj(json!({
            "table": "t1", "frame_seq": 3, "frame": [400, 300],
            "elements": [
                {"n": 1, "role": "AXButton", "title": "Se\u{200b}nd", "x": 10, "y": 10, "w": 40, "h": 20},
                {"n": 2, "role": "AXButton", "title": "Hidden", "x": 900, "y": 10, "w": 40, "h": 20},
                {"n": 3, "role": "AXTextField", "value": "a\tb", "enabled": false, "layer": "sheet",
                 "x": 0, "y": 100, "w": 200, "h": 20},
            ],
        })))
        .unwrap();
        assert_eq!(t.len(), 2);
        assert_eq!(t.get(1).unwrap()["title"], "Send");
        assert_eq!(
            t.lines("pixels", MAX_ELEMENTS),
            vec![
                "#1 button \"Send\" @30,20".to_string(),
                "#3 textfield = \"a b\" (disabled) (in open sheet) @100,110".to_string(),
            ]
        );
        assert_eq!(t.lines("norm1000", 1), vec!["#1 button \"Send\" @75,67".to_string()]);
        assert_eq!(t.state_text(40), "button \"Send\"; textfield = \"a b\"");
    }

    #[test]
    fn duplicate_numbers_are_refused_even_when_the_first_is_offscreen() {
        let onscreen = json!({"n": 1, "role": "AXButton", "title": "Save", "x": 10, "y": 10, "w": 40, "h": 20});
        let offscreen_first = json!({"n": 1, "role": "AXButton", "title": "Save", "x": -50, "y": 10, "w": 40, "h": 20});
        for first in [&offscreen_first, &onscreen] {
            let d = obj(json!({
                "table": "t", "frame_seq": 1, "frame": [400, 300],
                "elements": [first, onscreen],
            }));
            assert_eq!(parse_table(&d), Err("invalid element"));
        }
        let single = obj(json!({
            "table": "t", "frame_seq": 1, "frame": [400, 300],
            "elements": [onscreen],
        }));
        assert!(parse_table(&single).is_ok());
    }

    #[test]
    fn malformed_tables_are_refused() {
        let ok = json!({"table": "t", "frame_seq": 0, "frame": [10, 10], "elements": []});
        assert!(parse_table(&obj(ok.clone())).is_ok());
        for (k, v, why) in [
            ("table", json!(""), "invalid element table id"),
            ("frame_seq", json!(1.0), "invalid element table frame_seq"),
            ("frame", json!([10, true]), "invalid element table frame size"),
            ("elements", json!([{"n": 1}]), "invalid element"),
        ] {
            let mut d = obj(ok.clone());
            d.insert(k.into(), v);
            assert_eq!(parse_table(&d), Err(why), "{k}");
        }
    }

    #[test]
    fn roles_lower_like_python() {
        // U+1C89 is a capital only since Unicode 16: Python 3.13 keeps it.
        let el = obj(json!({"role": "AX\u{1c89}Button"}));
        assert_eq!(element_role(&el), "\u{1c89}button");
        assert_eq!(element_role(&obj(json!({"role": "AX"}))), "element");
    }
}
