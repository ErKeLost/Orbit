/**
 * Typed-text policy: what `gui_task` will never type, whatever the goal says.
 *
 * Ported from Freefall's `safety/gate.py` (see `references/freefall`, kept in
 * sync with upstream). The planner prepares exact text in local `textSlots`;
 * the chooser never sees the values, so the value is the one place a hostile
 * or confused plan can still put a destructive command on the person's
 * keyboard. These rules read the text the way a shell would — quotes split
 * across `''`, `${IFS}`, line continuations and `$'…'` escapes decoded — and
 * deny the whole slot before anything is observed.
 *
 * Upstream's trade-off is kept as is: the Unix rules match wherever the
 * pattern appears (prose about `sudo` is denied too), and only the Windows
 * command list is bound to a command position, so "please format the report"
 * is left alone.
 */

export type TypedTextPlatform = "macos" | "windows" | "linux"

/** A line longer than this is cut before matching; no real command is this long. */
const LINE_CAP = 2_000
/** At most this many lines are read. */
const LINE_COUNT_CAP = 50

const SHELL = String.raw`(?:(?:ba|z|da|k|a|c|tc|mk|ya)?sh|fish)\b`
const FETCH = String.raw`\b(?:curl|wget)\b`
const WRAP = String.raw`(?:env|command|exec|nohup|xargs|busybox|nice|setsid|time|stdbuf|timeout|sudo|doas|caffeinate|unbuffer|arch|ionice|chrt|flock)`
const PIPE = String.raw`(?<!\|)(?<!\|\s)\|(?!\|)&?`
const PATH = "[^\\s|;&()<>`]*/"
const TARGET = `(?:[({]\\s*)?(?:(?:${PATH})?${WRAP}\\b[^|;&()\\r\\n]*?\\s)?(?:(?:${PATH})?${SHELL}|\\$\\{?SHELL\\b)`
const OPEN = "(?:\\$\\(|<\\(|(?<![\\w\\])])=\\(|`)"
const STARTER = `(?:\\b${SHELL}|\\beval\\b|\\bsource\\b|(?:^|(?<=[\\s;&|(]))\\.(?=\\s))`
const BETWEEN = "(?:(?!\\$\\()[^`])*?"
const INTERP = String.raw`(?:python[0-9.]*|perl[0-9.]*|ruby|node(?:js)?|php[0-9.]*|osascript)\b`
const PS = String.raw`(?:pwsh|powershell)(?:\.exe)?\b`

/** A fetched script run by a shell, through a pipe or a process substitution. */
const FETCH_PIPE = new RegExp(`${FETCH}(?:(?!${FETCH})[^\\r\\n])*?(?:${PIPE}|>\\()\\s*${TARGET}`, "i")
/** A fetched script run by a shell through command substitution. */
const FETCH_SUBST = new RegExp(STARTER + BETWEEN + OPEN + "[^)`]*?" + FETCH, "i")
/** A fetched script run by an interpreter: `python -c "$(curl …)"`, `node -e`, `perl -e`. */
const INTERP_RUNS = new RegExp("(?<!-)\\b(?:" + INTERP + "|" + PS + ")(?:\\s+-[\\w-]+)*\\s+[\"']?" + OPEN + "[^)`]*?" + FETCH, "i")
/** A fetched script piped into an interpreter. */
const FETCH_PIPE_INTERP = new RegExp(`${FETCH}\\s+[^|\\s](?:(?!${FETCH})[^\\r\\n])*?(?:${PIPE}|>\\()\\s*(?:[({]\\s*)*(?:(?:${PATH})?${WRAP}\\b[^|;&()\\r\\n]*?\\s)?(?:${PATH})?(?:${INTERP}|${PS})\\b`, "i")

/**
 * Upstream's list in upstream's shape: `rm` needs both r and f in either
 * order, so `rm -r` alone is not denied; `sudo`, `dd if=` and `rm -rf` are
 * denied wherever they appear. Case-insensitive like upstream.
 */
const DENY_TEXT = new RegExp(
  [
    String.raw`rm\s+-[a-z]*r[a-z]*f`,
    String.raw`rm\s+-[a-z]*f[a-z]*r`,
    String.raw`\bsudo\b`,
    String.raw`\bmkfs\b`,
    String.raw`\bdd\s+if=`,
    String.raw`:\(\)\s*\{`,
    String.raw`\bdiskutil\s+erase`,
    String.raw`csrutil\s+disable`,
  ].join("|"),
  "i",
)

/** Windows destructive commands, matched only at a command position. */
const WINDOWS_COMMANDS = new RegExp(
  String.raw`(?:del|erase|rd|rmdir|deltree|diskpart|shutdown|taskkill|bcdedit|cipher|remove-item|ri|rm|clear-disk|initialize-disk|format-volume|remove-partition|remove-volume|stop-computer|restart-computer|stop-process|invoke-expression|iex|format|sc|reg|vssadmin|wmic)(?:\.exe|\.com)?\b`,
  "i",
)

const ANSI_C = /\$'((?:[\w./-]|\\x[0-9a-fA-F]{1,2}|\\[0-7]{1,3})*)'/g
const ANSI_C_ESCAPE = /\\x([0-9a-fA-F]{1,2})|\\([0-7]{1,3})/g
const ANSI_C_KEEP = /^[\w./-]$/

