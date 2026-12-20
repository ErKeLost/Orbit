//! Python `str` operations the brain's parsers rely on, with Python's
//! character tables: `strip()`, `split()`, `isprintable()`, `float()` and
//! `int()` of decimal digits from any script, `round()` (ties to even),
//! slicing and `len()` by code point.

use crate::pyclass::{DIGIT_VALUES, LOWERED, PRINTABLE_RANGES, SPACE_RANGES};

fn in_ranges(ranges: &[(u32, u32)], c: char) -> bool {
    let cp = c as u32;
    ranges
        .binary_search_by(|&(a, b)| {
            if cp < a {
                std::cmp::Ordering::Greater
            } else if cp > b {
                std::cmp::Ordering::Less
            } else {
                std::cmp::Ordering::Equal
            }
        })
        .is_ok()
}

/// `c.isspace()`: what `str.strip()` and `str.split()` remove.
pub fn is_space(c: char) -> bool {
    in_ranges(SPACE_RANGES, c)
}

/// `c.isprintable()`.
pub fn is_printable_char(c: char) -> bool {
    in_ranges(PRINTABLE_RANGES, c)
}

/// A non-ASCII character whose NFKC form holds `/`, `?`, `#`, `@` or `:`:
/// what makes `urllib.parse.urlsplit` refuse a non-ASCII netloc.
pub fn nfkc_has_url_delimiter(c: char) -> bool {
    in_ranges(crate::pyclass::NFKC_URL_DELIMS, c)
}

/// `unicodedata.category(c) == "Cf"`: a format character (zero-width
/// space and joiners, soft hyphen, direction marks).
pub fn is_format_char(c: char) -> bool {
    in_ranges(crate::pyclass::FORMAT_RANGES, c)
}

/// `s.isprintable()` (true for the empty string).
pub fn is_printable(s: &str) -> bool {
    s.chars().all(is_printable_char)
}

/// The value of a decimal digit of any script (`\d`), as `int()` reads it.
pub fn digit_value(c: char) -> Option<u32> {
    let cp = c as u32;
    let i = DIGIT_VALUES.partition_point(|&(_, b, _)| b < cp);
    match DIGIT_VALUES.get(i) {
        Some(&(a, _, v)) if cp >= a => Some(v + (cp - a)),
        _ => None,
    }
}

/// `s.strip()`.
pub fn strip(s: &str) -> &str {
    s.trim_matches(is_space)
}

/// `s.lstrip()`.
pub fn lstrip(s: &str) -> &str {
    s.trim_start_matches(is_space)
}

/// `s.rstrip()`.
pub fn rstrip(s: &str) -> &str {
    s.trim_end_matches(is_space)
}

/// `s.split()`: runs of Python whitespace, no empty parts.
pub fn split(s: &str) -> Vec<&str> {
    s.split(is_space).filter(|p| !p.is_empty()).collect()
}

/// `" ".join(s.split())`.
pub fn squash(s: &str) -> String {
    split(s).join(" ")
}

/// `len(s)`.
pub fn len(s: &str) -> usize {
    s.chars().count()
}

/// `s[:n]`.
pub fn prefix(s: &str, n: usize) -> &str {
    match s.char_indices().nth(n) {
        Some((i, _)) => &s[..i],
        None => s,
    }
}

/// `s[n:]`.
pub fn suffix(s: &str, n: usize) -> &str {
    match s.char_indices().nth(n) {
        Some((i, _)) => &s[i..],
        None => "",
    }
}

/// `s.lower()`.
///
/// Rust's `to_lowercase` reads a newer Unicode than the brain's Python
/// 3.13 (Unicode 15.1) and also lowers letters Python does not know
/// (U+1C89 since Unicode 16). Those stay as they are (`LOWERED` lists what
/// Python lowers), and each run between them is lowered by Rust, whose
/// mappings agree with Python's on every letter Python knows.
///
/// Final sigma: Rust decides between σ and ς from its own tables of cased
/// and case-ignorable characters. Next to a character new in Unicode 16 or
/// later (one Python does not know, such as a new combining mark), Rust can
/// choose the other form than Python. No key name holds a sigma.
pub fn lower(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut start = 0;
    for (i, c) in s.char_indices() {
        if !in_ranges(LOWERED, c) && !c.to_lowercase().eq([c]) {
            out.push_str(&s[start..i].to_lowercase());
            out.push(c);
            start = i + c.len_utf8();
        }
    }
    out.push_str(&s[start..].to_lowercase());
    out
}

