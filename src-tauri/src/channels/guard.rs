//! 出站过滤：回复发进钉钉群之前的最后一道关。
//!
//! agent 在项目里读过代码、跑过命令，它的回答里可能顺手带着不该出现在群里的东西：
//! 密钥和 token、本机的绝对路径、内网地址、整段源码。提示词里说「别带」只是请求；
//! 这里是确定性的检查，在 Rust 里、发送之前、不管内容是自动发还是人点了确认都会过。
//! 它宁可多遮一点——被遮掉的内容仍然在会话里，需要时你自己看。

use regex::{Captures, Regex};
use std::sync::OnceLock;

pub(crate) struct GuardOptions<'a> {
    /// 项目目录：回答里出现的 `<cwd>/src/a.ts` 会改写成相对路径 `src/a.ts`。
    pub cwd: &'a str,
    /// 允许贴代码块。默认不允许：代码留在会话里，群里只说结论。
    pub allow_code: bool,
    /// 接收方使用 Markdown 渲染正文。
    pub preserve_markdown: bool,
    pub max_chars: usize,
}

#[derive(Debug, PartialEq)]
pub(crate) struct Sanitized {
    pub text: String,
    /// 做过什么，给界面展示（「隐藏了 2 处疑似密钥」）。
    pub notes: Vec<String>,
}

const REDACTED: &str = "[已隐藏]";
const LOCAL_PATH: &str = "[本机路径]";
const INTERNAL_ADDRESS: &str = "[内网地址]";
/// 读到这句话的是群里的同事，不是 Orbit 的用户：说「详见会话」对他们没有意义。
pub(crate) const CODE_OMITTED: &str = "（代码略）";

