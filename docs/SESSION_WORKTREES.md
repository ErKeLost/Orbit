# 会话级 Git worktree

在桌面项目菜单或聊天输入框的分支菜单打开 **独立工作树会话…**。选择起始分支、标签或提交，点击 **新建独立会话**。再次创建会得到另一条分支和另一份检出，两边可以同时修改同一个相对路径。Git 提交、合并和推送仍由用户在相应分支上执行。

默认从本地已有的分支、标签或提交检出。勾选 **使用起始分支的最新远端提交** 会先拉取对应分支，再用返回的提交作为基线。勾选 **复制当前目录的未提交改动** 会把源仓库当前磁盘上的改动复制为未暂存修改，包括未被忽略的新文件和删除操作。需要在新目录使用被忽略的本地文件时，可以在仓库根目录的 `.worktreeinclude` 中用 Git 忽略规则列出它们。复制过程保留目标已有文件。

**移除** 回收检出目录，保留分支和 Pi 会话。先关闭占用该目录的 Orbit 会话和内置终端，并处理未提交、未跟踪或忽略的文件。之后可以从原项目的工作树列表恢复。

## Kimi 的实现和 Orbit 的对应关系

对照版本为 `3b7cdc892`。桌面功能的主要提交是 `48de2e117`，`695365e70` 补上了创建失败后清理 Git 注册记录的处理。[上游提交](https://github.com/MoonshotAI/kimi-code/commit/48de2e11765a2190488f2d757c4b9fa20f5ce1c7)

| 环节 | Kimi | Orbit |
| --- | --- | --- |
| 会话归属与执行目录 | KAP 把项目根、会话、工作树及 setup 状态关联起来。建立检出后更新会话工作目录，再释放等待的提示。 | 创建命令解析提交、建立 `orbit/<uuid>` 分支和检出、写 Pi 会话头与归属索引。前端拿到成功结果后才在检出目录打开 Pi worker。 |
| 复制本地修改 | 后端用临时 Git 索引捕获磁盘内容，通过 `cherry-pick --no-commit` 把快照应用到目标基线。 | 同样使用临时索引，复制完成后清空新检出的暂存区。遇到冲突时创建操作返回错误并回滚，用户可以改选基线再试。 |
| 恢复和清理 | 管理服务记录路径和分支，检查工作树是否缺失、是否被会话占用。 | 项目归属索引位于 Pi 数据目录的 `worktrees` 下，Pi 对话仍使用标准 JSONL。打开时校验实际 Git 检出，清理前检查占用和文件状态。 |

上游入口见 [会话生命周期](../references/kimi-code/packages/kap-server/src/services/worktrees/sessionWorktreeService.ts)、[检出和复制](../references/kimi-code/packages/kap-server/src/services/worktrees/worktreeSetup.ts) 和 [工作树清单](../references/kimi-code/packages/kap-server/src/services/worktrees/worktreeInventory.ts)。Orbit 对应实现见 [创建与恢复](../src-tauri/src/session_worktrees.rs)、[本地改动快照](../src-tauri/src/session_worktrees/changes.rs)、[清理](../src-tauri/src/session_worktree_remove.rs) 和 [桌面对话框](../src/features/chat/SessionWorktreesDialog.tsx)。

后续接入钉钉开发任务时，可以在任务记录上保存所属项目、工作树 ID 和 Pi 会话路径。群绑定继续标识原项目，执行器以工作树的实际 cwd 启动，重试按任务记录恢复同一份检出。多仓项目需要为每个允许写入的仓库分别确定基线和检出路径。
