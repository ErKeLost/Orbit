//! Differential test: the Rust line parser against the Python parser's results.
//!
//! `tests/fixtures/lines_cases.json` is written by
//! the dev repo's parity generator (`make parity-fixtures` there) from
//! the Python parser itself: every parse_line input and every streamed
//! LineParser session of the Python test suite, every parsing line of the
//! test literals, spelling variants, key names, and code point sweeps. Any
//! difference fails: a Command, a Rejected (with its reason) or None, the
//! canonical line, every arg. `tests/test_lines_parity_fixture.py` (Python)
//! checks the fixture still matches the Python parser.

use std::collections::BTreeMap;
use std::path::PathBuf;

use freefall_lines::commands::{Elements, LineParser, Parsed, parse_line};
use freefall_lines::draw::{asks_for_secret, strip_links};
use freefall_lines::keys::{normalize_key, parse_combo};
use freefall_pycompat::text::repr;
use serde_json::{Value, json};

const SENTINEL: &str = "\u{27e6}c\u{27e7}";
const REPR_SENTINEL: &str = "\u{27e6}r\u{27e7}";
const ALPHABET: &str = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ-_";

fn fixture() -> Value {
    let p = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/lines_cases.json");
    serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
}

fn elements(e: &Value) -> Elements {
    let items: BTreeMap<i64, Value> = e["items"]
        .as_object()
        .unwrap()
        .iter()
        .map(|(k, v)| (k.parse().unwrap(), v.clone()))
        .collect();
    Elements {
        table: e["table"].clone(),
        items,
    }
}

fn table(f: &Value, i: &Value) -> Option<Elements> {
    i.as_u64().map(|i| elements(&f["tables"][i as usize]))
}

fn opt_i64(v: &Value) -> Option<i64> {
    v.as_i64()
}

/// An element command's args carry the table's element and id: check them,
/// then replace them with the markers the fixture uses.
fn project(p: Option<Parsed>, e: Option<&Elements>) -> Value {
    let mut v = p.map_or(Value::Null, |p| p.to_json());
    if let Some(a) = v.get_mut("args").and_then(Value::as_object_mut)
        && a.contains_key("element")
    {
        let e = e.expect("element command without a table");
        let n = a["el"].as_i64().unwrap();
        assert_eq!(Some(&a["element"]), e.get(n), "element #{n} is the table's");
        assert_eq!(a["table"], e.table);
        a.insert("element".into(), json!("<el>"));
        a.insert("table".into(), json!("<table>"));
    }
    v
}

fn normalize(v: &Value, ch: char) -> Value {
    match v {
        Value::String(s) => {
            let c = ch.to_string();
            let r = repr(&c);
            let esc = &r[1..r.len() - 1];
            let mut s = s.clone();
            if esc != c && !esc.contains(ch) {
                s = s.replace(esc, REPR_SENTINEL);
            }
            Value::String(s.replace(ch, SENTINEL))
        }
        Value::Array(a) => Value::Array(a.iter().map(|x| normalize(x, ch)).collect()),
        Value::Object(o) => Value::Object(o.iter().map(|(k, x)| (k.clone(), normalize(x, ch))).collect()),
        other => other.clone(),
    }
}

fn domain(f: &Value) -> Vec<char> {
    f["domain"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|r| r[0].as_u64().unwrap() as u32..=r[1].as_u64().unwrap() as u32)
        .filter_map(char::from_u32)
        .collect()
}

fn show(v: &Value) -> String {
    v.to_string().chars().take(400).collect()
}

#[test]
fn every_line_parses_like_python() {
    let f = fixture();
    let lines = f["lines"].as_array().unwrap();
    let mut diffs = vec![];
    for c in lines {
        let e = table(&f, &c["e"]);
        let got = parse_line(
            c["l"].as_str().unwrap(),
            opt_i64(&c["w"]),
            opt_i64(&c["h"]),
            c["i"].as_i64().unwrap(),
            e.as_ref(),
            c["k"].as_bool().unwrap(),
        );
        let got = project(got, e.as_ref());
        if got != c["o"] {
            diffs.push(format!(
                "{}\n  rust   {}\n  python {}",
                show(&c["l"]),
                show(&got),
                show(&c["o"])
            ));
        }
    }
    eprintln!("line parity: {} lines, {} differences", lines.len(), diffs.len());
    assert!(
        diffs.is_empty(),
        "{} differences:\n{}",
        diffs.len(),
        diffs[..diffs.len().min(40)].join("\n")
    );
    assert!(lines.len() > 5_000);
}

#[test]
fn every_streamed_session_parses_like_python() {
    let f = fixture();
    let sessions = f["sessions"].as_array().unwrap();
    let mut diffs = vec![];
    let mut ops = 0;
    for s in sessions {
        let e = table(&f, &s["e"]);
        let mut p = LineParser::new(
            opt_i64(&s["w"]),
            opt_i64(&s["h"]),
            s["space"].as_str().unwrap(),
            e.clone(),
            s["k"].as_bool().unwrap(),
        )
        .expect("Python made this parser");
        for (op, want) in s["ops"]
            .as_array()
            .unwrap()
            .iter()
            .zip(s["results"].as_array().unwrap())
        {
            ops += 1;
            let got = if op[0] == "feed" {
                p.feed(op[1].as_str().unwrap())
            } else {
                p.flush()
            };
            let got: Vec<Value> = got.into_iter().map(|x| project(Some(x), e.as_ref())).collect();
            if Value::Array(got.clone()) != *want {
                diffs.push(format!(
                    "{} -> rust {} python {}",
                    show(op),
                    show(&json!(got)),
                    show(want)
                ));
            }
        }
        if json!(p.prose) != s["prose"] || json!(p.count) != s["count"] {
            diffs.push(format!("prose or count after {}", show(&s["ops"])));
        }
    }
    eprintln!(
        "session parity: {} sessions, {ops} feeds and flushes, {} differences",
        sessions.len(),
        diffs.len()
    );
    assert!(diffs.is_empty(), "{}", diffs[..diffs.len().min(20)].join("\n"));
}

