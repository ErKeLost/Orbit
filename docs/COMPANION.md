# Companion：按住说话，它在屏幕上指给你看

Orbit 的「Talk, it clicks」。Freefall（`references/freefall`，OpenAI Skydive 的开源版）是这个功能的参考实现；本文写 Orbit 自己的做法、它和 Freefall 的对应关系，以及刻意不抄的部分。

## 一句话

Freefall 的东西 Orbit 本来就有七成——语音（Rime）→ Pi 文字对话、Pi → `gui_task` → CUA/Jev 操作桌面、`screen/` 捕获——但它们是三座孤岛。Companion 把它们接成闭环，再加一个「任何 app 里按住说话，屏幕上看到它要点的位置」的壳。**这是接线，不是重写。**

```
⌃⇧Space 按住（plugin-global-shortcut）
   ▼
companion 浮层窗（透明 / 置顶 / 点击穿透 / 永不成为 key）
   │ 16 kHz PCM
   ▼
rime.rs ──► Prism（STT / 断句 / 打断 / TTS）      voice_gate.rs（Jev 一次分类，lane=dispatch）
   │
   ▼
绑定的语音会话（beginFreshVoiceSession + Computer Use 开启 + /gui-companion-mode）
   │
   └─ gui_task(goal, textSlots, budget)        ← Pi 只写 goal，不碰坐标
         │  CUA loop：observe → candidates → Jev 选 → 确认 → act → verify
         │  每一步都写一条进度记录（publishProgress → tool_execution_update）
         ▼
features/companion/model/intents.ts（纯归约）→ controller → orbit:companion-state
   │
   ▼
companion 窗：环飞到目标元素、字幕、确认药丸、模式条；点击 → orbit:companion-action
```

核心约束和 [VOICE_ARCHITECTURE.md](VOICE_ARCHITECTURE.md)、[COMPUTER_USE_CUA.md](COMPUTER_USE_CUA.md) 一致：主窗口拥有通话和会话，浮层只是哑显示；Pi 是唯一的规划者，Jev 只选元素；浮层永远不抢前台。

## 文件

| 层 | 文件 | 职责 |
| --- | --- | --- |
| Pi 扩展 | `src-tauri/resources/computer-use/gui-task-contract.ts` | 进度事件加 `confirming`，新增 `GuiTaskTarget`（元素 frame + 窗口矩形，屏幕点） |
| | `src-tauri/resources/computer-use/loop/engine.ts` | `decided`/`acted` 带 `target` 与 `risky`，风险门前发 `confirming`，`finish` 必发一条 `final` 状态；`guide` / `drive` 开关；观察前拒绝被策略禁止的文本 |
| | `src-tauri/resources/computer-use/companion-mode.ts` | 模式状态 + `/gui-companion-mode` 命令；只有 `dry-run` 会收窄输入（强制 `readOnly`） |
| | `src-tauri/resources/computer-use/candidates/typed-text.ts` | 要输入文本的拒绝表，移植自 Freefall `safety/gate.py` |
| | `src-tauri/resources/computer-use/candidates/policy.ts` | 纵深防御：带被拒 slot 的候选永不被提供 |
| | `src-tauri/resources/computer-use/mode.ts` | 注册命令；非默认模式写进系统提示，让模型不说谎 |
| Rust | `src-tauri/src/companion.rs` | 浮层窗：`focusable(false)`、点击穿透、药丸悬停切换、按显示器工作区钳制几何 |
| | `src-tauri/src/killswitch.rs` | Esc×2：只读 CGEvent tap（独立线程 + 自己的 run loop）、`EscapeTracker`（1 s 窗口）、Input Monitoring 探测；触发发 `orbit:companion-kill` |
| 主窗口 | `src/features/companion/model/intents.ts` | 会话事件 → 浮层状态（纯函数） |
| | `src/features/companion/model/geometry.ts` | 屏幕点 ↔ 浮层局部点；环、球摆放（纯函数） |
| | `src/features/companion/model/bridge.ts` | 模式、动作解析、PTT 步骤判定、帧构造、待确认对话框（纯函数） |
| | `src/features/companion/controller.ts` | 两个全局快捷键（说话键可配，被占用时回退默认）、跟随语音绑定、订阅会话事件、跨窗桥接、kill（快捷键 / 浮层按钮 / Rust 的 Esc×2 三者同路）、`restartCompanion` |
| | `src/features/voice/ui/VoiceSettingsPage.tsx` | 「伙伴浮层」设置组：按住说话的快捷键、停止键、Esc×2 状态 |
| 浮层 | `companion.html` + `src/companion/` | 独立 webview：环、球、字幕、确认药丸、模式条 |
| | `src/App.tsx` | `useEffect(installCompanion, [])` |

