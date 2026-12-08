# 会话级 Git worktree

在桌面项目菜单或聊天输入框的分支菜单打开 **独立工作树会话…**。选择起始分支、标签或提交，点击 **新建独立会话**。再次创建会得到另一条分支和另一份检出，两边可以同时修改同一个相对路径。Git 提交、合并和推送仍由用户在相应分支上执行。

弹窗按本地分支、远端跟踪分支和标签显示可选的起始版本。输入名称可筛选，输入提交 SHA 后可按回车或点「使用输入的版本」。默认使用当前提交 `HEAD`。勾选 **使用起始分支的最新远端提交** 会先拉取对应分支，再用返回的提交作为基线。勾选 **复制当前目录的未提交改动** 会把源仓库当前磁盘上的改动复制为未暂存修改，包括未被忽略的新文件和删除操作。需要在新目录使用被忽略的本地文件时，可以在仓库根目录的 `.worktreeinclude` 中用 Git 忽略规则列出它们。复制过程保留目标已有文件。

**移除** 回收检出目录，保留分支和 Pi 会话。先关闭占用该目录的 Orbit 会话和内置终端，并处理未提交、未跟踪或忽略的文件。之后可以从原项目的工作树列表恢复。

## Kimi 的实现和 Orbit 的对应关系

对照版本为 `3b7cdc892`。桌面功能的主要提交是 `48de2e117`，`695365e70` 补上了创建失败后清理 Git 注册记录的处理。[上游提交](https://github.com/MoonshotAI/kimi-code/commit/48de2e11765a2190488f2d757c4b9fa20f5ce1c7)

| 环节 | Kimi | Orbit |
| --- | --- | --- |
| 会话归属与执行目录 | KAP 把项目根、会话、工作树及 setup 状态关联起来。建立检出后更新会话工作目录，再释放等待的提示。 | 创建命令解析提交、建立 `orbit/<uuid>` 分支和检出、写 Pi 会话头与归属索引。前端拿到成功结果后才在检出目录打开 Pi worker。 |
| 复制本地修改 | 后端用临时 Git 索引捕获磁盘内容，通过 `cherry-pick --no-commit` 把快照应用到目标基线。 | 同样使用临时索引，复制完成后清空新检出的暂存区。遇到冲突时创建操作返回错误并回滚，用户可以改选基线再试。 |
| 恢复和清理 | 管理服务记录路径和分支，检查工作树是否缺失、是否被会话占用。 | 项目归属索引位于 Pi 数据目录的 `worktrees` 下，Pi 对话仍使用标准 JSONL。打开时校验实际 Git 检出，清理前检查占用和文件状态。 |

上游入口见 [会话生命周期](../references/kimi-code/packages/kap-server/src/services/worktrees/sessionWorktreeService.ts)、[检出和复制](../references/kimi-code/packages/kap-server/src/services/worktrees/worktreeSetup.ts) 和 [工作树清单](../references/kimi-code/packages/kap-server/src/services/worktrees/worktreeInventory.ts)。Orbit 对应实现见 [创建与恢复](../src-tauri/src/session_worktrees.rs)、[本地改动快照](../src-tauri/src/session_worktrees/changes.rs)、[清理](../src-tauri/src/session_worktree_remove.rs) 和 [桌面对话框](../src/features/chat/SessionWorktreesDialog.tsx)。

## 钉钉开发任务

钉钉群里的每条开发需求（一次 @）现在都走这里：`prepare_project_session`（`src-tauri/src/dingtalk/engine/tasks.rs`）为群绑定项目的每个 root 调 `create`，Git 仓库各得一份 `orbit/<uuid>` 检出，非 Git 目录原样挂载并在收件箱注明。基线分支来自群绑定的 `baseBranches`（按 root 配置，默认 dev）；先拉远端最新提交，拉不到就退回本地分支。任务记录的 `taskSession` 指向主 root 工作树里的 Pi 会话，`taskWorkspaces` 记下每个 root 的目录和分支，重试复用同一份检出，目录被移除则从保留的分支恢复。前端放开「开发会话 cwd 必须等于绑定目录」的校验，改为核对工作树归属原项目；系统提示和用户消息都告诉 agent 它已在专属分支上，跳过技能里的切分支步骤，MR 目标是配置的基线分支。设置页群绑定的「开发基线分支」可按 root 分别填写。
