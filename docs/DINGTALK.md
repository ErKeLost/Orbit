# 钉钉桥接：群里 @ 你，Orbit 在对应项目里替你起草回复

有人在钉钉群里 **@ 你本人**，Orbit 会在绑定的项目里开一个 Pi 会话起草。默认「直接发送」，把握达到阈值且无需你处理时，以**你的身份**发到群里。「确认后发送」会把草稿留在收件箱。已绑定群可在消息详情用「本群直接发送」即时切换。

## 为什么是 dws，不是机器人

钉钉的群机器人只能收到 **@ 机器人** 的消息；「@ 你本人」的消息只有个人事件订阅拿得到。官方开源的 [`dws`](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli)（`dingtalk-workspace-cli`）在你用钉钉扫码授权后，可以以你的身份订阅 `user_im_message_receive_at`、读群聊记录、发消息。Orbit 把它当子进程用：

```
dws event consume user_im_message_receive_at --flatten -f ndjson     # 监听（stderr 出现 "[event] ready" 即在线）
dws chat +chat-messages --group <cid> --limit N -f json               # 群聊上下文
dws chat +messages-send --as user --group <cid> --text=… --idempotency-key … --wait-delivery --yes
dws chat +messages-reply --group <cid> --message-id … --content=… --idempotency-key … --wait-delivery --yes
dws --profile <corpId:userId> auth logout --yes                       # 退出当前已核对的账号
```

dws 的路径可以在设置里填；留空时先找 Orbit 自己装的那份（设置页「安装到 Orbit」会 `npm install --prefix` 到应用数据目录，不动全局环境），再找 PATH。

Orbit 先从 `auth status` 取得组织与用户 ID，再按这个账号订阅事件、查询群列表和退出登录。切换账号后，设置页重新读取该账号的群。发送使用 dws 的 `--wait-delivery`，已核对 v1.0.71 的普通消息与引用回复。若手动指定的旧版本不认识这个参数，请升级 dws。

## 两条分工

这件事有两个必须在**桌面 Rust 进程**里做的部分，和两个只有在**网页端**才做得好的部分：

| Rust（`src-tauri/src/dingtalk/`） | 网页端（`src/features/dingtalk/`） |
| --- | --- |
| 监听 dws 事件流、断线退避重连、服务端清空订阅后重建 | 在群绑定的项目里开**后台 Pi 会话**（`openBackground`），不抢你正在聊的会话 |
| 去重（消息 id）、消息时效、每群每小时起草/自动回复上限 | 给会话上只读 guard、发提示词（群聊上下文 + 输出格式） |
| 收件箱落盘（`dingtalk-inbox.json`）、状态机 | 从本轮 `message_end` 取最后一条回复，等 `agent_settled` 后解析把握、依据和正文 |
| 出站过滤：去代码块、遮密钥/本机路径/内网地址、截断 | 起草前翻这个项目的记忆（`dingtalk_memory_recall`），把过去的问答拼进提示词 |
| 项目记忆：发出去的问答落盘（`dingtalk-memory.json`），起草前按相似度取回 | 把 agent 写的「依据」行写进收件箱 notes，不进群 |
| 真正的发送：幂等键、`--as user`、@ 对方、AI 角标 | 自动发的判定提示；真正的闸在 Rust `send(auto=true)` 里再过一遍 |

为什么发送闸在 Rust：界面算错了也发不出去。模式、把握阈值、`needs_human`、每小时上限、幂等键、出站过滤，`send` 都自己检查一遍。

### 一个群 ↔ 一个项目

这是整件事的核心：**每个群绑定一个项目目录**（`bindings[].cwd`）。@ 你的消息到了，Orbit 在**那个目录**里开会话，agent 读的是那个项目的代码，回答才有依据。没绑定的群默认把消息留在收件箱（`unbound = inbox`），你在收件箱里选一个项目就绑定并开始处理；也可以设成直接忽略。

每条进入起草队列的 @ 都开一个独立的后台 Pi 会话。引用原消息或已记录发送 ID 的回复再 @ 时，按账号、群和绑定项目匹配同一需求，带上原始需求及最多三条近期补充。独立问题从近期群聊最多选三条相关片段。纯寒暄和没有具体对象的追问跳过历史检索。

**多 root 项目**（主目录 + 附加 root）走的是项目配置，不是提示词：桥接从项目注册表里取出这个项目的全部 root，用 `gui-workspace-set` 把附加 root 交给会话——和任何普通会话一样，扩展会把它们和各 root 的 `AGENTS.md` / skills 写进系统提示；只读围栏同样按这些 root 放开（`/gui-session-guard` 的 `roots`）。附加 root 在项目设置里增删，绑定不用改；绑定指向的路径不在项目注册表里（手填的目录）时就是单 root。

