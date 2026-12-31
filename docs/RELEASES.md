# Desktop releases

Pushing a `v*` tag starts the `Release Orbit` GitHub Actions workflow. It
publishes Apple Silicon macOS, Linux x86_64, Windows, and Android ARM64. Intel Mac packages are paused.
artifacts, then uploads `latest.json` for the desktop updater. The workflow
creates one draft before parallel platform jobs start and checks every package
and updater platform before publishing it.

## v1.0.193

- **输入框四季装饰（[`seasons/`](src/features/chat/seasons)、[`ComposerPrimitives.tsx`](src/features/chat/ComposerPrimitives.tsx)、[`AppearancePage.tsx`](src/features/settings/AppearancePage.tsx)）**：新会话首页的输入框上边缘随季节长出东西，所有季节都是「边上一样东西 + 几个会动的 + 框基本不动」，全部 `pointer-events: none`。
  - **冬**：SVG 雪盖严格沿 bezel 的 24px 圆角走、两端顺着圆角收薄，冰锥只在角上；玻璃卡两下角 + 右上角一层淡淡的霜花；稀疏柔焦的雪。
  - **春**：左右两片三层草地（后面高花、中间中等花、前面一整层草和叶子，共 56 株，确定性布局），每株根部锚在边缘上各自摇摆；藤蔓垂进框里；蜂蝶在上面飞；玻璃顶边一排露珠闪光。
  - **夏**：和雪盖对称的「水盖」——半透明浅青的一层水沿圆角盖在边上，表面微波浪 + 白色顶脊 + 几道流动闪光；框里只留一点水色和紧贴水面下的三条小鱼。
  - **秋**：26 片单叶散落在边上（左右两堆、中间几片，红 / 橙 / 黄），落叶打着旋往下落。
  - **交互**（[`seasonBus.ts`](src/features/chat/seasons/seasonBus.ts)）：打字时花草轻抖、发送时起一阵风（花弯腰、叶吹散、蜂群和小鱼惊散）、鼠标划过输入框花草往反方向躲、聚焦时摆幅放大；贴底（会话中）只留静态装饰不开粒子。
  - **设置**：外观 → 输入框 → 季节装饰，跟随季节（北半球日历）/ 春 / 夏 / 秋 / 冬 / 关闭；`?season=spring` 可临时覆盖。首页标题按季节给装饰让位。
  - **实现**：three.js 原生场景（[`seasonScene.ts`](src/features/chat/seasons/seasonScene.ts)），相机为 y 向下的翻转投影——所有材质 `DoubleSide`、面片贴图 `flipY=false`，否则整个平面会被背面剔除或贴图倒置；SVG 雪盖 / 水盖按实测宽度生成路径。素材是 Seedream 生成的黑底写实单体，[`scripts/season-key-assets.mjs`](scripts/season-key-assets.mjs) 按亮度阈值抠成 alpha PNG（共 1.2MB）。
- **Composer 支持多条引用（[`quoteStore.ts`](src/features/chat/quoteStore.ts)、[`quote.ts`](src/features/chat/quote.ts)、[`QuoteCard.tsx`](src/features/chat/QuoteCard.tsx)、[`TranscriptSelectionMenu.tsx`](src/features/chat/TranscriptSelectionMenu.tsx)）**：引用从单条扩成多条——`setQuotes` / `useQuotes` / `removeQuote` / `addQuoteToActive`，发送时 `encodeQuotes` 合并进消息、失败时整组放回；选区菜单与 Transcript 的引用卡片同步支持多条。

## v1.0.192

- **聊天流式输出两处修正（[`Transcript.tsx`](src/features/chat/Transcript.tsx)、[`markdown.css`](src/styles/markdown.css)、[`orbit.css`](src/styles/orbit.css)）**：
  - **思考阶段图标常驻**：`PhaseIcon` 此前对 `think` 阶段返回 `null`，「已思考 / 正在思考」行的图标位平时为空、只有 hover 时才浮出展开箭头；现在改为显示 `Brain` 图标，与编辑 / 搜索 / 运行等阶段一致——平时常驻，hover 时切换为箭头。
  - **移除流式末尾的呼吸光标**：删掉 `.chat-markdown[data-streaming] …::after` 伪元素光标、`@keyframes orbit-stream-caret` 及低配 / 减少动效下的对应覆盖；新段落上浮淡入、逐词淡入与思考中的文字脉动保持不变。

## v1.0.191

- **用户沟通规范逐条对齐 Codex 的 system prompt（[`steering.ts`](src-tauri/resources/steering.ts)）**：
  - **开场白（Preamble）**：调用工具前先发 1–2 句简短开场白说明接下来要做什么；相关动作合并成一个开场白而不是每条单独说，用开场白承接前文串起已做的事；琐碎读取（如 `cat` 单个文件）不加；附 8 条示例。
  - **进度更新**：多工具调用 / 多步骤的长任务按合理间隔用一两句话回顾做到哪了、接下来去哪；写大文件等可能让用户等待的操作前，必须先告知在做什么、为什么。
  - **性格与语气**：简洁、直接、友好，始终让用户清楚知道正在进行的动作，不带多余细节；单个简单动作或确认可跳过格式直接回答。
  - 逐条对应 Codex `codex-rs/protocol/src/prompts/base_instructions/default.md` 第 15、31–48、173–179 行；替换掉此前 Orbit 自写的「开始任务 / 执行过程中 / 阶段完成…」分段模板与「不要逐个播报 Tool Call」「汇报之后必须继续 Agent Loop」规则；`STEERING_GUIDELINE`（插话先回应再继续）保持不变。

## v1.0.190

- **桌面更新改为后台静默下载，「新版本就绪，重启打开」（[`desktop-update.ts`](src/lib/desktop-update.ts)、[`UpdateChecker.tsx`](src/components/UpdateChecker.tsx)、[`UpdateReadyBanner.tsx`](src/components/UpdateReadyBanner.tsx)、[`ProjectRail.tsx`](src/features/shell/project/ProjectRail.tsx)、[`GeneralSettingsPage.tsx`](src/features/settings/pages/GeneralSettingsPage.tsx)）**：
  - **发现即下载，不再等人点**：启动 / 聚焦窗口 / 联网 / 页面可见时检查到新版本，立刻在后台下载安装包，不弹通知、不打断任务；侧栏底部入口实时显示「正在下载更新 37%」，下载完成后变成「点击重启以更新」。
  - **顶部就绪浮条**：下载完成后工作区顶部居中浮出胶囊提示「新版本 x.y.z 已就绪，重启打开」，带「重启」和关闭；关闭只是收起浮条，侧栏入口仍可随时重启。点「重启」才真正安装并重启——有 agent 任务正在运行时先弹确认，避免误杀；安装失败时安装包仍保留，再点一次即可。
  - **失败回退与重试**：后台下载失败自动回退为原来的「发现 Orbit x」通知（带「更新并重启」手动更新），之后每 30 分钟静默重试一次，不再每次聚焦窗口都重试；同一版本重复检查时复用已下载的包，出现更新版本则释放旧包。
  - **设置 → 更新**：新增「后台下载更新」开关（默认开启，关闭即回到「只提醒、手动更新」）；「检查更新」现在会播报下载进度，就绪后提供「重启」。
  - **测试**：状态机 13 项（同版本复用已下载的包、新版本接管并释放旧包、整百分比进度、失败回退与重试、安装失败保留安装包等）+ 浮条 4 项组件测试。
  - **版本号跳过 v1.0.189**：该版本（冬日雪景）曾于 12-25 短暂对外发布后撤回；已升到 1.0.189 的用户需要更高的版本号才能收到本次更新。

## v1.0.188

- **钉钉人性化同事沟通、群内反思直通自进化、大体积会话无损轮转与二八定律（80/20）引擎重构（[`record.rs`](src-tauri/src/channels/record.rs)、[`engine.rs`](src-tauri/src/dingtalk/engine.rs)、[`policy.rs`](src-tauri/src/dingtalk/engine/policy.rs)、[`outbound.rs`](src-tauri/src/dingtalk/engine/outbound.rs)、[`mr_follow_up.rs`](src-tauri/src/dingtalk/engine/mr_follow_up.rs)、[`evolution.rs`](src-tauri/src/dingtalk/engine/evolution.rs)、[`session_router.rs`](src-tauri/src/dingtalk/engine/session_router.rs)、[`draft_context.rs`](src-tauri/src/dingtalk/draft_context.rs)、[`channel-context.ts`](src-tauri/resources/channel-context.ts)、[`session-guard.ts`](src-tauri/resources/session-guard.ts)、[`dingtalk-reply.ts`](src-tauri/resources/dingtalk-reply.ts)、[`activeSessions.ts`](src/features/dingtalk/model/activeSessions.ts)、[`draft.ts`](src/features/dingtalk/model/draft.ts)、[`channelRuntime.ts`](src/features/channels/channelRuntime.ts)、[`useDingtalkBridge.ts`](src/features/dingtalk/useDingtalkBridge.ts)）**：
  - **去技术黑话的大白话沟通与重复提问自动合并**：全面升级路由、起草、中途回复与兜底受理回执提示词，面向非技术同事使用日常自然口吻沟通，并在 Rust 路由层增加 `sanitize_router_ack` 确定性拦截「另开会话 / 工作树 / steer / 同步进正在」等内部词；同群同发送人连续重复发送的相同纯文本问题（在途及回复后 20s 窗口内）自动合并去重，不再发两遍回执或重复回答；新增 `ack_message_id` 回声过滤并在群聊上下文将机器人历史回复明确标注为 `我（数字员工回复）`。
  - **群内反思闭环自进化与后台无头会话防卡死**：在 `dingtalk_reply` 工具新增 `evolveLesson` 参数、起草协议新增 `EVOLVE_LESSON:` 表头，直通 Rust `Core::evolve_from_reflection`——无论是在运行中开发会话被 `steer` 批评要求反思，还是在群聊定规矩，除立即纠正当前任务外，还会自动抽取插话链与实时工具回执原位融合升级双层自进化 Skill（`routingHint` + `instructions`，本人及 `lead_senders` 自动激活生效）；同时在 `channel-context.ts` 与 `session-guard.ts` 硬拦截桌面专属 `question` 弹窗工具，彻底根治后台无头会话因弹交互框无人点击而静默挂起十余小时的问题。
  - **1.5MB 群会话无损自动轮转、真人配额分层与 MR 跟进降噪**：群共享起草会话 JSONL 超过 **1.5MB** 且空闲时在 `claim_frontend` 自动无损轮转新会话（4 层长期记忆与团队事实 100% 保留），消除跨周数 MB 长会话拖慢首响延迟与陈旧上下文污染；默认每小时自动回复上限提升至 30 条，本人及 `lead_senders` 真人对话享 60 条/小时保底配额；`mr_follow_up.rs` 对 `opened` 状态下常规补推 commit 引发的 `CI created/running/未知/success` 仅静默更新本地台账（不刷群、不占回复配额），仅在 `merged/closed`、CI 红灯/恢复绿灯或出现新评审评论时通知群聊，并在工作台账注入 `MR已合并/已关闭/待合并` 实时状态与跨群未完结任务 `openWork`。
  - **按二八定律清理兼容债与拆分核心引擎**：在 `Record` 收口新旧两代工作树任务字段访问反腐层（`root_task_id`、`primary_task_cwd`、`primary_task_branch`、`active_session_path`、`has_verified_delivery`），消灭散落各模块的 `dev_task` vs `task_workspaces` 双轨分支；从 `engine.rs` 独立拆出统一身份策略与会话治理模块 `policy.rs` 及出站安全投递模块 `outbound.rs`（`engine.rs` 净减 ~730 行）。

## v1.0.187

- **钉钉双向全媒体收发闭环：图片原生内联预览、视频录屏、音频与普通文件（[`dws.rs`](src-tauri/src/dingtalk/dws.rs)、[`engine.rs`](src-tauri/src/dingtalk/engine.rs)、[`event.rs`](src-tauri/src/dingtalk/event.rs)、[`files.rs`](src-tauri/src/dingtalk/engine/files.rs)、[`session_router.rs`](src-tauri/src/dingtalk/engine/session_router.rs)、[`dingtalk-reply.ts`](src-tauri/resources/dingtalk-reply.ts)、[`draft.ts`](src/features/dingtalk/model/draft.ts)、[`channelRuntime.ts`](src/features/channels/channelRuntime.ts)、[`ChannelInbox.tsx`](src/features/channels/ChannelInbox.tsx)）**：
  - **入站补齐视频与语音自动下载**：`event.rs` 识别 `[视频消息]`、`[小视频]`、`[视频]`、`[语音消息]`、`[音频]` 及引用视频/语音消息并归一为 `[附件]` 触发自动下载，单文件上限放宽至 **50MB**（总预算 80MB）以便直接接收实机录屏。
  - **出站按类型原生发送**：图片（`.png`/`.jpg`/`.webp`/`.gif`）自动走 `--markdown=![alt](<文件名>)` 渲染原生内联大图预览（兼容中文/空格/括号文件名）；视频（`.mp4`/`.mov`/`.webm` 等）走 `--msg-type video --file=`（单文件上限 **50MB**，上传超时 180s）；音频走 `--msg-type audio`；其余文档走 `--msg-type file`。
  - **起草/开发自动交付与 `dingtalk_reply` 中途回复全打通**：支持 `ATTACH:` 表头与 `dingtalk_reply({ files })` 随回复自动发图/发录屏；新增 Rust `validate_agent_uploads` 路径白名单（仅限绑定项目、任务 Worktree、Orbit 数据目录与 `/tmp`）并硬拦截 `.env`/`.pem`/`.key`/`.git/` 等敏感文件；手动确认模式与 `needs_you` 自动把待发附件回显到收件箱卡片供增删确认。

## v1.0.186

- **钉钉全链路即时反馈闭环、跨轮路由隔离与 MR 跟进去重（[`engine.rs`](src-tauri/src/dingtalk/engine.rs)、[`mr_follow_up.rs`](src-tauri/src/dingtalk/engine/mr_follow_up.rs)、[`session_router.rs`](src-tauri/src/dingtalk/engine/session_router.rs)、[`dingtalk-reply.ts`](src-tauri/resources/dingtalk-reply.ts)、[`activeSessions.ts`](src/features/dingtalk/model/activeSessions.ts)、[`draft.ts`](src/features/dingtalk/model/draft.ts)、[`channelRuntime.ts`](src/features/channels/channelRuntime.ts)、[`useDingtalkBridge.ts`](src/features/dingtalk/useDingtalkBridge.ts)）**：
  - **绝不让群友干等——非终态即时受理回执（`dingtalk_send_ack`）**：
    - `develop`、`continue_task`、`retry_mr` 起草阶段新增 `ACK:` 表头（缺省自动补自然回执），通过基线核验进入工作树瞬间 **0 延迟**同步发一句自然受理回执给群友，不改变记录的 `RUNNING` 状态且独立幂等键 `orbit-dingtalk-ack-{id}`，每条记录至多发出一次，且严格遵守群自动模式、自动开发开关、脱敏与限流闸门。
    - 实时 `steer` 与并行/慢速 `new_session` 新增自适应即时回执（路由模型在同一轮 JSON 中直接产出 `ack`，零额外延迟）：目标会话 6 秒内快速调用 `dingtalk_reply` 或 `handoff` 时自动取消定时器零重复零误报；目标正忙于长耗时工具调用（单测/编译/录屏）时在 6 秒自动发出自然回执稳住用户，稍后仍可正常通过 `dingtalk_reply` 补充具体进展。
  - **根治长期复用起草会话跨轮串读与空头承诺**：
    - 起草/开发 `sendPrompt` 前记录 `turnBaseMessageCount`，`extractLiveProgress` 严格只提取当前轮次输出与工具调用，彻底杜绝把上一轮已结束话题的旧结论串进路由器引发错配 `steer`。
    - `dingtalk_reply` 新增原生 `action: "handoff"` 主动退回机制：运行中会话发现插话是另一件独立事项或需另开开发单时，不再空口承诺「查完就开单」，而是立即退回队列、排除当前会话防路由回环并秒开独立会话真实受理。
  - **彻底消除 GitLab MR 跟进重复推送**：
    - 按 `(conversation_id, mr_url, fingerprint)` 跨记录去重（兼容旧格式事件键），同 MR 续做记录（`task_origin_id`）自动由原主任务统一轮询并同步状态（续做新开不同 MR 仍独立跟进），同时加固无工具总结提示词防止输出工具调用标记。

## v1.0.185

- **多目录项目 Worktree 根治幽灵会话、单任务懒检出与自动回收（[`session_worktrees.rs`](src-tauri/src/session_worktrees.rs)、[`sessions.rs`](src-tauri/src/sessions.rs)、[`tasks.rs`](src-tauri/src/dingtalk/engine/tasks.rs)、[`development.rs`](src-tauri/src/dingtalk/development.rs)、[`draft.ts`](src/features/dingtalk/model/draft.ts)、[`channelRuntime.ts`](src/features/channels/channelRuntime.ts)）**：
  - **彻底消除附加仓 `(no messages)` 幽灵会话**：为 `SessionWorktree` 与 `SetupOptions` 增加 `attached` 标记；多目录任务中只有主开发仓生成独立会话 `.jsonl`，挂载的附加仓 Worktree 不再创建空会话文件，且 `list_project_sessions` 自动过滤 `attached` 附属工作树。
  - **单任务 `develop` / `propose_plan` 支持 `ROOTS:` 按需懒检出**：起草阶段可通过 `ROOTS:` 指定实际需要改代码的仓库，仅对目标仓切出独立 Worktree，其余附加仓以 `reference_only: true` 原样挂载供读取参考，不再无脑全仓建分支与工作树。
  - **收尾自动回收未改动附加 Worktree**：新增 `prune_if_untouched`，自动开发结束时对 0 提交、0 改动且未重命名分支的附加仓 Worktree 自动清理工作树、元数据与临时 `orbit/<uuid>` 分支；有实际改动的附加仓完整保留。

## v1.0.184

- **钉钉零正则跨群实时消息路由、进行中会话 `steer` 插话与中途回复闭环（[`session_router.rs`](src-tauri/src/dingtalk/engine/session_router.rs)、[`dingtalk-reply.ts`](src-tauri/resources/dingtalk-reply.ts)、[`activeSessions.ts`](src/features/dingtalk/model/activeSessions.ts)、[`channelRuntime.ts`](src/features/channels/channelRuntime.ts)、[`useDingtalkBridge.ts`](src/features/dingtalk/useDingtalkBridge.ts)、[`DingtalkSettingsPage.tsx`](src/features/settings/pages/DingtalkSettingsPage.tsx)）**：
  - **解除排队阻塞与全生命周期零盲区**：将长耗时独立 Worktree 开发与起草并发槽、群 `busy` 锁彻底解耦；起草准备、起草流式、起草转开发建 Worktree 准备窗口以及开发流式全过程持续登记在跨群活跃会话表中，新消息到达立刻认领路由，不再被卡死在「排队中」。
  - **独立「消息路由模型」纯 LLM 跨群路由**：设置页新增独立「消息路由模型」选择器（支持搜索与思考强度，留空默认复用主模型低思考强度）；有进行中钉钉会话时调用轻量无工具单轮推理，结合各进行中起草/开发会话的实时进度纯语义决定 `steer` 插入目标会话或直接新开独立会话起草分析（同时注入跨群实时进展）。
  - **原生 `dingtalk_reply` 中途回复工具与双兜底**：新增受控 `dingtalk_reply` Pi 扩展工具（仅钉钉会话启用，经无弹窗内部 `orbit:dingtalk-reply` 回执桥接与 Rust 安全闸门校权），支持正在起草或正在开发的会话在不中断主任务的前提下按来源群跨群中途直接发送或落草稿；附带 `isStreaming` 竞态核验与 `agent_settled` 未回复自动释放重排双兜底。
- **钉钉「需要你本人 / 仅在 Orbit 中处理」卡片补齐手动编辑与发送能力（[`autoDevelopment.ts`](src/features/dingtalk/model/autoDevelopment.ts)、[`tasks.rs`](src-tauri/src/dingtalk/engine/tasks.rs)、[`engine.rs`](src-tauri/src/dingtalk/engine.rs)、[`ChannelInbox.tsx`](src/features/channels/ChannelInbox.tsx)）**：
  - 自动开发结束时若模型输出完整正文但把握值或格式有告警（如拼写误差导致不自动发送），保留可编辑草稿而非清空并锁死 `orbitOnly`；Rust 与收件箱卡片对 `orbitOnly` 待处理记录同步提供「手动回复并发送」入口（自动发送仍严格拦截）。
- **Intelligent UI 与子 Agent 体验升级（[`src/features/iui/`](src/features/iui)、[`Markdown.tsx`](src/components/Markdown.tsx)、[`SubagentSessionView.tsx`](src/features/shell/files/SubagentSessionView.tsx)、[`runtime.ts`](src-tauri/resources/subagents/runtime.ts)）**：
  - Intelligent UI 控件接入 shadcn Base UI 原生组件体系，优化 Markdown UI 围栏拆分渲染，并修复子 Agent 流式思考与正文切换时的残留问题。

## v1.0.183

- **钉钉群聊路由与基线分支决策彻底去硬编码词表、严格尊重「全部工具」配置（[`draft.ts`](src/features/dingtalk/model/draft.ts)、[`useDingtalkBridge.ts`](src/features/dingtalk/useDingtalkBridge.ts)、[`channelRuntime.ts`](src/features/channels/channelRuntime.ts)、[`channelTools.ts`](src/features/channels/channelTools.ts)、[`base_branch.rs`](src-tauri/src/dingtalk/engine/base_branch.rs)）**：
  - **彻底删除硬编码复盘正则**：移除 `isRetrospectiveRequest` 与 `isChangeExplanationRequest` 写死正则及 `retrospective` 强截断路由，不再因消息出现「沉淀/复盘/总结」等词而擅自把已配置「全部工具」的群锁成只读。
  - **全量工具恢复**：`widenConfiguredTools` 在快照未就绪时主动拉取 `/gui-tools`，并将全部可用工具（含 `bash`、`edit`、`write`、`git_archaeology`、`web_search`、`spawn_agent`、MCP 等）完整补回，不再仅恢复 8 个基础工具；同时更新全工具系统提示词，明确调研分析可自由使用工具、实际改代码提 MR 走 `develop` 独立工作树。
  - **基线分支零中文词表化**：删除 `base_branch.rs` 中的 `has_default_cue`、`mentions_release_cue` 与 `text_cares_about_branch` 中文启发式词表，完全基于确定性 Git 真实分支、群显式配置与权威事实进行核验与回退，不再因口语提到「线上」「发版」误卡确认框。

## v1.0.182

- **钉钉沉淀闭环升级：准入门禁 + 上线前 A/B 回归 Eval + 线上效用记分卡（[`eval.rs`](src-tauri/src/dingtalk/engine/eval.rs)、[`evolution.rs`](src-tauri/src/dingtalk/engine/evolution.rs)、[`memory.rs`](src-tauri/src/dingtalk/memory.rs)、[`engine.rs`](src-tauri/src/dingtalk/engine.rs)、[`curateMemory.ts`](src/features/dingtalk/model/curateMemory.ts)、[`DingtalkSkillEvolution.tsx`](src/features/settings/pages/DingtalkSkillEvolution.tsx)）**：
  - **沉淀准入门禁**：复盘按信号价值排序（`群内纠偏` > `人工改稿` > `返工续做` > `常规交付`），常规无纠偏交付默认不硬凑 Skill；新建 Skill 与本群现有 Skill 重叠度 ≥ 85% 时自动拦截去重，并展示提示词字数增减（`deltaChars`）。
  - **上线前 A/B 回归 Eval**：对每条待确认 Skill 提案自动拉取「1 条事故原题 + 最多 5 条同群近期零改稿 Golden 历史用例」，并行跑 `Before vs After` 真实推理并由确定性判官按 0–10 分（动作、终稿对齐、分支/契约、安全排版）给出 `建议采用 / 需人工复核 / 存在退化` 结论与逐题明细；后台复盘后自动评测，设置页也支持一键手动重跑（`dingtalk_skill_eval`）。
  - **零额外 Token 线上效用追踪与退化预警**：按 Skill 版本自动归因注入次数、直出率、人工改稿、群内纠偏与返工次数；新版本问题率显著高于上一版时标红提示并支持一键回滚；项目记忆同步记录召回效用，在召回排序中对高频负反馈条目降权，并将效用标签透传给定时整理记忆流程。

