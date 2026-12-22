import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { canonicalPath, isSecretPath, isWithin } from "./session-guard.ts"

export interface SourceAnchor {
  path: string
  line: number
  lineHash: string
  prevHash: string
  nextHash: string
  symbolHint?: string
}

export interface LearnedLesson {
  id: string
  title: string
  rule: string
  anchors: SourceAnchor[]
  createdAt: number
  verifiedAt: number
}

const LESSONS_REL_PATH = join(".pi", "learned-lessons.json")
const MAX_LESSONS = 40
const MAX_FILE_BYTES = 2 * 1024 * 1024

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16)
}

function normalizeLine(line: string): string {
  return line.split(/\s+/).join(" ").trim()
}

function nearestNonEmpty(lines: readonly string[], fromIndex: number, dir: -1 | 1): string {
  for (let i = fromIndex + dir; i >= 0 && i < lines.length; i += dir) {
    const norm = normalizeLine(lines[i])
    if (norm) return norm
  }
  return ""
}

function nearestSymbol(lines: readonly string[], zeroBased: number): string | undefined {
  const start = Math.max(0, zeroBased - 40)
  const declPrefixes = [
    "pub fn ",
    "fn ",
    "pub(crate) fn ",
    "async fn ",
    "export function ",
    "export async function ",
    "function ",
    "class ",
    "export class ",
    "struct ",
    "impl ",
    "def ",
  ]
  for (let i = zeroBased; i >= start; i--) {
    const trimmed = lines[i].trim()
    if (declPrefixes.some((p) => trimmed.startsWith(p))) {
      return trimmed.slice(0, 80)
    }
  }
  return undefined
}

function safeProjectRelative(cwd: string, rawPath: string): string | null {
  const root = canonicalPath(resolve(cwd))
  const abs = canonicalPath(isAbsolute(rawPath) ? resolve(rawPath) : resolve(root, rawPath))
  if (!isWithin(root, abs)) return null
  const rel = relative(root, abs)
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null
  const posix = rel.split(sep).join("/")
  if (isSecretPath(posix)) return null
  return posix
}

function readSourceLines(cwd: string, relPath: string): string[] | null {
  const safeRel = safeProjectRelative(cwd, relPath)
  if (!safeRel) return null
  const full = join(canonicalPath(resolve(cwd)), safeRel)
  if (!existsSync(full)) return null
  try {
    const stat = statSync(full)
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null
    return readFileSync(full, "utf8").replace(/\r\n/g, "\n").split("\n")
  } catch {
    return null
  }
}

function containsSensitiveText(text: string): boolean {
  return (
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text) ||
    /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16})\b/.test(text) ||
    /(?:^|[\s"'`(])(?:\/Users|\/home|\/root|\/etc|\/private)\/[^\s"'`)]+/.test(text)
  )
}

/**
 * Build a 3-line context fingerprint (target + nearest previous/next non-empty line).
 * Mirrors `src-tauri/src/dingtalk/learning.rs`: survives line shifts from edits elsewhere
 * in the file, and safely invalidates when the anchored code itself is rewritten.
 */
export function buildAnchor(cwd: string, rawPath: string, lineOneBased: number): SourceAnchor | null {
  const rel = safeProjectRelative(cwd, rawPath)
  if (!rel) return null
  const lines = readSourceLines(cwd, rel)
  if (!lines || lineOneBased < 1 || lineOneBased > lines.length) return null
  const idx = lineOneBased - 1
  const target = normalizeLine(lines[idx])
  if (!target) return null
  const prev = nearestNonEmpty(lines, idx, -1)
  const next = nearestNonEmpty(lines, idx, 1)
  const symbolHint = nearestSymbol(lines, idx)
  return {
    path: rel,
    line: lineOneBased,
    lineHash: sha256(target),
    prevHash: prev ? sha256(prev) : "",
    nextHash: next ? sha256(next) : "",
    ...(symbolHint ? { symbolHint } : {}),
  }
}

export type AnchorCheck = { valid: true; relocatedLine?: number } | { valid: false }