#[test]
fn key_names_match_python() {
    let f = fixture();
    let mut diffs = vec![];
    let cases = f["keys"].as_array().unwrap();
    for k in cases {
        let s = k[1].as_str().unwrap();
        for (windows, want) in [(false, &k[2]), (true, &k[3])] {
            let got = if k[0] == "key" {
                json!(normalize_key(s, windows))
            } else {
                json!(parse_combo(s, windows))
            };
            if got != *want {
                diffs.push(format!("{} {s:?} windows={windows}: rust {got} python {want}", k[0]));
            }
        }
    }
    let single = f["single_keys"].as_object().unwrap();
    for cp in 0..=0x10FFFFu32 {
        let Some(ch) = char::from_u32(cp) else { continue };
        let got = normalize_key(&ch.to_string(), false);
        let want = single.get(&cp.to_string()).and_then(Value::as_str);
        if got.as_deref() != want {
            diffs.push(format!("normalize_key U+{cp:04X}: rust {got:?} python {want:?}"));
        }
    }
    eprintln!(
        "key parity: {} names and combos, every code point, {} differences",
        cases.len(),
        diffs.len()
    );
    assert!(diffs.is_empty(), "{}", diffs[..diffs.len().min(40)].join("\n"));
}

#[test]
fn secret_asking_and_links_match_python() {
    let f = fixture();
    let mut diffs = vec![];
    let texts = f["texts"].as_array().unwrap();
    for t in texts {
        let s = t[0].as_str().unwrap();
        if asks_for_secret(s) != (t[1] == 1) {
            diffs.push(format!("asks_for_secret {s:?}"));
        }
        let want = t.get(2).and_then(Value::as_str).unwrap_or(s);
        if strip_links(s) != want {
            diffs.push(format!("strip_links {s:?}"));
        }
    }
    eprintln!("text parity: {} texts, {} differences", texts.len(), diffs.len());
    assert!(diffs.is_empty(), "{}", diffs.join("\n"));
}

#[test]
fn line_templates_match_python_on_every_swept_code_point() {
    let f = fixture();
    let dom = domain(&f);
    let sample = elements(&json!({
        "table": "t1",
        "items": {
            "1": {"n": 1, "role": "AXTextField", "title": "Search", "x": 10, "y": 10, "w": 200, "h": 20},
            "2": {"n": 2, "role": "AXButton", "title": "Send", "x": 220, "y": 10, "w": 40, "h": 20},
            "3": {"n": 3, "role": "AXButton", "title": "Archive", "enabled": false, "x": 10, "y": 40, "w": 40, "h": 20},
            "4": {"n": 4, "role": "AXButton", "help": "Move to Trash", "x": 60, "y": 40, "w": 20, "h": 20},
            "5": {"n": 5, "role": "AXGroup", "x": 0, "y": 0, "w": 400, "h": 300}
        }
    }));
    let sweeps = f["sweeps"].as_array().unwrap();
    let mut diffs = vec![];
    for s in sweeps {
        let template = s["template"].as_str().unwrap();
        let outs: Vec<Value> = s["outs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|o| serde_json::from_str(o.as_str().unwrap()).unwrap())
            .collect();
        let width = s["width"].as_u64().unwrap() as usize;
        let code: Vec<usize> = s["code"]
            .as_str()
            .unwrap()
            .chars()
            .map(|c| ALPHABET.find(c).unwrap())
            .collect();
        assert_eq!(code.len(), dom.len() * width, "{template}");
        for (i, &ch) in dom.iter().enumerate() {
            let want = code[i * width..(i + 1) * width].iter().fold(0, |acc, d| acc * 64 + d);
            let line = template.replace("{}", &ch.to_string());
            let got = parse_line(&line, Some(1280), Some(800), 0, Some(&sample), false);
            let got = normalize(&project(got, Some(&sample)), ch);
            if got != outs[want] {
                diffs.push(format!(
                    "{template} U+{:04X}: rust {} python {}",
                    ch as u32,
                    show(&got),
                    show(&outs[want])
                ));
            }
        }
    }
    eprintln!(
        "sweep parity: {} templates x {} code points, {} differences",
        sweeps.len(),
        dom.len(),
        diffs.len()
    );
    assert!(
        diffs.is_empty(),
        "{} differences:\n{}",
        diffs.len(),
        diffs[..diffs.len().min(40)].join("\n")
    );
}

#[test]
fn tables_come_from_the_fixture_python() {
    let f = fixture();
    assert_eq!(f["unidata"], freefall_pycompat::pyclass::UNIDATA);
}