fn compiled(slot: &'static OnceLock<Regex>, pattern: &str) -> &'static Regex {
    slot.get_or_init(|| Regex::new(pattern).expect("static pattern"))
}

/// 删掉 ``` / ~~~ 围起来的代码块（严格按 CommonMark 围栏长度匹配，防止 4 反引号被内部 3 反引号提前闭合）；
/// 没闭合的一直删到结尾。返回删了几块。
fn fence_run(trimmed: &str) -> Option<(u8, usize, &str)> {
    let first = *trimmed.as_bytes().first()?;
    if first != b'`' && first != b'~' {
        return None;
    }
    let len = trimmed.bytes().take_while(|&b| b == first).count();
    if len < 3 {
        return None;
    }
    Some((first, len, &trimmed[len..]))
}

fn strip_code_fences(text: &str) -> (String, usize) {
    let mut out: Vec<&str> = Vec::new();
    let mut removed = 0;
    let mut fence: Option<(u8, usize)> = None;
    for line in text.lines() {
        let trimmed = line.trim_start();
        let marker = fence_run(trimmed);
        match (fence, marker) {
            (None, Some((ch, len, _))) => {
                fence = Some((ch, len));
                removed += 1;
                out.push(CODE_OMITTED);
            }
            (Some((open_ch, open_len)), Some((close_ch, close_len, rest)))
                if open_ch == close_ch && close_len >= open_len && rest.trim().is_empty() =>
            {
                fence = None;
            }
            (Some(_), _) => {}
            (None, None) => out.push(line),
        }
    }
    (out.join("\n"), removed)
}

/// 值看起来像密钥而不是一个普通单词：`token: string` 不该被遮，`token: ab12cd34` 该。
fn looks_secret(value: &str) -> bool {
    let has_digit = value.chars().any(|c| c.is_ascii_digit());
    let has_upper = value.chars().any(|c| c.is_ascii_uppercase());
    let has_lower = value.chars().any(|c| c.is_ascii_lowercase());
    let has_symbol = value.chars().any(|c| "-_/+=.".contains(c));
    let plain_word = value.chars().all(|c| c.is_alphabetic());
    !plain_word && (has_digit || (has_upper && has_lower) || (has_symbol && value.chars().count() >= 12))
}

fn count(pattern: &Regex, text: &str) -> usize {
    pattern.find_iter(text).count()
}

fn redact_secrets(text: &str) -> (String, usize) {
    static PEM: OnceLock<Regex> = OnceLock::new();
    static TOKEN: OnceLock<Regex> = OnceLock::new();
    static BEARER: OnceLock<Regex> = OnceLock::new();
    static URL_CRED: OnceLock<Regex> = OnceLock::new();
    static ASSIGN: OnceLock<Regex> = OnceLock::new();
    let pem = compiled(&PEM, r"(?s)-----BEGIN [A-Z ]*PRIVATE KEY-----.*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)");
    let token = compiled(
        &TOKEN,
        r"\b(?:sk-[A-Za-z0-9_\-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_\-]{20,}|xox[abprs]-[A-Za-z0-9\-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_\-]{30,}|eyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,})",
    );
    let bearer = compiled(&BEARER, r"(?i)\b(bearer)\s+[A-Za-z0-9._~+/\-]{16,}=*");
    let url_cred = compiled(&URL_CRED, r"([a-zA-Z][a-zA-Z0-9+.-]*://[^/\s:@]+:)([^/\s@]{4,})(@)");
    // 支持带前缀的 snake_case / kebab-case 以及 camelCase 密钥变量名（如 DB_PASSWORD、accessToken、dbPassword）。
    let assign = compiled(
        &ASSIGN,
        r#"(?i)\b((?:[A-Za-z0-9_-]*[_-])?(?:[a-z][a-z0-9]*)?(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret|private[_-]?key|authorization))\b(["']?\s*[:=]\s*["']?)([^\s"',;)}\]`]{6,})"#,
    );
    let mut hidden = count(pem, text) + count(token, text) + count(bearer, text) + count(url_cred, text);
    let text = pem.replace_all(text, REDACTED);
    let text = token.replace_all(&text, REDACTED);
    let text = bearer.replace_all(&text, format!("$1 {REDACTED}").as_str());
    let text = url_cred.replace_all(&text, format!("${{1}}{REDACTED}${{3}}").as_str());
    let mut assigned = 0;
    let text = assign.replace_all(&text, |caps: &Captures| {
        if looks_secret(&caps[3]) {
            assigned += 1;
            format!("{}{}{REDACTED}", &caps[1], &caps[2])
        } else {
            caps[0].to_string()
        }
    });
    hidden += assigned;
    (text.into_owned(), hidden)
}

/// 项目目录之内的绝对路径改成相对路径；其余的本机路径与 UNC 路径整个遮掉。
fn mask_paths(text: &str, cwd: &str) -> (String, usize) {
    static UNIX: OnceLock<Regex> = OnceLock::new();
    static HOME: OnceLock<Regex> = OnceLock::new();
    static WINDOWS: OnceLock<Regex> = OnceLock::new();
    static UNC: OnceLock<Regex> = OnceLock::new();
    let mut text = text.to_string();
    let root = cwd.trim_end_matches(['/', '\\']);
    if root.chars().count() > 1 {
        let root_fwd = root.replace('\\', "/");
        let root_back = root.replace('/', "\\");
        for r in [root_fwd, root_back] {
            text = text.replace(&format!("{r}/"), "").replace(&format!("{r}\\"), "");
            // 仅当 <cwd> 后不是合法路径字符（避免把 `/repo-prod` 误改写成 `.-prod`）时才替换为 `.`。
            let exact = Regex::new(&format!(r"{}($|[\s\x22')\]>,;，。；：、）】」”’])", regex::escape(&r))).ok();
            if let Some(re) = exact {
                text = re.replace_all(&text, ".$1").into_owned();
            }
        }
    }
    // 路径在「开头 / 空白 / 引号 / 反引号 / 括号 / 冒号 / file:// / 中文等非 ASCII 字符」之后才算开始，
    // 既保住 URL 里的 `https://example.com/Users/guide`，又不漏掉 `file:///Users/alice/.env` 与 `/tmp/...`。
    let unix = compiled(
        &UNIX,
        r#"(^|file://|[\s"'(（\[：:=`]|[^\x00-\x7F])((?:/Users|/home|/root|/etc|/tmp|/var/folders|/private|/Volumes)/[^\s"'`)\]>,;，。；：、）】」”’]+)"#,
    );
    let home = compiled(&HOME, r#"(^|[\s"'(（\[：:=`]|[^\x00-\x7F])(~/[^\s"'`)\]>,;，。；：、）】」”’]+)"#);
    let windows = compiled(
        &WINDOWS,
        r#"(^|[\s"'(（\[：:=`]|[^\x00-\x7F])([A-Za-z]:[\\/][^\s"'`)\]>,;，。；：、）】」”’]+)"#,
    );
    let unc = compiled(
        &UNC,
        r#"(^|[\s"'(（\[：:=`]|[^\x00-\x7F])(\\\\[A-Za-z0-9._-]+\\[^\s"'`)\]>,;，。；：、）】」”’]+)"#,
    );
    let mut masked = 0;
    for pattern in [unix, home, windows, unc] {
        masked += count(pattern, &text);
        text = pattern.replace_all(&text, format!("${{1}}{LOCAL_PATH}").as_str()).into_owned();
    }
    (text, masked)
}

fn mask_internal_addresses(text: &str) -> (String, usize) {
    static PRIVATE_V4: OnceLock<Regex> = OnceLock::new();
    static PRIVATE_V6: OnceLock<Regex> = OnceLock::new();
    // RFC1918 + CGNAT (100.64.0.0/10, Tailscale / 云 VPC) + 链路本地与云元数据 (169.254.0.0/16)
    let v4 = compiled(
        &PRIVATE_V4,
        r"\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}|169\.254\.\d{1,3}\.\d{1,3})\b(?::\d{1,5})?",
    );
    // IPv6 ULA (fc00::/7)、链路本地 (fe80::/10) 与 IPv4-mapped (::ffff:10.0.0.1 等完整四段)
    let v6 = compiled(
        &PRIVATE_V6,
        r"(?i)(?:\b(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):[0-9a-f:]+\b|::ffff:(?:[0-9a-f]{1,4}:[0-9a-f]{1,4}|(?:10\.\d{1,3}|127\.\d{1,3}|169\.254|172\.(?:1[6-9]|2\d|3[01])|192\.168|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\.\d{1,3}\.\d{1,3}))",
    );
    let mut found = count(v4, text);
    let text = v4.replace_all(text, INTERNAL_ADDRESS);
    found += count(v6, &text);
    (v6.replace_all(&text, INTERNAL_ADDRESS).into_owned(), found)
}

/// 发送纯文本时，把 Markdown 标记换成易读的文本。
fn flatten_markdown(text: &str) -> (String, usize) {
    static HEADING_COUNT: OnceLock<Regex> = OnceLock::new();
    static HEADING_STRIP: OnceLock<Regex> = OnceLock::new();
    static BOLD: OnceLock<Regex> = OnceLock::new();
    static ITALIC: OnceLock<Regex> = OnceLock::new();
    static UNDERSCORE: OnceLock<Regex> = OnceLock::new();
    static INLINE_CODE: OnceLock<Regex> = OnceLock::new();
    static BULLET: OnceLock<Regex> = OnceLock::new();
    static TABLE_RULE: OnceLock<Regex> = OnceLock::new();
    static TABLE_CELL: OnceLock<Regex> = OnceLock::new();
    static QUOTE: OnceLock<Regex> = OnceLock::new();
    static RULE: OnceLock<Regex> = OnceLock::new();
    let mut found = 0;
    let mut count_of = |pattern: &Regex, text: &str| {
        found += count(pattern, text);
        text.to_string()
    };
    let mut text = count_of(compiled(&HEADING_COUNT, r"(?m)^\s{0,3}#{1,6}\s+"), text);
    text = compiled(&HEADING_STRIP, r"(?m)^(\s{0,3})#{1,6}\s+").replace_all(&text, "$1").into_owned();
    text = count_of(compiled(&BOLD, r"\*\*|__"), &text);
    text = compiled(&BOLD, r"\*\*|__").replace_all(&text, "").into_owned();
    text = count_of(compiled(&ITALIC, r"(^|[^\w*])\*([^*\n]+)\*($|[^\w*])"), &text);
    text = compiled(&ITALIC, r"(^|[^\w*])\*([^*\n]+)\*($|[^\w*])").replace_all(&text, "$1$2$3").into_owned();
    text = count_of(compiled(&UNDERSCORE, r"(^|[^\w_])_([^_\n]+)_($|[^\w_])"), &text);
    text = compiled(&UNDERSCORE, r"(^|[^\w_])_([^_\n]+)_($|[^\w_])").replace_all(&text, "$1$2$3").into_owned();
    text = count_of(compiled(&INLINE_CODE, r"`{1,3}([^`\n]+)`{1,3}"), &text);
    text = compiled(&INLINE_CODE, r"`{1,3}([^`\n]+)`{1,3}").replace_all(&text, "$1").into_owned();
    text = count_of(compiled(&RULE, r"(?m)^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$"), &text);
    text = compiled(&RULE, r"(?m)^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$").replace_all(&text, "").into_owned();
    text = count_of(compiled(&TABLE_RULE, r"(?m)^\s*\|?\s*:?-{2,}[-:\s|]*\|?\s*$"), &text);
    text = compiled(&TABLE_RULE, r"(?m)^\s*\|?\s*:?-{2,}[-:\s|]*\|?\s*$").replace_all(&text, "").into_owned();
    text = count_of(compiled(&BULLET, r"(?m)^\s*[-*+]\s+"), &text);
    text = compiled(&BULLET, r"(?m)^\s*[-*+]\s+").replace_all(&text, "· ").into_owned();
    text = count_of(compiled(&QUOTE, r"(?m)^\s*>\s?"), &text);
    text = compiled(&QUOTE, r"(?m)^\s*>\s?").replace_all(&text, "").into_owned();
    text = count_of(compiled(&TABLE_CELL, r"[ \t]*\|[ \t]*"), &text);
    text = compiled(&TABLE_CELL, r"[ \t]*\|[ \t]*").replace_all(&text, "  ").into_owned();
    (text, found)
}

/// 开头的 @（`<@id>` 或 `@名字`）去掉：真正 的 @ 由 dws 的 `--at-open-dingtalk-ids` 加，正文里再来一遍
/// 会显示成两个。只看开头，正文中间提到某人不算。
fn strip_leading_mentions(text: &str) -> (String, usize) {
    static LEAD: OnceLock<Regex> = OnceLock::new();
    let pattern = compiled(&LEAD, r"^(?:\s*(?:<@[^<>\r\n]{1,80}>|@[^\s@<]{1,40}))+\s*");
    let found = count(pattern, text);
    (pattern.replace_all(text, "").into_owned(), found)
}

fn truncate(text: String, max_chars: usize) -> (String, bool) {
    if text.chars().count() <= max_chars {
        return (text, false);
    }
    let mut cut: String = text.chars().take(max_chars).collect();
    cut.push('…');
    (cut, true)
}

pub(crate) fn has_sensitive_content(text: &str, cwd: &str) -> bool {
    redact_secrets(text).1 > 0 || mask_paths(text, cwd).1 > 0 || mask_internal_addresses(text).1 > 0
}

pub(crate) fn sanitize(text: &str, options: &GuardOptions) -> Sanitized {
    static BLANKS: OnceLock<Regex> = OnceLock::new();
    let mut notes = Vec::new();
    let mut text = text.replace("\r\n", "\n");

    if !options.allow_code {
        let (without, removed) = strip_code_fences(&text);
        if removed > 0 {
            notes.push(format!("移除了 {removed} 个代码块"));
        }
        text = without;
    }
    let (next, mentions) = strip_leading_mentions(&text);
    if mentions > 0 {
        notes.push("去掉了开头的 @（系统会 @ 对方）".into());
    }
    text = next;
    if !options.preserve_markdown {
        let (next, flattened) = flatten_markdown(&text);
        if flattened > 0 {
            notes.push(format!("把 {flattened} 处 Markdown 改成了纯文本"));
        }
        text = next;
    }
    let (next, secrets) = redact_secrets(&text);
    if secrets > 0 {
        notes.push(format!("隐藏了 {secrets} 处疑似密钥"));
    }
    let (next, paths) = mask_paths(&next, options.cwd);
    if paths > 0 {
        notes.push(format!("隐藏了 {paths} 处本机路径"));
    }
    let (next, addresses) = mask_internal_addresses(&next);
    if addresses > 0 {
        notes.push(format!("隐藏了 {addresses} 个内网地址"));
    }
    let next = if options.preserve_markdown {
        // DWS treats Markdown image syntax as permission to upload files from disk.
        // Replace any run of `!` before `[` (`!![x](./.env)` -> `[x](./.env)`) so nested bangs cannot re-form `![`.
        static MD_IMAGE: OnceLock<Regex> = OnceLock::new();
        let md_image = compiled(&MD_IMAGE, r"!+\[");
        let images = count(md_image, &next);
        if images > 0 {
            notes.push("将 Markdown 图片改为链接".into());
        }
        md_image.replace_all(next.trim_matches('\n'), "[").into_owned()
    } else {
        compiled(&BLANKS, r"\n{3,}").replace_all(next.trim(), "\n\n").into_owned()
    };
    let (next, cut) = truncate(next, options.max_chars);
    if cut {
        notes.push(format!("超过 {} 字，已截断", options.max_chars));
    }
    Sanitized { text: next, notes }
}

#[cfg(test)]
mod tests {
    use super::*;

    const CWD: &str = "/Users/me/projects/shop";

    fn clean(text: &str) -> Sanitized {
        sanitize(text, &GuardOptions { cwd: CWD, allow_code: false, preserve_markdown: false, max_chars: 1200 })
    }

    fn clean_with_code(text: &str) -> Sanitized {
        sanitize(text, &GuardOptions { cwd: CWD, allow_code: true, preserve_markdown: false, max_chars: 1200 })
    }

    #[test]
    fn plain_answers_pass_through_untouched() {
        let result = clean("登录接口在 src/auth/login.ts，token 过期时间是 2 小时。");
        assert_eq!(result.text, "登录接口在 src/auth/login.ts，token 过期时间是 2 小时。");
        assert!(result.notes.is_empty());
    }

    #[test]
    fn markdown_is_flattened_for_plain_text_and_leading_mentions_are_dropped() {
        let result = clean("## 结论\n\n**已修复**，改了 `src/auth.ts`：\n- 校验写反\n- 加了单测\n\n| 文件 | 改动 |\n|---|---|\n| a | b |\n\n> 引用\n\n见 _注意_ 和 snake_case_name。");
        assert_eq!(result.text, "结论\n\n已修复，改了 src/auth.ts：\n· 校验写反\n· 加了单测\n\n  文件  改动  \n\n  a  b  \n引用\n\n见 注意 和 snake_case_name。");
        assert!(result.notes.iter().any(|note| note.ends_with("处 Markdown 改成了纯文本")), "{:?}", result.notes);
        let mentioned = clean("<@DkA9> 已经改好了，在 feat/x 分支。");
        assert_eq!(mentioned.text, "已经改好了，在 feat/x 分支。");
        assert_eq!(mentioned.notes, vec!["去掉了开头的 @（系统会 @ 对方）"]);
        // 只看开头：正文中间提到人不算。
        assert_eq!(clean("让 @张三 看一下。").text, "让 @张三 看一下。");
    }

    #[test]
    fn code_blocks_stay_in_the_session_by_default() {
        let result = clean("原因在这里：\n```ts\nconst secretLogic = 1\n```\n改成 await 即可。");
        assert!(!result.text.contains("secretLogic"));
        assert!(result.text.contains(CODE_OMITTED));
        assert!(result.text.contains("改成 await 即可"));
        assert_eq!(result.notes, vec!["移除了 1 个代码块"]);
    }

    #[test]
    fn an_unclosed_fence_and_tilde_fences_are_removed_too() {
        let unclosed = clean("先看：\n```\nleak\nmore leak");
        assert!(!unclosed.text.contains("leak"));
        let tilde = clean("~~~\nhidden\n~~~\n完了");
        assert!(!tilde.text.contains("hidden"));
        assert!(tilde.text.contains("完了"));
        // 两种栅栏不能互相闭合。
        let mixed = clean("```\nalpha\n~~~\nbeta\n```\n后文");
        assert!(!mixed.text.contains("beta") && !mixed.text.contains("alpha"));
        assert!(mixed.text.contains("后文"));
    }

    #[test]
    fn code_can_be_allowed_but_secrets_in_it_are_still_hidden() {
        let result = clean_with_code("示例：\n```\nconst key = \"sk-abcdefghijklmnopqrstuvwx\"\n```");
        assert!(result.text.contains("const key"));
        assert!(!result.text.contains("sk-abcdefghij"));
        assert!(result.text.contains(REDACTED));
    }

    #[test]
    fn markdown_keeps_code_fences_without_enabling_file_uploads() {
        let result = sanitize(
            "## 结果\n\n![截图](./screenshot.png)\n\n```ts\nconst key = \"sk-abcdefghijklmnopqrstuvwx\"\n```",
            &GuardOptions { cwd: CWD, allow_code: true, preserve_markdown: true, max_chars: 1200 },
        );
        assert_eq!(result.text, "## 结果\n\n[截图](./screenshot.png)\n\n```ts\nconst key = \"[已隐藏]\"\n```");
    }

    #[test]
    fn well_known_credential_formats_are_hidden() {
        for secret in [
            "sk-proj-abcdefghijklmnopqrstuvwxyz0123",
            "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
            "github_pat_11ABCDEFG0123456789_abcdefghijklmnop",
            "xoxb-1234567890-abcdefghij",
            "AKIAIOSFODNN7EXAMPLE",
            "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r",
        ] {
            let result = clean(&format!("密钥是 {secret} 请保管"));
            assert!(!result.text.contains(secret), "leaked {secret}: {}", result.text);
            assert!(result.text.contains(REDACTED));
            assert_eq!(result.notes, vec!["隐藏了 1 处疑似密钥"]);
        }
    }

    #[test]
    fn private_key_blocks_are_hidden_even_when_unterminated() {
        let result = clean("-----BEGIN RSA PRIVATE KEY-----\nMIIEow\nabc\n-----END RSA PRIVATE KEY-----\n后面");
        assert!(!result.text.contains("MIIEow"));
        assert!(result.text.contains("后面"));
        let cut = clean("-----BEGIN PRIVATE KEY-----\nMIIEow");
        assert!(!cut.text.contains("MIIEow"));
    }

    #[test]
    fn bearer_tokens_and_assignments_are_hidden() {
        let bearer = clean("请求头 Authorization: Bearer abcdef0123456789abcdef0123456789");
        assert!(!bearer.text.contains("abcdef0123456789"));
        let assigned = clean("配置 password=hunter2abc 和 API_KEY: Abc123XyzAbc 以及 \"secret\": \"s3cr3t-value\"");
        assert!(!assigned.text.contains("hunter2abc"));
        assert!(!assigned.text.contains("Abc123XyzAbc"));
        assert!(!assigned.text.contains("s3cr3t-value"));
        assert!(assigned.text.contains("password="), "the name stays so the answer still makes sense");
    }

    #[test]
    fn ordinary_words_that_mention_a_secret_name_are_left_alone() {
        for text in ["token: string 类型", "the password is required", "secret = undefined", "apiKey: optional", "password: required"] {
            assert_eq!(clean(text).text, text, "false positive on {text:?}");
        }
    }

    #[test]
    fn project_paths_become_relative_and_other_local_paths_are_hidden() {
        let relative = clean(&format!("入口在 {CWD}/src/main.ts 和 {CWD}"));
        assert_eq!(relative.text, "入口在 src/main.ts 和 .");
        assert!(relative.notes.is_empty(), "making a path relative is not a redaction");

        let outside = clean("配置在 /Users/alice/.config/app.json，还有 ~/.ssh/id_rsa 和 C:\\Users\\bob\\notes.txt。");
        assert!(!outside.text.contains("alice"));
        assert!(!outside.text.contains(".ssh"));
        assert!(!outside.text.contains("bob"));
        assert_eq!(outside.text.matches(LOCAL_PATH).count(), 3);
        assert_eq!(outside.notes, vec!["隐藏了 3 处本机路径"]);
    }

    #[test]
    fn a_path_inside_a_url_or_a_word_is_not_a_local_path() {
        let text = "文档在 https://example.com/Users/guide 和 https://git.example.com/home/page";
        assert_eq!(clean(text).text, text);
        assert_eq!(clean("路径是（/home/bob/app）。").text, "路径是（[本机路径]）。");
    }

    #[test]
    fn private_network_addresses_are_hidden_but_loopback_and_public_ones_are_not() {
        let result = clean("数据库 10.1.2.3:5432、网关 192.168.0.1、缓存 172.20.5.9");
        assert!(!result.text.contains("10.1.2.3"));
        assert!(!result.text.contains("192.168"));
        assert!(!result.text.contains("172.20"));
        assert_eq!(result.text.matches(INTERNAL_ADDRESS).count(), 3);
        let fine = "本地开发访问 http://localhost:3000，公网 8.8.8.8，版本 10.2.3，172.32.0.1 不是内网";
        assert_eq!(clean(fine).text, fine);
    }

    #[test]
    fn long_replies_are_cut_on_a_character_boundary() {
        let result = sanitize(&"字".repeat(50), &GuardOptions { cwd: CWD, allow_code: false, preserve_markdown: false, max_chars: 10 });
        assert_eq!(result.text.chars().count(), 11);
        assert!(result.text.ends_with('…'));
        assert!(result.notes.iter().any(|note| note.contains("截断")));
    }

    #[test]
    fn blank_runs_collapse_and_ends_are_trimmed() {
        assert_eq!(clean("\n\n  第一段\n\n\n\n\n第二段  \n\n").text, "第一段\n\n第二段");
    }

    #[test]
    fn empty_in_empty_out_and_running_twice_changes_nothing() {
        assert_eq!(clean("").text, "");
        assert_eq!(clean("   \n  ").text, "");
        let messy = format!("见 {CWD}/a.ts 与 /Users/x/y，key=sk-abcdefghijklmnopqrstuvwx\n```\ncode\n```\n10.0.0.1");
        let once = clean(&messy);
        let twice = clean(&once.text);
        assert_eq!(once.text, twice.text, "sanitising is idempotent");
    }

    #[test]
    fn crlf_input_is_normalised() {
        assert_eq!(clean("a\r\nb").text, "a\nb");
    }

    #[test]
    fn property_outbound_guard_blocks_nested_fences_snake_secrets_paths_private_ips_and_is_idempotent() {
        let mut seed: u64 = 0xD1_60A2_D001;
        let mut next = || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };
        let prefixes = ["DB_", "JWT_", "ACCESS_", "REFRESH_", "APP_", ""];
        let keys = ["PASSWORD", "SECRET", "TOKEN", "API_KEY"];
        let drives = ['C', 'D', 'E', 'F'];
        let private_ips = [
            "100.64.12.9:8080",
            "100.127.0.1",
            "169.254.169.254",
            "fd12:3456:789a::1",
            "fe80::1ff:fe23:4567:890a",
            "::ffff:10.0.0.1",
            "::ffff:0a00:0001",
        ];

        for _ in 0..120 {
            let pfx = prefixes[(next() as usize) % prefixes.len()];
            let key = keys[(next() as usize) % keys.len()];
            let secret = format!("S3cr3t_{:012x}", next() & 0xffff_ffff_ffff);
            let fence_len = 4 + ((next() as usize) % 3);
            let fence = "`".repeat(fence_len);
            let drive = drives[(next() as usize) % drives.len()];
            let ip = private_ips[(next() as usize) % private_ips.len()];
            let win_path = format!("{drive}:\\corp\\secret_{:04x}\\cfg.toml", next() & 0xffff);
            let unc_path = format!("\\\\fileserver\\share\\cred_{:04x}.txt", next() & 0xffff);
            let input = format!(
                "配置在`/Users/alice/.ssh/id_rsa` 和 {win_path} 以及 {unc_path} 与 /etc/passwd。\n\
                 {pfx}{key}={secret} postgres://admin:{secret}@db.internal/app glpat-{secret}1234567890\n\
                 地址 {ip}\n\
                 {fence}ts\nconst inner = 1;\n```\nconst leakedAfterInner = '{secret}';\n{fence}\n后文保留"
            );

            for preserve_markdown in [false, true] {
                let opts = GuardOptions {
                    cwd: CWD,
                    allow_code: false,
                    preserve_markdown,
                    max_chars: 4000,
                };
                let once = sanitize(&input, &opts);
                assert!(!once.text.contains(&secret), "secret leaked (md={preserve_markdown}): {}", once.text);
                assert!(!once.text.contains("id_rsa"), "inline unix path leaked: {}", once.text);
                assert!(!once.text.contains(&win_path), "windows path leaked: {}", once.text);
                assert!(!once.text.contains(&unc_path), "unc path leaked: {}", once.text);
                assert!(!once.text.contains("/etc/passwd"), "/etc path leaked: {}", once.text);
                assert!(!once.text.contains(ip), "internal ip leaked: {}", once.text);
                assert!(!once.text.contains("leakedAfterInner"), "4+ backtick fence escaped: {}", once.text);
                assert!(once.text.contains("后文保留"));
                let twice = sanitize(&once.text, &opts);
                assert_eq!(once.text, twice.text, "sanitize must be idempotent (md={preserve_markdown})");
            }
        }
    }

    #[test]
    fn blocks_double_bang_markdown_images_camelcase_secrets_tmp_and_full_ipv4_mapped_v6() {
        let md = sanitize(
            "!![leak](./.env) !!![p](/tmp/dump.log) accessToken=Abc123456 ::ffff:10.0.0.1 file:///Users/alice/.env",
            &GuardOptions { cwd: CWD, allow_code: false, preserve_markdown: true, max_chars: 1200 },
        );
        assert!(!md.text.contains("!["), "nested bangs must not re-form markdown image: {}", md.text);
        assert!(!md.text.contains("Abc123456"), "camelCase secret leaked: {}", md.text);
        assert!(!md.text.contains("10.0.0.1") && !md.text.contains(".1 "), "ipv4-mapped v6 leaked: {}", md.text);
        assert!(!md.text.contains("/tmp/dump.log"), "/tmp path leaked: {}", md.text);
        assert!(!md.text.contains("/Users/alice"), "file:// path leaked: {}", md.text);
    }
}
