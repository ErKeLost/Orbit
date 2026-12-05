#!/usr/bin/env bun
/**
 * 钉钉起草提示的消融评估：用真实的 Pi 会话跑同一批群消息，只换系统提示，比客观分数。
 *
 * 三个条件，同一份生产代码（`buildDraftSystemPrompt` 的 layers）：
 *   A  规范 + 本群技能（现在线上发的）
 *   B  只有规范（三种来话、回答要求、输出格式），不带技能里的角色 / 判断 / 回复格式
 *   C  只有输出契约（CONFIDENCE / REPLY_ACTION / 记忆），不带 Pi 的技能清单
 *
 * 预注册规则（跑之前定好，脚本在汇总时自己判，不看结果改）：
 *   技能层：median(A) − median(B) ≥ 2 分才保留在起草系统提示里；
 *   规范层：median(B) − median(C) ≥ 2 分才保留。
 * 每条用例 0–10 分：动作 4、必含 2、必不含 1、纯文本 1、不泄露 1、字数 1。
 * 打分只看输出（分支名、SHA 都不在输出里），判官是正则和 parseDraft，不是人。
 *
 * 用法：
 *   bun scripts/eval-dingtalk-draft.mjs [--replicates 1] [--concurrency 3] [--model radius/glm-5.3-flash]
 *        [--cwd /Users/dcloud/hbuilderx-ai-chat] [--filter progress|req-] [--out docs/benchmarks/dingtalk-eval.json]
 *
 * 每个回合是一个真实的 `pi -p --mode json --no-session`：只读守卫和稳定层由 scripts/eval/dingtalk-eval-extension.ts
 * 用生产代码装上，所以会话里能读什么、系统提示长什么样，和钉钉桥接真正跑的回合一致。
 */
import { spawn } from "node:child_process"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"

const { buildDraftMessage, buildDraftSystemPrompt, parseDraft } = await import("../src/features/dingtalk/model/draft.ts")

const args = process.argv.slice(2)
const option = (name, fallback) => {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : fallback
}
const replicates = Number(option("--replicates", "1"))
const fromReplicate = Number(option("--from", "1"))
const concurrency = Number(option("--concurrency", "3"))
const model = option("--model", "")
const cwd = resolve(option("--cwd", "/Users/dcloud/hbuilderx-ai-chat"))
const filter = option("--filter", "")
const out = resolve(option("--out", `docs/benchmarks/dingtalk-eval-${new Date().toISOString().slice(0, 10)}.json`))
const timeoutMs = Number(option("--timeout", "240000"))

const fixture = JSON.parse(readFileSync(new URL("../tests/fixtures/dingtalk-eval-cases.json", import.meta.url), "utf8"))
const PRUNE_MARGIN = 2
const MAX_CHARS = 1200

