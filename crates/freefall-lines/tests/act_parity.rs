//! Differential test for phase 2b: element tables, the element store,
//! input event plans, the screenshot mapping and the draw budget, against
//! the Python brain's answers in `tests/fixtures/lines_cases.json` (`act`).
//!
//! The dev repo's line parity generator writes them from every input the
//! Python suite gave these functions (`scripts/parity/lines_recorder.py`)
//! and from probes (`scripts/parity/act_cases.py`).
//! `tests/test_lines_parity_fixture.py` checks the answers still match
//! Python. Any difference fails.

use std::collections::BTreeMap;
use std::path::PathBuf;

use freefall_lines::draw::DrawBudget;
use freefall_lines::elements::{ElementStore, ElementTable, clean_text, element_role, parse_table};
use freefall_lines::events::{HeldState, OsEvent, PlanError, plan_events, release_all};
use freefall_lines::keys::{KEY_NAMES, MODIFIER_FLAGS, key_code};
use freefall_lines::mapping::Mapping;
use serde_json::{Map, Value, json};

fn act() -> Value {
    let p = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/lines_cases.json");
    let f: Value = serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap();
    f["act"].clone()
}

fn domain() -> Vec<char> {
    let p = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/lines_cases.json");
    let f: Value = serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap();
    f["domain"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|r| r[0].as_u64().unwrap() as u32..=r[1].as_u64().unwrap() as u32)
        .filter_map(char::from_u32)
        .collect()
}

fn obj(v: &Value) -> Map<String, Value> {
    v.as_object().cloned().unwrap_or_default()
}

fn show(v: &Value) -> String {
    let s = v.to_string();
    s.chars().take(300).collect()
}

fn report(what: &str, n: usize, diffs: &[String]) {
    eprintln!("{what} parity: {n} cases, {} differences", diffs.len());
    assert!(
        diffs.is_empty(),
        "{what}: {} differences:\n{}",
        diffs.len(),
        diffs[..diffs.len().min(40)].join("\n")
    );
}

fn table_out(t: &ElementTable) -> Value {
    json!({
        "table": t.table,
        "seq": t.frame_seq,
        "w": t.width,
        "h": t.height,
        "trunc": t.truncated,
        "els": t.elements.iter().map(|(n, el)| json!([n, el])).collect::<Vec<_>>(),
        "lines": t.lines("pixels", 150),
        "grid": t.lines("norm1000", 150),
        "few": t.lines("pixels", 3),
        "state": t.state_text(40),
        "state2": t.state_text(2),
    })
}

#[test]
fn element_tables_match_python() {
    let a = act();
    let cases = a["ax"].as_array().unwrap();
    let mut diffs = vec![];
    for c in cases {
        let got = match parse_table(&obj(&c["in"]["d"])) {
            Ok(t) => table_out(&t),
            Err(e) => json!({"error": e}),
        };
        if got != c["out"] {
            diffs.push(format!(
                "{}\n  rust   {}\n  python {}",
                show(&c["in"]),
                show(&got),
                show(&c["out"])
            ));
        }
    }
    assert!(cases.len() >= 30, "too few tables: {}", cases.len());
    report("element table", cases.len(), &diffs);
}

fn snapshot(s: &ElementStore) -> Value {
    let latest = s
        .latest
        .as_ref()
        .map(|t| json!([t.table, t.frame_seq, t.width, t.height, t.len()]));
    json!([latest, s.received])
}

