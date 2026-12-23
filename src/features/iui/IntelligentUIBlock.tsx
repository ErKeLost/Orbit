import { useMemo, useSyncExternalStore } from "react";
import { Markdown } from "../../components/Markdown";
import { ErrorBoundary } from "../../shared/ui/ErrorBoundary";
import "./iui.css";
import { parseUiBlock, splitUiSource } from "./parse";
import { UiNodes } from "./render/UiNodes";
import { Scope } from "./runtime/scope";

/**
 * 对外的两个入口：
 * - `IntelligentUIFence`：聊天里一个 ```ui 围栏（`CodeBlock` 的 `Pre` 按 language 分发过来）。
 * - `IntelligentUIBlock`：整段回答（Markdown 和 ```ui 混排），画廊和后续的消息级接入用它。
 *
 * 每个 UI 段持有一个 `Scope`，挂在组件实例上：流式时文本每个 token 都在变，
 * 重新解析、重新 `program()`，但状态槽按名字保留——用户拖过的滑块不会弹回去。
 */

export const UI_FENCE_LANGUAGE = "ui";

function UiSegment({ code, streaming }: { code: string; streaming: boolean }) {
  const scope = useMemo(() => new Scope(), []);
  const parsed = useMemo(() => parseUiBlock(code), [code]);
  useSyncExternalStore(scope.subscribe, scope.getRevision, scope.getRevision);
  const diagnostics = useMemo<string[]>(
    () => [...scope.program(parsed.script).map((diagnostic) => diagnostic.message), ...parsed.diagnostics.map((diagnostic) => diagnostic.message)],
    [parsed, scope],
  );
  const empty = parsed.nodes.length === 0;
  return (
    <div className="iui-block my-3 flex min-w-0 flex-col gap-3" data-streaming={streaming || undefined}>
      {empty ? (
        <div className={`h-12 rounded-lg border border-dashed border-line ${streaming ? "iui-pending" : ""}`} aria-hidden />
      ) : (
        <UiNodes nodes={parsed.nodes} env={scope.getEnv()} diagnostics={diagnostics} />
      )}
      {import.meta.env.DEV ? <Diagnostics list={diagnostics} /> : null}
    </div>
  );
}

/** 开发期的诊断列表。单独成组件是为了在兄弟节点之后渲染：UiNodes 渲染时追加的求值错误，这里已经能看到。 */
function Diagnostics({ list }: { list: string[] }) {
  if (!list.length) return null;
  return (
    <details className="iui-diagnostics text-2xs text-ink-3">
      <summary className="cursor-pointer select-none">Intelligent UI 诊断（仅开发）· {list.length}</summary>
      <ul className="m-0 list-disc pl-5">
        {list.map((diagnostic, index) => (
          // eslint-disable-next-line react/no-array-index-key
          <li key={index} className="font-mono">
            {diagnostic}
          </li>
        ))}
      </ul>
    </details>
  );
}

/** 一个 ```ui 围栏的内部（不含围栏行）。 */
export function IntelligentUIFence({ code, streaming = false }: { code: string; streaming?: boolean }) {
  return (
    <ErrorBoundary label="Intelligent UI">
      <UiSegment code={code} streaming={streaming} />
    </ErrorBoundary>
  );
}

/** 整段回答源码：Markdown 原样渲染，```ui 围栏交给 Intelligent UI。 */
export function IntelligentUIBlock({ source, className = "" }: { source: string; className?: string }) {
  const segments = useMemo(() => splitUiSource(source), [source]);
  return (
    <div className={`iui min-w-0 ${className}`}>
      {segments.map((segment, index) =>
        segment.kind === "markdown" ? (
          // eslint-disable-next-line react/no-array-index-key
          <Markdown key={index} content={segment.value} />
        ) : (
          <ErrorBoundary key={index} label="Intelligent UI">
            <UiSegment code={segment.code} streaming={!segment.closed} />
          </ErrorBoundary>
        ),
      )}
    </div>
  );
}