/** Verify an anchor against current disk content; auto-relocates if the 3-line block shifted intact. */
export function verifyAnchor(cwd: string, anchor: SourceAnchor): AnchorCheck {
  const lines = readSourceLines(cwd, anchor.path)
  if (!lines) return { valid: false }

  const matchesAt = (idx: number): boolean => {
    if (idx < 0 || idx >= lines.length) return false
    const target = normalizeLine(lines[idx])
    if (!target || sha256(target) !== anchor.lineHash) return false
    const prev = nearestNonEmpty(lines, idx, -1)
    const next = nearestNonEmpty(lines, idx, 1)
    if (anchor.prevHash && sha256(prev) !== anchor.prevHash) return false
    if (anchor.nextHash && sha256(next) !== anchor.nextHash) return false
    return true
  }

  if (matchesAt(anchor.line - 1)) {
    return { valid: true }
  }

  // Scan the file for an intact 3-line block relocation.
  const candidates: number[] = []
  for (let i = 0; i < lines.length; i++) {
    if (!matchesAt(i)) continue
    if (anchor.symbolHint && nearestSymbol(lines, i) !== anchor.symbolHint) continue
    candidates.push(i + 1)
  }
  if (candidates.length === 1) {
    return { valid: true, relocatedLine: candidates[0] }
  }
  return { valid: false }
}

export function lessonsFilePath(cwd: string): string {
  return join(cwd, LESSONS_REL_PATH)
}

export function readLessons(cwd: string): LearnedLesson[] {
  const path = lessonsFilePath(cwd)
  if (!existsSync(path)) return []
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (item): item is LearnedLesson =>
        Boolean(item && typeof item === "object" && typeof (item as LearnedLesson).id === "string" && typeof (item as LearnedLesson).rule === "string"),
    )
  } catch {
    return []
  }
}

export function writeLessons(cwd: string, lessons: LearnedLesson[]): void {
  const path = lessonsFilePath(cwd)
  mkdirSync(join(cwd, ".pi"), { recursive: true })
  writeFileSync(path, `${JSON.stringify(lessons.slice(-MAX_LESSONS), null, 2)}\n`, "utf8")
}

/**
 * Load all active lessons whose source anchors still verify (auto-relocating shifted lines).
 * Lessons with zero anchors are always active; lessons with anchors stay valid only while
 * every anchor verifies against current source files.
 */
export function recallValidLessons(
  cwd: string,
  options?: { persistRelocations?: boolean },
): { valid: LearnedLesson[]; staleCount: number } {
  const stored = readLessons(cwd)
  if (stored.length === 0) return { valid: [], staleCount: 0 }
  const valid: LearnedLesson[] = []
  let staleCount = 0
  let mutated = false

  for (const lesson of stored) {
    if (!Array.isArray(lesson.anchors) || lesson.anchors.length === 0) {
      staleCount += 1
      continue
    }
    let allOk = true
    const updatedAnchors: SourceAnchor[] = []
    for (const anchor of lesson.anchors) {
      const check = verifyAnchor(cwd, anchor)
      if (!check.valid) {
        allOk = false
        break
      }
      if (check.relocatedLine && check.relocatedLine !== anchor.line) {
        updatedAnchors.push({ ...anchor, line: check.relocatedLine })
        mutated = true
      } else {
        updatedAnchors.push(anchor)
      }
    }
    if (allOk) {
      valid.push({ ...lesson, anchors: updatedAnchors, verifiedAt: Date.now() })
    } else {
      staleCount += 1
    }
  }

  if (mutated && options?.persistRelocations !== false) {
    try {
      writeLessons(cwd, stored.map((item) => valid.find((v) => v.id === item.id) ?? item))
    } catch {
      // Best-effort anchor relocation persist.
    }
  }
  return { valid, staleCount }
}