/// The text with every decimal digit of any script as its ASCII digit.
fn ascii_digits(s: &str) -> Option<String> {
    s.chars()
        .map(|c| match digit_value(c) {
            Some(v) => char::from_digit(v, 10),
            None if c.is_ascii() => Some(c),
            None => None,
        })
        .collect()
}

/// `float(s)` for text already matched by `-?\d+(?:\.\d+)?`.
pub fn float(s: &str) -> Option<f64> {
    ascii_digits(s)?.parse::<f64>().ok()
}

/// `int(s)` for text already matched by `\d+`.
pub fn int(s: &str) -> Option<i64> {
    ascii_digits(s)?.parse::<i64>().ok()
}

/// `round(x)`: Python rounds halves to the even integer.
pub fn round(x: f64) -> i64 {
    x.round_ties_even() as i64
}

/// `repr(s)` for a str: single quotes unless the text has a single quote and
/// no double quote; backslash escapes for the quote, `\`, `\t`, `\n`, `\r`;
/// `\xhh`, `\uhhhh` or `\Uhhhhhhhh` for what `isprintable()` refuses.
pub fn repr(s: &str) -> String {
    let quote = if s.contains('\'') && !s.contains('"') {
        '"'
    } else {
        '\''
    };
    let mut out = String::new();
    out.push(quote);
    for c in s.chars() {
        match c {
            _ if c == quote || c == '\\' => {
                out.push('\\');
                out.push(c);
            }
            '\t' => out.push_str("\\t"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            _ if (c as u32) < 0x20 || c as u32 == 0x7f => out.push_str(&format!("\\x{:02x}", c as u32)),
            _ if c.is_ascii() || is_printable_char(c) => out.push(c),
            _ if (c as u32) <= 0xff => out.push_str(&format!("\\x{:02x}", c as u32)),
            _ if (c as u32) <= 0xffff => out.push_str(&format!("\\u{:04x}", c as u32)),
            _ => out.push_str(&format!("\\U{:08x}", c as u32)),
        }
    }
    out.push(quote);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lower_like_python() {
        // U+1C89 is a capital only since Unicode 16; Python 3.13 (Unicode
        // 15.1) leaves it.
        assert_eq!(lower("A\u{1c89}B"), "a\u{1c89}b");
        assert_eq!(lower("\u{130}"), "i\u{307}");
        assert_eq!(lower("A\u{3a3}"), "a\u{3c2}");
        assert_eq!(lower("\u{3a3}A"), "\u{3c3}a");
        assert_eq!(lower("\u{212a}"), "k");
        assert_eq!(lower("CMD"), "cmd");
    }

    #[test]
    fn repr_like_python() {
        assert_eq!(repr("a'b"), "\"a'b\"");
        assert_eq!(repr("a'b\""), "'a\\'b\"'");
        assert_eq!(
            repr("x\u{200b}\x1c\u{e9}\u{10ffff}"),
            "'x\\u200b\\x1c\u{e9}\\U0010ffff'"
        );
    }

    #[test]
    fn python_whitespace_digits_and_rounding() {
        assert_eq!(strip("\x1c a \u{85}"), "a");
        assert_eq!(split("a\x1fb  c"), vec!["a", "b", "c"]);
        assert!(!is_printable("a\u{200b}"));
        assert!(is_printable(""));
        assert_eq!(digit_value('٣'), Some(3));
        assert_eq!(digit_value('a'), None);
        assert_eq!(float("-١٢.5"), Some(-12.5));
        assert_eq!(round(2.5), 2);
        assert_eq!(round(3.5), 4);
        assert_eq!(round(-0.5), 0);
        assert_eq!(prefix("héllo", 2), "hé");
        assert_eq!(suffix("héllo", 2), "llo");
    }
}
