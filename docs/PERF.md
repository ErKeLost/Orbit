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
- 流式提交按帧合并：`src/features/chat/useFrameStream.ts` 的 `useFrameStream`，后台
  连接按 100ms（`src/lib/rpc-core.ts`）。
- `transcriptLayout` 按消息快照缓存分组边界。流式文本更新沿用同一份边界，
  `ChatPane` 仅为当前窗口生成行，内容相同的行沿用上次渲染对象。
- 装饰动画不常驻：`GalaxyDotBackground` 在标签页隐藏、面板 0×0 或 `document.hidden` 时停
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

## 9. 2026-12：删掉没人用的东西，发布包按发布包优化

这一轮不加功能，只回答三个问题：哪些代码从来没被执行过、发布二进制有没有按发布
的标准编译、一个只在设置页出现的控件值不值得拖着 1.8 MB。

### 9.1 死代码：352 个没人引用的导出，1 个只有测试在用的组件

`tsc` 的 `noUnusedLocals` 看不见未使用的 `export`——`export` 关键字本身就让它
「被使用了」。用 oxc-parser 遍历 `src/`、`tests/`、`scripts/` 和 `src-tauri/resources`
的导入图（静态导入、re-export、namespace import、任意深度的 `import()`、
`new URL(…, import.meta.url)` 的 worker/worklet），再把名字在全仓库做整词匹配：

| 发现 | 处理 |
| --- | --- |
| 352 个导出在仓库任何地方都没有引用 | 从未被本文件用到的声明整个删除（函数、组件、类型）；本文件内部还在用的只去掉 `export` |
| `src/components/ui/mic-selector.tsx` 只有它自己的测试在导入 | 删除组件；`voice-audio-ownership.test.tsx` 只保留 `LiveWaveform` 那一条 |
| 156 个导出只有测试在导入 | 保留。为了单测而导出纯函数是有意的模式，守卫只报告不失败 |

合计 156 个文件、−328 行；四个 `tsc` 工程、oxlint、1147 条单测、372 条 UI 测试、
417 条 Rust 测试全部保持通过。

守卫：`bun run check:dead-exports`（`scripts/check-dead-exports.mjs`，已接进
`bun run check`，CI 跑的就是它）。它按同样的规则扫描，发现未被引用的导出就以非零
退出；`--list` 额外列出只有测试在用的导出。判定是**保守**的：名字在仓库任何地方
（含注释、Rust 源码）再出现一次就不算死，所以它漏报常见名字，但不误删。

### 9.2 发布配置：thin LTO + 单 codegen unit + 去掉调试信息

`Cargo.toml` 原来没有 `[profile.release]`，于是发布包一直在用 Cargo 的默认值——
那是为编译速度调的（`lto = false`、16 个 codegen unit、保留调试信息），对一跑就是
几小时的应用是错的取舍。现在是 `lto = "thin"`、`codegen-units = 1`、
`strip = "debuginfo"`（保留符号表，崩溃报告仍可符号化；`nm` 可见 20,670 个文本符号、
0 个调试 stab）。`panic` 保持 `unwind`：读线程、中继线程里的一次 panic 不该变成整个
进程退出。

同一台 arm64 Mac、两份配置各从零构建：

| | 原 | 现 |
| --- | ---: | ---: |
| 发布二进制 `orbit` | 43.3 MB | **33.8 MB（−22%）** |
| 最终链接耗时 | 1 min 47 s | 6 min 31 s |

**启动实测（§9.5 的分段基准，同一台机、AB/BA 交替、各 10 轮已有配置）：**
debug 基准包 p50 **2,090 ms** → release 基准包 **1,491 ms（−29%）**。少掉的 600 ms
几乎全在「进程存在 → `run()` 第一行」那一段（1,426 → 854 ms）：macOS 在 exec 时
对 ad-hoc 签名的二进制做签名校验，耗时随主二进制体积走（120 MB → 34 MB）。
CEF 初始化那一段（479 → 467 ms）和页面那一段（150 → 144 ms）基本不变。

