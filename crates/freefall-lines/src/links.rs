//! Links for `open`: port of `freefall/open_links.py` (`link_error`),
//! with the parts of `urllib.parse` it relies on (`unquote`, `urlsplit` and
//! its netloc checks, `hostname`, `port`) and of `ipaddress` that
//! `urlsplit` uses for a bracketed host. No DNS, network or app lookup.
//! `tests/parity.rs` checks every `open` line of the Python suite and sweeps
//! of code points through links.

use std::sync::OnceLock;

use freefall_pycompat::pattern::Flags;
use freefall_pycompat::re::PyRe;
use freefall_pycompat::text::{is_printable, is_space, lower, nfkc_has_url_delimiter, strip};

pub const REFUSED: &str = "open_scheme_refused: use an HTTP or HTTPS link or a mailto draft";
pub const INVALID: &str = "open_invalid_url: check the address and encode spaces as %20";

/// Why `open` refuses `name`, or None. A plain app or folder name (no
/// `scheme:`) is the client's to resolve, as before.
pub fn link_error(name: &str) -> Option<&'static str> {
    let name = strip(name);
    let colon = scheme_end(name)?;
    let scheme = name[..colon].to_ascii_lowercase();
    if !matches!(scheme.as_str(), "http" | "https" | "mailto") {
        return Some(REFUSED);
    }
    if has_bad_char(name) || !is_printable(&unquote(name)) {
        return Some(INVALID);
    }
    if url_ok(name, colon, &scheme) {
        None
    } else {
        Some(INVALID)
    }
}

/// `^[a-zA-Z][a-zA-Z0-9+.-]*:`: the index of the colon.
fn scheme_end(name: &str) -> Option<usize> {
    let b = name.as_bytes();
    if !b.first()?.is_ascii_alphabetic() {
        return None;
    }
    let i = 1 + b[1..]
        .iter()
        .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, b'+' | b'.' | b'-'))
        .count();
    (b.get(i) == Some(&b':')).then_some(i)
}

/// `[\s\\"<>]|%(?![0-9a-fA-F]{2})`.
fn has_bad_char(name: &str) -> bool {
    let chars: Vec<char> = name.chars().collect();
    chars.iter().enumerate().any(|(i, &c)| {
        is_space(c)
            || matches!(c, '\\' | '"' | '<' | '>')
            || c == '%'
                && !(chars.get(i + 1).is_some_and(char::is_ascii_hexdigit)
                    && chars.get(i + 2).is_some_and(char::is_ascii_hexdigit))
    })
}

/// `urllib.parse.unquote` (UTF-8, errors="replace"): each run of ASCII
/// characters has its %XX escapes decoded together; other characters stay.
fn unquote(s: &str) -> String {
    if !s.contains('%') {
        return s.to_string();
    }
    let mut out = String::new();
    let mut rest = s;
    while !rest.is_empty() {
        let ascii = rest.bytes().take_while(u8::is_ascii).count();
        if ascii == 0 {
            let other = rest.find(|c: char| c.is_ascii()).unwrap_or(rest.len());
            out.push_str(&rest[..other]);
            rest = &rest[other..];
            continue;
        }
        out.push_str(&String::from_utf8_lossy(&unquote_bytes(&rest[..ascii])));
        rest = &rest[ascii..];
    }
    out
}

fn unquote_bytes(run: &str) -> Vec<u8> {
    let mut bits = run.split('%');
    let mut out = bits.next().unwrap_or("").as_bytes().to_vec();
    for item in bits {
        let b = item.as_bytes();
        match (b.first().and_then(hex), b.get(1).and_then(hex)) {
            (Some(hi), Some(lo)) => {
                out.push(hi << 4 | lo);
                out.extend_from_slice(&b[2..]);
            }
            _ => {
                out.push(b'%');
                out.extend_from_slice(b);
            }
        }
    }
    out
}

fn hex(b: &u8) -> Option<u8> {
    (*b as char).to_digit(16).map(|d| d as u8)
}

fn mailto_path() -> &'static PyRe {
    static R: OnceLock<PyRe> = OnceLock::new();
    R.get_or_init(|| PyRe::new(r"[^@/:,;?&%]+@[\w.-]+", Flags::default()))
}