## 快捷键

| 键 | 作用 | 为什么不是 Freefall 的默认 |
| --- | --- | --- |
| `⌃⇧Space` 按住 | 说话 | ⌃Space 在多输入法的 Mac 上切输入法（Freefall 自己也退到了这个键）；⌘⇧Space 已是 quick composer 的 |
| `⌃⇧Escape` | 停止一切 | 固定；不需要新权限 |
| Esc ×2（任何 app，1 s 内） | 停止一切 | Freefall 的 kill switch；只读 CGEvent tap，需要 Input Monitoring（或辅助功能）。没权限时状态栏与设置页会说明，其余停止方式照常 |

说话键在设置 → 语音 → 伙伴浮层里可改（`pi-gui.companionTalkShortcut`，镜像进 plugin-store），保存后立即重注册；被别的 app 占用时回退默认键。

**为什么只做 Esc×2，不做「碰键鼠即暂停」**：Freefall 给自己发的 CGEvent 打 `OUR_TAG` 并在 tap 里忽略；Orbit 的点击/键入由 Cua Driver（另一个进程）发出，我们无法打标签，任务自己的点击会被当成用户接管。Esc×2 是任务不会在一秒内无意做两次的手势。

按住说话的语义在 `talkStep`：按下且通话未开 → `voiceCall.start()`；按下且已静音 → `setMuted(false)`；松开 → `setMuted(true)`。Rime 自己断句，静音就是「说完了」，不用挂断。

## 模式

模式是 harness 的决定，模型改不了，只能让运行更保守：

| 模式 | 效果 |
| --- | --- |
| `dry-run` | 强制 `readOnly`：只观察和滚动，不点不输 |
| `background`（默认） | 引擎原有行为，后台交付优先 |
| `drive` | 同一目标第一次前台升级不再逐个确认；名字带不可逆动作的标签仍然每次问 |
| `guide` | loop 解析目标、指出位置，然后跳过交付；`done` 不要求 slot 已交付 |

模式用 `/gui-companion-mode {"mode":"…"}` 设在绑定的会话上，新会话回到默认。

## 浮层为什么不抢前台

`ax.rs` 拒绝对非前台应用动手，CUA 驱动也在后台交付，所以浮层**绝不能成为 key 窗口**。Tauri 的 `show()` 底层是 tao 的 `makeKeyAndOrderFront`，而 tao 的 `NSWindow` 子类的 `canBecomeKeyWindow` 直接返回 `focusable` 标志——所以 builder 用 `.focusable(false)`，`show()` 就只 orderFront。这对应 Freefall `OverlayPanel` 的 `.nonactivatingPanel`。

点击穿透是默认；浮层把控件区域的矩形报给 Rust（`companion_set_pill`），Rust 每 50 ms 看指针在不在矩形里，切换 `set_ignore_cursor_events`。指针读不到时一律穿透——宁可药丸点不到，也不吞别人 app 的点击。每次 `set_pill` 推进一个 generation，旧轮询自己退出。

几何按 Freefall `CommandBox` 的做法钳制：落在矩形中心所在显示器的工作区（`Monitor::work_area()`，去掉菜单栏和 Dock）内，最小位移，过大才缩小。浮层用自己的 `screenX/screenY` 换算局部坐标，所以钳制不影响环的位置。

## 安全