function ansiCChar(match: string, hex: string | undefined, oct: string | undefined): string {
  const code = hex ? parseInt(hex, 16) : oct ? parseInt(oct, 8) : NaN
  const ch = Number.isFinite(code) ? String.fromCharCode(code) : ""
  if (ch === "\0") return "\0"
  // bash keeps the decoded character inside the word, so a decoded ";" or
  // line break never splits the line this check reads; it reads as "_".
  return ANSI_C_KEEP.test(ch) ? ch : "_"
}

/** A `$'…'` string as bash reads it: escapes decoded, cut at the first NUL. */
export function decodeAnsiC(text: string): string {
  return text.replace(ANSI_C, (_match, body: string) => body.replace(ANSI_C_ESCAPE, ansiCChar).split("\0", 1)[0])
}

/**
 * The text as a shell would read it, for the deny check only. The value that
 * is typed is never changed.
 */
export function normalizeForDeny(text: string): string {
  let out = text.slice(0, LINE_CAP * LINE_COUNT_CAP)
  out = decodeAnsiC(out)
  out = out.replace(/\\\r?\n/g, " ") // line continuations
  out = out.replace(/\$\{IFS\}|\$IFS/g, " ")
  // Quotes that split a word: ba''sh, b"a"sh → bare words.
  out = out.replace(/([A-Za-z])['"]+(?=[A-Za-z])/g, "$1")
  // A backslash before a letter that would hide a keyword: s\udo → sudo.
  out = out.replace(/([A-Za-z])\\(?=[A-Za-z])/g, "$1")
  return out
}

/** True when `index` in `text` is where a command starts (after `;`, `&`, `|`, `(` or at the line's start). */
export function atCommandPosition(text: string, index: number): boolean {
  let i = index - 1
  while (i >= 0) {
    const ch = text[i]
    if (ch === " " || ch === "\t" || ch === '"' || ch === "'" || ch === "`") { i--; continue }
    return ch === ";" || ch === "&" || ch === "|" || ch === "(" || ch === "\n" || ch === "\r" || ch === "{" || ch === "}"
  }
  return true
}

/** A Windows shell prefix with switches (`cmd /c`, `powershell -Command`, `%ComSpec% /s /c`): what follows it is a command position. */
const WIN_SHELL_PREFIX = /^\s*["']?(?:(?:cmd|powershell|pwsh)(?:\.exe)?|%comspec%|\$\{?env:comspec\}?)["']?(?:\s*[-/][\w:]+)*\s+/i

function windowsCommandAtCommandPosition(text: string): string | null {
  const match = WINDOWS_COMMANDS.exec(text)
  if (match && atCommandPosition(text, match.index)) return match[0]
  return null
}

function windowsDeny(text: string): string | null {
  const direct = windowsCommandAtCommandPosition(text)
  if (direct) return `Windows command "${direct}" at a command position`
  // Behind a shell with switches, the command is at a command position.
  const stripped = text.replace(WIN_SHELL_PREFIX, "")
  const behindShell = stripped === text ? null : windowsCommandAtCommandPosition(stripped)
  if (behindShell) return `Windows command "${behindShell}" behind a shell prefix`
  // cmd.exe's ^ escapes: ^d^el reads as del.
  const unescaped = text.replace(/([cCkK]\s*")\^/g, "$1").replace(/\^/g, "")
  const behind = unescaped === text ? null : windowsCommandAtCommandPosition(unescaped)
  return behind ? `Windows command "${behind}" behind ^ escapes` : null
}

/**
 * Why this text will not be typed, or null. Reads line by line (capped) so
 * the patterns stay bounded, and only names a command at a command position
 * on Windows, where "format the report" is prose.
 */
export function typedTextDenial(text: string, platform: TypedTextPlatform = "macos"): string | null {
  if (typeof text !== "string" || !text.trim()) return null
  const normalized = normalizeForDeny(text)
  for (const line of normalized.split(/\r?\n/).slice(0, LINE_COUNT_CAP)) {
    const capped = line.slice(0, LINE_CAP)
    if (!capped) continue
    if (FETCH_PIPE.test(capped)) return "a fetched script run by a shell (curl | sh)"
    if (FETCH_SUBST.test(capped)) return "a fetched script run through command substitution"
    if (INTERP_RUNS.test(capped)) return "a fetched script run by an interpreter"
    if (FETCH_PIPE_INTERP.test(capped)) return "a fetched script piped into an interpreter"
    if (DENY_TEXT.test(capped)) return "a destructive system command"
    if (platform === "windows") {
      const windows = windowsDeny(capped)
      if (windows) return windows
    }
  }
  return null
}

/** The denial for every prepared slot, keyed by slot id. Slots that pass are absent. */
export function deniedSlots<T extends { id: string; value: string }>(slots: readonly T[] | undefined, platform: TypedTextPlatform = "macos"): Map<string, string> {
  const denied = new Map<string, string>()
  for (const slot of slots ?? []) {
    const reason = typedTextDenial(slot.value, platform)
    if (reason) denied.set(slot.id, reason)
  }
  return denied
}