/// `urlsplit(name)` and link_error's checks of its parts: false where
/// Python returns INVALID (or urlsplit raises ValueError).
fn url_ok(name: &str, colon: usize, scheme: &str) -> bool {
    let rest = &name[colon + 1..];
    let (netloc, mut url) = match rest.strip_prefix("//") {
        Some(after) => {
            let end = after.find(['/', '?', '#']).unwrap_or(after.len());
            let netloc = &after[..end];
            let (open, close) = (netloc.contains('['), netloc.contains(']'));
            if open != close || open && !bracketed_netloc_ok(netloc) {
                return false;
            }
            (netloc, &after[end..])
        }
        None => ("", rest),
    };
    if let Some(i) = url.find('#') {
        url = &url[..i];
    }
    let mut query = "";
    if let Some(i) = url.find('?') {
        query = &url[i + 1..];
        url = &url[..i];
    }
    // _checknetloc: a non-ASCII netloc whose NFKC form gains a delimiter.
    if !netloc.is_ascii()
        && netloc
            .chars()
            .filter(|c| !matches!(c, '@' | ':' | '#' | '?'))
            .any(nfkc_has_url_delimiter)
    {
        return false;
    }
    if scheme == "mailto" {
        // Only ordinary draft fields, never mail-client options.
        if name[7..].starts_with("//") || name.contains('#') || !mailto_path().is_full(url) {
            return false;
        }
        let bad_field = |f: &str| {
            let key = f.split('=').next().unwrap_or("");
            !matches!(lower(key).as_str(), "subject" | "body") || !f.contains('=')
        };
        return query.is_empty() || !query.split('&').any(bad_field);
    }
    host_ok(netloc)
}

/// `not url.hostname or "@" in netloc or "%" in netloc or url.port == 0
/// or netloc.endswith(":")`, with `url.port` raising on a bad port.
fn host_ok(netloc: &str) -> bool {
    if netloc.contains('@') || netloc.contains('%') || netloc.ends_with(':') {
        return false;
    }
    let (hostname, port) = match netloc.split_once('[') {
        Some((_, bracketed)) => {
            let (h, after) = bracketed.split_once(']').unwrap_or((bracketed, ""));
            (h, after.split_once(':').map_or("", |p| p.1))
        }
        None => netloc.split_once(':').unwrap_or((netloc, "")),
    };
    if hostname.is_empty() {
        return false;
    }
    if port.is_empty() {
        return true;
    }
    // int() refuses more than 4,300 digits (sys.int_info.default_max_str_digits).
    if port.len() > 4_300 || !port.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    let digits = port.trim_start_matches('0');
    let value = if digits.len() > 5 {
        u32::MAX
    } else {
        digits.parse().unwrap_or(0)
    };
    (1..=65535).contains(&value)
}

/// `_check_bracketed_netloc`.
fn bracketed_netloc_ok(netloc: &str) -> bool {
    let host_port = netloc.rsplit_once('@').map_or(netloc, |p| p.1);
    let hostname = match host_port.split_once('[') {
        Some((before, bracketed)) => {
            if !before.is_empty() {
                return false;
            }
            let (h, port) = bracketed.split_once(']').unwrap_or((bracketed, ""));
            if !port.is_empty() && !port.starts_with(':') {
                return false;
            }
            h
        }
        None => host_port.split_once(':').map_or(host_port, |p| p.0),
    };
    // _check_bracketed_host: an IPvFuture, else an IPv6 address (IPv4 and
    // anything else raise).
    if let Some(rest) = hostname.strip_prefix(['v', 'V']) {
        let n = rest.bytes().take_while(u8::is_ascii_hexdigit).count();
        return n > 0
            && rest[n..]
                .strip_prefix('.')
                .is_some_and(|t| !t.is_empty() && !t.contains('\n'));
    }
    ipv4(hostname).is_none() && ipv6(hostname)
}

/// `ipaddress.IPv4Address`: four decimal octets, no leading zeros.
fn ipv4(s: &str) -> Option<u32> {
    let octets: Vec<&str> = s.split('.').collect();
    if octets.len() != 4 {
        return None;
    }
    octets.iter().try_fold(0u32, |acc, o| {
        let ok = !o.is_empty()
            && o.len() <= 3
            && o.bytes().all(|b| b.is_ascii_digit())
            && (*o == "0" || !o.starts_with('0'));
        let v: u32 = if ok { o.parse().ok()? } else { return None };
        (v <= 255).then_some(acc << 8 | v)
    })
}