起草会话默认使用只读保护。工具为 `read/grep/find/ls`，读取范围为绑定项目的主目录和附加目录。桌面收到 `/gui-session-guard` 的只读确认后才提交钉钉提示词。需要时可在群绑定中选择「全部工具」。

### 提示词与输出

`buildDraftPrompt` 把本条 @、引用和相关上下文交给 Pi 判断。明确的改动需求把消息原文和引用交给群绑定项目的开发会话。

```
CONFIDENCE: 0.95
REPLY_ACTION: develop
依据：无

转开发
```

`parseDraft` 读出把握（0–1，也认 `85%`、加粗、围栏）、是否需要你本人、正文、依据；没有 `CONFIDENCE` 行就是 `null`，永远不会自动发。「依据」行从正文里摘掉，写进收件箱的 notes 给你核对——你 5 秒能看出它是不是在瞎引用，群里看不到这一行。

`answer` 用于可以直接回答的问题。`develop` 在群绑定的多 root 项目里打开普通后台 Pi 会话。`owner_review` 将缺失的必要信息、需要取舍的冲突或承诺写到原消息的「仅在 Orbit 中处理」。旧轮次的 `ask_sender`、`NEEDS_ME` 和格式不完整的决定同样交给 Orbit 处理。群回复使用本群的发送方式、把握阈值和每小时额度，默认阈值为 65%。

### 项目记忆与个人经验

项目记忆开启时，Orbit 将已发送的问答、人工修改标记和钉钉授权确认的账号写进 `<app_data>/dingtalk-memory.json`。账号由组织 ID 和用户 ID 共同识别。账本独立于收件箱，保留最近 2,000 条普通问答和主动保存的个人经验。没有账号来源的旧记录保留在账本。新会话只读取已归到当前账号的记忆。

同一账号、群 ID 和绑定项目目录都匹配时，起草才会引用该范围的历史问答。开启群里的「Hindsight 语义记忆」后，后台分批提交有检索价值的人工确认问答。每份文档保留发送时间，提交前过滤密钥和本机路径。抽取时关注平台、版本、约束、已尝试的做法和验证结果。人工确认表示同意发送，技术结论仍需结合当前版本核实。

起草时 Hindsight 可返回单条事实和由历史事实归纳的观察。Orbit 逐一核对观察引用的本地问答，按实际来源数标注，跳过来源缺失、账号或项目不符的结果。每次最多引用五条。服务不可用、相关性弱或缺少有效来源时，使用同一范围的本机关键词检索。自动回复可通过引用原消息续接。

在桌面收件箱的已发送消息里展开「个人经验 · 可跨群复用」，填写适用场景、已验证的做法和验证方式。同一授权账号换群、换项目后，起草最多带入三条相关经验。其他群能用的内容限于你保存的这段文字。

设置里的「个人经验语义检索」独立于各群的开关。开启后，Hindsight 在账号专属的 bank 中按原文索引个人经验（`chunks`）。它负责找相关文档，起草时读取本机核对过版本的原文。修改时替换同一文档，清空这段文字即可撤回。即使索引稍后才更新，新起草的会话也会跳过旧版。关键词检索可在索引完成前和服务离线时使用。

服务地址为 `http://127.0.0.1:9077`。已配置本机 `coding-agent` profile 时，可用 `uvx hindsight-embed@1.3.1 daemon --profile coding-agent start` 启动。`<app_data>/dingtalk-hindsight.json` 保存各库的索引状态。使用 `HINDSIGHT_API_RERANKER_PROVIDER=rrf` 时，Orbit 对纯语义命中另查向量相似度，排名第一也可能因相关性不足而跳过。

#### 自动学习排查方法

「自动学习排查方法」默认随钉钉项目记忆开启。钉钉桥接为每条已归属账号的起草消息订阅该次 Pi 会话的工具事件，随本轮结束释放。普通 Pi 会话使用原有启动入口。Hindsight 的项目与个人语义检索各沿用原来的开关。