## v1.0.181

- **钉钉自动开发工作树默认放开全部工具并支持原生子 Agent 等待（[`session-guard.ts`](src-tauri/resources/session-guard.ts)、[`autoDevelopment.ts`](src/features/dingtalk/model/autoDevelopment.ts)、[`draft.ts`](src/features/dingtalk/model/draft.ts)）**：
  - `worktree` 模式默认启用 Pi 注册的全部可用工具（含原生子 agent `spawn_agent` / `wait_agent`、浏览器、桌面操控、MCP、联网搜索等）且不做工具或路径拦截；只读群聊起草仍保持严格只读围栏。
  - 自动开发会话等待结算时监听 `gui-agents` 状态，避免子 Agent 仍在执行独立 Code Review 时主任务提前结束，并在提示词中引导使用原生 `spawn_agent`（禁止通过 `bash` 调外部 CLI）。
- **钉钉会话模型选择器升级为对话栏原生样式并支持 Effort 思考强度（[`DingtalkModelPicker.tsx`](src/features/settings/pages/DingtalkModelPicker.tsx)、[`DingtalkSettingsPage.tsx`](src/features/settings/pages/DingtalkSettingsPage.tsx)、[`sessionProvider.ts`](src/features/channels/sessionProvider.ts)、[`model.rs`](src-tauri/src/dingtalk/model.rs)、[`pi_session.rs`](src-tauri/src/pi_session.rs)）**：
  - 全链路新增 `sessionThinkingLevel` 持久化、RPC 会话切换 `set_thinking_level`（按模型支持档位自动 clamp）与后台纯文本起草 `--thinking` 透传。
  - 钉钉设置页合并原两行下拉为统一「会话模型与思考强度」选择器，直接复用对话栏 `ModelPicker` 的 `.composer-model-menu` 搜索分组弹层、`ModelLogo`、`context window` 副标题和底部像素星云大脑 `<EffortSlider />`。

## v1.0.180

- **本轮改动胶囊与文件列表浮层样式重构（[`TurnChanges.tsx`](src/features/chat/TurnChanges.tsx)）**：恢复居中紧凑单行胶囊（`w-fit`、`h-7`、`rounded-control`），去掉嵌套双边框并用 1px 细竖线分隔「文件改动统计」与「查看改动」；展开箭头与向上弹出方向对齐；文件列表浮层改为按内容自适应宽度（320–460px 并钳在容器宽内）与同心圆角（外 `rounded-lg` 12px / 内 `rounded-sm` 8px），单文件不再拉成大药丸；每行补齐原生 `FileTypeIcon` 文件图标、目录/文件名双层视觉区分，并支持点击外部或按 `Esc` 自动收起。

## v1.0.179

- **钉钉数字员工基线分支三层决策架构与防“假装已开单”闭环重构（[`base_branch.rs`](src-tauri/src/dingtalk/engine/base_branch.rs)、[`engine.rs`](src-tauri/src/dingtalk/engine.rs)、[`tasks.rs`](src-tauri/src/dingtalk/engine/tasks.rs)、[`draft_context.rs`](src-tauri/src/dingtalk/draft_context.rs)、[`draft.ts`](src/features/dingtalk/model/draft.ts)、[`channelRuntime.ts`](src/features/channels/channelRuntime.ts)、[`DevelopmentTask.tsx`](src/features/dingtalk/DevelopmentTask.tsx)）**：
  - **统一基线分支解析引擎（`Accepted` / `FallbackToDefault` / `NeedsConfirmation`）**：默认基线按「群绑定 `baseBranches` > 仓库真实存在的 `owner`/`lead` 权威 L2 主线事实 > `origin/HEAD`」自动解析；`owner`/`lead` 录入的发版与主线事实无需原文出现「发版/封版」关键词即可直接放行，同时支持近 4 小时待确认方案、唯一口语版本别名与同发送人近 30 分钟跨轮上下文；原文无分支意图而模型错猜未知分支时安全回退默认基线开工并留痕，仅在存在真实分支冲突/截断风险时拦截暂停。
  - **Orbit 收件箱一键选分支开工**：当基线确实存在冲突/歧义暂停在「仅在 Orbit 中处理」时，收件箱卡片直接渲染结构化候选分支按钮（`按 <分支> 开工`），点击携带人工确认标记直接切出 Worktree 并打开开发会话，彻底告别反复点「重新处理」死循环。
  - **杜绝“未开单却回复不重复开单”**：重新处理失败记录时自动保留 `lastError` 注入长会话提醒，`draft_context::work()` 将近 6 小时失败的 `orbit_only` 记录以 `开单失败（未执行）` 显式纳入 `【本群最近的工作】`，并在系统提示词中将台账钉死为开单唯一真相源。
  - **跨轮补图需求不丢失**：起草阶段收敛的需求要点独立持久化为内部字段 `taskBrief`（绝不外发钉钉），自动开发与手动点「交给 agent / 选分支开工」时均完整透传给开发会话。
- **CI 发布重试修复（[`release-retry.yml`](.github/workflows/release-retry.yml)）**：当某个平台因 GitHub runner 抢占取消导致 `Publish release` 缺失产物失败时，不再把下游 `Publish release=failure` 误判为平台构建损坏，确保自动重试能正常补跑缺失平台（如 Apple Silicon macOS）。

## v1.0.178

- **设计 token 体系重构：双层内嵌纸面壳层 + 同心圆角阶梯 + 统一交互态 / 阴影 token（[`tokens.css`](src/styles/tokens.css)、[`TOKENS.md`](docs/TOKENS.md)、[`orbit-theme.css`](src/styles/orbit-theme.css)、[`App.tsx`](src/App.tsx)）**：
  - **交互与高度 token**：新增 `--hover-bg` / `--hover-bg-strong` / `--active-bg` / `--active-border` / `--hover-border` / `--focus-ring` / `--keycap-bg` / `--bezel-*` 以及 `--shadow-card` / `--shadow-card-hover` / `--shadow-composer` / `--shadow-menu` / `--shadow-dialog`，深浅色、自定义强调色与工作区主题切换时都是运行时换值，组件里不再手写 `content/NN` 透明度。
  - **同心圆角阶梯**：keycap 6 → sm 8 → control 10 → lg 12 → card 14 → popover 16 → dialog / composer 20 → shell 24，遵循 `R_outer = R_inner + inset`；Popover 默认 `rounded-popover`、Modal `rounded-dialog`、Card / Group `rounded-card`。
  - **双层纸面**：外层 chrome（侧栏 + 标题栏 `--surface-sunken`）比内嵌舞台画布（`--surface-canvas`）深一档，浅色模式为 `#f7f7f7` 框住纯白画布；`ink-2` / `ink-3` 对比度调到 WCAG AA，浅色模式强调色压暗到 `hsl(211 84% 46%)`；动效时长 120 / 180 / 320ms。
  - **内嵌画布与全页面板**：工作台（会话、编辑器、终端、浏览器、产物）放进圆角描边的 `orbit-inset-canvas`；设置 / 收件箱 / 搜索 / 自动化这类全页面板改在 `orbit-fullpage-sheet` 中作为会话面的兄弟节点渲染，不再渲染进被隐藏的 `<section>`；窗口壁纸模式下两层都让开。
- **标题栏只显示真正打开的标签，切换不再闪动（[`TitleBar.tsx`](src/features/shell/tabs/TitleBar.tsx)、[`shellStore.ts`](src/features/shell/shellStore.ts)、[`use-workspace-tabs.ts`](src/features/shell/use-workspace-tabs.ts)、[`use-rail-sessions.ts`](src/features/shell/sessions/use-rail-sessions.ts)）**：标签条不再订阅磁盘会话列表，不再把历史会话整排灌进 header；React key 固定用 `workspace.id`，`sessionPath` 到位时 DOM 原位保留、不卸载重挂；已知标题在连接中就直接显示（不再先出脉冲条）；从空闲首页打开历史会话时先同步升格标签页（带 `sessionPath` 与标题）再 `switch_session`，杜绝切换完成后再换 id 导致整棵会话面重挂；复活且无缓存的旧标签页先置 loading 而不是闪一下空会话首页；右键「关闭其他 / 关闭右侧」改走批量关闭，只切一次面。
- **切会话零闪烁（[`ChatPane.tsx`](src/features/chat/ChatPane.tsx)、[`App.tsx`](src/App.tsx)）**：骨架屏延迟 140ms 再出现，加载态与正文态共用同一外层布局，底部 Composer 不再随加载切换卸载重挂；保活标签页按 id 排序渲染，切标签不再触发 `insertBefore()` 把 `scrollTop` 归零；只有同一会话、非加载态且刚发出新轮才判定为「发送」，打开只有一轮的历史会话不再误触发升起动画。
- **首页星空跟随主题色（[`galaxyDots.ts`](src/features/background/galaxyDots.ts)、[`GalaxyDotBackground.tsx`](src/features/background/GalaxyDotBackground.tsx)）**：新增 `theme` 模式，用实时强调色给点阵星云、星星、流星与扫光上色；浅色纸面用保色度的 gamma 加深 + 目标亮度校准（金色、薄荷、天蓝等亮色变成浓郁宝石色，近无彩色回落到墨色），深色面则柔和白化提亮；蓝色 / 紫色星云带用感知信号与暗色中心天空分离；首页不再强行钉在暗色主题。
- **输入框与侧栏重做（[`ComposerPrimitives.tsx`](src/features/chat/ComposerPrimitives.tsx)、[`Composer.tsx`](src/features/chat/Composer.tsx)、[`ProjectRail.tsx`](src/features/shell/project/ProjectRail.tsx)、[`CompactRail.tsx`](src/features/shell/rail/CompactRail.tsx)）**：Composer 改为 24px 双层 bezel 包 20px 卡片（`--shadow-composer`），工具按钮改为圆形 ghost 按钮、发送键改为强调色圆形；侧栏「新会话」从实心主题色块改为轻抬升纸面卡片；搜索从侧栏行移到侧栏顶部标题区的图标按钮；导航行改为带描边的 pill，快捷键用 keycap 徽标；「笔记」「语音」入口暂时从侧栏隐藏（面板与快捷键保留）。
- **用户气泡与浮层（[`Transcript.tsx`](src/features/chat/Transcript.tsx)、[`ComposerPalette.tsx`](src/features/chat/ComposerPalette.tsx)、[`BranchPicker.tsx`](src/features/chat/BranchPicker.tsx)、[`TurnChanges.tsx`](src/features/chat/TurnChanges.tsx)）**：用户气泡改为描边卡片样式，单行判定按视觉宽度（中文算 2 列），40 字中文不再变成大药丸；@ 补全、模型菜单、分支选择、分叉菜单与「本轮改动」列表全部迁到 `--surface-overlay` + `--shadow-menu` 的浮层规格。
- **共享控件与样式迁移（[`Button.tsx`](src/shared/ui/Button.tsx)、[`controls.tsx`](src/shared/ui/controls.tsx)、[`Modal.tsx`](src/shared/ui/Modal.tsx)、[`Popover.tsx`](src/shared/ui/Popover.tsx)、[`index.css`](src/index.css)）**：Button 全部 variant、Toggle、Segmented、Select、Input、TextField、MenuItem、Card / Group 改用新 token 与 `ring-focus-ring`；代码块、表格、文件视图与 Diff 恢复极细低对比滚动条；`model-menu.css` / `directory-view.css` / `provider-page.css` / `browser-channel.css` 全部改为语义 token。
- **钉钉数字员工安全围栏与知识沉淀闭环加固（[`guard.rs`](src-tauri/src/channels/guard.rs)、[`facts.rs`](src-tauri/src/dingtalk/facts.rs)、[`engine.rs`](src-tauri/src/dingtalk/engine.rs)、[`evolution.rs`](src-tauri/src/dingtalk/engine/evolution.rs)、[`session-guard.ts`](src-tauri/resources/session-guard.ts)、[`workspace-learn.ts`](src-tauri/resources/workspace-learn.ts)、[`git-archaeology.ts`](src-tauri/resources/git-archaeology.ts)、[`channelRuntime.ts`](src/features/channels/channelRuntime.ts)、[`autoDevelopment.ts`](src/features/dingtalk/model/autoDevelopment.ts)）**：
  - **安全围栏**：堵住出站 Markdown 双感叹号图片绕过（`!![`）、camelCase 密钥与 `/tmp`/`file://`/IPv4-mapped IPv6 脱敏缺口；钉钉后台会话跳过全局桌面模式同步（不再注入 `gui_task`/`browser_*`/`<iui>`），自动开发接上 `worktree` 守卫；`FACT_LEARN:` 默认禁止普通群友改写 `release_branch` 并强制 `owner > lead > verified` 权威优先级；频道会话禁用 `.pi/learned-lessons.json` 读写防止跨租户毒化；只读 `git_archaeology` 禁远端 `fetch` 且对敏感 diff 脱敏；`relabel_branch` 校验当前分支非受保护分支且先加写锁。
  - **2.0 断链与体验**：只读/开发守卫支持 `readRoots` 放行入站钉钉附件目录；修复子任务 `sourceBranch` 核验、口语分支别名、多仓库懒检出 `target_roots`、定时流程 `auto_send`、收件箱裁剪不再永久钉死历史开发记录；补齐收件箱出站附件按钮、设置页逗号名单输入、编辑动态事实去重与剩余 TTL 回填，清理一次性整理会话 Pi 进程泄漏。
  - **沉淀闭环**：`send_now` 兼容清洗前后哈希不再误杀 L3 排查方法；记忆整理改为取最新 200 条解除死锁；Hindsight 召回合并未入库的本地最新回复；`clear_memory` 按认证账号隔离且 Hindsight 离线时仍可清本地记录；L4 自进化记录指纹使人工群更正可自动触发重评，普通起草改注精简 `routingHint`，`ExportToProject` 加固目录名/软链校验并自动停用内存副本。
- **依赖**：`@earendil-works/pi-coding-agent` 与 `@earendil-works/pi-codemode` 1.9.0 → 1.11.0。

## v1.0.177

- **修复 v1.0.175 / v1.0.176 未能发布的构建失败（[`desktop_input.rs`](src-tauri/src/desktop_input.rs)、[`desktop_capture.rs`](src-tauri/src/desktop_capture.rs)、[`Cargo.lock`](src-tauri/Cargo.lock)）**：Windows 的桌面操控 Win32 代码引用了不存在的 `PointWin` 类型且缺少 `BITMAPINFO::top_down_bgra`，改用模块内已有的 `POINT` 并补齐构造器；Linux 的 `zbus 5.13.2` 被锁到了 `zbus_macros 5.19.0`，宏生成的 `DispatchResult2` 在该版本 zbus 中不存在，已把 `zbus_macros` 锁回 5.13.2；Linux 的 X11 急停（[`killswitch.rs`](src-tauri/src/killswitch.rs)）从未在 Linux 上编译过——`x11rb` 的 `EventMask.mask` 是 `Vec<XIEventMask>`、引用了不存在的 `recently_posted()`、缺少 `accepts_takeover()`、两个辅助函数被 cfg 排除在 Linux 之外，均已修复。v1.0.175 / v1.0.176 没有发布过，本节包含其全部内容。
- **Intelligent UI：模型可以直接在回答里生成可交互的界面（[`src/features/iui`](src/features/iui)、[`CodeBlock.tsx`](src/components/CodeBlock.tsx)、[`intelligent-ui.ts`](src-tauri/resources/intelligent-ui.ts)）**：
  - **新格式与组件目录（[`catalog.ts`](src/features/iui/catalog.ts)、[`spec.ts`](src/features/iui/spec.ts)）**：回答里的 ```ui 围栏是 MDX-like 格式（Markdown 写文字、小写 JSX 组件写结构、`{expr}` 绑定、`:::js` 状态块）；41 个组件的目录是唯一真相源——渲染映射、未知标签降级、给模型的规范（约 3k token）全部由它派生。
  - **流式与安全（[`parse.ts`](src/features/iui/parse.ts)、[`interp.ts`](src/features/iui/runtime/interp.ts)、[`scope.ts`](src/features/iui/runtime/scope.ts)）**：容错解析在开始标签闭合时即挂载、流结束自动闭合、半截标签丢弃；模型表达式跑在手写的无 `eval` 解释器里（Unicode 标识符、正则字面量、可调用的 `Number/String/Array/Object`、步数与深度上限、宿主名一律不可用）；状态槽按变量名保留，流式过程中用户改过的值不回弹。
  - **组件与图标（[`components/`](src/features/iui/components)、[`sync-iui-icons.mjs`](scripts/sync-iui-icons.mjs)）**：有状态控件内部为 Base UI，外观全部用 Orbit token；图标支持 lucide、Fluent Emoji（`icon set="emoji"`）与品牌 logo（`<brand>`：@lobehub/icons + Catppuccin），精选子集由脚本生成，SVG 正文懒加载。
  - **接入（[`Composer.tsx`](src/features/chat/Composer.tsx)、[`rpc-core.ts`](src/lib/rpc-core.ts)、[`gui-extension.ts`](src-tauri/resources/gui-extension.ts)）**：输入框「+」菜单新增「富回答」开关（自动 / 开 / 关，按模型分级），Pi 侧通过 `/gui-intelligent-ui-mode` 把规范注入 system prompt；设置 › 运行诊断 新增「Intelligent UI 画廊」；`check` 链新增 `check:iui-icons`。
- **独立工作树会话弹窗重做（[`SessionWorktreesDialog.tsx`](src/features/chat/SessionWorktreesDialog.tsx)）**：头部 / 可滚动主体 / 固定页脚三层结构；起始版本列表是可选中的行（悬停、选中态、勾选），分支名与路径截断并带 tooltip，状态标签统一。
- **本轮改动文件列表改为浮层（[`TurnChanges.tsx`](src/features/chat/TurnChanges.tsx)）**：点开后作为浮层贴在胶囊上方向上展开，不再把 transcript 顶下去。

## v1.0.174

- **桌面操控（Desktop Companion）实现与 Freefall `67d3757` 的全栈 1:1 完整对齐**：
  - **官方 MIT Rust 核心与安全门控（[`crates/freefall-pycompat`](crates/freefall-pycompat)、[`crates/freefall-lines`](crates/freefall-lines)、[`crates/freefall-gate`](crates/freefall-gate)、[`desktop_safety.rs`](src-tauri/src/desktop_safety.rs)）**：完整引入 Freefall 命令解析与安全规则 crate（通过全码位 Python parity 测试），修复 macOS `Cmd+R`/`Cmd+S` 误拦，补齐持久化按键状态、11 语 + 同形异字反混淆 `local_risk`、`TypedLineTracker` 续行与超长行升级确认、跨平台 `ActingLock`、`StreamGuard`、SSRF `egress` 与密钥 `redact`。
  - **全部 6 大快速裁判、完整 DSL、记忆、历史 6 时钟瀑布流与多模型支持（[`desktop_decider.rs`](src-tauri/src/desktop_decider.rs)、[`desktop_agent.rs`](src-tauri/src/desktop_agent.rs)、[`desktop_memory.rs`](src-tauri/src/desktop_memory.rs)）**：支持 `openai-decision` / `jev` / `jev-openrouter` / `gemini-decision`（5 分钟冷却）/ `nemotron` / `structured` / `local` 全部裁判；补全 `hold`/`release`、`task`、`point`（含 Dexter）、IANA TLD 校验、无密钥本地模型（Ollama / LM Studio / vLLM）、OpenRouter / DeepSeek / 离线 `fake:demo` 演练与 `gemini-computer-use`；新增持久化用户记忆（`~/.orbit/memory.json`）、200 条历史与 6 时钟计时瀑布流（`~/.orbit/runs/` JSONL + TSV 导出）、原生例程回放（界面变化无缝交接规划器）与脱敏诊断报告。
  - **实时多模态 Live、原生音频设备选择与离线语音模型（[`desktop_live.rs`](src-tauri/src/desktop_live.rs)、[`desktop_audio.rs`](src-tauri/src/desktop_audio.rs)、[`speech.rs`](src-tauri/src/speech.rs)）**：修复 `draw` 绕过安全门控、Live 批处理单次持锁、持帧拒执行、跨平台 `MicStallWatch`（含 12s 自动停止）、`live-vad` 句中周期部分转写与 3 级 PTT 兜底；新增 CoreAudio 麦克风选择、OpenAI `gpt-4o-mini-tts` 24kHz PCM 流式播报、Groq / DeepSeek STT、严格字面回环 `local-whisper` 及离线语音模型管理。
  - **三平台底层栈、macOS 真双层浮层与桌面控制 MCP（[`desktop_capture.rs`](src-tauri/src/desktop_capture.rs)、[`desktop_input.rs`](src-tauri/src/desktop_input.rs)、[`fast_ax.rs`](src-tauri/src/fast_ax.rs)、[`killswitch.rs`](src-tauri/src/killswitch.rs)、[`native_overlay.rs`](src-tauri/src/native_overlay.rs)、[`desktop_mcp.rs`](src-tauri/src/desktop_mcp.rs)）**：补齐 macOS 4 层 iframe 密码探测、`--exclude-app`、Carbon TIS 键盘映射、`AXManualAccessibility` 还原、Windows 后台 `PrintWindow`/COM UIA/`PostMessageW` 与 Linux X11/AT-SPI2/XTest/XInput2；实现 macOS 双层独立隔离浮层（`draw_panel` level 999 / `panel` level 1000 联动 SCK 过滤）、Catmull-Rom 绘图、Markdown 富文本 AnswerCard（复制/插入）、菜单栏实时披露标识；新增 `127.0.0.1` Streamable HTTP 桌面控制 MCP 服务（Bearer Token 鉴权，9 个 `freefall_*` 工具）。
  - **前端 UI 全面对齐（[`DesktopCompanionPage.tsx`](src/features/desktop-companion/DesktopCompanionPage.tsx)、[`CompanionPanels.tsx`](src/features/desktop-companion/CompanionPanels.tsx)、[`controller.ts`](src/features/desktop-companion/controller.ts)）**：新增首次发帧披露同意门禁、可续接 5 步上手向导、独立「历史与计时」标签页、浮窗指令框与 3 组全局快捷键（38 项系统冲突拦截）、麦克风选择、离线语音模型管理、MCP 服务面板、双层可见性独立开关与排除应用编辑器。
- **启动屏几何对齐与聊天排队条精简（[`splash.rs`](src-tauri/src/splash.rs)、[`splash.html`](splash.html)、[`MessageQueueView.tsx`](src/features/chat/MessageQueueView.tsx)）**：启动屏建窗前按当前屏幕可用区计算逻辑与物理几何避免 macOS 首帧错位，精简聊天输入框上方排队消息展示。

## v1.0.173

- **彻底修复点击旧版 Shadow Git V3 历史会话或失效工作目录会话时出现「幽灵哈希项目 + 连续两条工作目录不可用报错」的问题**：
  - **后端会话目录兜底与头部原子自愈（[`sessions.rs`](src-tauri/src/sessions.rs)、[`pi_session.rs`](src-tauri/src/pi_session.rs)、[`search.rs`](src-tauri/src/search.rs)）**：
    - `list_project_sessions` 对存放在正常项目会话桶内、但 JSONL header 的 `cwd` 指向已退役 `shadow-git/[v2|v3/]worktrees/...` 或已删除非托管目录的会话自动回落到当前真实项目目录（保留新版 V2 托管工作树的归档恢复逻辑）；
    - 在 `pi_connect` 启动和 `pi_send` 执行 `switch_session` 之前，自动原子修复失效的 JSONL 第一行 `cwd`（流式拷贝其余正文，兼容 Windows 句柄释放与 `\\?\` 路径），绕开 Pi SDK `assertSessionCwdExists` 拒绝打开的问题，使历史会话直接完整可开；
    - `search_sessions` 对命中旧 Shadow Git / 失效目录的搜索结果（含子 Agent 会话）自动从同桶会话反推真实项目目录，无法反推时清空失效 `cwd` 防止创建幽灵项目。
  - **前端防范围污染、杜绝重复报错与启动自愈（[`use-workspace-tabs.ts`](src/features/shell/use-workspace-tabs.ts)、[`use-rail-sessions.ts`](src/features/shell/sessions/use-rail-sessions.ts)、[`projects.ts`](src/lib/projects.ts)、[`worktree-projects.ts`](src/lib/worktree-projects.ts)、[`use-workspace-shell.ts`](src/hooks/use-workspace-shell.ts)）**：
    - 打开会话连接失败时同步回滚全局 `cwd` 与原激活标签页/首页，不再把失效目录留在全局投影或写入 `orbit-state.json`，也不再对失效目录二次发起首页 `pi_connect` 触发重复 toast；
    - 统一识别并过滤已退役的 `shadow-git` 工作树路径，启动时自动清理此前已写入 `pi-gui.projects.v1` / `pi-gui.cwd` 的幽灵项目与残留目录。

## v1.0.172

- **桌面操控全面补齐 Freefall (`67d3757`) 1:1 架构对等（Jev / Gemini Decisions 双裁判 + 原生 AX + 后台/私密单应用 + 中途重规划 + 记忆与完整绘图 + 真正实时语音打断）**：
  - **TypeSafe Jev (`jev-1.14.0`) + Google Gemini Decisions (`gemini-decision-2`) 统一快速裁判引擎（[`desktop_decider.rs`](src-tauri/src/desktop_decider.rs)）**：自动复用 Orbit 已配置的 TypeSafe API Key / `computer-use.json` 与 Google Key，支持 `auto` / `jev` / `gemini-decision` / `local` 路由策略，毫秒级零输出 token 驱动全部 6 项核心裁决：
    1. **旁人语音过滤（`addressed_to_agent`）**：在 ElevenLabs Live 与 Hands-Free VAD 模式下自动拦截环境杂音、视频背景人声与旁人闲聊，不再误触发多轮乱点；
    2. **双层视觉安全风险评分（`decide_risk` `0..4`，`Malformed` 失败即关闭）**：叠加快路径（0ms 放行普通搜索/输入控件）、Windows 壳命令反混淆（`%COMSPEC%` / `PowerShell -enc` / `iex` / 续行拼接）、嵌套代理自启动防护、多行文本确认与连续 3 轮全拒绝止损（`2a563a4`）；
    3. **流式中途重规划监听（`_replan_watch` + `decide_needs_replan`）**：模型仍在流式输出指令期间若屏幕出现非自身导致的突发大变化（弹窗/页面加载完成），自动排除已知视频/动效区并立即中止过时计划从新截图重规划；
    4. **并行早停（`early_done`）+ 完工核验（`verify_done`）+ Live Tier-2 AX 语义选择（`decide_ax_choice`）**。
  - **真正原生 macOS Accessibility 控件执行 + 后台模式（Background）+ 私密单应用捕获**：
    - `press #N`、`focus #N`、`type #N "text"`（含 200ms 值落地校验防重复输入）直接通过原生 `AXUIElement` API 执行，无需抢占物理鼠标；
    - 新增 **后台模式（`background`）**：`open -g -a` 静默在后方启动并等待 PID，通过 `CGEventPostToPid` 发送窗口级键盘/输入事件，并注入 Freefall `67d3757` 后台行为提示；
    - 新增 **私密单应用捕获（Fail-Closed）**：macOS 使用 `SCContentFilter(includingApplications:)` + 窗口包围盒 `sourceRect` 裁剪，Windows 使用目标窗口 `GetWindowRect` 裁剪，目标窗口不可见时拒绝回退全屏，并支持 `desktop_list_running_apps` 运行中应用选择器。
  - **彻底修复 Rime Prism / ElevenLabs / OpenAI Realtime / 原生 VAD 实时打断问题**：
    - 修复 Rime Prism `no reply "item_..."`（仅追踪 `message` 音频条目不再截断 `function_call`）与 `no round of "resp_..." waits for its continuation`（同轮多工具只触发一次续接、取消轮次不续接），并在 `speech_started` 立即发送 `response.cancel` + 取消进行中工具与委托任务；
    - 修复 ElevenLabs Live 与原生 VAD 在任务执行中用户开口插话被静默丢弃的问题，现在通过旁人过滤后立即打断旧任务并无缝切入新指令；新增 **「已戴耳机（播报中直接开口打断）」** 开关解除外放回声静音门控。
  - **完整 Freefall 绘图语法、截图复制与本机记忆（[`desktop_memory.rs`](src-tauri/src/desktop_memory.rs)）**：
    - macOS 与 Windows 双端原生浮层完整支持 `ellipse`、`line`、`stroke`、`pen`、`marker`、`label`、`card`、`text`、`erase @id|rect`、`copy X Y W H` 及 `@id` / `color=` / `width=` / `keep` 选项，并强制 `asks_for_secret` 拦截索取密码/验证码的提示注入标注；
    - 新增 **应用专属笔记（`~/.orbit/app-notes.json`）** 按当前目标应用安全注入规划上下文，以及 **安全流程记录（`~/.orbit/routines.json`）** 自动收录已验证的可复用 AX 步骤（拒绝密码与裸坐标），并可在桌面操控页直接管理与一键复跑。

