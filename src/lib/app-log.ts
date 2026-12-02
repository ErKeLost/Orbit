import { invoke } from "./native"
import { sendRemoteLog } from "./remote-runtime"
import { mobileRuntime } from "./runtime"

/**
 * One line in the desktop's log file, from whichever shell this is.
 *
 * The desktop writes it straight to disk (`filelog.rs`). A phone has no file
 * anyone can read, so it hands the line to the desktop over the pairing
 * socket, and both sides of a call end up in one file on one clock. Never
 * throws, never waits: a log line must not become the reason a call fails.
 */
export function appLog(message: string, level: "info" | "warn" = "info"): void {
  const line = message.replace(/\s*\n\s*/g, " ").slice(0, 2_000)
  try {
    if (mobileRuntime()) {
      sendRemoteLog(line, level)
      return
    }
    void invoke("log_write", { message: line, level }).catch(() => console.warn(`[orbit] ${line}`))
  } catch {
    console.warn(`[orbit] ${line}`)
  }
}
