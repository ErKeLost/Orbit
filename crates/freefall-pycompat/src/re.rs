//! A Python `re` pattern on fancy-regex: `search`, `match`, `fullmatch`,
//! `sub` and `split` with Python's semantics, the pattern text unchanged
//! (translated by [`crate::pattern`]).
//!
//! An engine error (the backtrack limit) reads as "no match". The brain's
//! parsers only ever use that to leave a line unparsed, which never runs it.

use fancy_regex::{Captures, Regex, RegexBuilder};

use crate::pattern::{Flags, translate};

/// Steps per search before fancy-regex gives up (its default is 1 million).
pub const BACKTRACK_LIMIT: usize = 50_000_000;

pub struct PyRe {
    search: Regex,
    at_start: Regex,
    full: Regex,
}

fn build(p: &str) -> Regex {
    RegexBuilder::new(p)
        .backtrack_limit(BACKTRACK_LIMIT)
        .build()
        .unwrap_or_else(|e| panic!("pattern {p:?}: {e}"))
}

impl PyRe {
    pub fn new(pattern: &str, flags: Flags) -> PyRe {
        PyRe {
            search: build(&translate(pattern, flags)),
            at_start: build(&translate(&format!(r"\A(?:{pattern})"), flags)),
            full: build(&translate(&format!(r"\A(?:{pattern})\Z"), flags)),
        }
    }

    /// `re.compile(pattern)` without flags.
    pub fn plain(pattern: &str) -> PyRe {
        PyRe::new(pattern, Flags::default())
    }

    /// `pattern.search(text)`.
    pub fn search<'t>(&self, text: &'t str) -> Option<Captures<'t, str>> {
        self.search.captures(text).ok().flatten()
    }

    pub fn is_search(&self, text: &str) -> bool {
        self.search(text).is_some()
    }

    /// `pattern.match(text)`: anchored at the start.
    pub fn match_<'t>(&self, text: &'t str) -> Option<Captures<'t, str>> {
        self.at_start.captures(text).ok().flatten()
    }

    /// `pattern.fullmatch(text)`.
    pub fn fullmatch<'t>(&self, text: &'t str) -> Option<Captures<'t, str>> {
        self.full.captures(text).ok().flatten()
    }

    pub fn is_full(&self, text: &str) -> bool {
        self.fullmatch(text).is_some()
    }

    /// `pattern.sub(repl, text, count)` (`count` 0: every match). After an
    /// empty match the search moves on one character, as in Python.
    pub fn sub(&self, text: &str, count: usize, mut repl: impl FnMut(&Captures<'_, str>) -> String) -> String {
        let mut out = String::new();
        let mut last = 0;
        let mut pos = 0;
        let mut n = 0;
        while pos <= text.len() && (count == 0 || n < count) {
            let Some(c) = self.search.captures_from_pos(text, pos).ok().flatten() else {
                break;
            };
            let m = c.get(0).unwrap();
            out.push_str(&text[last..m.start()]);
            out.push_str(&repl(&c));
            last = m.end();
            n += 1;
            pos = if m.end() == m.start() {
                match text[m.end()..].chars().next() {
                    Some(ch) => m.end() + ch.len_utf8(),
                    None => text.len() + 1,
                }
            } else {
                m.end()
            };
        }
        out.push_str(&text[last..]);
        out
    }

    /// `pattern.split(text)` for a pattern without groups that never
    /// matches the empty string.
    pub fn split<'t>(&self, text: &'t str) -> Vec<&'t str> {
        let mut out = vec![];
        let mut last = 0;
        let mut pos = 0;
        while let Some(m) = self.search.find_from_pos(text, pos).ok().flatten() {
            assert!(m.end() > m.start(), "split pattern matched the empty string");
            out.push(&text[last..m.start()]);
            last = m.end();
            pos = m.end();
        }
        out.push(&text[last..]);
        out
    }
}

/// The text of group `i`, or "" when it did not take part.
pub fn group<'t>(c: &Captures<'t, str>, i: usize) -> &'t str {
    c.get(i).map_or("", |m| m.as_str())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn python_semantics() {
        let r = PyRe::plain(r"([A-Za-z_]+)\b(.*)$");
        let c = r.match_("click 1 2\n").unwrap();
        assert_eq!(group(&c, 1), "click");
        assert!(
            r.match_("click\n1").is_none(),
            "Python's $ only before a final line feed"
        );
        assert!(r.match_("click2 3").is_none());
        let n = PyRe::plain(r"-?\d+(?:\.\d+)?");
        assert!(n.is_full("٣٤"));
        let sep = PyRe::plain(r"[\s,]+");
        assert_eq!(sep.split("a,\x1cb"), vec!["a", "b"]);
        let p = PyRe::plain(r"^\s*(?:[-*]+\s*)?");
        assert_eq!(p.sub("- x", 1, |_| String::new()), "x");
        assert_eq!(PyRe::plain("a*").sub("bab", 0, |_| "-".into()), "-b--b-");
    }
}