## v1.0.171

- **彻底修复桌面操控「每说两个字被打断 + 12 轮疯狂思考死循环」**：
  - **补齐 Freefall `_asked()` 对话回合终止逻辑**：在 [`src-tauri/src/desktop_agent.rs`](src-tauri/src/desktop_agent.rs) 中当回合仅输出 `say` / `answer`（无键鼠动作、`wait`、`inspect` 或 `done`）时立即正常结束并等待用户继续说话，彻底杜绝 12 轮连续自言自语并每 1.1 秒掐断自己语音的死循环；同时避免同轮 `done` 覆盖刚播出的 `say` 语音，修复非变更回合误判 `screen_changed = true` 的问题。
  - **全链路扬声器回声门控（`speech::is_tts_busy`）**：统一追踪 macOS `/usr/bin/say`、Windows SAPI、云端流式 TTS（ElevenLabs / Rime / 豆包）与 CoreAudio / WinMM 24kHz 播放器及房间混响尾音；`live-vad` 播报期间自动静默并重置 VAD 防止自听自断与回声循环，`realtime-live` 播报期间持续发送静音 PCM 维持时钟稳定，彻底消除外放自打断，同时 `Esc` / 快捷键打断后 0ms 立即解锁麦克风。
  - **补齐 Live 引擎与原生收音结构化诊断日志**：将 Live 连接、回退、工具调用、断线重连及原生转写统一写入 `orbit-*.log`。
- **多角色拟人声线选择器 + 修复点选 Live 引擎未自动切换交互模式的陷阱**：
  - 点击「实时多模态 Live 引擎」任意引擎时自动将交互模式切换至「实时 Live」，不再停留在旧 `live-vad` + 系统机械音；
  - 新增 `speech_list_voices` 命令与桌面操控页 **Live / TTS 角色声线选择器**：支持 **Gemini Live 8 款原生中英拟人角色**（`Aoede` / `Puck` / `Kore` / `Zephyr` / `Charon` / `Fenrir` / `Leda` / `Orus`）、**Rime Prism & Coda 40+ 拟人角色**（`aurora` / `astra` / `brando` / `wawona` / `celeste` 等，自动过滤 `marielle`）、**ElevenLabs 账号内全部角色**（动态拉取 `/v1/voices`）、**OpenAI Realtime 8 款角色**与豆包 Seed-TTS 2.0 音色，并优化自然口语人设提示词，告别客服机械回复。

## v1.0.170

- **修复 Android ARM64 构建阻塞（让 4 端正式发布全部绿灯）**：在 [`src-tauri/src/git.rs`](src-tauri/src/git.rs) 中将桌面端专属的 `dunce::canonicalize` 改为按平台门控（桌面端继续用 `dunce` 去除 Windows `\\?\` 前缀，Android / iOS 使用 `std::fs::canonicalize`），并消除移动端 `speech.rs` 未使用变量告警；包含 `v1.0.168` Worktree V2 与 `v1.0.169` 桌面操控 Freefall 1:1 实时引擎及 ElevenLabs / Rime 全栈语音接入的全部功能。

## v1.0.169

- **桌面操控 Live 与视觉规划器全量对齐 Freefall 源码（根治 Live 丢帧与慢思考）**：
  - **Live 画面流彻底修复（`FrameGate::diff_grids`）**：将 256×160 亮度网格直接携带在每帧中，替换原先受 1s 心跳帧覆盖而丢帧的 `!newest.changed` 判断；连接瞬间必发第 0 帧，跨心跳画面变化零漏发；补齐 OpenAI Realtime 小变化局部裁剪 + 依赖链回收（`keep_images = 2`）、Gemini Bidi `AUDIO` 模态修正、`sessionResumption`/`goAway` 旋转与 Gemini Full-Duplex `interaction.connect` 无感续连及同厂自动回退链，并支持 HTTP CONNECT 代理隧道（回环直连）。
  - **4 协议视觉规划器 + GitHub Copilot OAuth + 快速裁判（Decisions API）**：打通 `github-copilot`（`claude-haiku-5.5` / `gpt-6-luna` / `gemini-3.8-flash` 等，显式排除 `dcloud`）与 Google/Anthropic/OpenAI Responses/Completions 四协议流式规划；补齐 Gemini 思考档位与 HTTP 400 自动重试、零输出 Token Decisions API（`decide_predicate` / `decide_ax_choice`）、`inspect` 局部 4× 放大、`note` 工作记忆、`focus`/`type #N`、同轮 `done` + `_settle` + `verify_done`、并发 `early_done` 提前截断，以及 Live 3 级语义定位器（AX 变化唤醒重试 → Decisions API 选控件 → 全协议 Vision Grounder）与全双工打断/工具取消。
- **ElevenLabs & Rime 实时语音全栈打通**：
  - **ElevenLabs Live（`elevenlabs-live:scribe-v2+flash-v2.5`）**：直连 `scribe_v2_realtime` 24kHz 零重采样服务端 VAD 流式识别 + 开口 `<10ms` 打断 + 调用顶级视觉规划器看屏操控 + Flash v2.5 (`pcm_24000`) 流式发声；同时接入 **`elevenlabs-scribe`** 语音识别（STT）与 **`elevenlabs`** 原生 24kHz 流式播报（TTS），补齐官方品牌图标。
  - **Rime Prism Live（`rime-prism:prism`）与 Rime Coda TTS**：直连 `prism.api.rime.ai` 亚秒级语音对讲（完整复用 `response_id` 工具续接 + `prism_filler` + `truncate` 打断），新增静默 `[Screen context]` 前台控件上下文推送与 `see(question)` 视觉读屏工具，并接入 **`rime`**（Coda 24kHz PCM）原生流式播报及桌面操控页「一键极速推荐」快捷配置。

## v1.0.168

- **Worktree 架构 V2 全面重构（核心并发 / 完整生命周期 / 子 Agent / 全端 UI）**：
  - **分项目细粒度锁与非阻塞管线**：将全局 `CHECKOUT_GATE` 替换为按项目分片的 `checkout_lock`（主仓与下属工作树共享锁桶、跨项目完全隔离）；`create_session_worktree` 在锁外执行远端 `git fetch`，MR 复核提前释放读锁，`pi_connect` 先校验路径与复核租约再停旧 worker，`active_checkout_paths` 同步纳管 PTY 终端与后台复核租约。
  - **完整生命周期（合回 / 归档 / 彻底清理）与 APFS 零拷贝**：新增 `merge_session_worktree`（支持合并提交、压缩合并、三方补丁应用）与 `purge_session_worktree`（彻底移除工作树、非受保护分支与元数据）；归档区分未提交改动与 `.worktreeinclude`/构建产物等 ignored 文件，自动同步工作树内切分支/改名；macOS `.worktreeinclude` 优先使用 APFS `clonefile` 零拷贝。
  - **Worktree 感知 Git / 会话 / 跨端同步**：`git_branches` 标记兄弟工作树占用状态并折叠托管 `orbit/*` 分支；`git_diff_index`/`git_range_context` 以 worktree 记录的基准提交对比；`SessionSummary` 原生内嵌 `worktree` 元信息并透传移动端 `host.snapshot`；统一 Windows（`\\?\`、反斜杠、盘符大小写）与 POSIX 归属路径归一化。
  - **子 Agent 隔离与零丢稿**：子 Agent 工作树迁至 `<agentDir>/subagent-worktrees/` 消除命名空间冲突，修复未追踪目录与重命名拷贝，清理前自动为未提交改动打 checkpoint commit 且移除危险的全局 `git worktree prune`。
  - **分叉事务、标签页、分屏、终端与钉钉多根隔离**：worktree 分叉失败自动回滚、`_btw` 升格还原真实父会话；保护钉钉多根独立工作树不被项目根目录同步覆盖，修复切换项目竞态、归档回退、自动恢复、同项目切换保留终端及工作树管理弹窗/侧栏徽章。

## v1.0.167

- **桌面操控引擎全面对标 Freefall v0.3.0+（原生 macOS + 原生 Windows 双端 1:1 落地）**：
  - **实时多模态 Live 引擎（`desktop_live`）**：新增持久 WebSocket 全双工实时语音与画面流（支持 Google Gemini Live Duplex `interactions/live`、Gemini Bidi Live、OpenAI Realtime、通义千问 Omni Realtime），支持 24kHz 音频直出与实时说话打断（barge-in）、`check(question)` 快速视觉验证工具、瞬态层优先语义定位及多步视觉规划器流式委派；同步更新 `references/freefall` 子模块至 `67d3757`。
  - **零子进程原生音频 / 截屏 / 键鼠 / 急停管线**：
    - macOS：原生 CoreAudio `AudioQueue` 24kHz 收发 + 稳态风扇噪底过滤 VAD + 250ms 提前转写；原生 ScreenCaptureKit 4fps GPU 缩放流 + 256×160 `FrameGate` 变化驱动落定 + `AXSecureTextField` Fail-Closed 密码涂黑；带 `ORBIT_EVENT_TAG` 的原生 `CGEvent` 键鼠注入与只读 `CGEventTap` 统一 `Esc ×2` 急停 / 真人接管；原生多显示器透明 `NSPanel` 浮层（含 0.5s 防自点击确认胶囊、指引编号徽标与回答卡片，空闲零重绘）。
    - Windows：完整移植 Freefall Windows 原生栈——`SendInput`（`dwExtraInfo` 标签、0..65535 虚拟桌面绝对坐标、Win11 记事本安全逐字 UTF-16 输入、全 VK + `VkKeyScanExW` 组合键）、独立线程 `WH_KEYBOARD_LL` / `WH_MOUSE_LL` 低级钩子（`Esc ×2` 急停与真人接管）、多显示器 4fps GDI 截屏流 + `ES_PASSWORD` 密码框涂黑、`winmm` `waveIn`/`waveOut` 24kHz 原生音频与 `<10ms` 打断清空、多显示器顶层分层防截屏透明浮层（`UpdateLayeredWindow` + `WDA_EXCLUDEFROMCAPTURE`）、Win32 控件树采集与 `System.Speech` 系统播报。
  - **安全门控与护栏（`desktop_safety`）**：完整移植 shell 多读法反混淆拦截、终端整行追踪器（`TypedLineTracker`）、跨进程 `acting.lock`、关闭窗口/退出应用（`⌘W`/`⌘Q`/`Ctrl+W`/`Alt+F4`）强制确认，并彻底移除旧版透明 WebView 浮层 `companion.html`。
- **桌面操控页面重构（Orbit 原生组件 + 品牌 Logo）**：`DesktopCompanionPage` 全面改用 Orbit 共享控件体系（`Card` / `Group` / `Row` / `Toggle` / `Segmented` / `Slider` / `Select` / `Input` / `Notice` / `Disclosure`）、`ModelLogo` / `ProviderMark` 品牌图标与实时 7 态 `OrbitBuddyAvatar`，并按 macOS / Windows 自动适配权限引导与快捷键提示。

## v1.0.166

- **启动画面改为居中的轨道动画，去掉文案**：Orbit 徽标精确居中，两条倾斜的椭圆轨道各带一颗彗星（蓝 / 粉，取自徽标自己的配色）绕行——彗尾由三段递减的虚线叠成、亮头淡尾；每条环拆成后半画在徽标后面、前半画在徽标前面，卫星绕到远侧被云朵挡住、近侧从云朵上方掠过。整个场景一起轻浮，光晕是徽标自身颜色模糊后的呼吸，几颗小星错相闪烁，终端网格收紧到徽标周围；`prefers-reduced-motion` 下全部静止。
- 远端命令边界补齐：`splash_painted` / `reveal_main_window` 登记为桌面专属，揭示调用改走 `lib/native.ts` 的路由 invoke（桌面行为不变）。

## v1.0.165

- **启动不再「闪好几下」**：主窗口改为 `visible: false` 启动，由一块同位置同尺寸的启动画面（Orbit 徽标轻浮、卫星绕行、首页同款终端网格，跟随主题亮暗、尊重减少动态效果）盖住整个启动期——CEF 占位页的白、主题换色、窗口几何恢复、启动页切换、首页银河出现这些跳变全部发生在画面底下。启动画面画出来后主窗口显示在它下面继续启动，页面就绪（运行时发现落位、下一帧画完、银河已解码、会话连上或短暂等待）后淡出换成真界面；任意环节卡住都有 3s / 4s / 10s 三层看门狗兜底，第二次启动、点 Dock 图标、⌘R 重载均幂等。
- **流式输出不再重挂载 Markdown**：代码块高亮的 settleDelay 改走 context、组件映射表改为模块级单例，流式开始/结束切换时不再重建整张组件表（入场动画重播、代码高亮重算）；`ToolRow` / `PhaseGroup` 按自己的工具/片段对象 memo，只有正在输出的尾部段落带流式标记，改动行数按 change 对象缓存。

## v1.0.164

- **聊天流式输出动效**：AI 输出正文的新块从下方轻轻上浮淡入，末尾带呼吸光标；等待首字与流式计时行旁新增三点呼吸指示；流式过程中工具阶段行、步骤和图标柔和入场/切换，详情展开淡入；回合结束时计时、来源与操作栏柔和落定，代码块从纯文本升级为高亮时平滑过渡。所有动效只使用 opacity / transform，并尊重 `prefers-reduced-motion`、低配档与运行时降级开关。
- **聊天过程折叠 rail**：助手的中间叙述与工具/思考步骤统一收进 `Working / Worked for` 折叠区，回合结束后随整条 rail 平滑收起，只保留最终回答；同一段叙述下的连续思考与工具批次合并为一个工作块，只显示一条摘要行。

## v1.0.163

- **新增独立「桌面操控」页与 macOS 原生透明浮层（Desktop Companion）**：新增 `DesktopCompanionPage`、本地 VAD 语音采集与路由、原生 AppKit `NSPanel` 透明浮层（支持 7 态 Orbit 徽标动画、贝塞尔飞线、风险操作确认胶囊、实时字幕与隐私/接管偏好）及独立桌面视觉操控 Agent（`desktop_agent`），支持实时流式语音识别与播报；更新 `references/freefall` 参考子模块至 `4ddb9ab`。
- **移除 Shadow Git V2/V3 影子工作树与 Pi Warm 预热池**：彻底移除 `shadow_git`、`shadow_v3`、`shadow_ipc`、`workspace_coordinator`、`WORKSPACE_BUSY` 以及 `pi_prewarm` / Standby / Universal 热备进程池，会话直接在目标目录启动 Pi 进程，本轮改动条退回纯前端工具改动汇总；完整保留 Ordered Timeline 聊天气泡、Prompt `systemPromptOptions.sections` 架构、模型配置覆盖与 Release 缺失平台自动重试。

## v1.0.162

- **新增「伙伴浮层」（Companion）：按住说话，Orbit 在屏幕上圈出它要碰的位置**（Freefall 的 Talk-it-clicks 在 Orbit 上的落地）：
  - 任何应用里按住 `⌃⇧Space` 说话（可在设置 → 语音里改，被占用时自动回退默认），松开即断句；Rime 做耳朵和嘴，Pi 只写目标，Jev 只选元素，浮层只是哑显示，永远不抢前台（`focusable(false)` + 点击穿透，只在控件区域接收鼠标）。
  - `gui_task` 的每一步以 `decided / confirming / acted / finished` 进度流回主窗口：环飞到目标元素（屏幕坐标 → 浮层局部坐标，按显示器工作区钳制）、字幕、确认药丸（和语音里的「可以」回答同一个对话框）、模式条。四种模式 `dry-run / background / drive / guide` 由 harness 设定（`/gui-companion-mode`），模型改不了，只能更保守。
  - **Esc ×2 停止**：Freefall 的 kill switch——只读 CGEvent tap（独立线程 + 自己的 run loop），任何应用里 1 秒内连按两次 Esc 即停掉正在跑的操作、切断播报、收起浮层；需要「输入监控」权限，没有时其余停止方式（`⌃⇧Escape`、浮层按钮）照常，设置页会说明。
  - **要输入文本的拒绝表**（移植自 Freefall `safety/gate.py`）：`curl … | sh` 及包装/命令替换/解释器变体、`sudo`、`rm -rf`、`dd if=`、`mkfs`、`diskutil erase`、`csrutil disable`、fork bomb 在观察之前就被拒（`needs_review`，失败分支 `risk-gate/typed-text`）；按 shell 读法反混淆（`''` 拆词、`${IFS}`、续行、`$'…'` 解码并在 NUL 截断），Windows 命令列表只拒命令位。
- **修复在 Apple 命令行工具 git（2.39）上影子检查点合并永远读成 conflict**：`git merge-tree --merge-base` 是 2.40 才有的选项；现在遇到用法错误时回退到经典三方 `read-tree -m` + `write-tree` / `ls-files -u`，新旧 git 对干净合并与冲突路径的判定一致。
- **修复在 Orbit 自己的会话里跑测试时 harness 环境变量泄漏**：`ORBIT_SHADOW_V3_SESSION_ID` / `ORBIT_SUBAGENT_ENTRY` 会把 shadow-checkpoint 切到 v3 路径、让子 Agent runtime 传入 app 的入口文件；两个测试文件改为加载模块前隔离这些变量。
- 参考实现 Freefall 作为只读 submodule 收进 `references/freefall`（上游 `4367cb8`），设计文档见 `docs/COMPANION.md`。

## v1.0.161

- **聊天气泡改成 Ordered Timeline 渲染**：保留 `Working for / Worked for` 作为整轮全局计时器和工作过程折叠开关；assistant 正文与连续工作块（工具/Thinking）按实际发生顺序平级排列，正文不再作为 phase headline、也不再被包进全局 `zen-fold-rail`。折叠只收起工作块，不影响正文位置和可读性；每个工作块仍可单独展开，最终回答保持原样式与复制/引用/分支操作。

## v1.0.160

- **Prompt Infrastructure 重构（彻底移除 forceSystemPrompt 覆盖）**：全仓库所有 `before_agent_start` 不再 `return { systemPrompt }`，统一写入 `event.systemPromptOptions.sections.<key>`；Subagent、Browser、Computer、Plan/Goal、Session Guard、Lifecycle Hooks、Workspace、Channel Context、Shadow Git 等模块使用独立 section key，关闭/未激活时清理对应 section，避免跨 Run 残留或覆盖。新增真实 Mock Provider 请求测试 `tests/prompt-sections-mock-provider.test.ts`，确认真实模型请求同时包含全部生效 section。
- **Agent Communication Upgrade**：`PREAMBLE_GUIDELINE` 升级为 `USER_COMMUNICATION_GUIDELINE`，覆盖任务开始、执行中重要进展、阶段成果、长时间等待/委派、方案变化、最终结果与验证；汇报后必须继续 Agent Loop，不逐个播报 Tool Call，简单问题直接回答。修正 Subagent 中鼓励长时间静默等待及“委派后即可结束回合”的指令，明确主 Agent 负责用户沟通、委派不等于任务结束。
- **Shadow Git V3 提示词与打开对话性能优化**：重写 `<orbit_worktree>` 系统提示，明确原项目与会话工作树的映射、自动 checkpoint/合并/同步及对外路径；空会话检查改为流式早停，启动与断开清理移到后台线程；收起的工作折叠区不再挂载隐藏的 codemode 脚本/步骤。

## v1.0.159

- **运行中发出的引导（steer）不再立即画成用户气泡**：v1.0.111 起一发就画气泡，和已送达的消息长得一模一样，排队条又把这行过滤掉，于是「当前步骤结束后插入」那一行连同撤回按钮一起消失，看着像直接发进了会话。现在回到原来的规则：steer 只停在输入框顶部的排队行，等 Pi 在当前工具调用结束后真正消费（`message_start`）才在会话里出现；空闲发送（含懒启动占位连接）和 follow-up 照旧一发送就有气泡。投递逻辑没变。

## v1.0.158

- **修复 Release 工作流被 macOS runner 容量卡住**：v1.0.157 的 macOS Apple Silicon job 因 GitHub hosted runner 长时间无法分配（`The job was not acquired by Runner of type hosted even after multiple attempts`）被取消，后续 Publish 被跳过，Release 停在 Draft。新增 `release-retry.yml`：当失败 job 属于“从未分配到 runner”（`runner_id` 为空且没有步骤）时，自动等待后通过 `workflow_dispatch` 只重建缺失平台并复用同一 Draft 已有资产发布，最多尝试 4 次；真实构建失败不会自动重试。
- 包含 v1.0.157 的 Android 打包修复、叙述时间线修复及 v1.0.155 的模型配置、空会话、发送输入框和本轮改动修复。

## v1.0.157

- **修复 Android 打包失败（v1.0.155 起）**：`pi_disconnect` 在关闭无消息的 V3 会话时直接调用 `crate::shadow_v3::…`，而 `mod shadow_v3` 只在桌面端编译，Android 目标报 `E0433`，Release 的 Android ARM64 job 因此失败，v1.0.155 / v1.0.156 都停在 Draft 没有发出（用户端最新的仍是 v1.0.154）。现在这段查找与清理整体加 `#[cfg(desktop)]`，和 `sessions_cmd.rs` 的门控一致。顺手去掉 `model-settings.ts` 里没人引用的 `THINKING_LEVELS` 导出，CI 的 `check:dead-exports` 恢复通过。
- **助手叙述回到工具时间线里，不再整块堆在折叠区下面**（原准备作为 v1.0.156 发出，随本版一起）：
  - 根因：v1.0.137 为了不让「调用工具前写的正文」被截成一行阶段标题并随「Working…」收起，把 **所有** assistant 正文都从 `work` 提到了 `answer`。副作用是 `buildPhases` 再也收不到叙述，阶段标题退化成「运行了 6 条命令」，而每一段中间叙述被合并成一大块，堆在它引出的那几条 `Run …` 下面，读起来和过程脱节。
  - 修复：`projectTurn` 改回「只有回合末尾、后面没有工具调用的正文才是回答」；后面还跟着工具调用的叙述留在 `work`，作为它引出的那个阶段的标题行站在 rail 上，紧挨它引出的工具行。流式时尾部正文仍先在回答区逐字出现，一旦后面来了工具调用就落回时间线。
  - 叙述行整段 markdown 渲染，不截断、不塞进 `<button>`（要能选、能复制、能引用）；展开工具行的开关是旁边那个图标。回合结束、折叠区收起后叙述行仍留在 rail 上，收掉的只是工具行、思考原文和 worker feed；点「Worked for…」才展开摘要行和具体步骤。没有叙述的回合仍整体折进「Worked for…」。
  - 顺带：工具调用之后的 thinking 归到它后面那段叙述引出的阶段，不再挂在上一条工具行下面。

