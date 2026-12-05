# 性能：我们和 t3code 差在哪

这份文档只回答一个问题：t3code 是 Electron，Orbit 是 Tauri，为什么前者的手感
更好，以及在**不改视觉**的前提下我们已经做了什么、还差什么。

结论先说：**差异不在 WebView 引擎，在我们喂给引擎的形状。** Tauri 的 WKWebView
在滚动、合成、文本排版这些基础能力上不比 Chromium 差；差别在于 t3code 的界面
从来不把「一屏都放不下的东西」整块交给引擎。

## 1. t3code 做对的四件事

| 做法 | 位置 | 为什么有效 |
| --- | --- | --- |
| 消息列表虚拟化 | `apps/web/src/components/chat/MessagesTimeline.tsx`（`@legendapp/list`） | 只有视口附近的十几行在 DOM 里。几百轮会话的滚动、布局、命中测试全部是常数成本，跟会话长度无关 |
| 行身份稳定 + 增量派生 | `apps/web/src/components/chat/useTimelineRows.ts`（`useIncrementalTimelineRows` / `useStableRows`） | 流式更新只 patch 变化的那一行；`rows` 数组里没变的行还是同一个对象，`memo` 才有意义 |
| **不透明**窗口 | `apps/desktop/src/window/DesktopWindow.ts`（`backgroundColor`，无 `transparent`、无 vibrancy） | macOS 上不透明窗口能走「根层不透明」的合成快路；带 vibrancy 的窗口每一帧都要和桌面混合 |
| React Compiler + 增量 markdown | `vite.config.ts`（`oxc-transform-react`，lint 禁用 `useMemo/useCallback`）、`apps/web/src/markdown-incremental.ts` | 组件级自动记忆化，不再靠人肉 `memo`；流式 markdown 只解析新长出来的那段，已闭合的代码围栏不重解析 |

t3code 的 `AGENTS.md` 把这几条写成了硬约束：「no continuously repainting
animations; they peg the GPU on high-refresh displays」「lists being hard to
render」都是性能事故的常见根因。

## 2. 我们已经对齐的

- 增量 markdown 解析：`src/shared/lib/markdown/incremental.ts`（移植自 t3code）。
- 高亮不在流式期间跑：`src/components/CodeBlock.tsx` 的 `useSettled(180ms)`，
  shiki 走 Worker + LRU 缓存（`src/lib/highlight/`），t3code 同款策略。
- 流式提交按帧合并：`src/features/chat/ChatPane.tsx` 的 `useFrameStream`，后台
  连接按 100ms（`src/lib/rpc-core.ts`）。
- 分组对象、渲染对象、时间值三级缓存：`reuseGroups` + `groupViewCache` +
  `groupTimeCache`，保证流式帧只让「正在跑的那一组」换引用。
- 装饰动画不常驻：`GalaxyDotBackground` 在面板 0×0 或 `document.hidden` 时停
  循环；`GridReveal` 跑完就 `cancelAnimationFrame`，离屏用 IntersectionObserver
  暂停。
- 窄选择器订阅：全仓库没有 `useWorkspace()` 整体订阅；`statuses` 这类每 5 秒
  换引用的对象在订阅前先压成字符串（`extensionStatusLine`）。

## 3. 这一轮改的

1. **长会话按段挂载**（`ChatPane.tsx`）。超过 80 段（约 40 轮）的会话只挂最近
   40 段，顶部按钮每次往前放 40 段，展开时用 `scrollHeight` 差值把阅读位置补回
   去。这就是 t3code 虚拟列表要解决的问题的保守版本：不做逐项虚拟化（聊天行
   高度差异太大，闪进闪出风险高），只把「几百段的 DOM」变成「几十段」。
   窗口在挂载时判定一次，所以不会在阅读历史的中途抽掉上面的内容。
   `PromptOutline` 本来就是从 DOM 推导的，注释里写明了「分页或过滤时仍然正确」。
2. **性能降级开关真的生效了**。`perf-tier.ts` 写的是 `data-perf`，样式表读的是
   `[data-perf-tier="low"]`——低配档从上线起就是空转的。现在两个属性都写，并且
   低配档会停掉 shimmer、思考呼吸、工具转圈、打字点，也会撤掉 macOS 的 vibrancy
   （`appearance.ts`），退回不透明窗口。
3. **后台窗口不画**。`html[data-page-visible="false"] *` 这条规则一直存在，但没
   有人写过这个属性；现在 `installPageVisibility()` 在启动时挂上监听。切到别的
   应用后，装饰动画不再继续吃合成器。
