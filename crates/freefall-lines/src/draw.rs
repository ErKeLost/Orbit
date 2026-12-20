//! Draw lines: shapes, ink and the answer card on the client's overlay.
//! Port of the parser half of `freefall/draw.py` (parse, format_line,
//! to_frame, asks_for_secret, strip_links); the draw budget comes with the
//! session (phase 6).

use std::sync::OnceLock;

use freefall_pycompat::pattern::Flags;
use freefall_pycompat::re::{PyRe, group};
use freefall_pycompat::text::{self, is_printable, is_printable_char, is_space, len, lower, repr, strip};
use serde_json::{Map, Value, json};

use crate::commands::{
    Bounds, Command, Elements, Parsed, args, grid_len_to_px, grid_to_px, number, quote, rejected, unquote,
};

pub const SHAPES: &[&str] = &[
    "box",
    "highlight",
    "circle",
    "ellipse",
    "line",
    "arrow",
    "stroke",
    "step",
    "label",
    "card",
    "text",
    "pen",
    "marker",
    "erase",
    "answer",
];
pub const DRAW_ALIASES: &[(&str, &str)] = &[
    ("rect", "box"),
    ("rectangle", "box"),
    ("oval", "ellipse"),
    ("polyline", "stroke"),
    ("highlighter", "marker"),
    ("badge", "step"),
    ("eraser", "erase"),
    ("callout", "card"),
];
pub const ELEMENT_SHAPES: &[&str] = &[
    "box",
    "highlight",
    "circle",
    "ellipse",
    "arrow",
    "step",
    "label",
    "card",
    "answer",
];
pub const MAX_LABEL: usize = 120;
pub const MAX_TEXT: usize = 120;
pub const MAX_CARD: usize = 600;
pub const MAX_ANSWER: usize = 4000;
pub const MAX_STROKE_POINTS: usize = 48;
pub const MAX_INK_MOVES: usize = 64;
pub const MAX_STEP: i64 = 99;
pub const MAX_WIDTH: i64 = 24;
pub const MIN_SPEED: i64 = 50;
pub const MAX_SPEED: i64 = 4000;
pub const COLORS: &[&str] = &[
    "red", "orange", "yellow", "green", "mint", "teal", "cyan", "blue", "indigo", "purple", "pink", "brown", "gray",
    "white", "black",
];
pub const REFUSED_ICONS: &[&str] = &["apple.logo", "applelogo"];
pub const MIN_ALPHA: i64 = 0x40;
const LABELED: &[&str] = &["box", "highlight", "circle", "ellipse", "arrow", "step"];
const NEEDS_TEXT: &[&str] = &["label", "card", "text", "answer"];
const WIDTHS: &[&str] = &[
    "line",
    "arrow",
    "stroke",
    "pen",
    "marker",
    "box",
    "highlight",
    "circle",
    "ellipse",
];
const ICONS: &[&str] = &["label", "card", "step", "answer"];
const PACED: &[&str] = &["stroke", "pen", "marker"];

/// A drawing verb the model writes (`clear` included).
pub fn is_draw_verb(v: &str) -> bool {
    SHAPES.contains(&v) || v == "clear"
}

/// A drawing verb or its element form (`el_box` ...).
pub fn is_any_draw_verb(v: &str) -> bool {
    is_draw_verb(v) || v.strip_prefix("el_").is_some_and(|s| ELEMENT_SHAPES.contains(&s))
}

pub fn alias(v: &str) -> String {
    DRAW_ALIASES
        .iter()
        .find(|(a, _)| *a == v)
        .map_or(v.to_string(), |(_, b)| b.to_string())
}

fn num_count(verb: &str) -> Option<usize> {
    Some(match verb {
        "box" | "highlight" | "ellipse" | "line" | "arrow" => 4,
        "circle" => 3,
        "label" | "card" | "text" => 2,
        _ => return None,
    })
}

fn needs(verb: &str) -> &'static str {
    match verb {
        "box" => "box needs X Y W H or #N",
        "highlight" => "highlight needs X Y W H",
        "ellipse" => "ellipse needs X Y W H or #N",
        "circle" => "circle needs X Y R",
        "line" => "line needs X1 Y1 X2 Y2",
        "arrow" => "arrow needs X1 Y1 X2 Y2",
        "label" => "label needs X Y \"text\" or #N \"text\"",
        "card" => "card needs X Y \"text\" or #N \"text\"",
        "text" => "text needs X Y \"text\"",
        "stroke" => "stroke needs 2-48 points: X1 Y1 X2 Y2 ...",
        "pen" => "pen needs X Y then moves DX DY",
        "marker" => "marker needs X Y then moves DX DY",
        "step" => "step needs K X Y or K #N",
        "erase" => "erase needs @id or X Y W H",
        "answer" => "answer needs \"text\" (answer \"...\", answer #N \"...\", answer X Y \"...\")",
        _ => "",
    }
}