## v1.0.155

- **模型配置全部可调**：在「编辑模型配置」中除了显示名称、上下文长度、最大输出外，现在还可以调整 Thinking/reasoning、输入/输出类型、Effort 档位、每百万 tokens 价格以及端点类型/支持参数；保存仍写入 Pi 原生 `modelOverrides`，留空即跟随接口目录，Pi 实际使用的字段会立即生效。
- **修复空会话保留**：点击「新对话」后没有发送消息就离开的草稿会话不再出现在会话历史中；启动和关闭无消息 V3 会话时会自动清理其 JSONL 与 Shadow 分支/工作树，旧版本遗留的空会话也会被回收。
- **修复发送后输入框残留旧消息**：排队/引导消息一旦真正投递（`message_start`）就从队列中移除，即使 `queue_update` 迟到也不会在输入框中继续显示；发送成功后会再次核对并清除未改动的旧草稿，同时不会覆盖用户刚输入的新内容。
- **修复“本轮改动”卡片在运行中追加消息后消失**：以本轮首个 Run 开始前的 checkpoint 作为基线，用户中途发送引导/排队消息不再把基线推进到编辑之后，本轮文件改动继续显示。

## v1.0.154

- **codemode 调用默认展开，每一行显示「Run code 标题」**：
  - 含 codemode 调用的阶段默认展开（与多阶段编排工作流同规则），不用再点一下才看到每段脚本；Run 命令、思考原文等其余步骤仍默认收起，读者自己的折叠/展开仍优先。
  - 标题取脚本第一行注释（自动跳过 `// @options:` 行，兼容 `//` / `/* */` / `/** */`，去掉「标题：」前缀）。gui-extension 在 `before_agent_start` 给 codemode 工具挂一条规则：用用户的语言写一行不超过 20 字的短语标题，有 `// @options:` 时紧随其后；没写注释时回退为脚本调用的工具名（如 `web_search · github.get_me`），历史会话也有可读的一行。
  - codemode 行改用代码图标；点开后显示高亮的脚本和去掉 pi「Script completed / Wall time」头的输出，不再是一坨 JSON。
- **阶段摘要追加失败数**：「调用了 17 个工具 · 5 个失败」，一排里哪些没成一眼可见。

## v1.0.153

- **修复“本轮改动”小卡片在延迟子代理通知后消失**：一个用户轮次中如果子代理结果稍后触发新的 Host Run，旧逻辑只比较最后一个无修改的 Run，导致已经产生的文件改动卡片消失。现在 `turn_changes_at` 以同一用户轮次中首个 Run/checkpoint 为基线、最后 checkpoint 为终点，跨延迟通知 Run 保留本轮全部文件改动；新的用户消息仍会开启新的卡片窗口。
- 包含 v1.0.152 的 prewarm 占位会话清理/隐藏与 Clippy 修复。

## v1.0.152

- **修复新对话出现一个或多个 `(no messages)` 条目**：预热池（prewarm）生成的临时 `orbit-<uuid>.jsonl` 只有会话头、模型/思考档位记录而没有真实消息；旧清理逻辑只删 1 行文件，导致被替换的占位文件持续堆积。现在会识别并清理这种仅含启动元数据的临时 JSONL，同时清理顺序改为先删文件再清 marker；会话列表隐藏未认领 standby 与遗留的孤儿占位文件，只展示真实对话。
- **修复 Rust Clippy `large_enum_variant`**：将 `StandbySlot`、`UniversalSlot`、`ClaimOutcome` 和对应 `Action` 中的大 worker 变体装箱，CI `clippy -D warnings` 恢复通过。

## v1.0.151

- **Shadow Git V3 外部工作区自动协调**：新增基于 `notify` 的 Root 原生文件监听，跟踪 `change_generation` 与受影响路径；在 Session 打开、Run 开始/合并/同步以及应用重启时惰性检查 Original Workspace，无变化时走 fast path 跳过额外的 Tree Capture。
- **统一 External ChangeSet 合并**：外部修改以 `last_synced_tree` 为基线，与 Shadow Main 进行三方合并并生成带 `Origin: external` 元数据的独立 Commit；多根目录先检查全部冲突再写事务 Journal，支持崩溃恢复、幂等重放和自身 Sync 事件去重。
- **Session 与冲突保护**：干净的 Session Worktree 会自动对齐最新 Shadow Main；存在未合并修改时保留并尝试三方合并，不直接 Reset；外部冲突保留双方数据和提示，涉及当前会话的 Agent/外部冲突仍由原 Session、原 Run ID 修复；历史 Counterfactual Fork 保持隔离，不触发任何强制 Remote Fetch。

## v1.0.150

- 修复选择项目后恢复旧标签页，输入框仍显示 Shadow Git 工作树目录名的问题。历史列表、首页和新建会话现在使用原项目目录。
- 启动及后台预热会解析旧工作树路径，避免在私有工作树内再创建工作树。待命进程的临时会话不会出现在桌面历史列表中。

## v1.0.149

- 修复桌面端将 Shadow Git V3 会话显示为数字项目的问题。启动时恢复所属项目，并合并已保存的重复项目条目。
- 从私有工作树打开历史会话时，按原项目读取会话列表并恢复会话记录中的目录配置。

## v1.0.148

- **V3 Worktree 两阶段环境准备（消除打开大仓库时的漫长依赖复制卡顿）**：
  - 打开或预热隔离工作区时仅同步执行毫秒级快阶段（`.env*`、`.worktreeinclude`、`exclude` 与 setup 授权校验），不再在建连路径中同步复制整个 `node_modules`。
  - 重依赖复制改为按会话并发、可取消的后台预热（在首轮对话思考期间自动进行），纯文件读写/检索工具零等待，仅在首次执行终端/脚本类工具前按需同步确保依赖就绪，完整保留 V3 私有隔离与安全边界。
- **通用热备进程池与动态 V3 会话绑定（切项目与打开历史会话提速约 4 倍）**：
  - 在原有项目级热备池之外新增零磁盘开销的通用热备进程池，打开历史会话、切换项目或连续新建会话时直接复用已启动的运行时进程，通过 `switch_session` 与动态 V3 握手完成秒级绑定并自动在后台补池，同时完整保留 V3 路径映射、分支隔离与防切换锁定。

## v1.0.147

- **启动即预热并恢复首页正常自动建连**：
  - 桌面端在 Rust 窗口初始化恢复完 Shadow Git 锁与孤儿待命后，立即在后台与 WebView 加载并行预热上次工作区的 Pi 进程、V3 Worktree 与模型列表，并在首页认领热备进程时直接回填模型列表缓存。
  - 移除首页与新会话的假离线占位状态，恢复打开首页和新建会话自动建连（无骨架屏闪动），并保留暖待命池秒领与后台自动补热，修复冷启动首页模型选择器卡死及模式按钮置灰的问题。
  - 桌面端空新会话在连接收尾期间也可立即发送首条消息并直接切换模式开关。
- **清理模型选择器与切换提示的内部术语**：
  - 移除模型下拉中的「启动 Pi」「Pi 尚未启动」「模型目录」等内部文案，统一简化为清晰的「加载中…」「加载失败 / 重试」等面向用户的提示。

## v1.0.146

- **彻底修复 Windows 下启动与新会话频繁弹出 Git / 终端窗口的问题**：
  - `shadow_v3.rs` 的所有 `git` 调用改走统一带 `CREATE_NO_WINDOW` 标志的 `crate::git::git_cmd()`，`shadow_v3_environment.rs` 的 `cmd.exe` 与超时强杀改用 `hide_window_console` / `windows::kill_tree`，彻底消除 Windows 下疯狂弹黑框。
- **修复 Shadow Git / V3 `index.lock` 残留冲突与 Windows 无全局 git 身份恢复失败**：
  - `shadow_git.rs` 与 `shadow_v3.rs` 共享按仓库粒度的互斥锁（`repo_mutex`），启动恢复自动清理崩溃遗留的 `index.lock` 与孤儿 standby worktree/空 JSONL；`capture_tree` 超时强杀整棵进程树并清理残留锁、遇 `index.lock` 冲突自动自愈重试一次；`shadow_v3` 的 worktree 操作统一注入 Shadow Git 身份，避免未配置全局 `user.name/email` 时恢复检查点报错。
- **新会话秒开与彻底消除新会话骨架屏**：
  - 新增单槽热备 Pi worker + V3 worktree 预热池（`pi_prewarm`），切换项目或新建空白会话后后台静默预热并在首条消息发送时毫秒级认领，完成后延迟 600ms 自动补热下一槽；`pi_connect` 阻塞准备移入 `spawn_blocking`，`shadow_v3_environment` 依赖复制改为最多 8 线程并行 OS 原生 `fs::copy`，并合并 `git worktree add -b` 子进程调用。
  - 所有新会话路径（占位标签、首页首条消息、`/new`、分屏）不再进入 `<TranscriptSkeleton />` 骨架屏，首条消息 0ms 乐观上屏；空会话跳过冗余的 `get_state` / `get_messages` RPC。
- **修复离线模型选择器提示「Pi 尚未启动，暂时拿不到模型目录」与 MCP 自动 Codemode 默认值**：
  - `ModelPicker` 接入响应式缓存订阅（`useRecalledCatalog`），桌面端离线且本地无缓存目录时点开菜单自动唤醒 Pi 并拉取目录，同时提供可点击的「启动 Pi」按钮；后台预热也会顺带回填模型目录缓存。
  - 未显式配置 `autoEnableCodemode` 时在 `~/.pi/agent/mcp.json` 落盘默认 `false` 并补齐设置页开关，配置变更自动失效热备池。

## v1.0.145

- 包含 v1.0.144 的全部改动：桌面 Shadow V3 持久工作树、旧会话迁移与会话路由、多根目录同步和同 Run 冲突修复、事务恢复与数据保护、Provider 模型上下文/输出参数配置。
- 修复 Windows CI 上 V3 路径边界测试写死 POSIX 路径的问题；测试改用平台路径，生产代码不变。
- 重新触发发布：v1.0.144 构建的 macOS 任务因 GitHub 托管 runner 临时容量不足未启动，导致发布校验缺少 macOS 更新包。

## v1.0.144

- **桌面 Shadow V3 持久工作树**：每个会话使用独立、可重开的 Shadow Git Worktree，支持项目多根目录、迭代检查点和正常轮次结束后的 squash 合并及原目录同步；旧会话保留 JSONL 路径、会话 ID 和历史。
- **会话路由与合并修复**：桌面新建/切换通过 Host 准备对应工作树，不在同一个 Pi worker 中偷偷替换会话；合并冲突先写入原 Worktree，再由同一 Pi 会话、同一 Run 修复，最多自动尝试三次；取消轮次的残留不隐式进入下一轮增量。
- **恢复与数据保护**：补充多根事务日志和中断恢复、原目录同步前检查、未合并改动及活跃会话删除保护；历史文件系统分叉保持隔离。环境文件和依赖副本不进入 Shadow 提交，工作树准备脚本仍需显式授权。
- **Provider 模型参数配置**：自定义 Provider 的模型可手动设置上下文窗口和最大输出 Token，并单项恢复默认；配置保存为 Pi 原生 modelOverrides，补足接口缺少模型元数据时的上下文上限。
- **验证**：真实 macOS 桌面 CEF → 前端会话路由 → Tauri Host → Pi 1.9.0 → Shadow Git 链路连续通过两次，模型端使用确定性本地夹具；Rust 618 项、Bun 1225 项、UI 563 项通过，独立真实 Pi IPC E2E、TypeScript、Clippy 和生产前端构建通过。
- **范围说明**：工作树路径检查不是操作系统沙箱；检测到第三方原目录改动时停止同步，不做双向自动同步。完整历史分叉/Promote、Undo 工作流和所有崩溃点/平台尚未完成端到端验收，不能据此认定完整 V3 已全部交付。

## v1.0.143

- **修复新会话的「本轮改动」卡片误报整个仓库改动**：
  - 根因：`baseline.ensure` 对整个工作区只维护一个基线，新会话/新一轮仍复用上个会话的 checkpoint；若期间仓库发生过 rebase/commit 等外部变化，`turn_changes_at` 把旧 parent tree 当成本轮起点，导致没有改任何文件的新会话也显示几十个文件改动。
  - 修复：每个 `(session, run)` 独立捕获基线，`turn_changes_at` 只信任同 session、同 run 的父 checkpoint；缺少可信基线时从本轮最早捕获的 tree 开始比较，不再用空 tree 或跨会话旧基线，历史旧 journal 数据也一并止血。

## v1.0.142

- **彻底修复「无项目对话」（主目录）工具执行与中途插话（steer）卡死 2–4 分钟的严重问题**：
  - 根因：`shadow-git` 此前对任意目录（包括主目录 `~`）执行无超时的 `git add -A`，会把整个用户主目录（甚至递归包含 `shadow-git/` 自身、达数 GB）全量写入影子仓库，导致每次工具调用前 `baseline.ensure` 与 `turn_end` 各自卡死整整 120 秒（2 分钟），中途插话（steer）被迫等 4 分钟才能送达模型。
  - 修复：Rust 侧（`shadow_git.rs`）与扩展侧（`shadow-checkpoint.ts`）双层拒绝主目录、系统根目录、桌面/下载/文稿等宽泛目录以及包含 `shadow-git` 存储目录自身的祖先目录；同时为 `capture_tree` 加上 **5 秒硬超时自动强杀**（IPC 超时同步从 120 秒降至 5 秒），超时或不支持时立即释放锁并跳过当前会话的影子快照，不再拖慢工具执行或卡住中途插话。

## v1.0.141

- **恢复同工作区多会话并发执行（不再因 `WORKSPACE_BUSY` 强行中止其他标签页）**：
  - 影子 Git 检查点（`shadow-checkpoint.ts`）改为纯观测模式：当工作区快照租约被另一个正在运行的会话持有时，并发会话不再拦截工具调用、不再调用 `ctx.abort()` 中止本轮运行或弹出告警，而是自动跳过本次影子快照继续并发执行，仍通过工具级改动汇总呈现本轮文件改动；`write_text_file` 编辑器保存同步改为非阻塞尽力加锁。
- **彻底解决 Effort 档位初始不显示与切模型加载慢（0ms 即时响应）**：
  - 新增与 Pi 同口径的本地同步推导与按模型持久化缓存（`thinking-levels.ts`），并补齐 `deferThinkingLevel` / `applyDeferredThinkingLevel` 延迟下发链路：无论是在懒启动空标签页（offline）、冷启动连接中（connecting），还是在线切换模型往返期间，Effort 滑块与芯片标签都 0ms 即时显示且可直接拖动调节，不再抢跑撞上旧模型。
- **大幅压缩应用与 Pi 初始化启动耗时（Pi 启动 2.55s → 0.56s，约 4.5× 提速）**：
  - 将预编译的 ESM 扩展（`pi-runtime/gui-extension.mjs` 与 `subagent-entry.mjs`）正式接入 `bridge.rs` 与 `ORBIT_SUBAGENT_ENTRY`（跳过每次 ~815ms 的 Babel/jiti 转译），移除禁用 `JITI_FS_CACHE`（对用户全局 `.ts` 扩展再省 ~1,180ms），并懒加载 `playwright-core`。
  - `RuntimePaths::resolve` 对内置 Node 与内置 Pi 通过 manifest 校验快速读取版本号，冷启动 `discover` 跳过同步拉起 `node --version` + `cli.js --version`（~400–1,000ms → ~2ms）；新建标签页与切换项目采用懒启动占位连接，并修复 `Composer` render 期草稿迁移、离线 `⌘N` / 会话页按钮状态及 `launchctl` 主线程阻塞。
- **修复聊天正文选中文字高亮几乎看不见的问题**：
  - 将 `orbit.css` 中被 WebKit 忽略的后代选择器 `.custom-selection-highlight ::highlight(chat-selection)` 改为 CSS Custom Highlight API 规范要求的顶层 `::highlight(chat-selection)`，并适当提高选中高亮对比度（34% 强调色）；同时重构 `useSelectionHighlight` 改接真实 `scrollerEl` 并使用跨保活标签页共享同步器，避免隐藏的保活标签把当前标签的选中高亮删掉。
- **内置后台自动化常驻 worker 与 macOS LaunchAgent 服务**：支持在关闭 Orbit 后按计划在后台继续运行自动化任务，应用启动与每 30 秒的状态轮询移至后台线程不阻塞 UI。

## v1.0.140

- **恢复「查看改动」按钮原有行为**：保留本轮改动卡文件行点击打开对应文件「本轮改动」Diff 的能力；卡片底部「查看改动」按钮恢复为打开源码管理的「变更」历史页（v1.0.139 误改的部分已回滚）。其余 WORKSPACE_BUSY 提示、被拦截 Edit/Write diff 隐藏与并发终止区分保持不变。

## v1.0.139

- **明确显示 WORKSPACE_BUSY 并区分并发终止与普通失败**：工作区被其他 Session 占用时，会话内展示 `WORKSPACE_BUSY · 当前工作区被其他 Session 占用` 提示条，说明本轮已终止且被拦截的修改未写入；同批次因并发中止的工具标记为「并发终止 / 未执行」，不再和普通工具失败混在一起。扩展通知同步改为中文提示。
- **被拦截的 Write/Edit 不再显示成功写入的绿色 diff**：失败或被并发拦截的 edit/write 工具卡不再渲染旧/新文本 diff 与增删行数，本轮改动卡也会跳过失败工具的参数猜测。
- **「查看改动」直接打开本轮文件改动**：本轮改动卡的「查看改动」按钮不再跳到源码管理的仓库级变更列表（图二），而是直接打开对应文件的「本轮改动」Diff 标签页（图三）；多文件时仍可点各行打开各自快照。

## v1.0.138

- **修复 v1.0.137 遗漏的单元测试**：同步更新 transcript 布局与 phase 测试以匹配「所有 assistant 正文都按消息完整展示、不再折进 Working 折叠区」的新行为（子 Agent envelope 仍保留折叠），修复 Web CI 的 8 个单测失败。

## v1.0.137

- **修复助手正文被折叠**：模型在调用工具前写出的正文（例如「刚才我看错了对象……我现在直接查报价工具」）之前只作为折叠区里的阶段标题且被截断，回合结束后跟着「Working for…」一起收起。现在所有 assistant 文本都按正常消息完整展示（子 Agent envelope 仍在折叠区），不再被 `proseSummary` 截断或隐藏。
- **修复 CI 门禁失败**：清理新增导出导致的 `check:dead-exports` 报错，并修掉 Rust `clippy -D warnings` 下的 dead-code / needless-borrow / cloned-ref lints；桌面与移动端编译门控保持一致。

## v1.0.136

- **修复 Android 发布构建失败**：`shadow_git_turn_changes` 的 Tauri 命令注册缺少 `#[cfg(desktop)]` 门控，导致移动端编译时找不到仅桌面端编译的 `shadow_git` 模块；补齐门控后 Android 目标可正常编译，桌面端 checkpoint 功能不变。

## v1.0.135

- **Workspace 级 Shadow Git Checkpoint V2**：新增 Rust Workspace Coordinator，以 canonical workspace roots 为单位管理跨会话/跨 worktree 的写锁；同一 iteration 的并行工具共享 ownership，只读工具不拿锁；锁冲突时 `WORKSPACE_BUSY` 直接中止当前 run 而不等待。每个 mutating iteration 在 Pi `turn_end` barrier 同步执行 `git add -A` + `write-tree`，把不可变 tree hash、临时保护 ref 与完整 checkpoint journal 持久化后才释放锁，后台再异步 `commit-tree` / `update-ref` / 更新 state，支持崩溃恢复、GC 保护和 tree 未变化时复用 commit 映射。
- **所有 Orbit Pi Agent（含子 Agent）接入同一 Workspace 锁**：主会话、子 Agent、孙 Agent 与 workflow worker 都会加载 checkpoint 扩展；`spawn_agent` / `send_message` / `followup_task` 等委托工具不再绕开协调，子 Agent 写入时自行申请同一 workspace 锁；Orbit 编辑器保存也接入同一把锁。
- **修复「这一轮改了什么」卡片在 bash / 脚本改文件时为空**：新增 checkpoint tree diff 接口（`shadow_git_turn_changes`），本轮文件改动优先由 shadow checkpoint 的前后 tree diff 计算，覆盖 `edit`/`write` 之外的 bash、脚本、MCP 等写入方式；checkpoint 不可用时仍回退到原有工具调用解析。

## v1.0.134

