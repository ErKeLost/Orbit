import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import type { GuiTaskInput } from "./gui-task-contract.ts"

/**
 * Companion mode: how the desktop behaves while the companion overlay is up.
 *
 * The mode is a harness decision, never the model's. The companion controller
 * in the main window sets it with `/gui-companion-mode` on the bound session
 * before the first word is dispatched, and every `gui_task` call in that
 * session runs under it. The model cannot loosen it: a mode only ever makes
 * the run more restrictive than the arguments asked for.
 *
 * - `dry-run`: observe and point, deliver nothing. Forces `readOnly`.
 * - `background` (default): the engine's normal behaviour, background delivery first.
 * - `drive`: the first escalated delivery at a target no longer pauses. A label
 *   that names a hard-to-undo action still asks every time.
 * - `guide`: the loop resolves targets and points at them, then moves on
 *   without delivering, so the run explains rather than acts. Slots are not
 *   required to be delivered before `done`.
 */
export type CompanionMode = "dry-run" | "background" | "drive" | "guide"

export const COMPANION_MODES: readonly CompanionMode[] = ["dry-run", "background", "drive", "guide"]

const DEFAULT_MODE: CompanionMode = "background"

let current: CompanionMode = DEFAULT_MODE

export function companionMode(): CompanionMode {
  return current
}

export function isCompanionMode(value: unknown): value is CompanionMode {
  return typeof value === "string" && (COMPANION_MODES as readonly string[]).includes(value)
}

/** Sets the mode for the rest of the session. An unknown name is rejected, never guessed. */
export function setCompanionMode(value: unknown): CompanionMode {
  if (!isCompanionMode(value)) throw new Error(`Unknown companion mode: ${String(value)}`)
  current = value
  return current
}

export function resetCompanionMode(): CompanionMode {
  current = DEFAULT_MODE
  return current
}

/**
 * Applies the mode's restrictions to a task. Only `dry-run` narrows the input
 * (`readOnly` on); the other modes are enforced inside the loop, where the
 * candidate is known. The input is copied, never mutated.
 */
export function applyCompanionMode<T extends Pick<GuiTaskInput, "readOnly">>(input: T, mode: CompanionMode = current): T {
  if (mode !== "dry-run" || input.readOnly === true) return input
  return { ...input, readOnly: true }
}

/** Which loop switches the mode turns on. */
export function companionEngineFlags(mode: CompanionMode = current): { guide: boolean; drive: boolean } {
  return { guide: mode === "guide", drive: mode === "drive" }
}

/** Parses the `/gui-companion-mode` argument payload. Missing mode reports the current one. */
export function parseCompanionModeArgs(args: string): { mode?: unknown } {
  const parsed = JSON.parse(args || "{}") as unknown
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Expected a JSON object")
  const record = parsed as Record<string, unknown>
  if (!("mode" in record)) return {}
  if (!isCompanionMode(record.mode)) throw new Error(`Unknown companion mode: ${String(record.mode)}`)
  return { mode: record.mode }
}

/**
 * One sentence the planner is told about the mode, so a guided run answers in
 * words and a dry run does not promise a click. Nothing here widens what the
 * runtime does; it only keeps the model's claims honest.
 */
export function companionModeNote(mode: CompanionMode = current): string {
  switch (mode) {
    case "dry-run":
      return "The companion is in dry-run: gui_task will observe and point at targets but deliver nothing. Say what would be done, not that it was done."
    case "guide":
      return "The companion is in guide mode: gui_task will locate and point at targets without acting. Explain the steps for the user to take."
    case "drive":
      return "The companion is in drive mode: a background refusal at a target is escalated without asking again; irreversible labels still confirm."
    default:
      return "The companion is in background mode: gui_task delivers in the background first and asks before irreversible steps."
  }
}

export function registerCompanionMode(pi: ExtensionAPI): void {
  pi.registerCommand("gui-companion-mode", {
    description: "GUI: set the companion overlay mode for this session (dry-run | background | drive | guide)",
    handler: async (args, ctx) => {
      const parsed = parseCompanionModeArgs(args)
      const mode = parsed.mode === undefined ? companionMode() : setCompanionMode(parsed.mode)
      ctx.ui.setStatus("gui-companion-mode", mode)
    },
  })
  // A new session starts in the default mode; a mode belongs to the session
  // that set it and must not leak into the next one.
  pi.on("session_start", () => {
    resetCompanionMode()
  })
}