4. **会话面每帧重渲时不再带着无关子树**：`TerminalDock`、`PromptOutline`、
   `TranscriptJumpToBottom` 加 `memo`（它们的 props 都是稳定的），空会话的
   `GalaxyDotBackground` 在低配档只画一帧。
5. **markdown 插件数组不再跟着每个 token 换引用**（`Markdown.tsx`）：把
   `source` 换成一个布尔值进依赖，`react-markdown` 不必每个 token 重建一次管线。

守卫：`tests/regression-guards.test.ts` 新增一条——样式表里所有
`html[data-*="…"]` 开关，必须在 TS 里有对应的写入，避免再出现「开关没人拨」。

## 4. 还没做，按收益排序

1. **滚动容器上的 `mask-image`**（`orbit-theme.css` 的
   `.transcript-composer-fade .agent-transcript`）。给滚动容器加 mask 在 WebKit
   上是很常见的滚动卡顿来源（掩码层要随滚动重算），而它只负责底部 2.5rem 的
   渐隐。**验证方法**：临时把这条规则改成 `mask-image: none`，滚动同一段长会话，
   对比 `perf-log` 的 150ms+ 停顿计数；确认有效再换成「wrapper 加 mask」或
   「底部渐隐覆盖层」，两种都能保住现在的观感。
2. **React Compiler**。t3code 全量启用并用 lint 禁止手写 `useMemo/useCallback`；
   我们的 `@vitejs/plugin-react` 目前没开 `babel-plugin-react-compiler`。开了之后
   所有组件的记忆化边界自动就位，人肉 `memo` 漏掉的地方（这一轮手工补了三处）
   会一起消失。风险中等：需要跑一遍 `bun run check` + 手动过一遍主流程。
3. **`ChangesPanel` 的每帧 diff 解析**已在第 7 节处理。
4. **流式提交频率**。现在是每帧一次（60/120fps）。超长回答（几十 KB）时每帧的
   markdown 渲染会逐渐逼近 16ms。t3code 用 `@tanstack/react-pacer` 的地方就是
   这类节流；我们可以在「活动消息超过 N 字符」时降到 ~30fps，视觉上几乎无感。

## 5. 怎么量，别靠感觉

```js
localStorage.setItem('pi-gui.perfLog', '1')   // 重启应用
localStorage.setItem('pi-gui.perfTier', 'low') // 对比低配档（可选）
```

`src/lib/perf-log.ts` 会在控制台报：发送 → 首帧耗时、150ms 以上的主线程停顿
（标注「流式中」）、每 10 秒的汇总。改前改后跑同一段会话（同一条长回答 + 一次
向上滚动），比较「停顿次数 / 最长停顿」，不要用肉眼记忆。

WKWebView 没有 longtask API，所以这里量的是 rAF 漂移——它等价于「用户看到的
掉帧」，比主线程耗时更接近手感。

## 6. 这一轮：先把「量」做出来，再拆掉常驻的渲染

### 6.1 运行时监控（`src/lib/perf-monitor.ts` + `src/components/PerfHud.tsx`）

以前只有一个可选的 `perf-log.ts`，而且它只在卡完之后往控制台打一行，没有帧率、
没有内存、没有「这次卡在哪个操作上」。现在的监控常驻（一个 rAF 回调，几帧算术），
`⌘⇧P` 打开 HUD 就能看到：

| 读数 | 含义 |
| --- | --- |
| `fps` / `frameMs` / `p95` | 最近一秒实际画了多少帧、帧间隔、95 分位 |
| jank / 停顿 / 卡死 | >120ms / >400ms / >1500ms 的帧，逐次记下「当时在哪个操作、哪个面板」 |
| 长任务 | 引擎自己的 `longtask`（CEF/Chromium 提供；WebKit 没有就退回 rAF 漂移） |
| 堆 / DOM | `performance.memory` 的 JS 堆 + DOM 节点数——**内存压力**比单帧慢更能解释「整机卡十几秒」 |
| 最近操作 | `switch-surface` / `open-session` / `load-history` / `paint:xxx` / `prefetch-session` 的耗时、掉帧数 |

控制台：`__orbitPerf.report()`（整份报告）、`__orbitPerf.reset()`、
`__orbitPerf.hud(true)`。HUD 的「复制报告」按钮给的就是同一份文本。