export function registerWorkspaceLearn(
  pi: ExtensionAPI,
  options?: { isDisabled?: () => boolean },
): void {
  const isDisabled = () => Boolean(options?.isDisabled?.())

  pi.registerTool({
    name: "save_learned_lesson",
    label: "沉淀源码锚定经验",
    description:
      "Persist a hard-won project lesson or convention to `.pi/learned-lessons.json` with 3-line source-code fingerprint anchors. Anchored lessons automatically relocate when unrelated lines shift and automatically expire when the anchored code is rewritten.",
    defaultActive: true,
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short lesson title (max 60 chars)" },
        rule: { type: "string", description: "Actionable rule or pitfall reminder for future sessions" },
        anchors: {
          type: "array",
          description: "Required source file:line anchors grounding this lesson in real code (1 to 4 entries)",
          minItems: 1,
          items: {
            type: "object",
            properties: {
              path: { type: "string", description: "Project-relative file path" },
              line: { type: "number", description: "1-based line number actually observed in the file" },
            },
            required: ["path", "line"],
            additionalProperties: false,
          },
        },
      },
      required: ["title", "rule", "anchors"],
      additionalProperties: false,
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (isDisabled()) {
        throw new Error("当前会话处于受保护/频道隔离模式，禁止写入共享工作区经验（.pi/learned-lessons.json）")
      }
      const input = params as { title: string; rule: string; anchors?: Array<{ path: string; line: number }> }
      const title = input.title.trim().slice(0, 80)
      const rule = input.rule.trim().slice(0, 1200)
      if (!title || !rule) throw new Error("title 和 rule 不能为空")
      if (containsSensitiveText(title) || containsSensitiveText(rule)) {
        throw new Error("经验内容包含疑似密钥或本机绝对路径，已拒绝写入 .pi/learned-lessons.json")
      }
      if (!Array.isArray(input.anchors) || input.anchors.length === 0) {
        throw new Error("必须至少提供 1 个有效的源码行锚点，防止无锚点经验永久滞留")
      }

      const builtAnchors: SourceAnchor[] = []
      for (const ref of input.anchors.slice(0, 4)) {
        const anchor = buildAnchor(ctx.cwd, ref.path, Math.floor(ref.line))
        if (!anchor) {
          throw new Error(`无法为 ${ref.path}:${ref.line} 建立源码锚点（文件不存在、行号越界、空行或敏感路径）`)
        }
        builtAnchors.push(anchor)
      }

      const existing = readLessons(ctx.cwd)
      const lesson: LearnedLesson = {
        id: `lesson-${Date.now().toString(36)}`,
        title,
        rule,
        anchors: builtAnchors,
        createdAt: Date.now(),
        verifiedAt: Date.now(),
      }
      writeLessons(ctx.cwd, [...existing, lesson])
      return {
        content: [
          {
            type: "text",
            text: `已沉淀项目经验「${title}」（绑定 ${builtAnchors.length} 个源码指纹锚点，写入 .pi/learned-lessons.json）。后续会话将自动核验锚点并按需注入。`,
          },
        ],
        details: lesson,
      }
    },
  })

  pi.registerCommand("learn", {
    description: "将本轮踩坑与纠错沉淀为带源码指纹锚点的持久化经验（用法：/learn [主题] 或 /learn list）",
    handler: async (args, ctx) => {
      const arg = args.trim()
      if (/^list$/i.test(arg)) {
        const { valid, staleCount } = recallValidLessons(ctx.cwd)
        if (valid.length === 0) {
          ctx.ui.notify(staleCount > 0 ? `无有效经验（已有 ${staleCount} 条因源码变更自动失效）` : "当前项目还没有沉淀经验，输入 /learn 开始总结。", "info")
          return
        }
        const summary = valid.map((l, i) => `${i + 1}. ${l.title} (${l.anchors.length} 锚点)`).join("；")
        ctx.ui.notify(`有效经验 ${valid.length} 条${staleCount ? `（${staleCount} 条已自动失效）` : ""}：${summary}`, "info")
        return
      }
      if (/^prune$/i.test(arg)) {
        const { valid, staleCount } = recallValidLessons(ctx.cwd)
        writeLessons(ctx.cwd, valid)
        ctx.ui.notify(`已清理 ${staleCount} 条失效经验，保留 ${valid.length} 条有效经验`, "info")
        return
      }
      pi.sendMessage(
        {
          customType: "orbit-learn-request",
          content: [
            {
              type: "text",
              text: [
                arg
                  ? `用户发起了 /learn，聚焦主题：${arg}`
                  : "用户发起了 /learn：请复盘本会话中的纠错、非显而易见的架构约定和踩坑根因。",
                "对每条值得长期保留的经验，先确认对应的源码文件与准确行号，再调用 `save_learned_lesson(title, rule, anchors)` 持久化（附带源码锚点以便未来代码变动时自动防腐蚀）。",
              ].join("\n"),
            },
          ],
          display: true,
        },
        { triggerTurn: true },
      )
    },
  })

  pi.on("before_agent_start", (event, ctx) => {
    if (isDisabled()) {
      delete event.systemPromptOptions.sections.learned_workspace_lessons
      return
    }
    const { valid } = recallValidLessons(ctx.cwd, { persistRelocations: false })
    if (valid.length === 0) {
      delete event.systemPromptOptions.sections.learned_workspace_lessons
      return
    }
    const lines = valid.slice(-12).map((l) => {
      const refs = l.anchors.map((a) => `${a.path}:${a.line}`).join(", ")
      return `- **${l.title}**${refs ? ` (${refs})` : ""}: ${l.rule}`
    })
    event.systemPromptOptions.sections.learned_workspace_lessons = `Verified project lessons from prior sessions (auto-validated against current source fingerprints):\n${lines.join("\n")}`
  })
}