- **大幅优化打开与切换历史会话的加载速度（首帧秒开，不再长时间卡在骨架屏）**：
  - **带分支会话也支持 ~2ms 本地秒开预览**：此前 `session_project` 遇到有分支的历史文件返回 `exact: false` 时会被前端直接丢弃，被迫干等 Pi 冷启动 + `switch_session` + `get_messages`（1–3 秒骨架屏）。现将预览缓存（`previewCache`）与权威缓存解耦，任何本地会话均可即时渲染正文，同时后台仍走 Pi 权威 `get_messages` 对账；内容一致时直接沿用原 `Transcript` 引用，零闪烁、零二次重渲。
  - **Pi 进程启动直达目标会话（`--session`）**：`pi_connect` 启动前校验会话文件头及 `cwd` 后直接附加 `--session <path>`，跳过临时空会话创建、`switch_session` RPC 与冗余的二次 `get_state` 往返；原地 `switch_session` 切换时也会并行预热 Rust 投影。
  - **悬停与按下（`pointerDown`）提前预热**：项目栏、会话侧栏与顶部标题栏标签均补齐悬停与 `pointerDown` 提前预读（比 `click` 早约 80–120ms），点击释放时正文已在内存就绪。
  - **消除桌面端多余骨架屏与误报提示**：`ChatPane` 首帧长会话骨架阈值从 12 组提升至 32 组并避免无谓的二次 `heavyReady` 状态更新；「正在重连电脑…」浮标仅在移动端显示，不再在桌面端后台热启 Pi 时误弹。

## v1.0.133

- **彻底修掉点击会话/文件/子 Agent 时频繁二次重渲与闪骨架屏的问题**：
  - 打开已有会话连接期间跳过先写入启动临时空会话 `state`，避免把预加载的正文误判为孤儿清成骨架屏再重绘第二遍；`rpc-core.patch`、`loadMessages` 与 `workspaceStore.set` 对无变化字段短路跳过，不再白触发全局重渲。
  - 合并 `shellStore.openFile` 原本拆成两次的 `set`（`fileOpenSeq` + `patchActive`）为单次原子提交；`focusFile` 命中已聚焦标签时零提交；`SurfaceTabs` 去掉 `pointerDown` + `click` 里重复的三次聚焦调用；`WorkspaceSurface` 去掉 `ChatPane` 因绑定 `connectionId` 触发的无意义卸载重挂。
  - 收窄 `SubagentSessionView` 订阅范围与历史加载去重，无关父会话工具更新不再连带重渲右侧子 Agent 面板。

## v1.0.132

- **点击任意子 Agent 直接在右侧面板打开独立标签页，不再切走当前主会话**：新增 `SubagentSessionView` 右侧面板标签（支持同时打开多个子 Agent 并排切换），通过 Rust `session_project` 零延迟直接渲染真实 `.jsonl` 完整对话与调用链，同时实时订阅 `gui-agent-stream` 展示运行中的思考、工具调用、流式正文、跳动计时器，并支持直接插话纠偏与中止；顶部仍保留「独立会话」按钮按需提升为主标签页。
- **修复多阶段编排（`run_workflow`）运行中无实时状态与点击无反应的问题**：将工作流子 `SubagentRuntime` 的实时进度、模型、会话路径和流式事件全部接入 `gui-workflow` 与统一的 `gui-agent-inspect` / `gui-agent-message` / `gui-agent-interrupt` 通道；调用链行运行中实时展示旋转指示、「运行中」状态、当前工具/摘要进展与跳动耗时，且任意状态（等待/运行/完成/历史）均可点击直达右侧面板标签。

## v1.0.131

- 修掉 1.0.130 的发布失败：更新清单里有些资产（例如 Windows 的 MSI）在草稿阶段拿到的 `browser_download_url` 里是 `untagged-<hash>` 而不是 tag，校验判它「不属于本次发布」。现在清单里的地址按 `tag + 文件名` 自己拼（`github.com/<repo>/releases/download/<tag>/<file>`），发布后唯一的确定地址，校验也按同一规则核对。1.0.130 那次没有发布出去（草稿失败）。

## v1.0.130

- **更新器不再依赖 GitHub API 配额**：`latest.json` 里各平台的地址以前写的是 `api.github.com/.../releases/assets/<id>`，而匿名 API 是 60 次/小时/IP——共享出口（VPN 节点、公司 NAT）上这个额度几乎永远是 0，更新就报 `403 Forbidden`（同一个包的普通下载链接却是 200）。现在生成清单时改用 `browser_download_url`（`github.com/.../releases/download/<tag>/<file>`），它跳到 release-assets CDN，不消耗 API 配额；校验步骤两种形式都认，只要指向本次发布的资产。

## v1.0.129

- **本轮文件改动条移至输入框正上方并紧凑居中展示**：从对话正文中移除宽条改动卡片，改为居中停靠在输入框上方的紧凑暖色玻璃条（默认单行 `N 个文件改动 +A −D · 查看改动`，点击向上展开文件列表且底部按钮不跳动，避免拉长对话区域）。
- **清理聊天界面多余的状态占位文案**：删除本轮改动条上的「本轮仍在进行」、等待态闪烁的「正在思考 / 正在运行 / 执行 xxx」、空任务栏的「正在写下…」、子 Agent 活动条与抽屉里的「正在启动 / 正在处理 / 等待启动 / 进行中」及 `/btw` 抽屉占位提示，界面更克制干净。

## v1.0.128

- **钉钉技能有了专属目录，不再混进写代码的会话**：群绑定能勾选的技能新增扫描 `<agent dir>/dingtalk/skills`（默认 `~/.pi/agent/dingtalk/skills`），这个目录 Pi 的默认会话不加载。以前放在 `~/.agents/skills` 或 `~/.pi/agent/skills` 里的技能（比如 `dws` 装的 `dingtalk-*`）会进每个会话的系统提示，每轮多带几千 token；挪到新目录后只有钉钉群绑定能选，写代码的会话看不到。同名时新目录优先。

## v1.0.127

- **多阶段编排（`run_workflow`）直接融入调用链，且每个子 Agent 可点击打开独立会话**：取消此前浮在输入框上方的独立白底卡片，将 Phase → Task 树直接嵌进 `Worked for …` 调用链轨道中；后端流式回传并持久化每个任务的真实 `.jsonl` 会话路径与工作目录，点击任意任务即可直接打开该子 Agent 自己的完整对话会话（右键支持右侧分屏打开与复制路径），普通已结束的子 Agent 行点击也会直达独立会话。
- **统一 `/plan`、`/goal`、`/btw`、子 Agent 实时抽屉与分叉横幅视觉质感**：改为与输入框完全齐平的 `bg-fill-weak` 暖色玻璃材质和细线边框，去掉多层套盒、孤立网格空洞和密集灰色胶囊标签。

## v1.0.126

- **修复 Android 端 `session_fork` 编译与 Windows Hooks 单元测试兼容性**：移除 `session_fork` 对桌面专属 `time` crate 的依赖（改为复用纯 `std` 的 `sessions::ms_to_iso`），并将 Hooks 测试命令改为跨平台脚本，完整包含 `v1.0.125` 全部 Agent 运行时升级与全局右键菜单能力。

## v1.0.125

- **Agent 运行时与 Subagent 委派全面升级**：内置 `research`（只读探索）、`verifier`（独立验证）、`self` 角色并支持发现 `.agents/agents/*.md` / `.pi/agents/*.md` 与运行时 `define_subagent`；支持 `workspace: "branch"` 自动创建独立 Git Worktree 隔离改动、同辈 `fork_from` 上下文分叉、嵌套深度提升至 10 及子进程扩展继承；新增子 Agent 实时流式观测与人工接管抽屉（`AgentLiveDrawer`），默认开启多 Agent 协作。
- **原生 Session Fork、Worktree Fork 与 `/btw` 只读旁路提问**：Rust 端原生操作 JSONL 树实现当前目录分叉、独立 Worktree 分叉与中段分叉悬空工具调用裁剪；对话内支持任意轮次分叉、父子谱系条与分屏对比；新增 `/btw <问题>` 与划词 `Ask /btw` 只读旁路抽屉，不污染主会话且支持一键提升为独立会话。
- **生命周期 Hooks、`/goal` 自治目标、`/run-workflow` 编排、双模型路由、`/learn` 与 `/plan` 审批门禁**：支持 `.agents/hooks.json` / `.pi/hooks.json` 桥接 `SessionStart` / `PreInvocation` / `PreToolUse` / `PostToolUse` / `Stop`（含 `continuation_active` 防循环）；新增 `/goal` 自主闭环、`/run-workflow` 多阶段并行编排、`orbit/orchestrator` 双模型路由、源码指纹锚定记忆 `/learn` 与 `/plan` 只读规划审批门禁。
- **全局右键菜单体系补齐**：新增统一 `ContextMenuHost` 与全应用兜底菜单，补齐 Markdown（外链打开与复制链接/Markdown 链接、文件芯片路径与行号、图片预览/复制/另存为、代码块与围栏复制、表格单元格/整行/Markdown/TSV 复制）、聊天转录与划词「引用」、终端与标签页、代码编辑器、目录视图、子 Agent 活动、Git 变更与提交历史、本轮改动、全局搜索、搜索来源、产物、笔记、收件箱与自动化列表的右键菜单。

## v1.0.124

- **「无项目对话」改成和「项目」一样的分区标题**：它本来就是和项目并列的另一种范围，以前却做成一行带图标、带计数、可点击的会话式行。现在两段用同一个 `SectionHeader`（同字号、同一个上边距，所以和上面「移动端」之间的距离也一致），标题右侧的加号在主目录开一条新会话，回到旧对话直接点下面列出的那一条。
- **每轮动手前先说明一句**：模型可以只回一条 tool call，pi 就照做——转录里一串工具卡、一个字都没有，用户看起来像消息被吞了。新增的提示词要求它在调用工具前先用一两句话说明打算做什么，并明确不要只发工具调用；简单确认类回答不强制展开。这是提示词层面的约束，模型仍可能跳过。

## v1.0.123

- **「无项目对话」固定在项目上面**：以前主目录只有几行散在「会话」顶上，一切进项目就像消失了，回去的路还藏在「项目」的加号菜单里。现在只要知道主目录，项目列表上方就有一条 **无项目对话**（当前就在主目录时是选中态，行尾显示它下面有几条会话），主目录的会话挂在这一段里，切到项目也不会跑掉。分组仍按每条会话自己的目录算，所以在项目里开出来的会话（包括从那个选择器选的）会出现在对应项目下面。

## v1.0.122

- **移除团队模式（Team Mode）**：彻底移除团队群聊、Captain 全局巡检、成员/任务/产物侧栏分段、`team-extension.ts` 与相关前后端命令和 DiceBear 依赖，顶栏标签页、默认新会话与右侧检视栏（文件 / 历史）恢复纯粹简洁。
- **修复拖拽面板分隔条后鼠标保持小手（`grabbing`）的问题**：`PaneSash` 拖拽时先记录 `body` 原有 `cursor` 再切换为 `col-resize` / `row-resize`，松手或按 `Esc` 取消时还原原值，不再在整窗残留 `grabbing` 光标。

## v1.0.121

- **团队默认角色改名**：Neon / Hydrogen / 金渐层 / Captain 改为 **天枢 / 天璇 / 天玑 / 天权**（北斗主题）。只改展示名，成员 id 和绑定关系不变；已有安装启动时自动迁移旧默认名，用户自己改过的名字不会被覆盖。
- **角色头像换成小动物**：接入 DiceBear v11 的 Bears / Cats / Dogs（CC0，本地离线生成，按 seed 稳定）。天枢是小熊、天璇是小狗、天玑是金渐层小猫、天权是浅色小熊，各自保留原来的粉彩配色；猫狗关掉场景与玩具，小尺寸下更干净。角色编辑里新增小熊 / 小猫 / 小狗切换，「随机换脸」保持当前物种。

## v1.0.120

- **本轮改动挂在助手的回复下面**：以前它是会话末尾单独一块（看起来像系统弹出来的面板）。现在它是这条 assistant 消息的一部分，正文和脚注之后；这一轮还在跑就出现（「本轮仍在进行」，行数随每次编辑增长），结束后数字定格。没改动就整块不渲染；历史里每一轮只显示自己那一轮的改动。
- **Enter 现在默认是引导（steer）**：以前「引导模式」默认关，回车其实是排到本轮结束（follow-up）——所以你发了 steering 要等很久，等到的还是「先把上个需求干完」。显式选过关的旧安装仍然按你选的来。
- **收到 steering 先回应再继续**：system prompt 里加了一条规则，模型拿到插话时要先用一两句话说明因此继续、改变方向还是停下来，然后再干活，而不是闷头做完最后顺带提一句。
- 排队条的措辞跟着真实语义走：steer 是「当前步骤结束后插入」，follow-up 是「本轮结束后送出」。
- 只读守卫的围栏也做 realpath：macOS 的 `/var → /private/var` 会让合法的项目路径被判成「项目之外」（fail-closed，但会挡住正常读取）。

## v1.0.119

- **修复 ⌘R 重载后终端面板一片空白**：重载后 `terminalOpen` 从 localStorage 立刻读回，而 cwd 要等 discovery 回来；这中间船坞开出的空 cwd shell 被「root 全被删了」的退休逻辑误杀，防重复开的标记又卡住不再开新的。现在 roots 未就绪不退休 shell、目录未知不开 shell，切项目退休最后一个 shell 后也会替新项目重开。
- **拖拽面板不再带着整页重渲**：落点变化只重画 `WorkbenchLayout` 的框架（透明度、落点提示、分割线）。拖拽 handler 工厂按面板缓存闭包、浏览器贴边对象按值缓存，`ChatPane` / `TitleBar` / `InspectorPanel` / `ArtifactPanel` / `BrowserDock` / `FileView` 加 memo；新增 `WorkbenchLayout` 用例钉住「内容不跟 `paneDrag` 重渲」。
- **会话末尾「本轮改动」卡默认收起，diff 改在右侧标签页打开**：卡片只剩「N 个文件改动 +A −D」一行，点标题展开文件列表（路径相对项目目录，行有 hover 样式）；点文件行在右侧编辑面板开「本轮改动」标签页，画的是打开那一刻的快照（commit 之后、下一轮开始后仍正确），可一键切到工作区差异；换到新的一轮列表自动重新收起。

## v1.0.118

- **全平台发版与构建链路提速**：放开 Release 并行代码生成（`codegen-units = 16`），桌面端发版构建跳过无用的移动端 `staticlib`/`cdylib` 双倍 ThinLTO 链接；修复 macOS `sync-worker.mjs` 环境变量名错误，将 `orbit` 与 `ax_control` 合并为单次 Cargo 构建。
- **Linux 包瘦身与超时根治**：将 CEF / `browser_cdp` 条件编译收窄至 macOS / Windows，Linux 桌面切回标准 `@tauri-apps/cli` + `lld` 链接器并采用 `gzip` 快速 RPM 压缩，不再编译与打包 ~200 MB 无用 CEF；移除阻塞 20 分钟且连续超时的 AppImage 打包步骤。
- **Windows 压缩与跨版本缓存修复**：Windows NSIS 安装包切换为 `zlib` 快速压缩并停止低效的 Windows Bun 缓存上传；发版工作流支持从 `main` 作用域触发与单平台按需构建、修复 Android NDK 缓存顺序，并内置可选 Cloudflare R2 `sccache` 远程编译缓存支持。

## v1.0.117

- **修复安装包启动 Pi 扩展加载失败（`Cannot find module './team-extension.ts'`）**：将 `resources/team-extension.ts` 补入 Tauri 打包资源清单与启动必需资源校验，并将打包回归测试升级为自动扫描 `gui-extension.ts` 所有同级 `.ts` 静态依赖；同时为前端 `useTeamLifecycle` 增加 `runtimeTarget` 就绪守卫与巡检异常保护，避免启动过早触发报错。
- **团队模式接入主界面语义 Token 与共享 Composer**：移除独立 `--team-*` 变量体系，团队聊天室、侧栏、成员/任务/产物面板与弹窗抽屉（`TeamModals`、`TeamInspectModal`）全部统一到 Orbit 语义 token 与共享 `Modal` / `Popover` / 控件；从主会话 `Composer` 抽出共享原语与 I/O，`TeamComposer` 直接复用 `ComposerBox`、`WorkspaceRoots`、附件卡片/拖放/粘贴、`@` 成员高亮、`SpeechInput` 语音输入与 `ComposerAction`。
- **标题栏关闭状态持久化与批量关闭底层**：用户主动关闭的标题栏会话持久化写入本地与原生耐久存储（`orbit.closedTitleSessions.v1`）并摘除恢复锚点，重启不再整排冒出；新增批量关闭标签页逻辑（单次切换活动页、统一回收空闲连接），并为会话级独立终端预埋数据结构。

## v1.0.116

- **Windows 安装包恢复**：v1.0.115 的 Windows 构建卡在一个只在 Windows 上编译的类型错误（系统根证书注入 OpenSSL 信任库时，传入的是 `cert_store_mut()` 的引用类型 `X509StoreBuilderRef`，而函数签名写成了拥有型 `X509StoreBuilder`），macOS / Linux 看不到；本版修复后四个平台的包一起发布。v1.0.115 没有发出去，它的全部内容（Team Mode、可拖拽工作台布局、全链路性能优化、安全边界收紧）都在本版里。
- **发版门禁修平**：Rust 单测与 clippy 现在在 macOS、Linux、Windows 三平台全绿。修掉了一批从未真正执行过的测试（多任务拆单测试按旧 API 编写、写盘临时文件改名后三个「写失败」用例失效、Windows 大小写 / PATH 合并用例在任何平台都过不了），并补齐了分支重命名后同步台账字段、死代码与 clippy 告警。

## v1.0.115

- **Team Mode 与工作台布局升级**：新增基于纯 Pi 的多成员协作房间（共享时间线、任务看板、工作树任务绑定、Captain 巡检）、可拖拽工作台多面板布局、钉钉结构化团队动态事实与术语词典（Team Facts），以及沙盒只读 `git_archaeology` 考古工具；同步补齐 Windows 端运行时、ConPTY 与 CI 门禁兼容。
- **全链路热点性能优化**：Git 提交历史合并为单次 `git log --decorate=short`（200 条提交从 ~7.7 秒降至 ~47 ms），当前分支改由 `.git/HEAD` 零子进程直读；会话末条回复改为末尾 16 KiB 逆向扫描，跨会话用量聚合与全文搜索改为零 Base64 分配的强类型并行扫描并解除 16 MB 漏搜上限；缓存 `node` / `pi --version` 探测结果（每次建连省 ~245 ms）；长对话上下文统计引入 `WeakMap` 记忆化并优化消息组 `React.memo`，流式每帧计算开销从 4~11 ms 降至 <0.06 ms；60fps 投屏静止帧先做 BGRA 掩码比对再做 RGB 转换；文件监听与 Git 轮询增加窗口隐藏暂停与空闲退避。
- **安全边界、隐式不变量修复与属性测试**：收紧 `session-guard` 只读沙箱（修复 Windows shell 路径归一化、NTFS 备用数据流、`.envrc` 与 `.git` 探测绕过）和通道外发防泄漏过滤（CommonMark 围栏长度匹配、带前缀密钥变量、URL 凭据、中文紧邻路径与内网/IPv6 地址）；修复会话分支索引精度、图片缓存哈希防碰撞、请求体字节预算与嵌套图片裁剪、RPC 崩溃草稿保留与分屏布局代数不变量；清理 2,165 行零引用死 CSS 与重复导出，并新增 TypeScript 与 Rust 属性测试集。

## v1.0.114

- **模型现在知道今天是几号**：组 context 时会在 system prompt 里放一段 `<current_date>`——当地日期、星期、时区和偏移，每个 run 开始时重读一次（跑过午夜的会话不会一直以为昨天是今天）。此前问「最新的日本动漫」，模型会拿训练数据里的年份去猜，搜索 query 里带着错的年份，工具再准也搜不到；现在这类问题有了参照，说明里也明确「以此为准，不要用训练数据里的年份推断」。日期和星期按本机时区算而不是 UTC，跨年跨时区不会写错一天；段落里不含具体时刻，避免每次请求的 system prompt 都变、把前缀缓存废掉。

## v1.0.113

- **新会话的第一句话现在真的能发出去**：新建会话、选「不在文件夹里工作」、或项目里还没开过会话时，输入框以前是灰的——这个页面没有绑定连接，也从来没有人去启动 pi。现在这一刻不预先挂 runtime：按下发送才起 pi，起完把这条消息直接送出去，并把这张页面绑到新连接上（不绑的话消息进了连接、屏幕上还是空的）。草稿会跟着会话一起搬过去，不会因为连接出现而丢掉刚打的字。手机端照旧等电脑端那条进程。
- 上一版的内容（引导模式开关、消息直接进会话、```diff 红绿、本轮改动卡）在 v1.0.111 已经上车。

## v1.0.112

- **用量页重做**（设置 → 用量）：新增「按渠道」，用供应商的真实品牌标记列出每个渠道花了多少钱，环形图悬停任一渠道时中心切到该渠道的读数；每日趋势改为按渠道堆叠的柱状图，费用 / Token / 请求数三种指标原地切换，补齐区间内没调用的日期，图例悬停会高亮对应渠道的色段。四张指标卡各带一条走势缩略图。
- 算不了钱的不再捣乱：模型目录里没配价格的渠道和模型费用恒为 0，现在收在最后一行的折叠项里，不进环形图、不参与百分比，只保留次数和 token 供对照。
- 渠道名与品牌标记共用同一套别名表（`src/components/providerIdentity.ts`）：`kimi`、`zai-coding-cn`、`github-copilot` 这类带渠道后缀或不同写法的 id，在供应商页和用量页显示成同一个名字。
- 标题栏标签页右键菜单改为「关闭其他标签页 / 关闭右侧标签页」，按标签栏里实际可见的全部标签页计算（包括还没起进程、只是保存过的会话）；当前页被关掉时自动切到保留的那一页。

## v1.0.111

- 运行中发出的消息立刻进会话：以前它只停在输入框顶上那行「正在引导…」，因为 steer 投递被排除在乐观气泡之外；现在一发送就是一条用户气泡，Pi 确认时原地替换，本轮结束而 Pi 队列里已没有这条文字就撤掉，发送失败则连草稿一起退回。排队条也不再重复已经在会话里的话，只留别处排进来的那几条。
- 设置 → 对话 → 队列新增 **引导模式**：关闭（默认）时运行中回车排到本轮结束之后（follow-up），打开则插进当前回合（steer）；两种状态下 ⌥Enter 都走另一个行为，输入框提示和发送按钮提示跟着变。这是本机偏好，不写进 `settings.json`。
- 会话里的 ```diff 段围栏按主题的 diff 配色画成红绿加减号，并给出「+N −M」概览；文件头和 hunk 头不算增删行。
- 一轮结束后，会话末尾出现「N 个文件改动 +X −Y」的汇总卡：一行一个文件，行数可展开成那次改动自己的 diff（与源码管理面板同一套渲染），「查看改动」直达侧边栏的变更页。只统计本轮工具真的改过的文件，命令输出里夹带的 patch 和读取内容不算。

## v1.0.110

- 内置 Pi 运行时升到 1.9.0，新增 **Google AI Ultra 订阅登录**：设置 → 供应商 → 订阅与账户里可直接登录个人 Ultra 账户，使用 Gemini 4 Hydrogen / Neon / Carbon 与 Gemini 3.5 Flash-Lite，额度算在 Ultra 的第三方月度额度上，不影响 Antigravity 和 Gemini app。同意屏显示的是 Pi（Google 只批准了 Pi 的 client）。
- 代码高亮改用 Orbit 自己的 shiki 主题：每个 scope 指向主题里的 `--syntax-*`，一份 token 适用于所有明暗方案和工作区主题，切换主题、强调色不再重跑 shiki，Diff、编辑器、文件预览共用同一个调色来源，旧的 `--shiki-dark` 双色调机制整套移除。
- 钉钉群选「全部工具」时，每轮起草前先把会话被历史只读回合收窄掉的工具补回来（`/gui-tools-set`，`src/features/channels/channelTools.ts`）：Pi 按会话文件里的工具集恢复长期会话，改设置不会自己长回 `bash`。进度查询、复盘这类「单轮只读」现在只在 `tool_call` 上拦截，不再把只读写进会话文件。抖音沿用同一套起草流程。
- Provider 图标补齐 Google AI Ultra 的 Google 标记，未识别的订阅通道也不再退回字母占位。