### 9.3 模型图标：1.9 MB 的 barrel 换成 493 KB 的纯 SVG 表

先更正一个误判：这一轮最初把 `dist/assets` 里那个 1,811,746 字节的 `es-*.js` 当成了
`antd`，并据此把设置页二维码换成 `uqr`、移除了 `antd` 这个直接依赖。用 sourcemap
一查，那个 chunk 其实是 **`@lobehub/icons` 的 barrel**（`ModelMeta.tsx` 里
`import("@lobehub/icons")` 取 `ModelIcon`）：629 个 lobehub 模块 + **139 个 `antd`
模块** + `antd-style` + `@rc-component/*` + `@ant-design/cssinjs` + `@babel/runtime`，
共 1,065 个模块。`@lobehub/icons` 自己依赖 `antd-style`，每个 provider 的
`index.js` 都会求值 Avatar / Combine / Text，把整套主题运行时拖进来——所以
`antd` 本来就在包里，二维码那点增量可以忽略；换 `uqr` 的收益是少一个直接依赖一个
UI 框架（`GeneralSettingsPage` 的两处二维码），**不是字节数**。

真正的修法在 `ModelIcon` 的用法上：它只是一张 103 条的表（模型 id 关键字 → 品牌图标，
首个命中为准），而 `components/Color.js` / `components/Mono.js` 是不碰 antd 的纯 SVG。
`scripts/sync-model-icons.mjs` 用 oxc-parser 读同一张 `es/features/modelConfig.js`，
生成 `src/components/modelIconCatalog.ts`（96 个品牌标记、同样的顺序与关键字语义，
`--check` 已接进 `bun run check`，lobehub 升级后漂移会让 CI 失败）。`ModelMeta.tsx`
改为懒加载这份表。同一棵树、`vite build --sourcemap` 统计模块：

| | 原（barrel） | 现（catalog） |
| --- | ---: | ---: |
| 模型图标 chunk | 1,921,118 B / 1,065 模块 | **492,970 B / 156 模块（−74%）** |
| 全包里的 antd / antd-style / @rc-component / cssinjs / @babel/runtime 模块 | 139 + … | **0** |

`@lobehub/icons` 仍是依赖（`ProviderLogo.tsx` 的供应商标记走的是同样的
`components/Color|Mono` 深路径）。匹配语义有测试钉住：`modelIconCatalog.test.tsx`
对比 `gpt-4o` / `claude-…` / `glm-4.6`（Z.ai 条目先于通用 `glm-`）/ `o3-mini` /
`text-embedding-3-small` 的首命中结果。

### 9.4 顺手修的一个边界：`localStorage` 满了会让会话装不上

项目 → 上次会话文件那张表在 `refresh()` 里写 `localStorage`，而 `setItem` 在配额用尽
或存储被禁用时会抛。以前这个异常从 `refresh()` 一路抛到 `loadMessages` 的 catch：
存储一满，每次打开会话都以一条红条收场。现在这张表解析一次后留在内存里（`route()`
对裸项目路径的每次请求原来都要 `JSON.parse` 一遍整张表），写失败只影响磁盘副本；
损坏的表（`null`、数组）当作空表。`tests/storage-resilience.test.ts` 用一个
`setItem` 必抛的 `localStorage` 复现，旧代码下失败。

### 9.5 冷启动的 2 秒到底花在哪（分段实测）

`scripts/bench-startup.py` 一直在记录分段，只是文档里只发表了总数。这是
ARCHITECTURE.md 第 4 节「下一次……细分原生进程启动、CEF 初始化到页面导航的耗时」
欠的那次测量。条件与第 8 节相同（arm64 Mac、同一份 CEF 151.3.24、后台窗口、
隔离 HOME、已有登录 PATH 缓存），debug 与 release 基准包 AB/BA 交替各 10 轮，p50
（逐轮明细：[desktop-startup-stages-2026-12.csv](benchmarks/desktop-startup-stages-2026-12.csv)）：

