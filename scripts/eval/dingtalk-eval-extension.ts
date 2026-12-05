/**
 * 评估用的扩展：把生产环境里起草会话的两样东西按同样的代码装上——只读守卫和 `/gui-channel-context`
 * 的稳定层——只是不走 Orbit 的 RPC，而是在 session_start 时从环境变量取参数。
 * 这样 `pi -p --mode json -e scripts/eval/dingtalk-eval-extension.ts "消息"` 跑出来的回合，
 * 和钉钉桥接真正跑的回合只差「谁来发消息」。
 *
 *   ORBIT_EVAL_ROOT=<项目目录>        装只读守卫（围栏根 = 项目目录）
 *   ORBIT_EVAL_CONTEXT=<系统提示文件>  装稳定层（文件内容就是要追加的系统提示）
 *
 * 两个都不设就是 Pi 的原始会话：评估的 C 条件。
 */
import { readFileSync } from "node:fs"
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent"
import { registerSessionGuard } from "../../src-tauri/resources/session-guard.ts"
import { registerChannelContext } from "../../src-tauri/resources/channel-context.ts"

type Ctx = Pick<ExtensionCommandContext, "ui">

export default function (pi: ExtensionAPI) {
  const guard = registerSessionGuard(pi)
  const context = registerChannelContext(pi)
  pi.on("session_start", (_event, ctx) => {
    const root = process.env.ORBIT_EVAL_ROOT
    if (root) guard.arm({ level: "readonly", root, roots: [] }, ctx as Ctx)
    const file = process.env.ORBIT_EVAL_CONTEXT
    if (file) context.set(readFileSync(file, "utf8"), ctx as Ctx)
  })
}