## v1.0.109

- 「模型端点」可为新会话分别选择默认 Provider 和模型。OpenCode 等 Pi 扩展注册的模型也会显示在设置中。
- 「钉钉 → 回复方式」可独立选择会话 Provider 和模型，保存后从下一轮起草、流程或开发会话生效。依赖 Pi 扩展的模型会交给桌面项目会话处理。

## v1.0.108

- Provider 设置页新增「Pi 运行时」分组，展示通过 Pi 扩展或运行环境动态注册的 Provider 与模型目录（只读来源），支持直接刷新运行时目录、应用配置并持久化默认模型到 `settings.json`。
- 修 Windows 最大化窗口下内置浏览器视图偏移遮盖聊天区：将 `set_position` 与 `set_size` 合并为单次 `set_bounds`，避免 CEF 读回 `(0, 0)` 坐标。
- 移除模型选择菜单在会话运行中多余的文字提示（运行中控件仍保持禁用）。

## v1.0.107

- 钉钉开发任务可以跟进关联的 GitLab MR。评审评论、提交和 CI 终态变化会触发只读复核。原任务显示复核详情，原群按回复设置接收关键状态。
- 钉钉设置新增「后台起草」。开启后，符合条件的文字问答在窗口重载期间继续处理。定时计划与 Skill 复盘由桌面主进程触发。
- 钉钉收件箱在回复旁展示记忆读写回执。可以查看本轮带入的经验、仍在收件箱的来源任务和实际写入的内容。
- 关闭顶部聊天标签页后，会话仍可从侧栏重新打开，正在运行的回合继续执行。模型菜单和远程访问面板的底色随主题调整。

## v1.0.106

- 聊天中已发送的图片缩略图边长缩小三分之一，窄窗口的多张缩略图会自动换行。点击仍可放大查看原图。

## v1.0.105

- 顶部标签栏与项目侧栏同步显示当前项目和主目录的会话。历史会话可以从标签栏直接打开，显示标签时不会提前启动 Pi。
- 可以从标签栏归档聊天。在 Windows 上，即使会话文件路径使用不同的分隔符，标签栏和侧栏也会识别为同一条会话，并同步归档和恢复状态。
- 模型选择器的悬停、选中、焦点和 Effort 动效都跟随当前主题的强调色。

## v1.0.104

- 钉钉开发任务按消息指定的分支、群设置或绑定工作目录当前的提交创建独立工作树。续做复用原任务的工作树和会话。收件箱显示实际采用的分支和提交。
- 钉钉的改动、测试结果和经验复盘走只读会话。自进化 Skill 保存未生成建议的原因，可以在「我的分身」查看或重新复盘。
- 钉钉起草可配置模型供应商。独立工作树会话在项目侧栏显示分支和对应目录。

- 修 Windows 上「会话」区块里主目录的会话成对重复：Rust 列会话时 agent 目录是 `join(".pi/agent")` 拼出来的，Windows 上那个 `/` 原样留在路径里（`C:\Users\x\.pi/agent\sessions\…`），而 Pi 写进 `state.sessionFile` 的是 `path.join` 的全反斜杠；开在标签页里的会话既在列表里又在 live 里，前端按字符串去重就差这一个字符，同一条列两遍。现在 agent 目录一律用平台分隔符（`PI_CODING_AGENT_DIR=~/.pi/agent` 的展开也顺带修好，之前会变成 `C:/.pi/agent`），列表、live 和标签页之间的会话路径统一按比较键去重、查找。1.0.95 修的是项目 cwd 的分隔符，这次是会话文件路径。

## v1.0.103

- 修 Windows 升级后标题栏变成两层：1.0.99 去掉了原生标题栏、由页面自己画最小化 / 最大化 / 关闭，但窗口状态插件默认连 `decorated` 一起恢复，`.window-state.json` 里还是旧版存下的 `true`，于是启动时又把原生标题栏加回来，叠在页面画的按钮上面。现在插件只恢复位置、大小、最大化、可见和全屏，装饰只听 `tauri.windows.conf.json` 的，老用户升级后原生标题栏不再出现。

## v1.0.102

- 钉钉群使用「全部工具」时，进度查询的只读保护随本轮结束，之后恢复这个会话原有的工具。

## v1.0.101

- 钉钉用 Jev 判断引用开发任务的消息。追加需求接着原会话和工作树处理，进度询问从原任务台账起草回复。

- 独立工作树弹窗直接显示本地分支、远端跟踪分支和标签，可搜索并选择，也可手动输入提交 SHA。`HEAD` 是默认起始版本。分支读取失败时可在弹窗内重试。
- 调整钉钉「起草上下文与记忆」里的滑块、默认技能和项目记忆布局。数值跟随各自的滑块，记忆统计和操作各有独立区域，窄窗口会自动换列。
- 钉钉群内引用开发任务时，可区分询问进度和继续修改。通过原群、绑定和发起人校验的续做请求会沿用原开发会话和工作树。

## v1.0.100

- **钉钉开发会话各用各的工作树**：群里 @ 三次修三个 bug，就是三份独立检出、三条 `orbit/<uuid>` 分支、三个开发会话，并行干活互不干扰，也不再动你正在用的目录。基线分支按群绑定配置（设置 → 群 → 「开发基线分支」，每个 root 可分别指定，默认 dev），创建时先拉远端最新，拉不到就用本地分支并在收件箱注明。多目录项目的每个 Git root 各开一份工作树，非 Git 目录原样挂载；提示词明确告诉 agent 它已在专属分支上，跳过技能里「从 base 切分支」那一步，MR 回到配置的基线分支。会话仍归在原项目下，收件箱显示「独立工作树 · 分支」。实现在 `src-tauri/src/dingtalk/engine/tasks.rs`（`prepare_project_session`），对照 `docs/SESSION_WORKTREES.md`。

- 钉钉消息中的文件、视频和语音可供起草和开发会话读取。在收件箱确认回复时，可以手动附上本机文件，Orbit 会在正文发送成功后逐个发送附件。
- 修复标题栏堆积空会话标签的问题。后台任务开始对话后才会显示为标签，接回已有对话时复用原标签。打开已失效的标签会将它移除，并回到可用页面。

## v1.0.99

- **Windows 的窗口和 macOS 一样融为一体**：去掉那条白色原生标题栏，标签栏一直顶到窗口上沿，最小化 / 最大化 / 关闭由 Orbit 自己画在右上角（Windows 11 保留圆角和阴影），拖动标签栏空白处移动窗口、双击最大化、拖到屏幕边缘贴靠照旧。设置、搜索、收件箱、自动化、钉钉 / 抖音各页的顶部标题条都给这三个按钮让了位，浮在窗口上的浏览器 / 屏幕画中画也不会再盖住它们。只在 Windows 生效，macOS 和 Linux 不变。
- 修 CI：上两版新加的两个本机缓存键（上次模型、模型目录）补进了「localStorage 键要么镜像要么声明可丢」的守卫名单。

## v1.0.98

- **Pi 还在启动时就能选模型、切模式**：首页出现的那一两秒里，模型菜单可以直接打开——目录是上一次 `get_available_models` 存在本机的那份（`lib/model-catalog.ts`），搜索、分组和在线时一样；现在选的模型先记下（chip 立刻就是它），连接拿到 `get_state` 后、放行之前先 `set_model`，Pi 确认了才写默认模型，所以第一条消息用的就是选的那个；Pi 不认这个模型就回滚并提示，连接照常在线。多 agent / 浏览器操作 / 电脑操作三个开关同样在启动中可点：开关值先落本地，连上后由 `ensureSessionModes` 推给 Pi。发送仍然要等 Pi 在线。

## v1.0.97

- **「我的分身」的保存状态说清楚**：「回复示例」一直是可选的——保存前只比较两个框和磁盘上的是否一致，Rust 侧只 trim 和限字数，示例留空照样存。但按钮只在有未保存改动时才亮，旁边的提示又是固定的一句「偏好保存后，从下一次普通群聊起草开始生效」，于是存过一次之后按钮灰掉，看起来像是因为没填示例不让存。现在提示跟随状态：有改动时写「有没保存的修改」，和已保存的一致时写「偏好已保存，从下一次普通群聊起草开始生效」，两个框都空时才是原来那句；和设置页其余部分的「所有修改都已保存」一致。补了测试：只填表达偏好、示例留空能保存，存完后提示变成已保存、按钮变灰。

## v1.0.96

- **输入框的模型位即时显示**：Pi 进程冷启动到 `get_state` 回来要一两秒，之前这段时间只能写「选择模型」。现在把 Pi 上一次确认的模型（含 Effort 档位）记在本机，连接还在建立时先画出来，真实状态一到再换上；预览期间按钮仍是禁用态。首次升级后的第一次启动还没有记录，从第二次起即时。
- 同时带上 v1.0.94 / v1.0.95 两个 Windows 修复：Tauri 给出的 `\\?\D:\…` verbatim 路径不再原样传给子进程，Pi 不会再在启动时因 `lstat 'D:'` 退出；项目路径按规范化后的键比较（`\` / `/` 不再当成两个项目），侧栏会话不再成对重复、项目名不再显示成整条路径，子进程也不再弹出多余的控制台窗口。

## v1.0.93

- v1.0.92 没有发出去：它的 Android 包编译失败（六个新加的钉钉命令漏了 `#[cfg(desktop)]`，而钉钉模块只在桌面编译），发布工作流要求全部平台通过才发布。这一版包含 v1.0.92 的全部内容，Android 已修。
- **钉钉回复按 Markdown 发送**：普通消息走 `--markdown`，标题、加粗、列表、表格、代码块在钉钉里直接渲染，提示词改为「按需使用 Markdown 排版」；引用回复钉钉只收纯文本，所以仍把 Markdown 拉平后挂在对方那条下面。出站过滤在 Markdown 模式下保留代码围栏，但把 `![图片](…)` 改成普通链接——DWS 把 Markdown 图片语法当作允许从磁盘上传文件。@ 某人时 @ 单独成一段。流程阶段的交付也可以用 Markdown；设置里「回复形式」的说明相应更新。

## v1.0.92

- **会话级 Git worktree**：在项目菜单或聊天输入框的分支菜单选「独立工作树会话…」，挑一个起始分支、标签或提交，就得到另一条 `orbit/<uuid>` 分支和一份独立检出，两份可以同时改同一个相对路径，提交、合并、推送仍由你在各自分支上做。可勾选「使用起始分支的最新远端提交」先拉基线，或「复制当前目录的未提交改动」把源仓库磁盘上的改动（含未跟踪的新文件和删除）带过去；被忽略的本地文件在仓库根的 `.worktreeinclude` 里按 Git 忽略规则列出即可一并复制，冲突时直接报错回滚。「移除」回收检出目录但保留分支和 Pi 会话，之后能从原项目的工作树列表恢复；先关掉占用该目录的会话和内置终端。对照 Kimi 的实现见 docs/SESSION_WORKTREES.md。
- **钉钉多群**：设置里可按群名、群 ID 或项目搜索绑定，多个群可以绑同一个项目，各群分别保存回复方式、技能、岗位配置和会话；给已有群切换项目会生成新的绑定 ID，旧项目的计划和会话仍归原绑定。每个群多了「允许自动开发」开关：新绑定默认关，判为需求的 @ 留在收件箱等你点「交给 agent」；旧绑定升级后沿用原来的行为。
- **「我的分身」**：表达偏好和回复示例按登录的组织与用户存在本机，下一次起草就载入系统提示，独立于项目记忆开关。其中「自进化 Skill」打开后，交付成功的开发任务和已完成的群流程会自动复盘（也可以手动选近期任务），Pi 用一次无工具的调用判断有没有可复用的方法，提出创建或更新 Skill；你在设置里核对来源、现有内容和建议内容后再采用或忽略。采用的 Skill 按账号、群、项目加载到后续会话，能单独启停、锁定更新或恢复历史版本。
- **本人电脑指令**：在 Mac 上给某个群启用「本人电脑指令」后，你本人在群里发 `/电脑 打开项目`，Orbit 核对原始消息、发送人和当前账号后直接在访达打开这个群绑定的目录，不经过 Pi 和模型；回执按本群回复方式生成待确认或自动发送。权限按账号、群、项目生效，初始关闭，切换绑定项目后要重新开。DWS 的个人消息订阅会过滤本人发言，所以 Orbit 约每 12 秒检查一轮开了指令的群。
- **流程脚本改用自然语言**：`触发 适用提示` 和阶段的 `当 条件` 直接写人话，不再靠关键词两两求交集。起草 agent 结合上下文判断要不要走流程、在本群候选里选流程和适用阶段，Orbit 校验版本、阶段顺序和必经阶段后锁定定义版本。
- **续接 MR**：起草 agent 判断这条 @ 是不是在催上一个 MR 并给出原任务 ID；Orbit 校验任务归属、仓库和分支后查 GitLab——MR 已存在就回当前状态，分支已推送但没有 MR 就建草稿，目标分支仍有歧义就留在收件箱让你确认。
- 「跳过无意义消息」（原「不回骂人和刷屏」）：模型只有确定这条 @ 没有交流意图才忽略，并在收件箱记下原因；关掉开关后模型仍返回忽略的，会留在收件箱待处理。消息里的图片会从原始钉钉消息解析出来（包括只留了「[图片]」占位的旧记录）。发出答复后可以在收件箱的「本群记忆」里更正以后应参考的结论，更正只在原账号、群和项目下生效。
- **工作区**：打开标签页先选中工作区并显示聊天面，再等 Pi 建连；连接回调按发起时的工作区、目录和连接 ID 回写，旧连接晚到不会写到别的面上。分屏按所属工作区 ID 绑定连接，聊天面重新可见时一次性读取文件和正文，不再把上一个会话的消息或轮次耗时挂到新标题下。流式更新按动画帧合并（`useFrameStream`），分组边界按消息快照缓存，ChatPane 只为当前窗口生成行：读取输入框当前任务计划 70 → 0.16 µs，归约一条文本增量 96 → 8 µs，一万条会话里按路径取标题 2.5 ms → 0.016 ms，50 次流式更新标题栏提交 50 → 0 次（docs/PERF.md §10）。
- 侧栏的会话行多了「归档聊天」，设置 → 通用里能看已归档的聊天并恢复；归档标记存在独立于 WebView storage 的本机文件里，localStorage 写满或被禁用时窗口照常可用。

## v1.0.91

- 钉钉群可以配一份显式的数字员工定义（设置 → 钉钉 → 某个群 → 「数字员工」）：岗位、流程脚本（`阶段 名称 | 岗位 | 任务 [确认] [当 条件]`）、资料、定时计划，带版本、保存时做职责冲突检测。群里 @ 你的消息按关键词路由到流程（没命中走默认，没配流程照常起草）；每个阶段一个隔离会话，结果交回 Rust 推进：下一阶段、等你确认、等你补充（岗位写 `WAIT_INPUT`）、完成后由你确认发送——流程结果永不自动发。普通的收件箱 patch 推进不了流程任务，发送闸要求走完且人工确认；任务详情里有阶段进度、上游结果和执行记录，失败可重试。到点的计划只为当前登录账号、每个时间槽发一次。

## v1.0.90

- Pi 进程崩溃时，错误条先显示 Node 的错误头行（`Error: …` / `TypeError [ERR_…]: …`）、多段消息的前几行，以及第一帧落在 Orbit 自带 runtime 里的栈。之前只保留最后两行含关键词的内容，栈帧里的 `modules` 把真正的错误挤掉了，Windows 新装机器上只能看到「Pi 进程已退出（1）」加一帧入口栈，看不出原因。
- Pi 进程非零退出时，整段脱敏后的 stderr 写进 Orbit 日志（`[pi-exit]`，Windows 在 `%LOCALAPPDATA%\ai.pi.gui\logs`），别人电脑上的崩溃也能拿着完整报错对。

## v1.0.89

- 「垃圾」收窄为没有内容的东西：骂人、脏话、刷屏、广告、乱码才判 ignore、才不进记忆；寒暄、致谢、确认、闲聊照常回、照常记——群里说的话都是这个群的语境。设置里的开关改名为「不回骂人和刷屏」。

## v1.0.88

- 钉钉的群聊记录改成照 Mastra Memory 的三层取法，每一层都能在设置里调：群里最近几条总是带（默认 10）；这条 @ 之前、之后各带几句（默认前 3 后 1）；再往前翻一段（默认 80 条）按用词相关度找几条相关片段，每条各带前后一句，命中的那行用 ▶ 标给 agent（默认 3 条）。数字员工自己的回复标成「我」，拉不到记录时写进 notes 而不是静默。

## v1.0.87

- 钉钉改为一个群一个长期会话：每条 @ 都接着它起草，同一群排队、不交叉，侧栏里已开着就复用。数字员工记得之前群里让它做过什么，「我都让你做啥了」不再答「查不到」；起草规范里相应去掉了「每条 @ 都是新会话」的说法。
- 群聊片段总是带最近三条，更早的只补和这条 @ 相关的；群会话按群命名。

## v1.0.86

- 发布包按发布标准编译（thin LTO、单 codegen unit、去掉调试信息）：二进制 43.3 → 33.8 MB。同机基准实测冷启动到可输入从 2,090 ms 降到约 1,330 ms（快了约三分之一）。分段数据第一次写进 docs/PERF.md §9.5：七成耗时在 Orbit 第一行代码之前，是 macOS 对 ad-hoc 签名二进制的 exec 时校验，随二进制体积走；「CEF 初始化」本体约 250 ms。下一步最大的一块是用真正的证书签名。
- 启动时不再为钉钉记忆服务预先建立 TLS 客户端（160–290 ms，读系统钥匙串），改为第一次请求时再建；`setup` 钩子现在逐步计时并随总数写进日志，哪一步变慢会直接看见。
- 模型图标改从 `@lobehub/icons` 的纯 SVG 组件按同一张表加载：chunk 1.92 MB / 1,065 模块 → 0.49 MB / 156 模块，antd / rc-component / cssinjs 整个家族不再进包。匹配规则不变，有测试钉住；表由 `scripts/sync-model-icons.mjs` 生成，`bun run check` 校验它与 lobehub 同步。设置页的配对二维码改用 `uqr` 画内联 SVG，`antd` 不再是直接依赖。
- 删除 352 个没有任何引用的导出和一个只有测试在用的组件。新增两个守卫并接进 `bun run check`：`check:dead-exports`（`src/` 里没人引用的导出让 CI 失败）和 `check:model-icons`。
- 修复：`localStorage` 写满或被禁用时，打开会话不再以一条红条收场，历史照常装载（项目 → 会话表改为内存常驻，写失败只影响磁盘副本）。

## v1.0.85

- 钉钉群可以勾选数字员工技能（Agent Skills）：设置里有「默认技能」，每个群可以「跟随默认」或从用户目录和本项目的技能里多选。起草按三种来话（聊天 / 需求 / 要本人决定）的通用标准判断；判为需求后，开发会话开工前先读完整的 SKILL.md，并核对它是否真的读了（记进收件箱）。新增数字员工 Skill 规范（docs/DINGTALK_SKILLS.md），本机附带通用的 `deliver-mr` 和 IDE 组的 `ide-agent-team` 两个示例。
- 起草和开发回合的提示分两层：回复规范、三种来话（聊天 / 需求 / 要本人决定）的判断标准、输出格式进系统提示（新扩展命令 `/gui-channel-context`），用户消息只带这一条 @ 的数据。新增「本群最近的工作」台账：开发中或刚做完的需求带分支、状态和进度，新开的会话也知道上一条在干什么，「做完了吗、在哪个分支」不再转给本人。
- 垃圾由 agent 判断而不是词表：起草可以把一条 @ 判为 `ignore`（只是确认、致谢、只有图片），每条问答给出「记不记」的判断；账本由 agent 整理（设置页「整理记忆」，账本每多 20 条也自动整理一次）。出站过滤把 Markdown 拉平成钉钉纯文本、去掉开头重复的 @；agent 漏写 REPLY_ACTION 但其余表头齐全时按 answer 处理并记一笔。
- 收件箱显示开发会话所在的分支；只读守卫拦下的次数记进 notes。新增起草提示的消融评估脚本（`scripts/eval-dingtalk-draft.mjs`，真实 Pi 会话、预注册规则、自动打分与泄漏审计）：规范层比「只有输出契约」高 5 分留下，技能三节没证明自己值那 2000 字、默认不进起草。

## v1.0.84

- 钉钉群里的开发需求会直接交给绑定项目的普通 Pi 会话。agent 收到消息原文和引用，可以在主目录和所有附加目录之间读代码、修改和验证。历史工作树会话和已关联的 GitLab MR 仍可打开。
- 钉钉任务按群设置发送完成结果或留待确认。需要本人决定的事项留在原消息下。已发送回复的排查方法可以按源码核对、复用和撤回，也可以手动保存同一账号跨群使用的个人经验。
- 聊天输入框按会话保留文字和附件草稿。修复连接退出及历史分支切换时可能显示错误会话内容的问题。
- 缩短桌面聊天首屏的加载时间，改善登录 shell 输出较多时的启动延迟。长会话重命名、流式工具更新和大目录的 Git 变更树减少了重复读取和计算。
- 侧栏隐藏抖音入口。

## v1.0.83

- 新增钉钉和抖音频道。Orbit 在绑定的项目里为钉钉 @ 消息和抖音作品评论起草回复，待处理的内容集中显示在频道收件箱。
- 钉钉收件箱用状态标签标出监听、连接和异常，旁边显示最近的事件或重试时间。
- 自定义模型端点可用 Pi 内置目录补齐上下文、输入输出类型和思考档位。聊天菜单直接读取 Pi 的 Effort 档位，单档位也显示滑杆样式。
- 「设置 → 外观 → 窗口背景」新增视差幅度滑杆，支持从 25% 调到 400%，调整会立即反映在壁纸上。
- 改进文件树跟随目录变化时的刷新和大目录展开体验。

## v1.0.82

- 修复多个项目各有会话在跑时切换项目 / 会话的几种错乱：正在跑的会话不再被自己停掉（之前某些路径会拿旧连接 id 重起进程，或在刚发出消息的那一瞬原地切会话——pi 会先中止当前一轮）；不会再突然出现一条空的、离线的会话挂在页面上；会话的标题和正文不再分属两个会话，transcript 缓存也不会串进别的会话。
- 切标签页不再重新挂载会话面：最近 6 个标签页保持挂载，切回去时滚动位置、「显示更早」展开的范围、输入框都原样保留；不在屏幕上的会话不再跟着流式帧重渲染。
- 切标签页的开销更小：模式同步、状态读取、统计读取都从每次 2–3 次往返降到 1 次，历史装载只 stat 一次文件。
- 刚关掉的会话若还在中止中，重新点开它会等它关完再起进程，不再出现两个进程写同一个会话文件；收起侧栏点项目也走标签页系统。
- 浏览器列按会话分：页面记着自己属于哪个会话标签页，切会话 / 切项目时整列切换，别的会话的页面只是隐藏、不关闭，切回去原样回来；后台会话打开的页面只进入它自己的列。
- 输入框上的任务行只显示当前这一轮的计划：随本轮出现、本轮结束就消失，模型没关掉的列表不会被当成还在进行。
- 性能 HUD（⌘⇧P）新增 pi 进程数 / 上限和总内存。

## v1.0.81

- 修复手机端语音通话接通后不到一秒就挂断、提示「音频上传跟不上」的问题。手机麦克风音频改为只发不等，不再依赖电脑逐帧应答；只有上行真的积压约二十秒音频才会报错。电脑端把所有慢命令都移到后台，任何请求超过 200ms 不再堵住整条连接。
- 电脑端新增日志文件（macOS 在 `~/Library/Logs/ai.pi.gui/`，按天一个文件，保留一周）。语音通话的路由、音频上传统计和挂断原因都会记录，手机端的记录会随配对连接写进电脑端同一个文件。
- 「设置 → 外观 → 配色」新增 20 套五段渐变配色，整套调色板由渐变色标推出。
- 收件箱里的长评论改为按真实高度折叠，不再按字数猜测。

## v1.0.80

- 修复 HTML 产物预览有时只显示顶部一截的问题。预览会填满阅读区，并随窗口高度调整，长报告可直接滚动到底部。