| 阶段 | 怎么量的 | debug | release |
| --- | --- | ---: | ---: |
| 进程存在 | `Popen` 返回 | 8 | 5 |
| **→ `run()` 第一行**（`[orbit] login PATH` 日志） | 进程 RSS 48 KB、0% CPU 地睡着 | **1,426** | **854** |
| → `window setup finished`（dyld 映射 318 MB 的 Chromium Embedded Framework、拉起 GPU / renderer / utility helper、建窗口；Orbit 自己的 `setup` 钩子占 170–240 ms） | 日志 | 479 | 467 |
| → 页面导航开始 | 探针 `originMs` | 33 | 31 |
| → HTML 页头 | `htmlMs` | 24 | 21 |
| → 模块求值完 | `bootMs − htmlMs` | 62 | 58 |
| → 编辑器可命中 | `acceptedMs − bootMs` | 42 | 43 |
| → React 提交草稿 | `commitMs − acceptedMs` | 22 | 23 |
| **合计** | | **2,090** | **1,491** |

两件事以前没被看见：

1. **七成时间在 Orbit 的第一行代码之前。** 进程一存在就在睡眠（48 KB 常驻、0% CPU），
   0.05–1.5 s 后才开始映射动态库，而且同一台机器上交替出现快慢两种。内核日志给出了
   答案：`…/X/ai.pi.gui.startup-benchmark.code_sign_clone/code_sign_clone.*/…` 和
   `AMFI: Launch Constraint Violation (not enforcing)`——这是 macOS 对 **ad-hoc 签名**
   可执行文件在 exec 时的签名校验（`code_sign_clone`）。它随主二进制体积走：release
   的 34 MB 比 debug 的 120 MB 少了 575 ms；剩下的 ~850 ms 对应 318 MB 的 CEF framework
   和固定开销。发布链路是刻意 ad-hoc 的（`scripts/tauri.mjs`：自签大会让 CI 上的
   `securityd` 挂住；`hardenedRuntime: false`），于是每个用户每次启动都在付这笔钱。
   **用一个真正的证书签名（发布的 Developer ID Application；本机开发用一个钥匙串里
   自签并信任的证书）是启动时间上最大的单项杠杆，预计再省 0.8 s 以上。** CI 上
   `securityd` 挂住是 CI 的问题，应该修在 CI，而不是让所有用户每次启动多等一秒。
2. **「CEF 初始化」是那 ~470 ms**：把 Chromium Embedded Framework（318 MB）映射进来、
   起浏览器 / GPU / 渲染 / 工具四类 helper 进程、建原生窗口。这是桌面端用 CEF 而不是
   系统 WebView 的代价，换来的是右侧浏览器栏的原生 Chromium 子视图（`BROWSER_USE.md`）。
   Orbit 自己能动的只有 `setup` 钩子里那 170–240 ms。
3. 页面本身只占 ~150 ms，和第 8 节一致：HTML 21 ms、模块 58 ms、编辑器 43 ms、
   React 提交 23 ms。登录 PATH 探测 19 ms（无缓存）或 0 ms（有缓存）——缓存是生效
   的，它从来不是那 2 秒的一部分。
4. **「CEF 初始化 + setup」那 ~470 ms 里，Orbit 自己的 `setup` 钩子占了 160–290 ms，
   而其中几乎全部是一个 HTTP 客户端。** `setup` 现在把每一步的耗时跟总数一起打出来
   （`[orbit] window setup finished in 2ms [log 0ms, hosts 0ms, dingtalk 0ms, douyin 0ms,
   plugins 0ms, cdp 1ms, media 0ms]`）；改之前 `dingtalk` 那一步是 162–291 ms：
   `dingtalk::attach` → `hindsight::Client::new` 里 `ureq::AgentBuilder::build()` 会
   立起整套 TLS（rustls + `native-certs` 读系统钥匙串），而这个客户端只跟
   `http://127.0.0.1:9077` 说话，钉钉功能默认还是关的。改成 `OnceLock` 在第一次请求时
   再建（`rime.rs` / `voice_gate.rs` 早就是这个写法）。同机 AB/BA 各 10 轮，debug
   基准包：path→host **464 → 299 ms（−165 ms，−36%）**，总 2,069 → 1,947 ms；release
   基准包按同样比例约 1,491 → ~1,330 ms。CEF 本体只剩 ~250 ms（映射 318 MB
   framework、起 GPU / 渲染 / 工具 helper、建窗口），这部分是 Chromium 进程模型决定的：
   没有 renderer 就没有页面，没有页面就没有东西可点，**不能推迟到用户点击时再做**。
   逐轮明细：[desktop-startup-setup-hook-2026-12.csv](benchmarks/desktop-startup-setup-hook-2026-12.csv)。