struct Res {
    id: PyRe,
    hex: PyRe,
    icon: PyRe,
    elem: PyRe,
    asks_secret: PyRe,
    md_link: PyRe,
    autolink: PyRe,
}

fn res() -> &'static Res {
    static R: OnceLock<Res> = OnceLock::new();
    R.get_or_init(|| Res {
        id: PyRe::plain(r"[A-Za-z0-9_-]{1,24}"),
        hex: PyRe::plain(r"#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})"),
        icon: PyRe::plain(r"[a-z0-9.]{1,48}"),
        elem: PyRe::plain(r"#(\d{1,6})"),
        asks_secret: PyRe::new(
            concat!(
                r"\b(?:enter|type|give|send|share|tell|provide|paste|input|write|re-?enter|confirm|submit|say|read out|",
                r"what(?:'s| is))\b[^.\n]{0,30}?\b(?:password|passcode|passphrase|pin|",
                r"(?:verification|security|one[- ]time|2fa|login|sms|authentication) code)s?\b"
            ),
            Flags {
                ignore_case: true,
                ..Flags::default()
            },
        ),
        md_link: PyRe::plain(r"\[([^\]\n]*)\]\(([^)\n]*)\)"),
        autolink: PyRe::plain(r"<([a-zA-Z][a-zA-Z0-9+.-]*:[^>\s]*)>"),
    })
}

/// Text that asks the user for a password or code: never drawn.
pub fn asks_for_secret(text: &str) -> bool {
    res().asks_secret.is_search(text)
}

/// Markdown links and autolinks become their plain text.
pub fn strip_links(text: &str) -> String {
    let r = res();
    let s = r.md_link.sub(text, 0, |c| group(c, 1).to_string());
    r.autolink.sub(&s, 0, |c| group(c, 1).to_string())
}

/// Split on spaces and commas outside quotes. A quote that never closes is an error.
pub fn tokens(rest: &str) -> Result<Vec<String>, &'static str> {
    let chars: Vec<char> = rest.chars().collect();
    let mut out = vec![];
    let mut i = 0;
    loop {
        while i < chars.len() && (is_space(chars[i]) || chars[i] == ',') {
            i += 1;
        }
        if i >= chars.len() {
            return Ok(out);
        }
        let start = i;
        let q = chars[i];
        if q == '"' || q == '\'' {
            i += 1;
            loop {
                match chars.get(i) {
                    None => return Err("unterminated quoted string"),
                    Some(&c) if c == q => {
                        i += 1;
                        break;
                    }
                    Some('\\') => match chars.get(i + 1) {
                        Some(&n) if n != '\n' => i += 2,
                        _ => return Err("unterminated quoted string"),
                    },
                    Some(_) => i += 1,
                }
            }
        } else {
            while i < chars.len() && !(is_space(chars[i]) || matches!(chars[i], ',' | '"' | '\'')) {
                i += 1;
            }
        }
        out.push(chars[start..i].iter().collect());
    }
}

fn quoted(t: &str) -> bool {
    let c: Vec<char> = t.chars().collect();
    c.len() >= 2 && (c[0] == '"' || c[0] == '\'') && c[c.len() - 1] == c[0]
}

fn draw_text(raw: &str, verb: &str) -> Result<String, String> {
    let mut t = unquote(raw);
    if verb == "card" || verb == "answer" {
        let limit = if verb == "card" { MAX_CARD } else { MAX_ANSWER };
        t = strip(&t).to_string();
        if t.is_empty() {
            return Err(format!("{verb} needs text"));
        }
        if len(&t) > limit {
            return Err(format!("{verb} text longer than {limit} chars"));
        }
        if t.chars().any(|c| !(is_printable_char(c) || c == '\n' || c == '\t')) {
            return Err(format!("{verb} text has control characters"));
        }
        t = strip_links(&t);
    } else {
        t = text::squash(&t);
        let limit = if verb == "text" { MAX_TEXT } else { MAX_LABEL };
        if NEEDS_TEXT.contains(&verb) && t.is_empty() {
            return Err(format!("{verb} needs text"));
        }
        if len(&t) > limit || !is_printable(&t) {
            return Err(format!("{verb} text must be 1-{limit} printable chars on one line"));
        }
    }
    if asks_for_secret(&t) {
        return Err(format!(
            "{verb} text asks for a password or code: Freefall never asks for one on screen"
        ));
    }
    Ok(t)
}