## v1.0.79

- 聊天图片、生成图和文件预览支持 WebGPU 景深视差。全窗口壁纸会跟随指针，两个效果都可以在「设置 → 外观」中单独开关。
- 「设置 → 外观 → 配色」新增 9 套柔和配色。每套提供 50–900 色阶预览，切换后立即应用于整个界面，并适配浅色和深色模式。

## v1.0.78

- 输入框上方的 App Root 收进下拉菜单。切换目录后，分支入口、文件树、搜索、变更面板和新建终端都跟随所选目录。
- 修复收件箱顶部 GitHub、GitLab 和「添加连接」互相重叠的问题。切到单栏时，列表会填满可用宽度。

## v1.0.77

- GitHub / GitLab 收件箱新增分页、筛选、已读状态和手机入口。修复打开 GitLab 讨论时因缺少提交列表而黑屏的问题。
- Ask、Review 和「交给 agent」使用独立会话。关联会话可以打开原条目，查看新增评论、评审和提交，并把摘要追加到草稿。
- GitHub PR 的检查页新增失败证据和修复进度。修复回合结束后会等待新提交的 CI 结果，并显示对应检查的验证状态。
- 会话运行时，模型菜单仍可显示只读的 Effort 档位。需要请求供应商或写入会话的同步操作会等到会话空闲。

## v1.0.76

- 聊天里带附件图片的消息，缩略图的右缘重新和气泡、输入框对齐。此前点击预览的包裹层让多图一行时右缘比气泡凸出一截；加载中的占位也改成和缩略图同尺寸，图片出来后不再跳动。
- 窗口壁纸模式下，弹出卡片不再是压在壁纸上的一块实心板：底色让出一半、靠模糊兜住底下的正文；浅色主题多留一点底，避免黑字浮在照片上发灰。

## v1.0.75

- 供应商页会列出 Pi 自带、且已经填了 API Key 的 provider。智谱 GLM Coding Plan（`zai-coding-cn`）这类订阅通道填完 key 就直接出现，不用再手写 `models.json`。
- 智谱 / GLM Coding Plan 的 provider 图标改用智谱 logo，不再显示首字母方块。

## v1.0.74

- 多 root 项目只需选一次目录：点输入框上方的 root 名字，右侧文件树、搜索范围、变更 / 提交面板、提交历史和新开的终端一起切到那颗目录；被选中的那颗用强调色标出。
- 审阅标签页按文件自己所在的 root 跑 git，打开附加 root 里的文件 diff 不会再拿主目录去比对。
- root 从工作区里删掉时自动回到主目录，不会停在一个已经不存在的路径上。

## v1.0.73

- 多 root 项目的输入框上方改为逐颗列出目录和它自己的分支：每颗 root 各自切换、新建分支，互不影响；非 git 目录只显示名字。
- 终端标签条可以选择新终端开在哪颗 root 下，`+`、新建 Pi、恢复 Pi 都跟着这个选择；其它 root 上已经打开的 shell 不再被误关。
- 填入密钥的提示改成一行输入条：钥匙图标、显示 / 隐藏、行内保存，说明下沉到输入框下方。

## v1.0.72

- 输入框上方的分支标签跟随当前会话的工作目录。在 Orbit 内切换分支后立即更新，在终端切换后也会自动刷新。不同 worktree 分别显示自己的分支。
- 点击聊天中的图片缩略图可打开大图预览，支持缩放和按 Esc 关闭。历史消息中的图片同样支持预览。

## v1.0.71

- 内置 Pi 升级到 1.7.0。桌面终端可启动 Pi、恢复会话并显示运行状态。新增 OpenRouter 和 Radius 图片生成支持，通用设置可单独控制四种 Pi 通知。
- 删除会话后，侧栏会保留当前选中项或选中同一项目的相邻会话。日期分组按本地时间刷新。长会话的流式输出减少了重复处理，文件树与目录标签页共享目录读取结果。
- 修复 Rime Prism 双工通话新建会话时切走语音页的问题。手机端在识别或上传失败时会显示提示，播放回复结束后回到「在听」。Android 配对兼容把 `orbit://pair` 主机名解析为路径的 WebView。

## v1.0.70

会话运行时仍可打开并搜索分支和模型菜单。切换或新建分支、切换模型和调整思考强度会在运行结束后恢复。

打开文件或切换编辑器标签页时，右侧文件树会自动展开上级目录、滚动到当前文件并高亮选中行。

## v1.0.69

拖动右侧产物预览的左边缘可以调整宽度。预览会记住上次的宽度，双击分隔线恢复默认。

「正在压缩上下文」保留 shimmer 动画，隐藏经过的秒数。

## v1.0.68

打开模型菜单时会自动读取当前模型的 Effort 档位。桌面端的自定义 OpenAI Responses 模型在没有缓存时会自动查询，失败后再次打开菜单会重试。档位由原有的 Effort 滑块呈现，最高档保留银河动效。

## v1.0.67

桌面端打开模型菜单时，会自动查询尚未保存档位的自定义 OpenAI Responses 模型。查到后即可选择档位，查询失败时可以在菜单里重试。

## v1.0.66

模型菜单会列出当前模型支持的 Effort 档位，点击档位名即可切换。桌面端可以查询自定义 OpenAI Responses 模型的档位，查询结果会保存并自动同步到会话。Provider 拒绝 Effort 参数时，会话会标明是哪项设置出错。

应用因帧率下降而暂停装饰动效时，加载指示器仍然会转动。

## v1.0.65

上一代 ElevenLabs Speech Engine 全部删掉了。语音通话从上一版起就走 Rime Prism，但旧的管子、九条 `speech_engine_*` 命令、`@elevenlabs/react`、本地 3001 健康检查和 `/desk` 队列客户端一直留在树里，没有任何东西在调。`tools/speech-engine` 连同它的 `up.sh`、隧道和 repoint 一起删除 —— 它的 README 还在教人开麦前先跑一遍。

分类那一次 Jev 调用（`voice_classify`）原来长在 ElevenLabs 的文件里，但 Prism 这条链路一直在用，现在单独成 `voice_gate.rs`，命令名、参数、请求都没变。

顺手停掉了一个每秒空转：`desk.ts` 的通话轮询在删除管子后已经没有对端，仍然每秒钟打一次 127.0.0.1:3001。现在只在挂断后用 `rime_speak` 念一句。

同一个版本里修了 Prism 的 nudge：`prism_instruction` 放错在 `response.metadata` 里，Prism 会拒掉整个事件并显示成通话失败，现在放到 `response` 上，`metadata` 只留 cause。

## v1.0.64

Pi 起不来时，Orbit 不再只说一句「无法启动」。探测现在留着 stderr、退出码和耗时，并且**不再让整个应用不可用**：设置里新增「运行诊断」，一台机器上 Node 与 Pi 的路径、版本、探测结果和缺失的运行资源都列在同一页，可以一键复制成文本发给别人。Windows 首次启动时被杀软扫描拖慢的那一次探测会重试一次，超时和真的起不来从此分得开。

设置里新增「用量」：所有会话累积的 token、缓存读写和费用，按天、按模型、按项目、按类型分组，还能看到分叉会话和缓存读取占 prompt 的比例。缓存预热到底值不值，第一次有了数字。

凭据可以用命令给了。`op://vault/item/field` 之外，填 `!security find-generic-password -s openai -w` 这样的命令也行：命令不经过 shell，解析出的密钥只在保存时落盘一次，命令本身留在本机的 `secret-refs.json` 里。

「技能」页的「添加技能」不再是个死按钮：粘一个 `npm:@foo/bar` 或 `git:github.com/user/repo` 就能装、能卸、能更新，`pi update --extensions` 的逐包版本差异直接显示在面板里，失败时 npm/git 说了什么也原样贴出来。

## v1.0.63

v1.0.62 did not publish. The phone command mirror called `rime` as if it lived in that file. Rime is a sibling module, so the call now goes through the crate root, and only on desktop. Empty replies use the same JSON helper as the other commands.

## v1.0.62

v1.0.61 did not publish. The build stopped on a type error in the session switch: a missing connection path was passed where a path string was required. That check now keeps the path only when it exists.

## v1.0.61

The window picture covers the whole window. It is no longer only the chat column. The rail, the title bar and the empty home show the same picture. The home galaxy stays off while a picture is set. The opacity slider still decides how solid that picture is.

## v1.0.60

A phone can start a voice call. The microphone and the speaker stay on the phone. Prism still connects on the paired computer, so the computer has to be on and the phone has to be paired. The Rime key stays on the computer.

On Android, two volume-down presses within half a second open the voice page and start the call, while Orbit is in front. The volume still changes. Volume-up does nothing to the call. This does not work from the lock screen or from another app. iPhone cannot use the volume keys this way.

## v1.0.59

Window glass is gone. The window stays opaque. Appearance no longer has window glass, window opacity, or frost. A saved glass setting is cleared on launch. The home page keeps its galaxy plate.

Opening a session while the home connection is still starting no longer snaps the view back to the empty home when that start finishes. A trailing slash on the project path no longer starts that home connection twice and kicks you out of the session you just opened.

The new-session button in the rail no longer paints a bright full accent. On a dark rail the accent lightness is capped, so a light theme colour does not glow. Light mode keeps the accent.

## v1.0.58

Starting a voice call opens a new session in the current project and shows it in the left session list. Later requests in the same call send only the new ask, not the whole transcript again.

Pause, hangup, and leaving the voice page stop playback and stop anything that call still wanted to send.

Spoken lines are not canned. Prompts describe the shape and use what was actually said. They do not name example tasks, and they do not use a sentence that would fit any request. The session title comes from the request, not a fixed label.

A quote in the composer is the first lines of the field, not a card above it.

## v1.0.57

A voice call that Rime cannot finish is handed to Pi with the call so far. If no desktop session is open, this opens one in the current project. Rime says it is checking the specific thing — the wording comes from a prompt, not a fixed sentence — then speaks Pi's result when the work is done.

A finished reply is no longer reported as an interruption. That was the red "played before the session was last quiet" line.

## v1.0.56

v1.0.55 did not publish. The call classes used parameter properties, which this project's typecheck rejects. The fields are ordinary now.

A queued steer sits at the top of the composer box, above the branch row, not under the toolbar. The hairline is the bottom edge of that row.

Question options keep their accent stroke inside the rounded card. WebKit no longer paints a rectangular outline past the frosted corner.

A voice call is Rime Prism. The microphone, turn-taking, interruption and speech stay there. Jev only decides whether the words go to the session that was open when the mic came on. Settings keep one Rime key; the ElevenLabs engine id is gone.

## v1.0.54

An empty project list no longer stretches to fill the rail. The add control is a larger dashed tile, centered under 「项目」, and 「会话」 sits directly beneath it.

A short user prompt no longer wraps its clock. The time stays on one line under the bubble, in the flow, instead of being clamped to the bubble width and painted over the next message. A provider error wraps inside its own row.

## v1.0.53

The colour system is MonoCode's. The default is a neutral grey: hue 240, saturation 0, dark lightness 9. Named themes write `--wt-*` and the stylesheet overrides text, accent, links, headings and code colours. Glass washes use the same formulas: an opaque rail mixes the background 10% toward black, and a glass rail is the theme colour at the window opacity.

A debug build keeps its Chromium profile in `~/.pi/agent/browser-dev`, so `tauri dev` can run beside the installed app. They still share the bundle id and the sessions under `~/.pi/agent`.

The empty home no longer paints its galaxy plate while window glass is on. A queued message is a footer row inside the composer, not a card above it. An empty project rail centres its add button. The running indicator is a dashed circle. Window glass stays off until it is turned on.

## v1.0.52

The page under the sliders was opaque, so no setting made the desktop visible. It now paints the desktop behind the window into its own layer, and frost and opacity are drawn on that: moving the sliders changes what you see immediately, and nothing can be lost between the window and the page. Appearance grows a desktop-sample row that says when the last capture happened, and asks for screen recording only if a capture failed.

A `glass-wry` build is the other mechanism, for development: the page is genuinely see-through there and macOS blurs the real desktop behind it. It has no in-window browser column.

A queued message sits above the composer, outside the box being typed in. The task strip no longer counts itself — the open list is the count. Sessions without a directory sit straight under 「会话」.

## v1.0.51

The window opacity slider was changing a tint behind an opaque Chromium page, so 15% still looked solid black. The page background is cleared again after the first paint, and the slider washes the window itself.

A secret prompt sits in the composer, not as a second card above it. The task list in the composer shows the points only. The new-session button uses white text on the accent fill.

## v1.0.50

A queued steer and a quote sit inside the composer, not as black cards above it.

The steer is a footer row in the box: the words, 「正在引导…」, and the recall. The quote is a row above the draft, on the composer's own surface. Neither paints an opaque card over the wallpaper.

## v1.0.49

The agent can ask while it works. The composer becomes a question card: one prompt at a time, choices plus a typed answer. Dismissing the card ends the turn. The answers stay in the transcript.

Window glass is the whole window. Opacity is how solid that window is. Frost is the desktop blur behind it, and zero is no frost. A low-power or frame-dropped machine no longer turns the glass off while the switch stays on.

## v1.0.48

v1.0.47 did not publish. The Android package compiled the desktop speech-engine commands, and that module is not part of the phone build.

Those commands still run on the computer. The phone only asks for them. The phone binary no longer compiles them.

## v1.0.47

Dark windows are transparent. The desktop is frosted behind them.

macOS uses the system under-window material. Windows uses Acrylic. The page no longer paints a solid canvas over that blur, so the wallpaper shows through. Light mode stays opaque, and a low-power or frame-dropped machine drops back to a solid window.

Appearance calls the extra dark wash frost strength. Zero is the clearest. Window glass is on unless it was turned off.

## v1.0.46

Intel Mac packages are paused. The release still builds Apple Silicon, Linux, Windows, and Android. The Intel job is commented out in the workflow, not deleted, so it can be turned back on.

## v1.0.45

A reply can be quoted as a card, not a block of markdown. Drag a file pill into Finder. Copy a screenshot into another composer's draft.

Office files, EPUB, SQLite, notebooks, archives, and fonts open as previews. Spreadsheet columns and rows can be resized from their edges.

Settings can point titles, commit messages, pull request text, and voice cleanup at a cheap text model. Leave it off and commits still go through Pi once. An agent that needs a secret gets a private card; the value does not enter the chat. A settings credential can be a 1Password `op://` reference.

The phone asks the computer whether voice is up, instead of looking for a server on itself. The left rail can start a new session. Reference checkouts live under `references/`.

## v1.0.44

Scrollbars stay off. Scrolling does not.

One rule hides the thumb on every scroller — chat, rail, editor, code block, terminal — and leaves wheel, trackpad, and keyboard scroll alone. The Mac webview ignores `scrollbar-width`, so the webkit rule is part of the same rule. Linux and Windows no longer draw a separate thin bar.

## v1.0.43

Web search results sit a little smaller.

The site row and the page cards were a size larger than the rest of the turn. The row is shorter, the cards are shorter, and a turn that searched several times no longer pushes the answer as far down.

## v1.0.42

Typing in the composer no longer shakes the chat above it.

Measuring the field used to collapse it for one layout. That grew the transcript, the browser clamped the scroll position, and stick-to-bottom pulled it back. The field now keeps its space while it is measured, and a one-pixel height wobble is ignored. Turns use their real height, so a viewport change cannot swap in a 240px stand-in and bounce the list.

A search stays on screen after Working folds, as the pages it found. A `todowrite` plan stays too: the list sits in the turn, and the current item sits above the composer.

Opening the app no longer reads the login keychain. Chromium cookies are decrypted only when you import them, with the password you type for that import. It is not saved, and the next launch does not ask again.

The left rail still scrolls. The thumb stays hidden. Appearance picks a hue on a slider instead of a row of swatches.

## v1.0.41

A voice call no longer starts its own Pi.

ElevenLabs still listens and speaks. The local engine only forwards the transcript and streams the words back. Work goes to the session that was on screen when the microphone opened, through the same send path the composer already uses. It does not open a session, and it does not follow a tab switch mid-call.

Jev still picks the lane — speak, dispatch, watch, confirm, or stop. An unsure answer stays spoken and is not dispatched. When that session finishes, fails, or needs a confirmation, the sentence is spoken even if nobody is talking. If the call has already ended, the same voice is synthesized locally. A call with no live session says so and does not invent one.

The bundled Pi runtime is 1.5.2.

## v1.0.40

Hot paths stop repeating work that has not changed.

The changes panel no longer reparses every tool call on each streamed token.
A patch is parsed once and reused until that call's write or diff actually
changes. Git status, while the window is visible, stays at five seconds only
while the tree is moving; two unchanged polls stretch it to ten, and a hidden
window stops polling. A long spoken-length reply — past eight thousand
characters in the active message — leaves the animation frame and flushes at
thirty times a second. Short replies still flush every frame.

A voice call no longer keeps two Pi processes warm while nobody is talking.
They start with the call and go away when it ends. The unused engine-creation
script and the leftover Rime error type are gone; the engine is pointed by
`up.sh` alone.

## v1.0.39

A voice call no longer treats every utterance as a job for Pi.

Jev answers one question before anything is woken: does this sentence need the
working agent? Only a sure yes starts the process that has tools. Anything else
— a low score, a timeout, a missing key — is spoken by a second Pi that has no
tools. That reply is generated in the language the user just used. There is no
phrase list, and the engine is not pinned to a language.

Talking over an answer aborts the current turn and then sends the new line,
instead of waiting for the tools already running to finish. Captions follow the
streaming parts, and the orb follows the speaker's volume.

`up.sh` still re-points the engine that already exists. It writes the
low-latency profile — realtime transcription, flash speech, eager turns —
without inventing keywords or locking Chinese. It also no longer mistakes
Cloudflare's API host for the tunnel address.

## v1.0.38

Voice calls: a service you can check, and that says why it is silent.

The call page is back to the shape it had before the ElevenLabs refactor — the orb
at the top, a start button underneath, and the reply rendered as a real message in
its own scrolling pane at full width. The plumbing under that page changed; the page
should not have changed with it, and now it does not.

Before it opens the microphone, the page asks the local engine for `GET /health`. A
dead engine used to look exactly like a quiet assistant: the WebRTC session connects,
VAD lights the orb, and nothing ever answers. Two failures now say themselves instead
— "the service is not running, run `up.sh`", or "the service is serving `seng_A` while
the app dials `seng_B`". Settings → Voice shows the same status: engine id, resident
size, calls served, uptime.

Transcripts longer than 1200 characters are treated as the room talking — a video or a
podcast the microphone heard — and dropped with one log line, rather than handed to Pi
as an instruction. Background voice detection is enabled on the engine as well. And a
new utterance arriving mid-answer now goes in as `steer`, so talking over the reply no
longer produces "Agent is already processing" as a chat bubble.

`up.sh` re-points the engine that already exists instead of creating a new one. A
changed tunnel address used to mean a new `seng_…` and a settings edit; now the id
survives and the file the app reads records both. The script also takes the key from
`auth.json` and finds `cloudflared` where it actually lives.

The reason the last part of this release is about plumbing: that engine process had
grown to 49 GB and been killed by the kernel, which left the tunnel answering 502 and
the app showing nothing at all. It now logs with timestamps, exits on its own at 4 GB
instead of dragging the machine into swap, disposes a call's Pi process when the socket
drops without a close message, and stops a response stream from queueing text nobody
will read.

## v1.0.37

A one-component release: the indicator that says a session is working.

It used to be a braille dot pattern — `⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏`, a state index stepped from an
80ms interval. Braille made sense on a terminal grid, where the dots occupy a
fixed cell of a fixed font. In a proportional UI at 12px it does not: every frame
has a different ink coverage, so the mark reads as corrupted text rather than as
something moving, and the advance width drifts between frames, so the row shifts
by a pixel while it animates. What those ten frames share is only the meaning
"still running"; the shape was noise.

The spinner is now a ring with fixed geometry — a dim full circle under a bright
quarter arc, rotated by CSS. The shape never changes, so only rotation carries
the state, which holds at any size and does not depend on a monospace fallback
being present.

Deleting the frame table deleted the mechanism with it. The component kept the
frame index in state and ticked it from an interval, so every visible spinner
re-rendered twelve times a second for as long as anything was running; a project
row and a session card and a pane header all did this at once. The ring needs no
JavaScript and the component is now a pure function.

Size had also leaked into the call sites: four places each passed their own
`w-3` or `w-3.5`, plus `text-2xs leading-none`, to fit the glyph into their row.
The ring owns its size (`size-3`, inline-flex), and the call sites choose only
the colour. The one visible change beyond the shape is in the pane header, where
the mark grew from 10px to 12px; the ring's open centre keeps it from outweighing
the 8px status dot it sits next to.

## v1.0.36

A voice release that removes more than it adds. The voice page used to be a
self-built call loop: microphone capture in an AudioWorklet, silence splitting,
PCM scheduling into Web Audio, partial-transcript merging across streams, an
intent router running in a side Pi session, and a priority queue for reading task
events aloud. Two thousand lines of that, plus a Rime transport with sixteen
commands, existed to do what a voice platform already does.

A call is now three things: ElevenLabs owns the audio path, Pi owns the answer,
the app draws the orb. `src-tauri/src/rime.rs` and the whole `resources/voice`
extension are gone, along with the frontend capture, playback, routing and
announcement modules and their tests — 6,000 lines out, 1,000 in. The page keeps
one class: it fetches a short-lived WebRTC token, starts a session, and reports
state, transcript, mute and barge-in from the SDK. No audio code is left in the
webview.

Pi answers from `tools/speech-engine`, a small server ElevenLabs connects to from
the cloud. Each call gets its own `pi --mode rpc` process — history and task state
isolated, disposed on hang-up — and the newest transcript is forwarded while the
answer streams back out. Transcripts that contain no letters or digits are
dropped rather than sent: a microphone macOS never authorised produces `...`, and
answering that only makes Pi invent work.

Credentials did not move into the page. The API key stays in `auth.json`
(provider `elevenlabs`), the Speech Engine id in `eleven.json`, and the frontend
receives a token with a short life. Settings → 语音 keeps two fields and a plan
check that reports the remaining characters on the free tier.

Two limits worth stating plainly, because both are visible in use. `sendResponse`
is only valid inside an `onTranscript` handler, so the agent cannot speak after
the caller stops talking: the task announcement queue is not "unfinished", it has
no equivalent in this protocol. And a call acts on its own Pi session, so
watching or steering another session from a call needs a bridge into the desktop
RPC that does not exist yet. `docs/VOICE_ARCHITECTURE.md` records both.

## v1.0.35

A visual release: the app has one palette now, and three places that were empty
or ambiguous got an answer.

Colour, radius, type size and duration moved into `src/styles/tokens.css`, in
three layers — a raw ramp, the names components use (`surface-*`, `ink-1..3`,
`line`, `fill*`, `accent*`, positive/negative/warning), and aliases so every
pre-existing rule keeps resolving while it is migrated. Before this, colour was
derived ad hoc: `text-content/45` here, `border-content/10` there, a sidebar
mixed with black by hand, status colours pulled from Tailwind's palette, and
nine text sizes between 10 and 14px. Two screens built a month apart read as two
products. They now share four surfaces, three text roles, one hairline and one
scale; `docs/TOKENS.md` records the layers, the alias table and the rule that a
new colour has to earn a semantic role.

The default tint is 墨蓝 — hue 255, chroma 16%, canvas lightness 8% — and the
three values move as one palette, because each surface is an offset from the
canvas. Anyone still holding the old written default (240 / 0 / 9) is moved to
the new one; anyone who chose their own tint keeps it exactly. Light mode is
mirrored and deliberately brighter: canvas at 0.985 OKLCH, cards at pure white,
ink starting at 0.21, so contrast separates the layers instead of a grey veil.
Two contrast fixes ride along: accent-as-text is mixed with the body colour
(amber at 1.9:1 on light becomes 5.2:1), and text on an accent fill is picked
from the fill's luminance — a cobalt button at 66% lightness takes near-black
ink at 5.5:1 instead of white at 3.4:1.