- **要输入的文本**：`gui_task` 的 `textSlots` 在观察之前就过拒绝表（`typedTextDenial`）。规则和 Freefall 上游一致：`curl … | sh` 及各种包装/命令替换变体、解释器执行 fetch、`sudo`/`rm -rf`/`dd if=`/`mkfs`/`diskutil erase`/`csrutil disable`、fork bomb；读法按 shell 来（`''` 拆词、`${IFS}`、续行、`$'…'` 解码并在 NUL 截断）。Unix 规则任何位置都拒（散文也拒，这是上游的取舍），Windows 命令列表只拒命令位。被拒 → `needs_review`，失败分支 `risk-gate/typed-text`。
- **确认**：`gui_task` 在 `ctx.hasUI` 时本来就走 `ctx.ui.confirm` → Orbit 的 `answerDialog`。浮层的药丸和语音说「可以」回答的是同一个对话框。
- **停止**：`⌃⇧Escape`、浮层的停止按钮、Rust 的 Esc×2 → 同一个 `stop()`：对绑定连接 `abort` + `voiceCall.interrupt()` + 清环，通话保持。
- **每步计时**：`decided` 带 `decisionMs`（含重试的决策墙钟），`acted` 带 `actionMs`；归约进 `CompanionState.timing`，是 Freefall 六个时钟的轻量版。

## 刻意不从 Freefall 抄的

- 让规划模型一行行流式吐 `click x,y` 边吐边执行——违反 CUA 的所有权规则（坐标不进 chooser，Pi 不拿坐标）。等价物是 Rime 早断句 + `steer` 立刻派发，Jev 几秒内动手。
- 实时 Live 模式——[VOICE_ARCHITECTURE.md](VOICE_ARCHITECTURE.md) 已否了 Realtime。
- 即时命令短语表——同一文档「不恢复短语表」。
- brain server / MCP / Python brain——Orbit 自己就是 brain。

## 和上游同步

Freefall 上游每天都在提交修复。动本功能相关代码前先同步：

```sh
cd references/freefall && git fetch --depth 1 origin main && git checkout FETCH_HEAD
git diff --stat <旧 pin> FETCH_HEAD
```

重点读 `src/freefall/safety/gate.py`（拒绝规则）、`act/interrupt.py`（打断）、`brain/loop.py`（流式去重）、`app/Sources/FreefallClient/UI/Overlay.swift`（浮层）、`FreefallCore/CommandBox.swift`（几何）的 diff，把新规则合进对应模块。

## 验证

```sh
bun test tests/companion-intents.test.ts tests/companion-geometry.test.ts tests/companion-bridge.test.ts tests/companion-engine.test.ts tests/computer-use-typed-text.test.ts
bun run test:ui            # 含 src/companion/Companion.test.tsx 与 src/features/companion/controller.test.ts
cd src-tauri && cargo test --lib companion:: ; cargo test --lib killswitch::
bun run check && bun run test:unit && bun run test:ui && npx vite build && (cd src-tauri && cargo test --lib)
```

最后一行是本次交付时的全量门禁：check 通过、test:unit 1387/0、test:ui 588/0、vite build 产出 `dist/companion.html`、cargo 628/0。

## 未做

- 碰键鼠即暂停（见上，归属在驱动；除非驱动能报告自己的事件，否则不做）。
- 中文语音：Prism 现在只做英语，见 [VOICE_ARCHITECTURE.md](VOICE_ARCHITECTURE.md)。
- per-app notes（Freefall `app_notes.py`：按前台 app 注入、`<<<…(untrusted)>>>` 围栏、10×5×200 字上限）。
- 六个时钟落 JSONL 与 `replay`（现在只在状态里带每步两项）。
- Esc×2 的真机验证：tap 的创建、权限提示与回调只能在一台开了 Input Monitoring 的 Mac 上手动验证；单测覆盖的是 `EscapeTracker` 与状态查询。

## 顺带修掉的环境问题

- `shadow_v3.rs` 的合并依赖 `git merge-tree --merge-base`，而 Apple 命令行工具带的 git 是 2.39（2.40 才有这个选项），在这类机器上每次合并都读成 conflict。现在在用法错误时回退到经典三方 `read-tree -m` + `write-tree` / `ls-files -u`（`merge_tree_three_way`）。
- 在 Orbit 自己的会话里跑测试时，harness 导出的 `ORBIT_SHADOW_V3_SESSION_ID` / `ORBIT_SUBAGENT_ENTRY` 会泄漏进 bun 测试，把扩展切到别的路径；两个测试文件现在在加载模块前先清掉这些变量。