fn options(verb: &str, opts: &[String]) -> Result<Map<String, Value>, String> {
    let r = res();
    let mut out = Map::new();
    for o in opts {
        let (key, eq, value) = match o.split_once('=') {
            Some((k, v)) => (k, true, v),
            None => (o.as_str(), false, ""),
        };
        let key = lower(key);
        if o.starts_with('@') || key == "id" && eq {
            let name = o.strip_prefix('@').unwrap_or(value);
            if !r.id.is_full(name) {
                return Err(format!("bad id {}: 1-24 letters, digits, - or _", repr(o)));
            }
            out.insert("id".into(), json!(name));
        } else if key == "keep" && !eq {
            out.insert("keep".into(), json!(true));
        } else if key == "straight" && !eq && verb == "arrow" {
            out.insert("straight".into(), json!(true));
        } else if (key == "color" || key == "colour") && eq || !eq && COLORS.contains(&key.as_str()) {
            let c = if eq { value.to_string() } else { key.clone() };
            if COLORS.contains(&lower(&c).as_str()) {
                out.insert("color".into(), json!(lower(&c)));
            } else if r.hex.is_full(&c) {
                if c.len() == 9 && i64::from_str_radix(&c[7..], 16).unwrap_or(0) < MIN_ALPHA {
                    return Err(format!(
                        "color {} is nearly invisible: alpha at least {MIN_ALPHA:02x}",
                        repr(&c)
                    ));
                }
                out.insert("color".into(), json!(lower(&c)));
            } else {
                return Err(format!(
                    "unknown color {}: use a name ({}...) or #RRGGBB",
                    repr(&c),
                    COLORS[..6].join(", ")
                ));
            }
        } else if key == "icon" && eq && ICONS.contains(&verb) {
            if !r.icon.is_full(value) {
                return Err(format!("bad icon {}: an SF Symbol name like star.fill", repr(value)));
            }
            if REFUSED_ICONS.contains(&value) {
                return Err(format!(
                    "icon {} is not allowed: a drawing never wears the system's marks",
                    repr(value)
                ));
            }
            out.insert("icon".into(), json!(value));
        } else if key == "width" && eq && WIDTHS.contains(&verb) {
            match number(value) {
                Some(w) if (1..=MAX_WIDTH).contains(&w) => {
                    out.insert("width".into(), json!(w));
                }
                _ => return Err(format!("width must be 1-{MAX_WIDTH}")),
            }
        } else if key == "speed" && eq && PACED.contains(&verb) {
            let s = match lower(value).as_str() {
                "slow" => Some(300),
                "normal" => Some(700),
                "fast" => Some(1600),
                _ => number(value),
            };
            match s {
                Some(s) if (MIN_SPEED..=MAX_SPEED).contains(&s) => {
                    out.insert("speed".into(), json!(s));
                }
                _ => {
                    return Err(format!("speed must be slow, normal, fast or {MIN_SPEED}-{MAX_SPEED}"));
                }
            }
        } else {
            return Err(format!("unknown {verb} option {}", repr(o)));
        }
    }
    Ok(out)
}