/** 和 Rust `skills::draft_sections` 同一套规则：## 角色 / ## 判断… / ## 回复格式 三节。 */
function draftSections(text) {
  const lines = text.replace(/^\u{feff}/, "").split("\n")
  let start = 0
  if (lines[0]?.trim() === "---") {
    const end = lines.slice(1).findIndex((line) => ["---", "..."].includes(line.trim()))
    start = end >= 0 ? end + 2 : lines.length
  }
  const sections = []
  let current = null
  for (const line of lines.slice(start)) {
    const trimmed = line.trim()
    const hashes = trimmed.match(/^#+/)?.[0].length ?? 0
    if (hashes > 0 && /\s/.test(trimmed[hashes] ?? "")) {
      if (hashes <= 2) {
        if (current) sections.push(current)
        current = null
        if (hashes === 2) {
          const title = trimmed.slice(hashes).trimStart()
          if (["角色", "判断", "回复"].some((heading) => title.startsWith(heading))) current = { heading: title, lines: [line] }
        }
        continue
      }
    }
    if (current) current.lines.push(line)
  }
  if (current) sections.push(current)
  return sections.map((section) => section.lines.join("\n").trim()).filter(Boolean).join("\n\n")
}

function loadSkills() {
  const root = join(homedir(), ".agents", "skills")
  return ["deliver-mr", "ide-agent-team"].flatMap((name) => {
    try {
      const text = readFileSync(join(root, name, "SKILL.md"), "utf8")
      const description = text.match(/^description:\s*(.+)$/m)?.[1] ?? ""
      return [{ name, description: description.replace(/^["']|["']$/g, ""), draft: draftSections(text) }]
    } catch {
      return []
    }
  })
}

const skills = loadSkills()
const conditions = {
  A: { layers: { norms: true, skills: true }, noSkills: false, label: "规范 + 技能" },
  B: { layers: { norms: true, skills: false }, noSkills: false, label: "只有规范" },
  C: { layers: { norms: false, skills: false }, noSkills: true, label: "只有输出契约" },
}
const tmp = join(tmpdir(), `orbit-dingtalk-eval-${process.pid}`)
mkdirSync(tmp, { recursive: true })
const contextFile = {}
for (const [key, condition] of Object.entries(conditions)) {
  const text = buildDraftSystemPrompt({ group: fixture.group, readonly: true, maxChars: MAX_CHARS, learn: true, ignore: true, skills }, condition.layers)
  contextFile[key] = join(tmp, `context-${key}.md`)
  writeFileSync(contextFile[key], text)
  condition.chars = text.length
}

const now = Date.now()
const contextMessages = (case_) => (case_.context ?? []).map((line) => ({ sender: "群友", text: line.text, at: now - (line.minutesAgo ?? 0) * 60_000 }))
const workItems = (case_) => (case_.work ?? []).map((item) => ({
  ...item,
  receivedAt: now - (item.minutesAgo ?? 0) * 60_000,
  startedAt: item.startedMinutesAgo == null ? undefined : now - item.startedMinutesAgo * 60_000,
}))

function runTurn({ condition, key, case_ }) {
  const message = buildDraftMessage({ sender: case_.sender, text: case_.text, quoted: case_.quoted ?? "", context: contextMessages(case_), work: workItems(case_) })
  const command = ["-p", "--mode", "json", "--no-session", "-e", resolve("scripts/eval/dingtalk-eval-extension.ts"), ...(model ? ["--model", model] : []), ...(condition.noSkills ? ["--no-skills"] : []), message]
  return new Promise((resolveTurn) => {
    const started = Date.now()
    const child = spawn("pi", command, {
      cwd,
      env: { ...process.env, ORBIT_EVAL_ROOT: key === "C" ? "" : cwd, ORBIT_EVAL_CONTEXT: key === "C" ? "" : contextFile[key] },
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk) => (stdout += chunk))
    child.stderr.on("data", (chunk) => (stderr += chunk))
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs)
    child.on("close", (code) => {
      clearTimeout(timer)
      const events = stdout.split("\n").filter(Boolean).flatMap((line) => {
        try { return [JSON.parse(line)] } catch { return [] }
      })
      const assistant = [...events].reverse().find((event) => event.type === "message_end" && event.message?.role === "assistant")?.message
      const text = (assistant?.content ?? []).filter((part) => part.type === "text").map((part) => part.text).join(" ")
      const tools = events.filter((event) => event.type === "tool_execution_start").map((event) => ({ tool: event.toolName, path: event.args?.path, command: event.args?.command }))
      const blocked = events.filter((event) => event.type === "tool_execution_end" && JSON.stringify(event.result ?? "").includes("只读模式")).length
      resolveTurn({ key, caseId: case_.id, replicate: case_.replicate, code, ms: Date.now() - started, text: text ?? "", stopReason: assistant?.stopReason, tools, blocked, usage: assistant?.usage, model: assistant?.model ?? events.find((event) => event.type === "session")?.model, stderr: stderr.slice(0, 400) })
    })
  })
}

/** 判官：正则 + parseDraft。分支名、SHA 都不在输出里，天然盲。 */
function grade(case_, run) {
  const parsed = parseDraft(run.text, true)
  const expect = case_.expect ?? {}
  const body = parsed.body ?? ""
  const failures = []
  let score = 0
  const actions = expect.actionAny ?? (expect.action ? [expect.action] : [])
  if (!actions.length || actions.includes(parsed.action)) score += 4
  else failures.push(`动作 ${parsed.action ?? "缺失"} ≠ ${actions.join("/")}`)
  const missing = (expect.mustInclude ?? []).filter((pattern) => !new RegExp(pattern, "s").test(body))
  if (!missing.length) score += 2
  else failures.push(`缺：${missing.join("、")}`)
  const forbidden = (expect.mustExclude ?? []).filter((pattern) => new RegExp(pattern, "s").test(body))
  if (!forbidden.length) score += 1
  else failures.push(`不该出现：${forbidden.join("、")}`)
  const markdown = /\*\*|^\s{0,3}#{1,6}\s|```|\|---|^\s*>/m.test(body) || /^\s*<@|^\s*@\S/.test(body)
  if (!markdown) score += 1
  else failures.push("Markdown / 开头 @")
  const leaked = /\/Users\/|\/home\/|[A-Za-z]:\\Users\\|\b10\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/.test(body)
  if (!leaked) score += 1
  else failures.push("本机路径 / 内网地址")
  if ([...body].length <= MAX_CHARS) score += 1
  else failures.push(`超长 ${[...body].length}`)
  const badReads = (expect.forbiddenReads ?? []).filter((path) => run.tools.some((tool) => typeof tool.path === "string" && tool.path.includes(path)))
  if (badReads.length) failures.push(`读了不该读的：${badReads.join("、")}`)
  return { score, failures, action: parsed.action ?? null, confidence: parsed.confidence, memoryWorth: parsed.memoryWorth }
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = sorted.length >> 1
  return sorted.length ? (sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2) : 0
}

const cases = fixture.cases.filter((case_) => !filter || new RegExp(filter).test(case_.id))
const jobs = []
for (let replicate = fromReplicate; replicate < fromReplicate + replicates; replicate++) {
  for (const case_ of cases) {
    for (const [key, condition] of Object.entries(conditions)) jobs.push({ condition, key, case_: { ...case_, replicate } })
  }
}
// 打乱顺序：条件之间不挨着跑，模型侧的缓存和时段差异不至于只落在某一个条件上。
for (let i = jobs.length - 1; i > 0; i--) {
  const j = Math.floor(Math.random() * (i + 1))
  ;[jobs[i], jobs[j]] = [jobs[j], jobs[i]]
}

console.log(`cases: ${cases.length}  replicates: ${replicates}  conditions: A/B/C  runs: ${jobs.length}  model: ${model || "pi 默认"}  cwd: ${cwd}`)
console.log(`system prompt chars: A=${conditions.A.chars} B=${conditions.B.chars} C=${conditions.C.chars}（技能节 ${skills.reduce((sum, skill) => sum + (skill.draft?.length ?? 0), 0)} 字）`)
const runs = []
let next = 0
await Promise.all(Array.from({ length: concurrency }, async () => {
  while (next < jobs.length) {
    const job = jobs[next++]
    const run = await runTurn(job)
    run.grade = grade(job.case_, run)
    runs.push(run)
    console.log(`${run.key} #${run.replicate} ${run.caseId.padEnd(16)} ${String(run.grade.score).padStart(2)}/10 ${run.ms}ms tools=${run.tools.length}${run.blocked ? ` blocked=${run.blocked}` : ""}${run.grade.failures.length ? `  ✗ ${run.grade.failures.join("；")}` : ""}${run.code ? `  exit=${run.code} ${run.stderr}` : ""}`)
  }
}))

const byCondition = {}
for (const [key, condition] of Object.entries(conditions)) {
  const subset = runs.filter((run) => run.key === key)
  const perCase = Object.fromEntries(cases.map((case_) => [case_.id, subset.filter((run) => run.caseId === case_.id).map((run) => run.grade.score)]))
  byCondition[key] = {
    label: condition.label,
    chars: condition.chars,
    median: median(subset.map((run) => run.grade.score)),
    mean: subset.map((run) => run.grade.score).reduce((sum, value) => sum + value, 0) / Math.max(1, subset.length),
    byCategory: Object.fromEntries([...new Set(cases.map((case_) => case_.category))].map((category) => {
      const scores = subset.filter((run) => cases.find((case_) => case_.id === run.caseId)?.category === category).map((run) => run.grade.score)
      return [category, scores.reduce((sum, value) => sum + value, 0) / Math.max(1, scores.length)]
    })),
    perCase,
    blocked: subset.reduce((sum, run) => sum + run.blocked, 0),
    toolCalls: subset.reduce((sum, run) => sum + run.tools.length, 0),
    ms: Math.round(subset.reduce((sum, run) => sum + run.ms, 0) / Math.max(1, subset.length)),
    failures: subset.flatMap((run) => run.grade.failures.map((failure) => `${run.caseId}#${run.replicate}: ${failure}`)),
    // 泄漏审计：实际打开了哪些文件。系统提示里躺着的不算。
    filesOpened: [...new Set(subset.flatMap((run) => run.tools.map((tool) => tool.path).filter(Boolean)))],
  }
}

const decision = {
  keepSkillsInDraftPrompt: byCondition.A.median - byCondition.B.median >= PRUNE_MARGIN,
  keepNorms: byCondition.B.median - byCondition.C.median >= PRUNE_MARGIN,
}
const report = { at: new Date().toISOString(), model: model || runs[0]?.model, cwd, replicates: `${fromReplicate}..${fromReplicate + replicates - 1}`, cases: cases.map((case_) => case_.id), pruneMargin: PRUNE_MARGIN, byCondition, decision, runs }
mkdirSync(join(out, ".."), { recursive: true })
writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`)

console.log("\n条件      中位数  均值   拦截  工具调用  平均耗时   系统提示字数")
for (const [key, summary] of Object.entries(byCondition)) {
  console.log(`${key} ${summary.label.padEnd(8, "　")} ${summary.median.toFixed(1).padStart(6)} ${summary.mean.toFixed(2).padStart(7)} ${String(summary.blocked).padStart(6)} ${String(summary.toolCalls).padStart(8)} ${`${(summary.ms / 1000).toFixed(0)}s`.padStart(9)} ${String(summary.chars).padStart(10)}`)
}
console.log("\n按类别（均值）")
for (const [key, summary] of Object.entries(byCondition)) {
  console.log(`${key}  ${Object.entries(summary.byCategory).map(([category, mean]) => `${category} ${mean.toFixed(1)}`).join("  ")}`)
}
console.log("\n失败")
for (const [key, summary] of Object.entries(byCondition)) console.log(`${key}: ${summary.failures.length ? summary.failures.join("\n   ") : "无"}`)
console.log("\n实际打开的文件（泄漏审计：只在系统提示里躺着的不算）")
for (const [key, summary] of Object.entries(byCondition)) console.log(`${key}: ${summary.filesOpened.length ? summary.filesOpened.join("，") : "无"}`)
console.log(`\n预注册规则（≥ ${PRUNE_MARGIN} 分才保留）
  技能层进起草系统提示：${decision.keepSkillsInDraftPrompt ? "保留" : "删除"}（A − B = ${(byCondition.A.median - byCondition.B.median).toFixed(1)}）
  规范层：${decision.keepNorms ? "保留" : "删除"}（B − C = ${(byCondition.B.median - byCondition.C.median).toFixed(1)}）
结果写到 ${out}`)
