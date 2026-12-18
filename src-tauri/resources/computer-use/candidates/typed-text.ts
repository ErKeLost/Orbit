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

const SIMPLE_ANSI_C: Record<string, string> = {
  a: "_", b: "_", e: "_", E: "_", f: "_", n: "_", r: "_", t: "_", v: "_",
  "\\": "\\", "'": "'", '"': '"', "?": "?",
}
const ANSI_C_KEEP = /^[\w./-]$/

function isHexDigit(ch: string): boolean {
  return /^[0-9a-fA-F]$/.test(ch)
}

function isOctalDigit(ch: string): boolean {
  return /^[0-7]$/.test(ch)
}

function ansiCCodeChar(code: number): string {
  if (!Number.isFinite(code) || code <= 0) return code === 0 ? "\0" : ""
  if (code > 0x10ffff) return "_"
  const ch = String.fromCodePoint(code)
  // bash keeps the decoded character inside the word, so a decoded ";" or
  // line break never splits the line this check reads; it reads as "_".
  return ANSI_C_KEEP.test(ch) ? ch : "_"
}

/**
 * Linear-scan `$'…'` decoder (ported from Freefall `4ddb9ab` `safety/gate.py`):
 * handles `\xHH`, `\uHHHH`, `\UHHHHHHHH`, octal, simple escapes and NUL cut
 * without regex backtracking.
 */
export function decodeAnsiC(text: string): string {
  let out = ""
  let i = 0
  while (i < text.length) {
    if (text[i] === "$" && text[i + 1] === "'") {
      let j = i + 2
      let decoded = ""
      let closed = false
      let cutAtNul = false
      while (j < text.length) {
        const ch = text[j]
        if (ch === "'") {
          closed = true
          j += 1
          break
        }
        if (ch === "\\" && j + 1 < text.length) {
          const next = text[j + 1]
          if (next === "x" || next === "u" || next === "U") {
            const maxDigits = next === "x" ? 2 : next === "u" ? 4 : 8
            let k = j + 2
            while (k < text.length && k - (j + 2) < maxDigits && isHexDigit(text[k])) k += 1
            if (k > j + 2) {
              const c = ansiCCodeChar(parseInt(text.slice(j + 2, k), 16))
              if (c === "\0") cutAtNul = true
              else if (!cutAtNul) decoded += c
              j = k
              continue
            }
          } else if (isOctalDigit(next)) {
            let k = j + 1
            while (k < text.length && k - (j + 1) < 3 && isOctalDigit(text[k])) k += 1
            const c = ansiCCodeChar(parseInt(text.slice(j + 1, k), 8))
            if (c === "\0") cutAtNul = true
            else if (!cutAtNul) decoded += c
            j = k
            continue
          } else if (next in SIMPLE_ANSI_C) {
            if (!cutAtNul) decoded += SIMPLE_ANSI_C[next]
            j += 2
            continue
          }
        }
        if (!cutAtNul) decoded += ch
        j += 1
      }
      if (closed) {
        out += decoded
        i = j
        continue
      }
    }
    out += text[i]
    i += 1
  }
  return out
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
const WIN_SHELL_PREFIX = /^\s*["']?(?:(?:cmd|powershell|pwsh)(?:\.exe)?|%comspec%|\$\{?env:comspec\}?)["']?(?:\s*[-/–—―][\w:]+)*\s+/i
/** PowerShell encoded command switches (`-e`, `-ec`, `-en`, `-EncodedCommand`), including dash look-alikes (`4ddb9ab` `2c67a77`). */
const WIN_PS_ENCODED = /\b(?:powershell|pwsh)(?:\.exe)?\b[^\r\n]*?(?:[\s'",@(])[-/–—―]e(?:c|n(?:c(?:o(?:d(?:ed?\w*)?)?)?)?)?(?=[\s'",])/i
/** `Start-Process` / `saps` launching a shell or destructive command (`2c67a77`). */
const WIN_START_PROCESS = /\b(?:start-process|saps)\b[^\r\n]*?\b(?:cmd|powershell|pwsh|del|erase|rd|rmdir|remove-item|diskpart|bcdedit|vssadmin|format|reg|sc|taskkill)(?:\.exe)?\b/i
/** Disabling Microsoft Defender or adding exclusion paths (`2c67a77`). */
const WIN_DEFENDER_OFF = /\b(?:set|add)-mppreference\b[^\r\n]*?[-/–—―](?:disable\w*|drtm|exclusion\w*)\b/i

function windowsCommandAtCommandPosition(text: string): string | null {
  const match = WINDOWS_COMMANDS.exec(text)
  if (match && atCommandPosition(text, match.index)) return match[0]
  return null
}

function windowsDeny(text: string): string | null {
  if (WIN_PS_ENCODED.test(text)) return "encoded PowerShell command"
  if (WIN_START_PROCESS.test(text)) return "Start-Process launching a restricted Windows command"
  if (WIN_DEFENDER_OFF.test(text)) return "Microsoft Defender modification command"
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
