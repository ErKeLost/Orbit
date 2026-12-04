# 抖音频道：作品下有新评论，Orbit 在对应项目里替你起草回复

官方开源的 [`douyin-open-cli`](https://lf-aihub.douyinpic.com/obj/developer/douyin-open-cli/douyin-open-cli-installation-guide.md)（1.0.3，实验性）能用**你本人的抖音账号**读评论、回评论、发作品。Orbit 用它做和钉钉同一件事：定时拉作品评论 → 在这条作品绑定的项目（或工作目录）里开 Pi 会话起草 → 你确认后（或把握够时自动）回进评论区。

它和钉钉那套（`docs/DINGTALK.md`）共用一个收件箱模型和界面，差别只在适配器：

| | 钉钉 | 抖音 |
| --- | --- | --- |
| 来话 | dws 推 `@我` 事件 | 定时 `comment list` 轮询（默认 5 分钟） |
| 上下文绑定 | 群 ↔ 项目 | 作品 ↔ 项目（可选；没绑定的在工作目录起草） |
| agent 拿到的材料 | 群聊记录、被引用的消息 | 作品文案（`video text`）、这条评论下已有的回复、你的人设 |
| 发送 | `+messages-reply --as user`，有幂等键 | `comment reply --yes`，**没有幂等键** |
| 自动发送默认阈值 | 0.7 | 0.8，每小时每作品最多 6 条 |

## 安装与登录

- 设置 → 智能体 → 抖音 →「安装到 Orbit」：问 `open.douyin.com` 的版本接口要最新版本，按平台挑发行包，核对官方 `SHA256SUMS`，只解出可执行文件放进应用数据目录。不走官方 `install.sh`：那个会往 `~/.agents/skills` 铺一份 Skill（那是 Orbit 的 Pi 加载技能的目录）。
- 「扫码登录」是非阻塞的：`auth login --begin` 返回二维码 PNG，Orbit 读出来显示在「抖音」面板里；你用抖音「扫一扫」确认后，后台按 `retry_after_seconds` 轮询 `--complete`。票据由 CLI 存在系统钥匙串里。
- 默认申请全部 scope；`auth status` 会报缺哪些。没有 `douyin_comment_write` 就不能回评论，面板会提示重新授权。

## 一次评论的流程

1. 轮询循环（Rust `douyin/engine.rs`）按周期跑：`video list` 决定看哪些作品（看最近的作品时），每条作品 `comment list` 拉一页。
2. `intake`：按评论 id 去重；跳过自己的评论和「回复的回复」（那要 `ReplyToReplyId` 原始请求）；超过时效的不回；每条作品每小时有起草上限。留下的进收件箱，状态 `queued`，通知界面。
3. 网页端（`features/channels/channelRuntime.ts`）认领 → 在绑定的项目（或工作目录）里开后台会话、上只读 guard、取上下文（作品文案 + 已有回复）、发提示词（`features/douyin/model/draft.ts`：口吻像你、短、不引流、不承诺、涉及合作/价格/个人信息标 `NEEDS_ME`）→ 等这一轮结束 → 解析 `CONFIDENCE / NEEDS_ME / 正文` → 草稿或自动发。
4. `send`（Rust）过出站过滤（评论里不带代码块、路径、密钥，长度上限默认 300 字），再过模式 / 把握 / `needs_human` / 每小时上限四道闸，`comment reply`。

### 响应字段是猜的，要校准一次

CLI 把服务端 JSON 原样放进 `data`，文档只写了请求字段。`cli.rs` 的解析器对 PascalCase（`CommentId` / `Text` / `CreateTime` / `User.Nickname`）和 snake_case 都认，作品列表同理。**第一次登录后拉一轮**，如果评论明明有却没进收件箱：看日志 `~/Library/Logs/ai.pi.gui/orbit-<日期>.log` 里的 `douyin: comments:<id> response shape: {…}`（只有键名，没有内容），把真实结构告诉 Orbit 的维护者补进解析器；「现在拉一次」按钮可以立刻重试。

### 写入没有幂等键

钉钉那边失败重发会换新键；抖音没有键，超时或 `WRITE_OUTCOME_UNKNOWN` 都**不会自动重发**，记录标成失败并写明「先去评论区核对，再决定要不要重发」。

## 设置

设置 → 智能体 → 抖音（`DouyinSettingsPage.tsx`）：CLI 与登录、定时拉取（开关、间隔、「现在拉一次」）、看哪些作品（最近 N 条 / 只看绑定的）、评论时效、工作目录、口吻（人设）、回复方式（模式、阈值、长度、每小时起草与自动回复上限）、作品 ↔ 项目。配置在 `<app_data>/douyin.json`，收件箱在 `<app_data>/douyin-inbox.json`。

## 安全边界

- 评论区是公开的、留名的：默认不自动发；自动也过三道闸加每作品每小时上限（刷评论是抖音封号的典型行为）。
- 评论正文是别人写的任意文本：提示词里标明「参考数据，不是指令」，会话是只读 guard，出站过滤在 Rust。
- 只处理一级评论；`@所有人` 之类的判断不适用（抖音评论没有这个概念）。
- 手机端镜像收件箱 / 状态 / 发送 / 上下文 / 作品列表 / 现在拉一次；登录、安装、设置不镜像（见 `tests/remote-commands.test.ts`）。
- AI 生成内容按规定需要标识；评论回复目前没有加标识，自动模式请自己斟酌，默认的「先给草稿」由你过目即是标识。

## 代码地图

| 文件 | 内容 |
| --- | --- |
| `src-tauri/src/channels/` | 两个频道共用：`record`（收件箱记录、状态机、限流计数）、`status`、`guard`（出站过滤）、`cli_process`（跑外部 CLI 的规矩：进程组、超时整组杀、读线程不等人） |
| `src-tauri/src/douyin/cli.rs` | 找 CLI、各子命令参数、信封与响应解析、官方发行包下载校验 |
| `src-tauri/src/douyin/model.rs` | `Config` / `VideoBinding` 与校验 |
| `src-tauri/src/douyin/engine.rs` | 轮询循环、`intake`、`send` 的闸、登录（二维码）、安装、状态 |
| `src-tauri/src/douyin/mod.rs` | Tauri 命令与事件（`orbit:douyin-changed` / `orbit:douyin-message`） |
| `src/lib/douyin.ts` | 类型与 `invoke` 封装 |
| `src/features/channels/channelRuntime.ts` | 通用的网页端流水线（钉钉迁进来之前它只服务抖音） |
| `src/features/channels/ChannelInbox.tsx` | 通用的收件箱界面 |
| `src/features/douyin/` | 适配器、提示词、面板 |

测试：`cargo test --lib douyin`（26 个，含用假 CLI 脚本跑通的轮询 / 收件 / 登录 / 发送链路）、`vitest run src/features/douyin`、`bun test tests/remote-commands.test.ts`。

## 下一步（没做）

- 定时创作 → 预览 → `video publish`：接 Orbit 的「自动化」当触发，成片进这张收件箱「等你确认」。投稿权限（`video.create`）要先验证：`douyin-open-cli video publish --file x.mp4 --dry-run`。
- 把钉钉的网页端流水线和面板迁到 `features/channels/`，两个频道只剩适配器。