/// One draw line, or None for prose ("Label the field", "Step 1: open it").
pub fn parse(
    verb: &str,
    verb_word: &str,
    rest: &str,
    raw: &str,
    index: i64,
    bounds: Bounds,
    elements: Option<&Elements>,
) -> Option<Parsed> {
    let prose_ok = verb_word.chars().next().is_some_and(|c| c.is_ascii_uppercase());
    let bad = |reason: String| if prose_ok { None } else { rejected(raw, reason, index) };
    if verb == "clear" {
        if !rest.is_empty() {
            return None;
        }
        let mut c = Command::new("clear", Map::new(), "clear", index);
        if raw != "clear" {
            c.source = Some(raw.into());
        }
        return Some(Parsed::Command(c));
    }
    let mut toks = match tokens(rest) {
        Ok(t) => t,
        Err(e) => return bad(e.into()),
    };
    if verb == "answer" && toks.first().is_some_and(|t| t.starts_with(':')) {
        toks[0] = toks[0][1..].to_string();
        if toks[0].is_empty() {
            toks.remove(0);
        }
    }
    let r = res();
    let first = toks.first().cloned().unwrap_or_default();
    let mut starts = !first.is_empty()
        && (number(&first).is_some()
            || r.elem.is_full(&first)
            || quoted(&first)
            || (verb == "erase" && first.starts_with('@')));
    if verb == "answer" && !toks.is_empty() && !starts && !prose_ok {
        // `answer The menu is at the top` (lowercase verb): the rest is the text.
        let body = strip(rest.trim_start_matches(':')).replace('"', "\\\"");
        toks = vec![format!("\"{body}\"")];
        starts = true;
    }
    if !starts {
        return None;
    }
    let mut a = Map::new();
    let mut i = 0;
    let mut element = None;
    let mut nums: Vec<i64> = vec![];
    if verb == "step" {
        let Some(k) = number(&first) else {
            return bad(needs("step").into());
        };
        if !(1..=MAX_STEP).contains(&k) {
            return bad(format!("step number must be 1-{MAX_STEP}"));
        }
        a.insert("n".into(), json!(k));
        i = 1;
    }
    if let Some(m) = toks.get(i).and_then(|t| r.elem.fullmatch(t)) {
        if !ELEMENT_SHAPES.contains(&verb) {
            return bad(format!("{verb} takes coordinates, not #N"));
        }
        element = text::int(group(&m, 1));
        i += 1;
    } else {
        while let Some(v) = toks.get(i).and_then(|t| number(t)) {
            nums.push(v);
            i += 1;
        }
    }
    let mut text_arg = None;
    if i < toks.len() && quoted(&toks[i]) {
        match draw_text(&toks[i], verb) {
            Ok(t) => text_arg = Some(t),
            Err(e) => return bad(e),
        }
        if !LABELED.contains(&verb) && !NEEDS_TEXT.contains(&verb) {
            return bad(format!("{verb} takes no text"));
        }
        i += 1;
    }
    let opts = match options(verb, &toks[i..]) {
        Ok(o) => o,
        Err(e) => return bad(e),
    };
    if NEEDS_TEXT.contains(&verb) && text_arg.is_none() {
        return bad(needs(verb).into());
    }
    let (w, h) = (bounds.width, bounds.height);
    let inside = |x: i64, y: i64| bounds.contains(x, y);
    let kind;
    if let Some(element) = element {
        let Some(elements) = elements else {
            return bad("no element table this turn; use coordinates".into());
        };
        let el = match elements.get(element) {
            Some(el @ Value::Object(_)) => el.clone(),
            _ => return bad(format!("no element #{element} in the table")),
        };
        a.insert("el".into(), json!(element));
        a.insert("element".into(), el);
        a.insert("table".into(), elements.table.clone());
        kind = format!("el_{verb}");
    } else {
        kind = verb.to_string();
        let n = nums.len();
        if let Some(c) = num_count(verb) {
            if n != c {
                return bad(needs(verb).into());
            }
        } else if verb == "step" {
            if n != 2 {
                return bad(needs("step").into());
            }
        } else if verb == "stroke" {
            if n % 2 != 0 || !(4..=2 * MAX_STROKE_POINTS).contains(&n) {
                return bad(needs("stroke").into());
            }
        } else if verb == "pen" || verb == "marker" {
            if n % 2 != 0 || !(4..=2 + 2 * MAX_INK_MOVES).contains(&n) {
                return bad(format!("{verb} needs X Y then 1-{MAX_INK_MOVES} moves DX DY"));
            }
        } else if verb == "erase" {
            if n == 0 && opts.contains_key("id") && opts.len() == 1 {
            } else if n != 4 || !opts.is_empty() {
                return bad(needs("erase").into());
            }
        } else if verb == "answer" && n != 0 && n != 2 {
            return bad(needs("answer").into());
        }
        if ["box", "highlight", "ellipse"].contains(&verb) || verb == "erase" && n == 4 {
            let (x, y, bw, bh) = (nums[0], nums[1], nums[2], nums[3]);
            if !inside(x, y) {
                return bad(format!("{verb} corner {x},{y} outside screenshot"));
            }
            if bw <= 0 || bh <= 0 {
                return bad(format!("{verb} needs positive W H"));
            }
            if let (Some(w), Some(h)) = (w, h)
                && (x + bw > w || y + bh > h)
            {
                return bad(format!("{verb} {x},{y} {bw}x{bh} runs outside screenshot"));
            }
            a.extend(args! {"x" => x, "y" => y, "w" => bw, "h" => bh});
        } else if verb == "circle" {
            let (x, y, rr) = (nums[0], nums[1], nums[2]);
            if !inside(x, y) {
                return bad(format!("circle centre {x},{y} outside screenshot"));
            }
            if rr <= 0 {
                return bad("circle needs a positive R".into());
            }
            if let (Some(w), Some(h)) = (w, h)
                && rr > w.max(h)
            {
                return bad("circle R larger than the screenshot".into());
            }
            a.extend(args! {"x" => x, "y" => y, "r" => rr});
        } else if verb == "line" || verb == "arrow" {
            let (x1, y1, x2, y2) = (nums[0], nums[1], nums[2], nums[3]);
            if !(inside(x1, y1) && inside(x2, y2)) {
                return bad(format!("{verb} point outside screenshot"));
            }
            if (x1, y1) == (x2, y2) {
                return bad(format!("{verb} needs two different points"));
            }
            a.extend(args! {"x1" => x1, "y1" => y1, "x2" => x2, "y2" => y2});
        } else if verb == "stroke" {
            let pts: Vec<[i64; 2]> = nums.chunks(2).map(|p| [p[0], p[1]]).collect();
            if !pts.iter().all(|p| inside(p[0], p[1])) {
                return bad("stroke point outside screenshot".into());
            }
            a.insert("pts".into(), json!(pts));
        } else if verb == "pen" || verb == "marker" {
            let (x, y) = (nums[0], nums[1]);
            let moves: Vec<[i64; 2]> = nums[2..].chunks(2).map(|p| [p[0], p[1]]).collect();
            if !inside(x, y) {
                return bad(format!("{verb} start {x},{y} outside screenshot"));
            }
            let (mut cx, mut cy) = (x, y);
            for m in &moves {
                cx += m[0];
                cy += m[1];
                if !inside(cx, cy) {
                    return bad(format!("{verb} runs outside screenshot at {cx},{cy}"));
                }
            }
            a.extend(args! {"x" => x, "y" => y, "moves" => moves});
        } else if n == 2 {
            let (x, y) = (nums[0], nums[1]);
            if !inside(x, y) {
                return bad(format!("{verb} {x},{y} outside screenshot"));
            }
            a.extend(args! {"x" => x, "y" => y});
        }
    }
    if let Some(t) = text_arg {
        let key = if NEEDS_TEXT.contains(&verb) { "text" } else { "label" };
        a.insert(key.into(), json!(t));
    }
    a.extend(opts);
    let mut cmd = Command::new(&kind, a, raw, index);
    cmd.raw = format_line(&cmd);
    if cmd.raw != raw {
        cmd.source = Some(raw.into());
    }
    Some(Parsed::Command(cmd))
}