/// `ipaddress.IPv6Address` (a scope id makes the netloc invalid anyway:
/// it holds `%`).
fn ipv6(s: &str) -> bool {
    if s.is_empty() || s.contains('%') {
        return false;
    }
    let mut parts: Vec<String> = s.split(':').map(str::to_string).collect();
    if parts.len() < 3 {
        return false;
    }
    if parts.last().is_some_and(|p| p.contains('.')) {
        let Some(v4) = ipv4(&parts.pop().unwrap()) else {
            return false;
        };
        parts.push(format!("{:x}", v4 >> 16 & 0xFFFF));
        parts.push(format!("{:x}", v4 & 0xFFFF));
    }
    if parts.len() > 9 {
        return false;
    }
    let mut skip = None;
    for (i, p) in parts.iter().enumerate().take(parts.len() - 1).skip(1) {
        if p.is_empty() {
            if skip.is_some() {
                return false;
            }
            skip = Some(i);
        }
    }
    let (hi, lo) = match skip {
        Some(i) => {
            let (mut hi, mut lo) = (i, parts.len() - i - 1);
            if parts[0].is_empty() {
                hi -= 1;
                if hi > 0 {
                    return false;
                }
            }
            if parts[parts.len() - 1].is_empty() {
                lo -= 1;
                if lo > 0 {
                    return false;
                }
            }
            if 8 < hi + lo + 1 {
                return false;
            }
            (hi, lo)
        }
        None => {
            if parts.len() != 8 || parts[0].is_empty() || parts[7].is_empty() {
                return false;
            }
            (8, 0)
        }
    };
    let hextet = |p: &String| !p.is_empty() && p.len() <= 4 && p.bytes().all(|b| b.is_ascii_hexdigit());
    parts[..hi].iter().all(hextet) && parts[parts.len() - lo..].iter().all(hextet)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn schemes_hosts_and_mailto_fields() {
        for ok in [
            "Safari",
            "/Applications",
            "https://example.org/a?b=c#d",
            "HTTP://example.org:8080",
            "https://[::1]/",
            "https://[::ffff:1.2.3.4]:443/x",
            "https://[v1.x]/",
            "https://[V1.x]/",
            "mailto:a@example.org",
            "mailto:a@example.org?subject=Hi%20there&body=x",
            "https://example.org/%C3%A9",
        ] {
            assert_eq!(link_error(ok), None, "{ok}");
        }
        for (bad, why) in [
            ("file:///etc/passwd", REFUSED),
            ("javascript:alert(1)", REFUSED),
            ("https://a b", INVALID),
            ("https://example.org/%zz", INVALID),
            ("https://example.org/%00", INVALID),
            ("https://", INVALID),
            ("https:example.org", INVALID),
            ("https://u@example.org", INVALID),
            ("https://example.org:0", INVALID),
            ("https://example.org:65536", INVALID),
            ("https://example.org:", INVALID),
            ("https://[1.2.3.4]/", INVALID),
            ("https://[::1/", INVALID),
            ("https://x[::1]/", INVALID),
            ("https://[01::02:003:0004:00005]/", INVALID),
            ("https://ex\u{ff0f}ample.org", INVALID),
            ("mailto://a@example.org", INVALID),
            ("mailto:a@example.org#x", INVALID),
            ("mailto:a@example.org?cc=b@example.org", INVALID),
            ("mailto:a@example.org?subject", INVALID),
            ("mailto:a,b@example.org", INVALID),
        ] {
            assert_eq!(link_error(bad), Some(why), "{bad}");
        }
    }

    #[test]
    fn a_port_longer_than_pythons_int_digit_limit_is_invalid() {
        let port = |zeros: usize| format!("https://example.org:{}80", "0".repeat(zeros));
        assert_eq!(link_error(&port(4_298)), None);
        assert_eq!(link_error(&port(4_299)), Some(INVALID));
    }

    #[test]
    fn unquote_decodes_ascii_runs_and_replaces_bad_utf8() {
        assert_eq!(unquote("a%20b"), "a b");
        assert_eq!(unquote("%C3%A9"), "é");
        assert_eq!(unquote("%C3é%A9"), "\u{fffd}é\u{fffd}");
        assert_eq!(unquote("%zz%4"), "%zz%4");
    }
}