复现：`python3 scripts/bench-startup.py build dist work/bench/Dev.app` 然后
`measure --reuse-profile --runs 10 work/bench/Dev.app`；release 基准包要把同一个
example 用 `--release` 编出来（`build()` 写死了 `debug/examples`，见本轮的做法：
复制脚本、把 `cargo build` 改成 `--release`、把拷贝路径的 `debug` 换成 `release`）。
慢/快交替那 0.05–1.5 s 用 `log show --predicate 'process == "kernel"'` 看
`code_sign_clone` 与 `AMFI` 行即可确认。

### 9.6 还没做

- 用真正的证书签名 macOS 包（§9.5 第 1 条）。
- `@iconify-json/fluent-color` 整套 1.84 MB 只为一个 `fluentColorLoading`（`Icon.tsx`
  已经是按需加载，不进首屏）。要省的是 agent 头像那一次；换成内联 SVG 或单独的
  图标子集即可。
- 第 4 节的 React Compiler 仍未启用。
- `src-tauri/target/debug` 在本机长到了 76.7 GiB（`cargo clean --profile dev` 实测
  删掉的量，含 APFS 克隆），磁盘一度 100% 满。磁盘满会让 `cargo` 以
  "No space left on device" 失败，也会让应用自己写不下会话文件。`cargo sweep`
  或定期 `cargo clean`。


## 10. 冷启动导航与流式更新（2026-12-07）

生产前端的点击对照使用全新 Chromium 页面和延迟返回的桌面运行环境。设置页可见后才放行初始化。修改前设置消失并回到聊天，修改后仍停在设置。工作区控制器另有回归，覆盖 A 的连接未就绪时选择 B 再返回 A，以及旧分屏请求在别的工作区打开后才完成。

| 同机对照 | 修改前 | 修改后 |
| --- | ---: | ---: |
| 5,000 轮历史，读取输入框当前任务计划，每次调用中位数 | 70.06 µs | 0.16 µs |
| 同一会话，归约一条文本增量并读取计划，每次调用中位数 | 95.59 µs | 8.17 µs |
| 10,000 条已保存会话和 8 条运行中会话，按路径取标题行，中位数 | 2.4973 ms | 0.0156 ms |
| 50 次只改变正文的流式更新，React Profiler 记录的标题栏提交数 | 50 | 0 |

计划查询和归约使用合成会话，每种输入预热后取 9 组、每组 300 次的中位数。将同一份 `scripts/bench-transcript.ts` 分别放在基线与当前工作树，用 Bun 执行即可对照。标题查找用 `bun scripts/bench-workspace.ts`，在同一份按最近活动排序的列表上轮换 17 个路径。标题栏的行为验证在 `src/features/shell/tabs/TitleBar.test.tsx`。

桌面冷启动使用 `scripts/bench-startup.py`。计时从创建 macOS 进程开始，到编辑器收到首次输入、React 提交高亮结束。两份生产前端使用相同版本的调试原生宿主和 CEF，每次启动创建独立用户配置，按 AB、BA 交替运行以减少顺序影响。

两版各启动 12 次，中位数从 1,869.8 ms 到 1,851.5 ms，相差约 1%。同机还有构建和测试任务，样本波动较大。按最近秩计算的 P95 在这个样本量下就是最大值，分别为 9,980.9 ms 和 7,683.8 ms。这个结果不足以判断冷启动有稳定提速。[24 次启动的分段耗时](benchmarks/desktop-startup-navigation-2026-12.csv)