1. 起草时，Pi 可以在内部依据行写下 `仓库名/相对路径:行号 | 适用条件和做法`。桌面把最多两处引用与本轮成功的 `read` 输出逐行匹配，再校验项目根目录、磁盘原文并记录文件的 SHA-256。这里只证明读过对应源码或规范。结论和复测结果仍需来自适用版本的证据。
2. 收到发送成功回执、且实际发送文本与原草稿一致时，方法随问答写进账本。自动发送和原稿确认发送均可触发。若人工改稿，账本记下实际发送的正文。明确引用链中的新方法或人工改稿会使该需求之前的自动方法退役。已发记录的「本轮自动学习的排查方法」可以查看或撤回。
3. 以后起草时，Orbit 逐个核对引用文件在目标工作区里的内容指纹。同账号、同群、同项目可看到做法和文件依据。另一个群只能看到目标项目中重新读出的匹配行和相对位置。有任一文件改版、缺失或位于项目之外，这条方法就会跳过。检出目录改名时，以目标工作区内唯一包含该仓库全部引用路径的目录重新核对文件指纹。若有多个候选就跳过。每次召回只读取同一文件一次，总读取预算为 8 MiB。每轮最多带入三条。跨项目通用的文字经验仍由账号本人保存。
4. 开启群的 Hindsight 后，Orbit 以原记录 ID 索引做法与来源位置。服务提供候选，最终进入草稿的做法和文件依据由本机校验。未确认的索引请求会落盘。撤回立即影响后续草稿，并在同步时删除远端文档。已确认发送但尚未写入账本的方法可从钉钉收件箱回执恢复。