#[test]
fn element_stores_match_python() {
    let a = act();
    let cases = a["stores"].as_array().unwrap();
    let mut diffs = vec![];
    for c in cases {
        let mut s = ElementStore::default();
        let mut got = vec![];
        for op in c["in"]["ops"].as_array().unwrap() {
            let r = match op[0].as_str().unwrap() {
                "receive" => match s.receive(&obj(&op[1])) {
                    Ok(()) => Value::Null,
                    Err(e) => json!(e),
                },
                "put" => {
                    let f = &op[1];
                    s.put(ElementTable {
                        table: f["table"].as_str().unwrap().into(),
                        frame_seq: f["seq"].as_i64().unwrap(),
                        width: f["w"].as_i64().unwrap(),
                        height: f["h"].as_i64().unwrap(),
                        elements: f["els"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .map(|e| (e[0].as_i64().unwrap(), obj(&e[1])))
                            .collect(),
                        truncated: f["trunc"].as_bool().unwrap(),
                    });
                    Value::Null
                }
                "clear" => {
                    s.clear();
                    Value::Null
                }
                _ => {
                    let t = s.for_frame(op[1].as_i64().unwrap(), op[2].as_i64().unwrap());
                    t.map_or(Value::Null, |t| json!(t.table))
                }
            };
            got.push(json!([r, snapshot(&s)]));
        }
        let got = Value::Array(got);
        if got != c["out"] {
            diffs.push(format!(
                "{}\n  rust   {}\n  python {}",
                show(&c["in"]),
                show(&got),
                show(&c["out"])
            ));
        }
    }
    report("element store", cases.len(), &diffs);
}

fn mapping(m: &Value) -> Option<Mapping> {
    let m = m.as_array()?;
    let f = |i: usize| m[i].as_f64().unwrap();
    Some(Mapping {
        shot_w: m[0].as_i64().unwrap(),
        shot_h: m[1].as_i64().unwrap(),
        origin_x: f(2),
        origin_y: f(3),
        width_pt: f(4),
        height_pt: f(5),
        display_id: m[6].as_i64().unwrap(),
    })
}

fn event(e: &OsEvent) -> Value {
    json!([
        e.kind,
        e.x,
        e.y,
        e.button,
        e.click_state,
        e.keycode,
        e.key,
        e.flags,
        e.text,
        e.dx,
        e.dy,
        e.ms
    ])
}

#[test]
fn event_plans_match_python() {
    let a = act();
    let cases = a["plans"].as_array().unwrap();
    let mut diffs = vec![];
    for c in cases {
        let i = &c["in"];
        let mut held = HeldState {
            keys: i["held"][0]
                .as_array()
                .unwrap()
                .iter()
                .map(|k| k.as_str().unwrap().to_string())
                .collect(),
            button: i["held"][1].as_str().map(str::to_string),
        };
        let m = mapping(&i["m"]);
        let verb = i["verb"].as_str().unwrap();
        let r = if verb == "<release_all>" {
            release_all(&mut held)
        } else {
            plan_events(verb, &obj(&i["args"]), m.as_ref(), &mut held)
        };
        let mut got = match r {
            Ok(evs) => json!({
                "events": evs.iter().map(event).collect::<Vec<_>>(),
                "desc": evs.iter().map(OsEvent::describe).collect::<Vec<_>>(),
            }),
            Err(PlanError::NoMapping) => {
                json!({"error": "ValueError", "message": "pointer command without a frame mapping"})
            }
            Err(PlanError::Invalid) => json!({"error": "invalid"}),
        };
        got["held"] = json!([held.keys, held.button, held.flags(), held.describe()]);
        if got != c["out"] {
            diffs.push(format!(
                "{}\n  rust   {}\n  python {}",
                show(i),
                show(&got),
                show(&c["out"])
            ));
        }
    }
    assert!(cases.len() >= 40, "too few plans: {}", cases.len());
    report("event plan", cases.len(), &diffs);
}

#[test]
fn mappings_match_python() {
    let a = act();
    let cases = a["maps"].as_array().unwrap();
    let mut diffs = vec![];
    for c in cases {
        let i = &c["in"];
        let m = mapping(&i["m"]).unwrap();
        let (x, y) = (i["a"][0].as_f64().unwrap(), i["a"][1].as_f64().unwrap());
        let got = match i["op"].as_str().unwrap() {
            "to_global" => json!(m.to_global(x, y)),
            "to_shot" => json!(m.to_shot(x, y)),
            _ => json!(m.scale_delta(x, y)),
        };
        // Python writes 3.0 as a float and 3 as an int: compare numbers by value.
        let same = match (got.as_array(), c["out"].as_array()) {
            (Some(g), Some(p)) => g.len() == p.len() && g.iter().zip(p).all(|(a, b)| a.as_f64() == b.as_f64()),
            _ => got == c["out"],
        };
        if !same {
            diffs.push(format!(
                "{}\n  rust   {}\n  python {}",
                show(i),
                show(&got),
                show(&c["out"])
            ));
        }
    }
    report("mapping", cases.len(), &diffs);
}

#[test]
fn draw_budgets_match_python() {
    let a = act();
    let cases = a["budgets"].as_array().unwrap();
    let mut diffs = vec![];
    for c in cases {
        let init = &c["in"]["init"];
        let mut b = DrawBudget::default();
        if let Some(v) = init.get("per_turn") {
            b.per_turn = v.as_i64().unwrap();
        }
        if let Some(v) = init.get("per_window") {
            b.per_window = v.as_i64().unwrap();
        }
        if let Some(v) = init.get("window_s") {
            b.window_s = v.as_f64().unwrap();
        }
        if let Some(v) = init.get("max_kept") {
            b.max_kept = v.as_i64().unwrap();
        }
        if let Some(v) = init.get("answers_per_turn") {
            b.answers_per_turn = v.as_i64().unwrap();
        }
        let mut results = vec![];
        for op in c["in"]["ops"].as_array().unwrap() {
            let r = match op[0].as_str().unwrap() {
                "check" => b.check(op[1].as_str().unwrap(), &obj(&op[2]), op[3].as_f64().unwrap()),
                "release" => {
                    b.release(op[1].as_str().unwrap(), &obj(&op[2]));
                    None
                }
                "dismissed" => {
                    let ids: Vec<String> = op[1]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|v| v.as_str().unwrap().to_string())
                        .collect();
                    b.dismissed(&ids);
                    None
                }
                "new_turn" => {
                    b.new_turn();
                    None
                }
                _ => {
                    b.cleared();
                    None
                }
            };
            results.push(json!(r));
        }
        let got = json!({
            "results": results,
            "state": [b.turn_count, b.turn_answers, b.kept, b.kept_anonymous, b.times],
        });
        // Times are compared by value (Python may write an int time as 3).
        let same = got["results"] == c["out"]["results"]
            && got["state"].as_array().unwrap()[..4] == c["out"]["state"].as_array().unwrap()[..4]
            && got["state"][4]
                .as_array()
                .unwrap()
                .iter()
                .map(Value::as_f64)
                .eq(c["out"]["state"][4].as_array().unwrap().iter().map(Value::as_f64));
        if !same {
            diffs.push(format!(
                "{}\n  rust   {}\n  python {}",
                show(&c["in"]),
                show(&got),
                show(&c["out"])
            ));
        }
    }
    report("draw budget", cases.len(), &diffs);
}