An answer now shows where it read. A fetch or a highlights read is a page the
turn opened; a search is not, because its results are candidates the agent never
read. Those pages appear under the settled reply as a stack of site favicons and
`N 个来源`, hover or click opens the list, and a row opens in the browser panel
beside the conversation (or the system browser with a modifier). The address
comes from the page's own frontmatter, so a redirect shows where it landed, and
the list is capped at twelve. A turn that read only local files shows nothing.

A new browser tab is a start page instead of the app's logo: the four commands
you would otherwise hunt through menus for, drawn with their own keycaps, and
the last eight pages you visited — read from `localStorage`, recorded only once
a tab has a live page, so a URL that failed to load is never offered back. The
tab strip matches: it sits a step below the page with one hairline along its
bottom edge, the active tab paints over that line as the same sheet as the
content, and the `+` moved into the strip where the tab list ends.

The rail no longer asks "where am I" twice. The `ProjectSwitcher` title row is
gone; the project list is the only switch. The counts that made sense beside it
went too — section badges, session-group totals, a multi-root project's corner
number (its paths stay in the row's title) — and an empty project list is a
dashed folder-plus tile rather than the sentence 「还没有项目」.

## v1.0.34

A smoothness release for the whole machine, not just this window. The reported
symptom was specific: leave the app alone for a while, then click a tab or switch
session, and the entire computer stops for ten-odd seconds at something like ten
frames a second. Two things compounded. Every decorative surface was drawing
whether or not anyone could see it — the voice page's WebGL orb at 60fps forever,
the empty-session galaxy re-stroking a 6px grid over the whole canvas 25 times a
second — and the window was translucent with macOS vibrancy, which means the
compositor blended the whole window with the desktop on every one of those
frames. That cost lands in `WindowServer`, so it is the machine that stutters, not
the app. On top of that, screenshots in a session were kept as base64 in the
renderer for the life of the session (a computer-use run is easily hundreds of
megabytes), and image previews were cached 120 at a time with no byte budget.

`docs/PERF.md` §6 records the whole audit, but the two changes that matter are:

**The window is opaque by default.** `orbit.bodyGlass` now defaults to `false`,
so no `NSVisualEffect` view is installed and the compositor takes the opaque
path. Settings → 外观 → 透明度 → 窗口玻璃 turns the old look back on, and once it
is on nothing else differs: same vibrancy, same sidebar opacity, same blur
radius. Light themes were already opaque and stay that way. Users who never touch
the setting will simply see a solid window after updating.

**Nothing renders while it is not on screen.** The orb's `react-three-fiber` loop
pauses when the voice page is hidden (the WebGL context is kept, so going back
does not flash), the waveform stops its animation frame when there is no audio and
caches its canvas size, and the galaxy backdrop paints once into an offscreen grid
layer, stops when the element is off-screen, unfocused, in reduced motion or
degraded, and no longer measures the DOM on every pointer move. Its `pointermove`
handler used to call `getBoundingClientRect()`, which is a forced layout at up to
120Hz.

Memory and switching got the same treatment. History and live images are now
materialised to files in the app's media cache and streamed through the asset
protocol (one command for history, one pass in the Rust stdout pump for live
events), so a screenshot is no longer duplicated as base64 in the IPC payload and
the JS heap; the preview cache is byte-budgeted instead of count-budgeted, and
media older than an hour is the only thing the pruner may drop. Session history
loads are single-flight, hover prefetch waits for hover intent and runs one at a
time, and a long transcript now paints a skeleton for one frame and renders the
rest inside `startTransition`, so the tab strip answers immediately instead of
waiting for hundreds of markdown parses. The transcript's bottom fade moved from
the scrolling element to a static wrapper, and git polling backs off to ten
seconds when a checkout has not changed.

Finally, the app can now be asked what it is doing. **⌘⇧P** opens a live panel with
frame rate, frame time and p95, jank/stall/freeze counts, engine long tasks, the
JS heap, DOM node count, and the duration and dropped frames of the last few
actions (tab switch, session open, history load, prefetch, panel paint).
`__orbitPerf.report()` in the console gives the same thing as text. If the app
ever does measure sustained low frame rates, one freeze longer than three
seconds, or three stalls inside thirty seconds, it degrades itself: decorative
animations stop, vibrancy is dropped, the window becomes opaque, and a toast says
why and that restarting restores the original look.

## v1.0.33

A performance release for the chat surface, measured against t3code rather than
guessed at. The comparison and what is still open live in `docs/PERF.md`.

Long sessions no longer keep every turn in the DOM. Past 80 groups (about 40
exchanges) the transcript mounts the most recent 40 and puts a "显示更早的 40 段"
button at the top; expanding restores `scrollTop` by the height delta, so the
reader's view does not move. The window is decided once per mount or per session
switch, which means history never disappears from under someone reading it, and
sessions under the threshold render exactly as before. `PromptOutline` already
derived from the DOM and documents that it stays correct when the list is paged.
This is the conservative version of what t3code's virtualised timeline buys: not
per-row windowing (chat rows vary too much in height to swap in and out safely),
but fewer than a hundred rows instead of several hundred.

Two performance escape hatches turned out never to have been connected.
`perf-tier.ts` wrote `data-perf` while the stylesheet gated on
`[data-perf-tier="low"]`, so nothing the low-end tier claimed to do had ever
happened; the tier now really stops the shimmer, the thinking pulse, the tool
spinner and the typing dots, freezes the empty-session galaxy to one static
frame, and drops macOS vibrancy — which requires a non-opaque window — back to an
opaque one. `html[data-page-visible="false"] *` had existed for several releases
with nothing writing the attribute, so a backgrounded window kept compositing
every decorative animation; visibility is now published on `<html>`. A regression
guard fails the build if a stylesheet gate ever loses its writer again.

The chat surface also stops doing per-frame work that was not per-frame:
`TerminalDock`, `PromptOutline` and the jump-to-bottom control are memoised
(their props were already stable), and the markdown plugin array no longer gets a
new identity on every streaming token — `source` left the dependency list in
favour of the boolean it was only used to compute.

File paths, `@` mentions and links now follow the accent colour. They used the
theme's own link blue, so a yellow accent left every path chip, every `@file`
mention and every markdown link blue — the chat read as two applications at
once. `PathChip`'s own comment says the chip is drawn in "the theme's accent";
this makes that true. The accent is not used raw, because it is picked as a
surface colour: `#f59e0b` as text on the light theme is 1.9:1. Each use is mixed
with the body colour instead (32% for chips, 55% for mentions and the composer's
`@` tokens, and a per-theme mix for `--link-color`), which keeps the hue and puts
the result back in the readable range — verified at 5.2:1 for amber on light and
10.7:1 on dark. With no custom accent nothing changes at all.

A menu opened from a control inside a dialog painted underneath the dialog. It
portals to `document.body`, so its layer was compared with the whole app (80)
instead of with the surface it came from (90): an open select looked clipped,
with only the part past the dialog's bottom edge visible and the footer drawn
over it. The surface that raises the bar now publishes a `PopoverLayerOffset`
and `Popover` adds it, so a flyout above its own parent menu keeps working at any
depth; `ModalPanel` and the mobile drawer are the two surfaces that publish one.

The model menu now explains an empty or failed catalog instead of rendering
nothing. Pi's `get_state.model` is optional, so a worker that reported no model
left the picker filtering by a provider that matched nothing, with no way to ask
again. An empty provider pool falls back to the whole catalog, the empty state
says whether it is still fetching, failed (with the message) or empty, and both
of the last two get a retry; opening the menu refetches when the catalog is
missing.

The phone now knows the desktop's home directory, and 「主目录」 is a scope there
rather than a project named after the account. The Host publishes `home` in its
snapshot, the phone adopts it, filters it out of the project registry, decides
home-vs-project from the path, and offers a 主目录 row in the project list; a
phone with no projects lands there instead of erroring. Older Hosts keep the old
behaviour.

Computer Use can now reach targets the accessibility tree exposes without an
action, which is where WebView list rows used to end a run as `blocked`. Three
narrow, post-verified routes: geometric candidates for rows whose label is named
by the goal (capped at three, always escalated, one extra capture per screen),
pointer coordinates converted through the window origin and screenshot scale
instead of sending raw screen coordinates, and a clipboard paste after an
accessibility write was ignored (Chromium answers those with success and changes
nothing). A wait that changed nothing twice withholds `reobserve`, and a `done`
refused twice withholds `done`, so the chooser has to act or say it is blocked —
a live run had spent eleven decisions repeating `done`. A readable web tree with
no advertised action is named in the context as Chromium's ~2s accessibility
activation debounce, and the driver's `delivery`/`retry` pair is cross-checked so
contradictory fields report `unknown` instead of the convenient one.

Two structural candidates are documented but deliberately unchanged, because
they change how the app looks or ships: the `transparent: true` window with
native vibrancy (t3code's Electron window is opaque), and the `mask-image` on the
transcript scroller, which in WebKit is a common source of scroll jank for the
sake of a 2.5rem bottom fade. Both are one-line experiments with a procedure in
`docs/PERF.md`.

## v1.0.32

A performance release, with two correctness fixes found while measuring.

Providers no longer imports the `@lobehub/icons` barrel: that entry point is
1.9 MB across 351 providers and evaluating it cost ~300 ms of main thread and
~140 MB of RSS every time the page mounted. Brand marks come from ~30 direct
component imports instead, so the provider page's chunk went from 1.4 MB
(260 KB gzip) to 124 KB (25 KB gzip) and no longer drags the barrel in at all.
The model catalog is cached per provider for five minutes with in-flight
deduplication, the login-state helper (one `node` process, 240–270 ms of CPU per
call) is cached for five minutes instead of ten seconds, and clicking a provider
renders its saved models immediately instead of disabling the whole sidebar
while a subprocess answers. The model list pages at 60 rows with memoised rows
and a deferred search, and `ProviderSettings` is split into
`ProviderBrowser` / `ProviderEditorDialog` / `ProviderModelList` with the
activate/save chains moved into `provider-actions.ts`.

Entering Settings no longer mounts a hidden `CommandsPanel` — the overlay panels
were falling through `panelComponent`'s default branch, so every visit loaded
that chunk, asked Pi for the command list, and rendered it invisibly.

The chat surface stops re-rendering during streaming where it did not need to:
the composer subscribed to the whole `messages` array (new identity every ~32 ms)
just to derive a turn key, `ChatPane` and `WorkspaceRoots` subscribed to the
whole `statuses` record (replaced every 5 s by `gui-runtime`, which carries the
entire system prompt), and the empty-session galaxy kept a 25 fps loop alive at
0×0. Idle polling backs off as well: `/gui-observe` goes from 5 s to 20 s and the
`get_state` / session-stats polls from 2 s to 10 s while no turn is running;
turn state itself is event-driven, so this only removes spinning.

Markdown links and media follow the t3code rules more closely: a link that lands
on a file is drawn as a file-type chip that opens the editor (with `#L12` line
ranges kept), a bare folder name such as `src` resolves to a chip only when a
directory listing confirms it, `![…](…)` dispatches on extension to `<video>`, an
audio player, or a PDF surface instead of always producing a broken image, and
web links carry their site's favicon when it is already cached locally.

Two ways an `.svg` could misrepresent its bytes are closed. Dragging an SVG into
the composer works (the Rust image MIME table was missing `svg`, while the notes
path always accepted it), and an oversized vector is no longer rasterised into a
`.svg`-named JPEG: SVGs skip re-encoding, and a re-encode that changes format
renames the file to match. A ```` ```svg ```` fence now becomes a blob URL rather
than a `data:image/svg+xml;utf8,…` URL, which was both an invalid charset
parameter and the app's only self-made XML document.

Links can no longer replace the app's webview. Only `http(s):` and `mailto:` were
intercepted, so a markdown link to `data:`, `blob:`, `file:`, `asset:`, or
`orbitartifact:` navigated the whole window to that document — and an
XML-typed target that fails to parse shows the engine's own parsing error page
(`error on line 1 at column 2: StartTag: invalid element name`) with no way back.
Those anchors now render as non-clickable text and the capture-phase handler
refuses the navigation.

## v1.0.31

Chat markdown is rendered by `react-markdown` on a pipeline ported from t3code
(the `references/t3code` submodule); `@lobehub/streamdown` is gone. The reader-visible
differences: GitHub alerts (`> [!NOTE]`, `[!WARNING]`, …) draw a colored note
instead of a literal marker, headings carry `#anchor` ids and an in-page jump
scrolls instead of navigating the hash route, tables get their own scroll shell
and a copy action, and a list continuation line that CommonMark would have
turned into an indented code block stays prose. Inline code keeps its chip and
file-path behavior, and fenced code still goes through Orbit's own Shiki frame
with mermaid, Graphviz, ECharts, and Vega rendering.

While a response streams, completed fenced blocks are parsed once and cached, so
a long answer with code no longer re-parses the whole document for every token.
Word-by-word smoothing is removed: text arrives at token granularity and each
new block fades in once. Formulas still load KaTeX lazily on the first reply that
contains math.

The port lives in `src/shared/lib/markdown/` (pipeline, incremental parser, LaTeX
delimiters) and `src/components/markdown/` (component map, table shell, fragment
anchors), with its look in `src/styles/markdown.css` and its theme tokens mapped
to Orbit's `--color-content` set.

## v1.0.30

Providers now separates local Pi process configuration from model endpoints and
accounts. Configure the Pi executable, literal launch arguments, and environment
variables on this computer, check the runtime, then save or reconnect the current
workspace. Sensitive variables are stored separately and return only a redacted
state to the UI; saving an unchanged secret preserves its value. The same
configuration reaches new Pi processes, account helpers, and the native terminal.

The bundled Pi runtime is upgraded to 1.5.0. Its nine OAuth login methods are
available in Orbit, including browser callbacks, device codes, cancellation, and
sign-out. Existing OAuth credentials cannot be overwritten by an API-key save.
Native model defaults no longer require placeholder custom model entries.

Magpie gateways can be connected from Providers. Models retain their native
Responses, Anthropic Messages, or Chat Completions transport, supported effort
levels, and adaptive thinking where required. Allowance cards show cached quota
readings from Magpie. Magpie remains separately installed and owns its accounts
and routing groups. These new settings and account controls are local-only.

See [PROVIDERS.md](PROVIDERS.md) for configuration and verification details.

## v1.0.29

The Debian package no longer depends on `nodejs (>= 22.19.0)`. Orbit runs the
Node it bundles, and on Debian the dependency made the package uninstallable on
any system without Node.js 22.19 — Ubuntu 24.04 ships 18, so
`apt-get install ./Orbit_*.deb` failed with unmet dependencies. That is what the
packaged-start check in the release job hit after the AppImage stopped blocking
the job. RPM was already free of it.

## v1.0.28

Same app as v1.0.27; the release pipeline is what changed. Three releases in a
row (1.0.25, 1.0.26, 1.0.27) built macOS, Windows, Android, and Linux deb/rpm,
then died inside the Linux AppImage bundling: `quick-sharun` fetched its own
tooling and then stalled for the rest of the 90-minute job budget, so the job was
cancelled and `Publish release` never ran. Those drafts are still unpublished.

The Linux job now bundles `deb,rpm` and nothing else, and the AppImage is a
separate step with a 20-minute bound that may fail without failing the job. The
manifest normalization and verification accept a release without the AppImage:
its updater entry is simply absent, so AppImage installs keep updating from the
last release that carried one, and a release that does produce the bundle adds
the entry back. Publishing is no longer decided by one flaky packager.

## v1.0.27

Fixes opening a session on the phone. The desktop shell names connections
`<cwd>#<uuid>` because it starts those Pi processes itself; the phone reused the
same id, which the Host does not know, so `connection.attach` failed with
「桌面连接不存在或已经关闭」. The symptom was a skeleton screen with two red
banners and a composer that could neither send nor pick a model, while the
project and session lists stayed correct because they never touch a connection.

Every phone entry that opens a connection now resolves the desktop's own id
first (snapshot → `connection.resolve` → `project.open` → wait), attaches that,
and rebinds the tab to it. The phone branch of `startConnection` also honours the
requested `sessionPath`, so tapping a session switches the worker to it instead
of showing whatever that connection had open last.

## v1.0.26

A project can hold more than one root again. Picking several folders in the
project picker now makes **one** project whose first folder is the home and whose
remaining folders are attached roots, instead of registering one project per
folder. The editor adds and removes roots, project rows report how many they
have, and the composer lists the attached ones. Attached roots contribute their
`AGENTS.md` / `.claude` context and their `.pi/skills` / `.agents/skills` to the
session, and the system prompt lists every root's absolute path. Roots are
resolved on connect and on every session or project switch; the phone receives
them in the published project registry.

The left rail lists projects again, under the navigation and above sessions:
click a row to switch, right-click for rename / logo / roots / remove, drag to
reorder, and use the `+` menu to open a folder or work outside one. The title
switcher stays — the list answers "where else can I go", the title answers
"where am I".

## v1.0.24

Desktop browser pages now use native Chromium child views inside Tauri, controlled
by Pi through a page-scoped CDP/Playwright relay. No screenshot stream renders the
browser panel or its in-app picture-in-picture view. Chinese and multiline input,
cross-origin frames, cancellation, Profile Cookie readback, and reconnecting an
executor to its existing page are covered by the live browser integration check.

Browser pages retain their native state when the panel is hidden or the frontend
reloads. Imported Profiles affect new pages and preserve existing page contexts.
The release includes the Chromium framework and helper processes, increasing the
installer size. The Tauri CEF runtime is experimental. Native popup windows are
not yet included in Orbit's session tab directory; picture-in-picture remains
inside the Orbit window. See [BROWSER_USE.md](BROWSER_USE.md) for current limits.

## macOS architectures

Both Apple Silicon and Intel macOS builds include native Chromium (CEF 151).
Both require macOS 13 or newer; macOS 11 and 12 are no longer supported.

The Intel job runs on an **Intel runner** (`macos-15-intel`) instead of
cross-compiling from the arm64 one. `scripts/sync-node-runtime.mjs` bundles the
Node for `process.arch`, so an arm64 host would put an arm64 Node inside an Intel
app. `scripts/sync-worker.mjs` is already target-aware
(`TAURI_ENV_TARGET`), so `ax_control` follows the triple either way.

The Intel bundle was suspended for two releases after `bundle_dmg.sh` failed on
the Intel runner. The logs were not kept, so it was never established whether
the DMG step failed or the job's 45-minute timeout arrived first — the compile
alone ran 43 minutes there. The matrix now gives that job 75 minutes and nothing
else changed. If the DMG still fails, the next step is to build only
`--bundles app` on Intel and produce the DMG with `hdiutil` in a separate step,
skipping the Finder layout AppleScript.

The same target is checked on every push by the `Intel target` job in `ci.yml`,
which runs `bun run check:intel` (`scripts/check-intel.mjs`) natively on
`macos-15-intel`. Without it, `bun run check` and a host `cargo check` compile
for whatever the runner is, and an Intel-only error would first appear inside
the 43-minute Release job.

The packaged-app check (worker signature, worker startup, deep bundle signature)
is gated on `startsWith(matrix.name, 'macOS')` and builds its path from
`matrix.rust_targets` — it must run for **every** macOS job, because the
Accessibility grant is attached to the ad-hoc-signed worker inside the bundle.
When this job was Apple-Silicon-only, that check hardcoded the `aarch64` path.

`bundle.macOS.minimumSystemVersion` is `13.0`, matching the minimum declared
by the bundled CEF framework.

## macOS signing (current release configuration)

The macOS app uses ad-hoc signing (`signingIdentity: "-"` in
`src-tauri/tauri.conf.json` and `APPLE_SIGNING_IDENTITY=-` in
`scripts/tauri.mjs`). The `Orbit Developer` certificate generated by
`bun run signing:setup` may exist in a local keychain, but the current release
workflow does not select it. Do not change the app's signing identity as part
of a worker fix: switching identities changes its Accessibility requirement.

The `ax_control` desktop worker is a separate executable, built for the target
architecture and copied into the
app's Resources directory. Rust gives it an ad-hoc linker signature. Keep that
signature when staging the worker; signing the outer `.app` does not sign
executables inside Resources. `scripts/sync-worker.mjs` verifies the staged
worker signature and runs a protocol probe. The macOS release job repeats both
checks against the packaged `.app` before the draft release can be published.

The app is not notarized. First installation may need a one-time manual
approval (right-click → Open, or System Settings → Privacy & Security → Open
Anyway).

Accessibility is granted to the **Orbit Agent** runtime
(`~/Library/Application Support/ai.pi.gui/runtime/Orbit Agent.app`,
`ai.pi.gui.agent`), not to Orbit itself. Orbit starts Pi through
`orbit --orbit-disclaim-exec` (`src-tauri/src/disclaim.rs`), which execs the
Agent with a disclaimed TCC responsibility, so macOS checks the Agent's
signature. The Agent is rebuilt only when the bundled Node changes, so its
grant survives Orbit updates even though Orbit's ad-hoc code hash changes every
release. The Tauri updater's minisign key
(`TAURI_SIGNING_PRIVATE_KEY`) is separate from macOS code signing.

## Linux runtime

Linux desktop runs on the platform WebKitGTK runtime (WRY), not CEF. `tauri`
still links GTK3 unconditionally through `muda` and `webkit2gtk`, while the CEF
runtime initialises GTK4 through `winit`. With both GTK major versions mapped,
`gtk_init_check` resolves to `libgtk-3.so.0` and the GTK4 call path crashes in
`g_option_context_parse` before the first window. v1.0.24 shipped that
combination and every Linux launch dumped core. `lib::run` therefore selects the
runtime per platform (`src-tauri/src/lib.rs`), and the release job installs the
built package and requires it to stay alive for 15 seconds.

The native Chromium browser (and the CEF-specific `browser_view` commands) is
unavailable on Linux until the CEF runtime can run there without pulling GTK3
into the same process.

## Linux and Android signing

Linux publishes an AppImage, a Debian package, and an RPM package. The native
CEF desktop runtime requires GTK 4.14 or newer; Linux builds use Ubuntu 24.04. Release
artifacts include Node.js via `scripts/sync-node-runtime.mjs`, and neither
package names an external Node.js dependency any more: the `nodejs >= 22.19.0`
string was encoded as a literal capability name on Fedora, and on Debian it made
the package uninstallable on any distribution without Node.js 22.19 (Ubuntu
24.04 ships 18) — which is exactly what the packaged-start check hit. The app
runs the Node it bundles.

Fedora KDE Plasma users can install the `.rpm` or run the AppImage. The pinned
Tauri updater supports AppImage, DEB, and RPM updates. RPM installation runs
`rpm -U` with graphical administrator authorization through `pkexec`; it does
not resolve new dependencies like `dnf` does. An installation failure prevents
relaunch. Signed RPM assets and their format-specific updater entries must be
published along with the other Linux assets.

The updater checks GitHub Releases at application startup in production builds.
When a newer version is available, it offers to download, install, and relaunch
the app. This uses Tauri's official `tauri-plugin-updater` flow and requires the
release assets and `latest.json` to be signed with the configured public key. The
signing private key is stored only in the GitHub repository secrets
`TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`.

The Android ARM64 APK is uploaded as `orbit-android-arm64-<tag>.apk`. It is a
signed Tauri mobile client and uses the desktop Orbit Host for Pi execution over
a token-authenticated trusted-LAN/Tailscale WebSocket. It is not a standalone
Pi runtime.

The official Tauri updater is desktop-only. Orbit's Android client checks the
latest GitHub release, downloads the matching signed ARM64 APK, and opens the
system installer. Android still requires user confirmation. Releases must retain
the same package identifier and signing key.

To release a version, keep `package.json`, `src-tauri/Cargo.toml`, and
`src-tauri/tauri.conf.json` aligned, commit the version bump, then push its tag:

```sh
git tag v0.1.5
git push origin v0.1.5
```

## Retrying Linux packaging

`Repair Linux release packages` rebuilds an existing draft release from its
immutable tag. This handles packaging-only failures without changing a published
tag or rebuilding platforms that already succeeded. It checks the version and
draft state before uploading. The CEF AppImage deployment shim is pinned to the
same mirror as its bundler because the upstream rolling URL returns 404. After
repairing a failed release, run the normalization and asset-verification steps of
`release.yml` before publishing the draft.
