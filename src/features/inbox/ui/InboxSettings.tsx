import { useEffect, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useWorkspace } from "../../../lib/store";
import { toast } from "../../../shared/ui/toast";
import {
  disconnectGitlab,
  saveGitlabConfig,
  useCoderabbitStatus,
  useGithubStatus,
  useGitlabStatus,
} from "../../../lib/inbox";
import { Group, Notice, PrimaryButton, Row, SecondaryButton, TextField } from "../../../shared/ui/controls";
import { Loader, RefreshCw, Sparkles } from "../../../shared/ui/icons";
import { describeGithubConnection, type GithubConnectionTone } from "../model/inboxView";
import { openUrl } from "@tauri-apps/plugin-opener";
import { report } from "../../../lib/rpc";
import { SourceMark } from "./InboxList";

/** 设置页小状态胶囊：绿点已连接、琥珀待登录、灰点未配置。 */
function StatusPill({ tone, children }: { tone: GithubConnectionTone; children: ReactNode }) {
  const dot = tone === "ok" ? "bg-positive" : tone === "warn" ? "bg-warning" : "bg-fill-strong";
  // 文字保持中性：琥珀字在亮色主题下对比度不够，颜色交给圆点。
  const text = tone === "off" ? "text-ink-3" : "text-ink-2";
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border border-line bg-fill-weak px-2 py-0.5 text-2xs leading-4 ${text}`}
    >
      <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${dot}`} />
      {children}
    </span>
  );
}

/** 行内命令片段，用于 `gh auth login` 这类要用户照抄的字。 */
function InlineCode({ children }: { children: ReactNode }) {
  return (
    <code className="rounded border border-line bg-fill px-1 py-px font-mono text-2xs text-ink-2">{children}</code>
  );
}