pub fn base_verb(verb: &str) -> &str {
    match verb.strip_prefix("el_") {
        Some(s) if ELEMENT_SHAPES.contains(&s) => s,
        _ => verb,
    }
}

fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) | Some(Value::Bool(false)) => false,
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Number(n)) => n.as_f64() != Some(0.0),
        Some(Value::Array(a)) => !a.is_empty(),
        Some(Value::Object(o)) => !o.is_empty(),
        Some(Value::Bool(true)) => true,
    }
}

fn show(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

/// Canonical text of a draw line (what the client parses).
pub fn format_line(cmd: &Command) -> String {
    let a = &cmd.args;
    let verb = base_verb(&cmd.verb);
    let get = |k: &str| a.get(k).map(show).unwrap_or_default();
    let mut parts = vec![verb.to_string()];
    if verb == "step" {
        parts.push(get("n"));
    }
    if a.contains_key("el") {
        parts.push(format!("#{}", get("el")));
    } else if ["box", "highlight", "ellipse", "erase"].contains(&verb) && a.contains_key("w") {
        parts.extend(["x", "y", "w", "h"].map(get));
    } else if verb == "circle" {
        parts.extend(["x", "y", "r"].map(get));
    } else if verb == "line" || verb == "arrow" {
        parts.extend(["x1", "y1", "x2", "y2"].map(get));
    } else if verb == "stroke" {
        for p in a.get("pts").and_then(Value::as_array).into_iter().flatten() {
            for v in p.as_array().into_iter().flatten() {
                parts.push(show(v));
            }
        }
    } else if verb == "pen" || verb == "marker" {
        parts.push(get("x"));
        parts.push(get("y"));
        for m in a.get("moves").and_then(Value::as_array).into_iter().flatten() {
            for v in m.as_array().into_iter().flatten() {
                parts.push(show(v));
            }
        }
    } else if a.contains_key("x") {
        parts.push(get("x"));
        parts.push(get("y"));
    }
    for key in ["label", "text"] {
        if truthy(a.get(key)) {
            parts.push(quote(&get(key)));
        }
    }
    if a.contains_key("id") {
        parts.push(format!("@{}", get("id")));
    }
    for key in ["color", "icon", "width", "speed"] {
        if a.contains_key(key) {
            parts.push(format!("{key}={}", get(key)));
        }
    }
    if truthy(a.get("straight")) {
        parts.push("straight".into());
    }
    if truthy(a.get("keep")) {
        parts.push("keep".into());
    }
    parts.join(" ")
}

fn int(a: &Map<String, Value>, k: &str) -> i64 {
    a.get(k).and_then(Value::as_i64).unwrap_or(0)
}

/// A draw line written on the 0-1000 grid, in frame pixels.
pub fn to_frame(cmd: Command, width: i64, height: i64) -> Parsed {
    if !is_draw_verb(&cmd.verb) {
        return Parsed::Command(cmd); // element shapes carry no coordinates
    }
    let mut a = cmd.args.clone();
    for (kx, ky) in [("x", "y"), ("x1", "y1"), ("x2", "y2")] {
        if a.contains_key(kx) {
            let (x, y) = (int(&a, kx), int(&a, ky));
            a.insert(kx.into(), json!(grid_to_px(x, width)));
            a.insert(ky.into(), json!(grid_to_px(y, height)));
        }
    }
    let reject = |reason: String| {
        Parsed::Rejected(crate::commands::Rejected {
            raw: cmd.as_written().into(),
            reason,
            index: cmd.index,
        })
    };
    if (cmd.verb == "line" || cmd.verb == "arrow") && (int(&a, "x1"), int(&a, "y1")) == (int(&a, "x2"), int(&a, "y2")) {
        return reject(format!("{} needs two different points in pixels", cmd.verb));
    }
    if a.contains_key("w") {
        let w = grid_len_to_px(int(&a, "w"), width).min(width - int(&a, "x"));
        let h = grid_len_to_px(int(&a, "h"), height).min(height - int(&a, "y"));
        a.insert("w".into(), json!(w));
        a.insert("h".into(), json!(h));
    }
    if a.contains_key("r") {
        let r = grid_len_to_px(int(&a, "r"), text::round((width + height) as f64 / 2.0));
        a.insert("r".into(), json!(r));
    }
    if let Some(pts) = a.get("pts").and_then(Value::as_array).cloned() {
        let px: Vec<[i64; 2]> = pts
            .iter()
            .map(|p| {
                let x = p[0].as_i64().unwrap_or(0);
                let y = p[1].as_i64().unwrap_or(0);
                [grid_to_px(x, width), grid_to_px(y, height)]
            })
            .collect();
        a.insert("pts".into(), json!(px));
    }
    if let Some(moves) = cmd.args.get("moves").and_then(Value::as_array).cloned() {
        let (mut gx, mut gy) = (int(&cmd.args, "x"), int(&cmd.args, "y"));
        let (mut x, mut y) = (int(&a, "x"), int(&a, "y"));
        let mut out = vec![];
        for m in &moves {
            gx += m[0].as_i64().unwrap_or(0);
            gy += m[1].as_i64().unwrap_or(0);
            let (nx, ny) = (grid_to_px(gx, width), grid_to_px(gy, height));
            out.push([nx - x, ny - y]);
            (x, y) = (nx, ny);
        }
        if !out.iter().any(|m| m[0] != 0 || m[1] != 0) {
            return reject(format!("{} needs a path longer than one pixel", cmd.verb));
        }
        a.insert("moves".into(), json!(out));
    }
    let mut out = Command::new(&cmd.verb, a, &cmd.raw, cmd.index);
    out.source = Some(cmd.source.clone().unwrap_or_else(|| cmd.raw.clone()));
    out.raw = format_line(&out);
    Parsed::Command(out)
}

/// `DrawBudget`: what the brain lets a model draw before any line reaches
/// the client: `per_turn` draw lines in one model turn, `per_window` in any
/// `window_s` seconds (a stuck model cannot flood), `max_kept` kept
/// drawings at once (`clear` and `erase` free them), `answers_per_turn`
/// answer cards. The client keeps its own limits too.
#[derive(Debug, Clone, PartialEq)]
pub struct DrawBudget {
    pub per_turn: i64,
    pub per_window: i64,
    pub window_s: f64,
    pub max_kept: i64,
    pub answers_per_turn: i64,
    pub times: Vec<f64>,
    pub turn_count: i64,
    pub turn_answers: i64,
    /// Named kept drawings (a set: order does not matter).
    pub kept: std::collections::BTreeSet<String>,
    pub kept_anonymous: i64,
}

impl Default for DrawBudget {
    fn default() -> DrawBudget {
        DrawBudget {
            per_turn: 12,
            per_window: 24,
            window_s: 10.0,
            max_kept: 8,
            answers_per_turn: 2,
            times: vec![],
            turn_count: 0,
            turn_answers: 0,
            kept: Default::default(),
            kept_anonymous: 0,
        }
    }
}

fn id_of(args: &Map<String, Value>) -> Option<String> {
    args.get("id").and_then(Value::as_str).map(str::to_string)
}

impl DrawBudget {
    pub fn new_turn(&mut self) {
        self.turn_count = 0;
        self.turn_answers = 0;
    }

    /// `check`: None when the line may go out (and it is counted), else why
    /// not.
    pub fn check(&mut self, verb: &str, args: &Map<String, Value>, now: f64) -> Option<String> {
        let verb = base_verb(verb);
        if verb == "clear" {
            self.kept.clear();
            self.kept_anonymous = 0;
            return None;
        }
        if verb == "erase" {
            if let Some(id) = id_of(args) {
                self.kept.remove(&id);
            }
            return None;
        }
        let window = self.window_s;
        self.times.retain(|t| now - t < window);
        if self.turn_count >= self.per_turn {
            return Some(format!(
                "too many drawings this turn (at most {}); clear or erase first",
                self.per_turn
            ));
        }
        if self.times.len() as i64 >= self.per_window {
            return Some(format!(
                "drawing too fast (at most {} in {:.0} s)",
                self.per_window, self.window_s
            ));
        }
        if verb == "answer" && self.turn_answers >= self.answers_per_turn {
            return Some(format!("at most {} answer cards per turn", self.answers_per_turn));
        }
        let name = id_of(args).filter(|n| !n.is_empty());
        if truthy(args.get("keep")) {
            let known = name.as_ref().is_some_and(|n| self.kept.contains(n));
            if !known && self.kept.len() as i64 + self.kept_anonymous >= self.max_kept {
                return Some(format!("at most {} kept drawings; erase or clear first", self.max_kept));
            }
            match name {
                Some(n) => {
                    self.kept.insert(n);
                }
                None => self.kept_anonymous += 1,
            }
        } else if let Some(n) = name {
            self.kept.remove(&n); // redrawn without keep: it fades now
        }
        self.turn_count += 1;
        self.turn_answers += i64::from(verb == "answer");
        self.times.push(now);
        None
    }

    /// `cleared`: the user wiped the drawings; nothing is kept any more.
    pub fn cleared(&mut self) {
        self.kept.clear();
        self.kept_anonymous = 0;
    }

    /// `release`: a kept line counted by `check` never stayed on screen
    /// (the gate or the client refused it); its kept slot is free again.
    pub fn release(&mut self, verb: &str, args: &Map<String, Value>) {
        if !truthy(args.get("keep")) || matches!(base_verb(verb), "clear" | "erase") {
            return;
        }
        match id_of(args).filter(|n| !n.is_empty()) {
            Some(n) => {
                self.kept.remove(&n);
            }
            None if self.kept_anonymous > 0 => self.kept_anonymous -= 1,
            None => {}
        }
    }

    /// `dismissed`: named drawings free their kept slot; an unnamed one
    /// frees one unnamed slot.
    pub fn dismissed(&mut self, ids: &[String]) {
        if !ids.is_empty() {
            for id in ids {
                self.kept.remove(id);
            }
        } else if self.kept_anonymous > 0 {
            self.kept_anonymous -= 1;
        }
    }
}