**自动降级**：可见状态下连续 5 秒低于刷新率 55%，**或**一次 ≥3s 的冻结、30 秒内
3 次 ≥400ms 的停顿，就把 `data-perf-degraded` 写到 `<html>`：停掉 shimmer / 呼吸 /
转圈 / 打字点，并把窗口底色压实。只降一次，重启恢复，
同时弹一条提示说明原因（否则「特效没了」看起来就像界面坏了）。

### 6.2 拆掉的常驻渲染

| 之前 | 现在 |
| --- | --- |
| 语音页常驻 → `Orb` 的 R3F 循环**永远** 60fps（看不见也一样） | `frameloop="never"` 暂停（保留 WebGL 上下文，切回去不重建），`dpr` 上限 2，低功耗 GL |
| `LiveWaveform` 未激活时仍每帧 `getBoundingClientRect()` + `requestAnimationFrame` | 尺寸走 ResizeObserver 缓存；没有新数据就**停循环** |
| 银河背景每 40ms 用 `CanvasPattern` 对整屏描一遍 6px 网格 | 网格层离屏画一次，每帧一次 `drawImage`；低配/降级/窗口失焦只画一帧就停 |
| 银河背景在 `pointermove` 里每次 `getBoundingClientRect()`（120Hz 强制布局） | 用布局时缓存的矩形；失焦/降级/离屏直接不处理 |
| 银河背景的主题观察者逐条重刷整块画布 | 合并到下一帧，最多刷一次 |
| 会话图片缓存「最多 120 条」→ 120 张 5MB 截图 ≈ 600MB JS 堆 | 按**字符预算**（24M 字符）+ 单图上限 6M 字符，超了丢最旧 |
| 历史图片以 base64 走 IPC（一张 5MB 截图 = 6.7MB JSON + 一份 UTF-16 副本） | 新增 `session_image_file`：Rust 落盘，`<img>` 走 asset 协议，IPC 只剩一条路径 |
| 活事件（`tool_execution_*` / `message_*`）里的截图永远是 base64，**整场会话都留在 transcript 里** | Rust 出口处把 `{type:image,data}` 改成 `{file}`：同一张图按内容哈希去重，写盘一次；手机仍然收到原样 base64 |
| `git diff` 每 2 秒起两个 git 进程（空闲也一样） | 连续 2 轮没变化后拉到 10 秒；聚焦/切回前台/收到 git 事件立刻恢复 |
| 底部渐隐的 `mask-image` 挂在滚动容器上 | 挂到不滚动的包裹层，滚动仍是纯位移 |
| 切标签时 `ChatPane` 重挂，长会话的 markdown 解析/布局在**同一帧**里跑完 | 首帧只画骨架，正文放到下一轮 task 的 `startTransition` 里（可中断、可让位给输入） |
| 会话列表 hover 直接读整份 JSONL + hydrate | 220ms 悬停意图 + 单飞队列（最多排 2 条），已有干净缓存直接跳过 |
| 同一条连接可能并发两次历史装载 | `loadMessages` / `primeProjection` 单飞；transcript 缓存 6 → 16 条 |

### 6.3 还没做 / 需要你决定

1. **React Compiler**（`babel-plugin-react-compiler`）仍未启用。

## 7. 会话与 Git 的本地性能基准

下表记录同一台 arm64 Mac 上、相同合成输入的配对测量。基线采用 `3c70251` 的被测函数，两版共用同一份输入和计时逻辑。前端使用 Node 24.16.0，预热后取 11 组样本，每组按单次操作折算。原生重命名使用优化编译的 `sessions.rs`，测量文件打开、查找父记录、追加和关闭，使用热文件缓存。单位为毫秒。

| 操作与输入 | 原 p50 | 现 p50 | 原 p95 | 现 p95 |
| --- | ---: | ---: | ---: | ---: |
| 重命名 32 MiB 会话，最后一条记录较短 | 22.238 | 0.02375 | 23.275 | 0.054 |
| 变更面板收到新的文字帧，历史包含 128 次约 16 KiB 的文件写入 | 17.3929 | 0.0043 | 17.7938 | 0.0045 |
| 1,500 条历史工具记录，交错处理 32 个工具更新和 32 个文字增量 | 8.5739 | 0.2880 | 8.7635 | 0.3128 |
| 构建 3,000 个同级包的 Git 变更目录树 | 30.7918 | 2.0198 | 56.2597 | 3.6232 |

重命名从末尾分块读取，找到最近一个有效 ID 就可以追加。通常只需读取最后 8 KiB。很长的末行或缺损的尾部会增加读取量。变更面板按不可变的工具调用对象和结果详情复用补丁，每帧仍需遍历调用列表。流式归约在一批事件中共用一份私有工具表，Git 变更树按目录路径索引后保留原有排序。