源码参照包括腾讯 `feat/server_team` 的会话归属、经验抽取与幂等版本更新，以及 Hindsight 1.3.1 的文档替换和有预算上限的来源解析。[腾讯会话抽取](https://github.com/TencentCloud/TencentDB-Agent-Memory/blob/b388ad7da4080b0edf1ea26276b0b3727b0ead49/MemoryCore/src/core/skill/conversation-add/extract-worker.ts#L383) · [腾讯版本更新](https://github.com/TencentCloud/TencentDB-Agent-Memory/blob/b388ad7da4080b0edf1ea26276b0b3727b0ead49/MemoryCore/src/core/skill/skill-versioning.ts#L212) · [Hindsight 文档替换](https://github.com/hindsightai/hindsight/blob/931ace5ed911be6e988ed388f115823eb25109f6/hindsight-api-slim/hindsight_api/engine/retain/fact_storage.py#L224) · [Hindsight 来源选择](https://github.com/hindsightai/hindsight/blob/931ace5ed911be6e988ed388f115823eb25109f6/hindsight-api-slim/hindsight_api/engine/source_facts.py)

### 在群绑定的项目中开发

群里提出明确需求后，Orbit 在绑定项目的主目录打开普通 Pi 会话，并加载项目设置里的所有附加 root。agent 收到钉钉消息原文和引用，自行决定涉及哪些仓库、如何实现和验证。手动点「交给 agent」走同一个项目入口。「打开开发会话」可以接着看同一段对话，也可以从会话顶部返回原消息。

群绑定里的「任务参考（可选）」可以附上分支约定、项目规范或验证说明。开启 GitLab 链接选项后，Orbit 按各目录已有的 Git 远端和收件箱的 GitLab 连接查找仓库，把能核对的项目链接交给 agent。内网离线时仍可使用本地项目。

自动任务按 agent 给出的结果和把握值走本群回复设置。受阻原因留在原消息下。旧版本创建的工作树、原会话和已关联 MR 可从历史入口查看。

### 收件箱状态

`unbound`（等绑定项目）→ `queued` → `running` → `drafted`（等你确认）/ `needs_you`（需要你本人）→ `sent`；任何一步都可能 `failed` / `ignored`。侧栏「钉钉」的圆点是「等你的」条数。

## 设置

设置 → 智能体 → 钉钉（`DingtalkSettingsPage.tsx`）：

- **连接**：dws 状态与路径、安装到 Orbit、登录/退出、监听开关、多组织 profile。
- **回复方式**包括默认模式（直接发送 / 确认后发送）、把握阈值、普通消息 / 引用原消息、@ 提问的人、钉钉 AI 角标、群聊上下文条数、回复长度上限和未绑定群的处理。已保存的模式优先于默认值。
- **项目记忆**默认开启。每群的「Hindsight 语义记忆」和账号的「个人经验语义检索」默认关闭。「清空记忆」会删除此桌面登记的所有钉钉 Hindsight 库和本地问答、个人经验。
- **限额**：每群每小时起草 / 自动回复上限、消息时效、一轮起草的超时。
- **群 ↔ 项目**：登录后可以从「我的群」里直接选（`dws chat +my-groups`），也可以手抄 openConversationId；第一次 @ 你时群也会自动出现在收件箱里，在那里选个项目就绑上了。每个群还有：项目、启用、单独的模式、会话权限、允许代码块、只响应哪些发送人。

配置文件是 `<app_data>/dingtalk.json`，收件箱是 `<app_data>/dingtalk-inbox.json`，项目记忆和个人经验保存在 `<app_data>/dingtalk-memory.json`。

## 安全边界

- 自动发送同时检查群的回复模式、把握阈值、是否需要本人决定和每小时上限。
- 出站过滤在 Rust 里：代码块换成「（代码略）」（钉钉纯文本放不下；群绑定里可允许）、密钥 / token / 私钥遮掉、项目路径转相对、其他本机路径和内网 IP 遮掉、超长截断。过滤说明写进 `notes`，草稿原文保留在会话里。
- 起草和自动发送的每小时计数独立保存在 `dingtalk-rates.json`，只包含绑定 ID、记录 ID 与时间。并发自动发送会预占名额。清理收件箱或关闭项目记忆仍保留该小时的计数。
- 每条发送带有幂等键。dws 收到 `openTaskId` 时查询原任务的投递结果。Orbit 核对 `deliveryStatus=delivered`、原群、幂等键和平台消息 ID，确认后写入已发送记录与记忆。超时、重复键或回执不完整时，先到原群核对。详情页提供人工重发入口。[dws 投递实现](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/d59df15787f8044d2c9b7f5b188b4893318ef887/internal/helpers/chat_delivery.go#L47)
- 监听进程用 SIGTERM 优雅停（dws 会去服务端退订），强杀只在宽限期之后；应用退出前同步停掉，不留孤儿进程。
- 关窗口时若监听在跑，macOS 上隐藏而不退出（同手机 Host 的处理），`⌘Q` 仍然退出。
- 手机端的收件箱、草稿发送和群回复方式开关由配对的 Host 执行（命令边界见 `tests/remote-commands.test.ts`）。

## 代码地图

| 文件 | 内容 |
| --- | --- |
| `src-tauri/src/dingtalk/model.rs` | `Binding` / `Config` / `Record` / `RecordPatch`、校验规整、状态常量、限流计数 |
| `src-tauri/src/dingtalk/event.rs` | dws NDJSON 的宽容解析（扁平 / 信封、各种时间戳写法），`Line::{Message, Failure, Ignored}` |
| `src-tauri/src/channels/guard.rs` | 出站过滤 `sanitize` |
| `src-tauri/src/dingtalk/dws.rs` | 找 dws、各子命令的参数、跑子进程（超时整组杀、读线程不等人、优雅停）、解析 history / groups / auth / version |
| `src-tauri/src/dingtalk/engine.rs` | 状态、收件箱、`intake` 流水线、`send` 的闸、监听循环与退避重连、登录 / 安装；发送成功后把问答记进项目记忆 |
| `src-tauri/src/dingtalk/rates.rs` | 独立于收件箱和记忆的每小时计数 |
| `src-tauri/src/dingtalk/draft_context.rs` | 用钉钉引用 ID 续接同一需求，筛选近期相关群聊 |
| `src-tauri/src/dingtalk/learning.rs` | 本轮源码证据、文件版本核对与跨群可见内容 |
| `src/features/dingtalk/model/learning.ts` | 在本次钉钉起草中匹配 `read` 结果与引用 |
| `src-tauri/src/dingtalk/memory.rs` | 本地问答账本和按账号、群、项目范围的检索 |
| `src-tauri/src/dingtalk/hindsight.rs` | Hindsight 项目与个人经验库、文档索引、召回来源与版本校验 |
| `src-tauri/src/dingtalk/mod.rs` | Tauri 命令与事件（`orbit:dingtalk-changed` / `orbit:dingtalk-message`）、`DingtalkHost` |
| `src/lib/dingtalk.ts` | 类型与 `invoke` 封装 |
| `src/features/dingtalk/model/draft.ts` | 提示词、输出解析、文案（纯函数，vitest） |
| `src/features/dingtalk/useDingtalkBridge.ts` | 网页端流水线：认领 → 开会话 → 等 settle → 写回 → 自动发 / 提醒 |
| `src/features/dingtalk/DingtalkView.tsx` | 收件箱 |
| `src/features/settings/pages/DingtalkSettingsPage.tsx` | 设置页 |

测试命令为 `cargo test --lib dingtalk`、`vitest run src/features/dingtalk` 和 `bun test tests/remote-commands.test.ts`。

## 已知限制

- 需要你自己用钉钉授权一次 `dws auth login`（浏览器扫码）；授权过期后监听会报鉴权错误并退避等待，重新登录即可。
- 只有群聊里的 `@你本人`（`user_im_message_receive_at`）；单聊不订阅。`@所有人` 的消息会进收件箱，但不自动起草——多半是通知，要回就点「重新起草」。
- 附件（图片、文件）在起草时只告诉 agent「有一条图片/文件消息」，不下载。
- 起草会话是一次真正的 Pi 会话，耗 token；每群每小时上限是防一波 @ 把模型和你自己的会话都挤掉。
- 本地召回按字面重叠排序。启用 Hindsight 后，换一种说法的问题也可以查找同一范围内的已索引事实。
- 起草召回、个人经验编辑与清空记忆在桌面执行。配对手机可以查看对应的收件箱和回复。
- 没有做钉钉端的「停止」指令：想拦一条正在起草的，在收件箱里点忽略，或打开会话按停止。