#[test]
fn text_cleaning_and_roles_match_python_on_every_swept_code_point() {
    let a = act();
    let clean: Vec<char> = a["clean"].as_str().unwrap().chars().collect();
    let roles: BTreeMap<u32, &str> = a["roles"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| (r[0].as_u64().unwrap() as u32, r[1].as_str().unwrap()))
        .collect();
    let dom = domain();
    assert_eq!(clean.len(), dom.len());
    let mut diffs = vec![];
    for (i, &ch) in dom.iter().enumerate() {
        let kept = format!("a{ch}b");
        // A space is both kept and "a space": the generator's dict reads it
        // as a space, so check the space first.
        let got = match clean_text(Some(&Value::String(kept.clone()))).as_deref() {
            Some("a b") => '1',
            Some("ab") => '2',
            Some(s) if s == kept => '0',
            _ => '3',
        };
        if got != clean[i] {
            diffs.push(format!("clean U+{:04X}: rust {got} python {}", ch as u32, clean[i]));
        }
        let mut el = Map::new();
        el.insert("role".into(), Value::String(format!("AX{ch}Z")));
        let want = roles
            .get(&(ch as u32))
            .map_or_else(|| format!("{ch}z"), |s| s.to_string());
        let got = element_role(&el);
        if got != want {
            diffs.push(format!("role U+{:04X}: rust {got:?} python {want:?}", ch as u32));
        }
    }
    report("clean text and role", dom.len(), &diffs);
}

#[test]
fn key_codes_and_flags_match_python() {
    let a = act();
    let codes = a["keys"]["codes"].as_object().unwrap();
    assert_eq!(codes.len(), KEY_NAMES.len());
    for (k, v) in codes {
        assert_eq!(key_code(k), Some(v.as_u64().unwrap() as u16), "{k}");
    }
    let flags = a["keys"]["flags"].as_object().unwrap();
    assert_eq!(flags.len(), MODIFIER_FLAGS.len());
    for (k, f) in MODIFIER_FLAGS {
        assert_eq!(flags[*k].as_u64(), Some(*f), "{k}");
    }
}