### 复测

```sh
bench_dir=$(mktemp -d)
bun build scripts/bench-workspace.ts --target=node --outfile="$bench_dir/workspace.mjs"
node "$bench_dir/workspace.mjs"
cargo test --manifest-path src-tauri/Cargo.toml --locked --release --lib bench_rename_large_session -- --ignored --nocapture
```

基准分别计量 Rust 文件操作和前端数据处理。运行时帧率和停顿可用第 6 节的 HUD 观察。

## 8. macOS 桌面冷启动到首次可输入

计时从父进程启动 Orbit 前开始。CEF 在活动工作区内找到可命中的聊天输入框，通过编辑器插入 `x`。探针确认 `input` 事件、输入框值和 React 渲染的草稿文字三者一致时停表。全程只编辑草稿。

本机为 arm64、macOS 14.5，使用 Orbit 1.0.83 工作树、同一份 Chromium Embedded Framework 151.3.24、Rust `dev` 构建和 Vite 生产资源。测试包通过 Tauri 内嵌协议提供页面，使用独立应用标识和后台窗口。每轮都启动新的原生进程，保留系统文件缓存。屏幕呈现、物理键盘输入和分发版的签名启动耗时需要在可见的发布包另行测量。

| 独立启动场景 | 完整配对 | 原 p50 | 现 p50 | 原 p95 | 现 p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 全新配置、空白会话 | 40 | 2,247 ms | 2,179 ms | 8,615 ms | 8,671 ms |
| 已有配置、空白会话 | 20 | 2,041 ms | 2,017 ms | 2,086 ms | 2,077 ms |
| 全新配置、zsh 初始化输出 1 MiB | 8 | 6,754 ms | 3,024 ms | — | — |

每对按照 AB、BA 交替排序。已有配置的两个版本各先启动一次，再复用各自的隔离目录。全新配置的两批分别有 24 和 16 对，p50 分别为 2,275 → 2,302 ms 和 2,149 → 2,062 ms。共享机器上原生启动波动较大，完整样本均计入表中。zsh 场景另有一次旧版尝试在 45 秒时超时，已记录在明细中。p95 取最近秩。 [逐对耗时（CSV）](benchmarks/desktop-startup-macos.csv)

- 全新配置从执行 HTML 页头到 React 确认首字，p50 从 **158.1 降到 134.2 ms**，p95 从 **323.5 降到 172.4 ms**。到达页头本身仍占约 2 秒，端到端长尾主要出现在这一段。
- 聊天入口的静态 JS 依赖从 2,793,376 减到 1,778,495 字节，首屏 CSS 从 868,738 减到 319,302 字节，均按生产资源原始字节计。桌面和手机按需装载整页与文件视图。xterm 随首个终端标签装载，语音画布首次打开后跨面板保留。Tailwind 只扫描两个入口及应用源码。
- 无缓存时，旧版等登录 shell 退出后才读取 stdout。初始化输出填满管道时两端相互等待，触发四秒超时。现在 shell 将 PATH 单独写入私有临时文件，父进程从 1 ms 开始检查退出状态。在 1 MiB 输出样本中，该步骤的 p50 从 4,022 降到 34 ms，普通全新配置从 30 降到 19 ms。

### 复现

在同一台 Mac 上使用同一个含匹配 CEF 框架的 Orbit 模板包。先保存基线，再在改后工作树保存第二个包。测试脚本只给临时构建加入探针和后台窗口配置。

```sh
trial=$(mktemp -d)
template=/Applications/Orbit.app
node node_modules/vite/bin/vite.js build --manifest --outDir "$trial/dist-A"
python3 scripts/bench-startup.py build "$trial/dist-A" "$trial/A.app" --template "$template"
# 在改后的工作树重复构建
node node_modules/vite/bin/vite.js build --manifest --outDir "$trial/dist-B"
python3 scripts/bench-startup.py build "$trial/dist-B" "$trial/B.app" --template "$template"
python3 scripts/bench-startup.py measure --runs 24 "$trial/A.app" "$trial/B.app" > "$trial/fresh.jsonl"
python3 scripts/bench-startup.py measure --reuse-profile --runs 20 "$trial/A.app" "$trial/B.app" > "$trial/returning.jsonl"
python3 scripts/bench-startup.py measure --noisy-login --runs 8 "$trial/A.app" "$trial/B.app" > "$trial/noisy.jsonl"
```