/** Inbox settings: connection cards for GitHub (gh CLI) and GitLab (PAT). */
export function InboxSettings() {
  const github = useGithubStatus();
  const gitlab = useGitlabStatus();
  const coderabbit = useCoderabbitStatus();
  const queryClient = useQueryClient();
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (gitlab.data?.url && !url) setUrl(gitlab.data.url);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gitlab.data?.url]);

  const connect = async () => {
    setBusy(true);
    setError(null);
    try {
      const status = await saveGitlabConfig(url || gitlab.data?.url || "", token);
      setToken("");
      toast.success("已连接 GitLab", { description: status.url });
      await queryClient.invalidateQueries({ queryKey: ["inbox"] });
    } catch (failure) {
      setError(String(failure));
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async () => {
    setBusy(true);
    setError(null);
    try {
      await disconnectGitlab(gitlab.data?.url ?? "");
      toast.success("已断开 GitLab", { description: "Token 已从本机删除" });
      await queryClient.invalidateQueries({ queryKey: ["inbox"] });
    } catch (failure) {
      setError(String(failure));
    } finally {
      setBusy(false);
    }
  };

  const mobileRuntime = useWorkspace((state) => state.runtimeTarget === "mobile");
  const githubConnected = Boolean(github.data?.authenticated);
  const githubConnection = describeGithubConnection({
    pending: github.isPending,
    authenticated: githubConnected,
    installed: Boolean(github.data?.installed),
  });
  const githubDescription = githubConnected ? (
    "GitHub CLI 已安装并登录，收件箱用它读取 GitHub 条目。"
  ) : github.data?.installed ? (
    <>
      GitHub CLI 已安装但未登录。先在终端执行 <InlineCode>gh auth login</InlineCode>，再重新检查。
    </>
  ) : (
    <>
      未检测到 GitHub CLI。安装后执行 <InlineCode>gh auth login</InlineCode>，再重新检查。
    </>
  );

  // 手机端只是远程客户端，gh 登录态与 GitLab Token 都在电脑上，这里只做说明。
  const githubAction = mobileRuntime ? <StatusPill tone="off">电脑端</StatusPill> : <StatusPill tone={githubConnection.tone}>{githubConnection.label}</StatusPill>;

  return (
    <div className="flex flex-col">
      {/* Review is built into the app (the multi-pass protocol in the Review
          pane); CodeRabbit is an optional second opinion the reviewing agent can
          call when the CLI is installed and authenticated. */}
      <Group
        title={
          <span className="inline-flex items-center gap-2">
            <Sparkles className="size-3.5 text-ink-2" strokeWidth={1.75} />
            代码评审
          </span>
        }
        description="Review 面板用你自己的模型跑多视角评审（需求符合度、项目规范、正确性、安全与性能），逐条核实后按严重程度排序 —— 不需要任何第三方订阅。"
      >
        <Row
          label="CodeRabbit CLI（可选）"
          description={
            coderabbit.data?.authenticated ? (
              <>
                已安装并登录。Review 会自动运行 <InlineCode>coderabbit review --agent</InlineCode> 并把结果合并进评审结论。
              </>
            ) : coderabbit.data?.installed ? (
              <>
                已安装但未登录。终端执行 <InlineCode>coderabbit auth login</InlineCode> 后重新检查；未登录时 Review 只用内置协议。
              </>
            ) : (
              <>
                未安装，Review 只用你自己的模型。需要第二意见时安装 <InlineCode>brew install coderabbit</InlineCode> 并登录{" "}
                <InlineCode>coderabbit auth login</InlineCode>（CLI 免费，但审查额度走 CodeRabbit 账号：付费计划或开源项目免费）。
              </>
            )
          }
        >
          <StatusPill
            tone={coderabbit.data?.authenticated ? "ok" : coderabbit.data?.installed ? "warn" : "off"}
          >
            {coderabbit.isPending
              ? "检查中"
              : coderabbit.data?.authenticated
                ? "已登录"
                : coderabbit.data?.installed
                  ? "未登录"
                  : "未安装"}
          </StatusPill>
          <SecondaryButton disabled={coderabbit.isFetching} onClick={() => void coderabbit.refetch()}>
            {coderabbit.isFetching ? (
              <Loader className="size-3.5 animate-spin" />
            ) : (
              <RefreshCw className="size-3.5" strokeWidth={1.75} />
            )}
            重新检查
          </SecondaryButton>
          <SecondaryButton onClick={() => void openUrl("https://docs.coderabbit.ai/cli").catch(report)}>
            文档
          </SecondaryButton>
        </Row>
        <Row
          label="PR 逐行评论"
          description="CodeRabbit 的 GitHub / GitLab App 会在 PR 里逐行留言，需要在代码托管侧安装它的 App，与本机 CLI 无关。"
        >
          <SecondaryButton onClick={() => void openUrl("https://www.coderabbit.ai/").catch(report)}>
            打开 CodeRabbit
          </SecondaryButton>
        </Row>
        <Notice>
          评审只读：Review 会话不会修改文件、不会提交或推送。需要动手改时用「交给 agent」或修复流程。
        </Notice>
      </Group>

      <Group
        title={
          <span className="inline-flex items-center gap-2">
            <SourceMark source="github" />
            GitHub
          </span>
        }
        description="通过 GitHub CLI 读取的 Pull Request、评审与 Issue。"
        action={githubAction}
      >
        {mobileRuntime ? (
          <Notice>GitHub 通过电脑端的 gh CLI 读取，请在电脑端设置里连接。</Notice>
        ) : (
          <Row label="gh CLI" description={githubDescription}>
            <SecondaryButton disabled={github.isFetching} onClick={() => void github.refetch()}>
              {github.isFetching ? (
                <Loader className="size-3.5 animate-spin" />
              ) : (
                <RefreshCw className="size-3.5" strokeWidth={1.75} />
              )}
              重新检查
            </SecondaryButton>
          </Row>
        )}
      </Group>

      <Group
        title={
          <span className="inline-flex items-center gap-2">
            <SourceMark source="gitlab" />
            GitLab
          </span>
        }
        description="来自 GitLab.com 或自建实例的合并请求、Issue 与待办。"
        action={<StatusPill tone={mobileRuntime ? "off" : gitlab.data?.connected ? "ok" : "off"}>{mobileRuntime ? "电脑端" : gitlab.data?.connected ? "已连接" : "未连接"}</StatusPill>}
      >
        {mobileRuntime ? (
          <Notice>GitLab Token 保存在电脑上，请在电脑端设置里连接或断开。</Notice>
        ) : gitlab.data?.connected ? (
          <Row label="实例" description="Token 只保存在本机，点「断开」即从本机删除。">
            <span className="min-w-0 max-w-full truncate rounded-md border border-line bg-fill px-2 py-1 font-mono text-2xs text-ink-2">
              {gitlab.data.url}
            </span>
            <SecondaryButton danger disabled={busy} onClick={() => void disconnect()}>
              {busy ? <Loader className="size-3.5 animate-spin" /> : null}
              断开
            </SecondaryButton>
          </Row>
        ) : (
          <>
            <Row label="实例地址" description="GitLab.com 或自建实例地址；省略协议时按 https 补全。">
              <TextField
                wide
                value={url}
                placeholder="https://gitlab.com"
                aria-label="GitLab 地址"
                autoComplete="url"
                spellCheck={false}
                onChange={(event) => setUrl(event.target.value)}
              />
            </Row>
            <Row
              label="Personal Access Token"
              description={
                <>
                  需要 <InlineCode>read_api</InlineCode> 权限（Legacy token）；Token 只保存在本机，断开即删除。
                </>
              }
            >
              <TextField
                type="password"
                value={token}
                placeholder="glpat-…"
                aria-label="GitLab Access Token"
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => setToken(event.target.value)}
              />
              <PrimaryButton disabled={busy || !token.trim()} onClick={() => void connect()}>
                {busy ? <Loader className="size-3.5 animate-spin" /> : null}
                连接
              </PrimaryButton>
            </Row>
            {error ? <p className="border-t border-line px-4 py-2.5 text-xs leading-relaxed text-negative">{error}</p> : null}
          </>
        )}
      </Group>
    </div>
  );
}
