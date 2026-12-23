import {
  Children,
  type ComponentPropsWithoutRef,
  isValidElement,
  lazy,
  memo,
  type ReactElement,
  type ReactNode,
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { FileTypeIcon } from "../features/shell/FileTypeIcon";
import { useShell } from "../features/shell/shellStore";
import { highlightToHtml, peekHtml } from "../lib/highlight";
import { diffFenceLines, diffFenceStat, isDiffFence } from "../lib/diff-fence";
import { navigatesWebview } from "../lib/link-safety";
import { registerCodeBlockSource } from "./markdown/markdownContextMenu";
import type { RenderOptions } from "beautiful-mermaid";

/**
 * ```ui 围栏：模型写的 Intelligent UI（Markdown + 组件 + 状态）。整条渲染链连
 * lucide 图标一起只在真的出现 ui 围栏时才加载，普通回答不为它付一个字节。
 */
export const LazyIntelligentUIFence = lazy(() =>
  import("../features/iui/IntelligentUIBlock").then((module) => ({ default: module.IntelligentUIFence })),
);

/**
 * Highlighting and diagram rendering are far more expensive than a reveal
 * commit, so neither runs while the fence is still arriving — the block stays
 * plain text until its source has held still, then upgrades in place.
 * Matches LobeHub Streamdown playground (`site/src/components/CodeBlock.tsx`).
 */
const useSettled = (value: string, delay = 180) => {
  const [settled, setSettled] = useState("");

  useEffect(() => {
    if (delay === 0) return;
    const timer = setTimeout(() => setSettled(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);

  return delay === 0 ? value : settled;
};

const MERMAID_OPTIONS: RenderOptions = {
  accent: "var(--color-content)",
  bg: "transparent",
  border: "var(--color-stroke)",
  fg: "var(--color-content)",
  font: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  line: "color-mix(in srgb, var(--color-content) 45%, transparent)",
  muted: "color-mix(in srgb, var(--color-content) 45%, transparent)",
  surface: "color-mix(in srgb, var(--color-content) 6%, transparent)",
  transparent: true,
};

/* ------------------------------------------------------------------ *
 * 图表围栏：mermaid 之外的格式。全部离线渲染（桌面应用不依赖 CDN），
 * 每个库按需动态加载——不出现对应围栏就永远不进包。
 * ------------------------------------------------------------------ */

const DIAGRAM_LANGUAGES = new Set(["dot", "graphviz", "gv", "echarts", "vega", "vega-lite", "vl", "svg"]);

/** 渲染目标：离屏挂载 → 量出 SVG 字符串 → 卸载。 */
async function withOffscreenHost(render: (host: HTMLDivElement) => Promise<void>) {
  const host = document.createElement("div");
  host.style.cssText = "position:absolute;left:-99999px;top:0;width:720px;height:420px;";
  document.body.appendChild(host);
  try {
    await render(host);
    return host.innerHTML;
  } finally {
    host.remove();
  }
}

async function renderDot(source: string) {
  const { instance } = await import("@viz-js/viz");
  const svg = await (await instance()).renderSVGElement(source);
  return svg.outerHTML;
}

async function renderECharts(source: string) {
  const echarts = await import("echarts");
  return withOffscreenHost(async (host) => {
    const dark = document.documentElement.classList.contains("theme-dark");
    const chart = echarts.init(host, dark ? "dark" : undefined, { renderer: "svg" });
    chart.setOption(JSON.parse(source));
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
}

async function renderVega(source: string, mode: "vega" | "vega-lite") {
  const embed = (await import("vega-embed")).default;
  return withOffscreenHost(async (host) => {
    const spec = JSON.parse(source);
    if (mode === "vega-lite" && !spec.$schema) spec.$schema = "https://vega.github.io/schema/vega-lite/v6.json";
    const result = await embed(host, spec, { renderer: "svg", actions: false });
    result.finalize();
  });
}

/** SVG 围栏走 <img>，不把外部 SVG 直接注入文档。 */
/**
 * ```svg 围栏。用 blob URL 而不是 `data:image/svg+xml;utf8,…`：
 *
 * * data URL 的 `;utf8` 不是合法 charset 参数，能不能出图全看引擎心情；
 * * 它本身**就是一份 XML 文档**——一旦这个地址被当作文档打开（拖拽、右键、
 *   或者被渲染成链接），非良构的 SVG 会直接变成浏览器的 XML 解析错误页；
 * * blob 的 MIME 是明确的 `image/svg+xml`，`<img>` 解码失败也只是空图，
 *   不会有任何东西跑到文档层去。
 */
const SvgDiagram = memo<{ svg: string }>(({ svg }) => {
  const [url, setUrl] = useState("");
  useEffect(() => {
    const next = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [svg]);
  // 第一帧还没有地址：占位保持和图片一样的布局，避免上下跳。
  return url
    ? <img className="markdown-diagram-svg" alt="" src={url} />
    : <div className="markdown-diagram-svg" />;
});

const SVG_BLOCKED = /<script[\s>]/i;

const Diagram = memo<{ code: string; language: string }>(({ code, language }) => {
  const [svg, setSvg] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    setSvg("");
    setError("");
    const key = language.toLowerCase();
    const run = key === "dot" || key === "graphviz" || key === "gv"
      ? renderDot(code)
      : key === "echarts"
        ? renderECharts(code)
        : key === "svg"
          ? Promise.resolve(SVG_BLOCKED.test(code) ? "" : code)
          : renderVega(code, key === "vl" || key === "vega-lite" ? "vega-lite" : "vega");
    run
      .then((result) => { if (!cancelled) setSvg(result); })
      .catch((reason) => { if (!cancelled) setError(String(reason instanceof Error ? reason.message : reason)); });
    return () => { cancelled = true; };
  }, [code, language]);

  if (error) {
    return (
      <div className="markdown-diagram-error" role="alert">
        <p>这张 {language} 图渲染失败：</p>
        <pre><code>{error}</code></pre>
        <pre><code>{code}</code></pre>
      </div>
    );
  }
  if (!svg) {
    return (
      <pre>
        <code>{code}</code>
      </pre>
    );
  }
  if (diagramKey(language) === "svg") {
    return <SvgDiagram svg={svg} />;
  }
  return <div className="markdown-diagram" dangerouslySetInnerHTML={{ __html: svg }} />;
});

const diagramKey = (language: string) => language.toLowerCase();

const Mermaid = memo<{ code: string; settleDelay: number }>(({ code, settleDelay }) => {
  const settled = useSettled(code, settleDelay);
  const [svg, setSvg] = useState("");

  // 图表库是几 MB 的依赖，只有真的出现 mermaid 代码块时才加载。
  // beautiful-mermaid 覆盖 flowchart/sequence 等常用六类；gantt/mindmap/pie 等
  // 其余类型落到本地打包的 mermaid（离线可用，不依赖 CDN）。
  useEffect(() => {
    if (!settled) return;
    let cancelled = false;
    void import("beautiful-mermaid")
      .then(({ renderMermaidSVG }) => {
        const drawn = renderMermaidSVG(settled, MERMAID_OPTIONS);
        if (!drawn) throw new Error("unsupported");
        return drawn;
      })
      .catch(async () => {
        const mermaid = (await import("mermaid")).default;
        const dark = document.documentElement.classList.contains("theme-dark");
        mermaid.initialize({ startOnLoad: false, securityLevel: "strict", theme: dark ? "dark" : "default" });
        const id = `mermaid-fallback-${Math.random().toString(36).slice(2)}`;
        const { svg: drawn } = await mermaid.render(id, settled);
        return drawn;
      })
      .then((drawn) => {
        if (!cancelled) setSvg(drawn ?? "");
      })
      .catch(() => {
        if (!cancelled) setSvg("");
      });
    return () => {
      cancelled = true;
    };
  }, [settled]);

  if (!svg || settled !== code) {
    return (
      <pre>
        <code>{code}</code>
      </pre>
    );
  }

  return <div className="mermaid" dangerouslySetInnerHTML={{ __html: svg }} />;
});

/** 只用来判断「当前渲染的 html 是不是这一版源码的」，缓存本身在 Worker 那一侧。 */
const highlightKey = (code: string, language: string) => `${language}\u0000${code}`;

const Highlighted = memo<{ code: string; language: string; settleDelay: number }>(
  ({ code, language, settleDelay }) => {
    const settled = useSettled(code, settleDelay);
    const rootRef = useRef<HTMLDivElement>(null);
    const [visible, setVisible] = useState(() => typeof IntersectionObserver !== "function");
    const [highlighted, setHighlighted] = useState<{ key: string; html: string } | null>(null);
    const key = settled ? highlightKey(settled, language) : "";
    // 共享缓存命中时直接出成品：重开会话/切回标签不必先闪一次纯文本。
    const cached = key ? peekHtml(settled, language) : null;

    // 长会话里大部分代码块都在屏幕外：等它们接近视口再要颜色，打开会话时不必
    // 为几百个不可见的块跑一遍 shiki。提前 1200px 预热，滚到的都是成品。
    useEffect(() => {
      const node = rootRef.current;
      if (!node || visible) return;
      const observer = new IntersectionObserver(entries => {
        if (entries.some(entry => entry.isIntersecting)) setVisible(true);
      }, { rootMargin: "1200px 0px" });
      observer.observe(node);
      return () => observer.disconnect();
    }, [visible]);

    const pending = Boolean(settled) && visible && cached === null && highlighted?.key !== key;
    useEffect(() => {
      if (!pending || !key) return;
      let cancelled = false;
      let idle: number | undefined;

      // tokenize 已经在 Worker 里，不占帧；但把一大段高亮 HTML 塞进 DOM 仍然要
      // 解析，所以真正落地这一步放到空闲窗口，别插在流式提交的帧里。
      void highlightToHtml(settled, language).then((html) => {
        if (cancelled || html === null) return;
        const apply = () => {
          if (!cancelled) setHighlighted({ key, html });
        };
        if (typeof window.requestIdleCallback === "function") {
          idle = window.requestIdleCallback(apply, { timeout: 600 });
        } else {
          idle = window.setTimeout(apply, 0);
        }
      });

      return () => {
        cancelled = true;
        if (idle === undefined) return;
        if (typeof window.cancelIdleCallback === "function") window.cancelIdleCallback(idle);
        else window.clearTimeout(idle);
      };
    }, [key, language, pending, settled]);

    // 缓存命中的块直接渲染，不再走一次 state 回写（那是同步 setState 警告的来源）。
    const html = cached ?? (highlighted?.key === key ? highlighted.html : "");
    const plain = !html || settled !== code;
    // 从纯文本升级到高亮时轻轻落定一次；历史里直接带着缓存挂载的块不重播。
    const [settleAnim, setSettleAnim] = useState(false);
    const sawPlain = useRef(false);
    useEffect(() => {
      if (plain) {
        sawPlain.current = true;
        return;
      }
      if (!sawPlain.current) return;
      sawPlain.current = false;
      setSettleAnim(true);
      const timer = window.setTimeout(() => setSettleAnim(false), 320);
      return () => window.clearTimeout(timer);
    }, [plain]);
    if (plain) {
      return (
        <div ref={rootRef}>
          <pre>
            <code>{code}</code>
          </pre>
        </div>
      );
    }

    return (
      <div
        className={`highlighted${settleAnim ? " orbit-code-settle" : ""}`}
        ref={rootRef}
        dangerouslySetInnerHTML={{ __html: html }}
      />
    );
  },
);

const toText = (node: unknown): string => {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(toText).join("");
  if (isValidElement<{ children?: unknown }>(node)) return toText(node.props.children);
  return "";
};

export function MarkdownLink({
  href,
  children,
  className = "",
  node: _node,
  onClick,
  ...rest
}: ComponentPropsWithoutRef<"a"> & { node?: unknown }) {
  if (href?.startsWith("mention:")) {
    return <span className={`md-chip is-mention ${className}`.trim()}>{children}</span>;
  }
  const external = Boolean(href && /^https?:\/\//.test(href));
  // 非 http(s) 的协议一律不渲染成可导航的 `<a>`：`data:`/`blob:`/`file:` 点下去
  // 会把应用自己的 webview 换成那份文档（XML 目标就是浏览器解析错误页）。
  if (!external && href && navigatesWebview(href)) {
    return <span className={`md-chip ${className}`.trim()} title={href}>{children}</span>;
  }
  const attrs = external ? { target: "_blank" as const, rel: "noreferrer" } : {};
  return (
    <a
      {...rest}
      {...attrs}
      href={href}
      dir="auto"
      className={`text-accent-ink/90 hover:text-accent-ink hover:underline ${className}`.trim()}
      onClick={(event) => {
        onClick?.(event);
        if (event.defaultPrevented || !external || !href) return;
        // A modified click is "open this in my real browser", said the way every
        // browser understands it: the panel is the default, the system browser is
        // the deliberate exception. Elsewhere in the app a modified click falls
        // through to the outer listener, which opens the same thing.
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
          event.preventDefault();
          void openUrl(href).catch(() => undefined);
          return;
        }
        if (event.button !== 0) return;
        // Only where the surface says so. A link in the transcript belongs in
        // the browser panel beside it; a link in a README being read, or in an
        // issue body in the inbox, belongs in the user's own browser — which is
        // what every other link in those views already does.
        if (!event.currentTarget.closest('[data-link-surface="panel"]')) return;
        event.preventDefault();
        useShell.getState().openLink(href);
      }}
    >
      {children}
    </a>
  );
}

const LANGUAGE_LABELS: Record<string, string> = {
  bash: "Bash",
  css: "CSS",
  go: "Go",
  html: "HTML",
  javascript: "JavaScript",
  js: "JavaScript",
  json: "JSON",
  jsx: "JSX",
  markdown: "Markdown",
  md: "Markdown",
  mermaid: "Mermaid",
  plaintext: "纯文本",
  py: "Python",
  python: "Python",
  rs: "Rust",
  rust: "Rust",
  sh: "Bash",
  shell: "Bash",
  sql: "SQL",
  text: "纯文本",
  toml: "TOML",
  ts: "TypeScript",
  tsx: "TSX",
  txt: "纯文本",
  typescript: "TypeScript",
  ui: "Intelligent UI",
  xml: "XML",
  yaml: "YAML",
  yml: "YAML",
};

const LANGUAGE_EXT: Record<string, string> = {
  bash: "sh",
  javascript: "js",
  json: "json",
  jsx: "jsx",
  markdown: "md",
  mermaid: "mmd",
  plaintext: "txt",
  python: "py",
  rust: "rs",
  shell: "sh",
  text: "txt",
  typescript: "ts",
  yaml: "yml",
};

function languageLabel(language?: string) {
  if (!language) return "纯文本";
  return LANGUAGE_LABELS[language.toLowerCase()] ?? language.toUpperCase();
}

function languageExt(language?: string) {
  if (!language) return "txt";
  const key = language.toLowerCase();
  return LANGUAGE_EXT[key] ?? (key.length <= 8 ? key : "txt");
}

function CodeCopyButton({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(() => () => { if (timer.current != null) window.clearTimeout(timer.current); }, []);
  return (
    <button
      type="button"
      title={copied ? "已复制" : "复制代码"}
      aria-label={copied ? "已复制" : "复制代码"}
      className={`markdown-code-copy ${copied ? "is-copied" : ""}`}
      onClick={() => {
        void navigator.clipboard.writeText(code).then(() => {
          setCopied(true);
          if (timer.current != null) window.clearTimeout(timer.current);
          timer.current = window.setTimeout(() => setCopied(false), 1500);
        }).catch(() => undefined);
      }}
    >
      <svg viewBox="0 0 20 20" aria-hidden="true">
        <g className="markdown-code-copy-pages">
          <path d="M12 4H6a2 2 0 0 0-2 2v6" />
          <rect x="7" y="7" width="9" height="9" rx="1.5" />
        </g>
        <path className="markdown-code-copy-check" d="M4.5 10.5 8.2 14 15.5 6.5" />
      </svg>
    </button>
  );
}

/** Orbit's code-fence chrome (`.markdown-code-shell`) around Orbit's shiki block. */
function CodeFrame({ language, code, children }: { language?: string; code: string; children: ReactNode }) {
  return (
    <div
      className="markdown-code-shell"
      dir="ltr"
      ref={(el) => registerCodeBlockSource(el, { code, language })}
    >
      <div className="code-block">
        <div className="code-block-header">
          <span className="grid size-4 shrink-0 place-items-center">
            <FileTypeIcon name={`code.${languageExt(language)}`} isDir={false} size={14} />
          </span>
          <span>{languageLabel(language)}</span>
          <CodeCopyButton code={code} />
        </div>
        {children}
      </div>
    </div>
  );
}

const DIFF_ROW: Record<string, string> = {
  add: "bg-diff-add-bg text-diff-add-fg",
  del: "bg-diff-del-bg text-diff-del-fg",
  hunk: "bg-fill-weak text-ink-3",
  meta: "text-ink-3",
  context: "text-ink-2",
};

/**
 * 聊天里的 ```diff：红绿加减号，一行一行画。
 *
 * 不走 shiki：diff 的颜色是主题里那四个 `--color-diff-*`，和源码管理面板同源，
 * 明暗切换不用重新 tokenize；行数概览也直接数围栏里的增减行。
 */
const DiffBlock = memo<{ code: string }>(({ code }) => {
  const lines = useMemo(() => diffFenceLines(code), [code]);
  const stat = useMemo(() => diffFenceStat(lines), [lines]);
  return (
    <div className="min-w-0" dir="ltr">
      {stat.additions || stat.deletions ? (
        <div className="flex items-center justify-end gap-2 px-3 py-1 text-2xs tabular-nums">
          <span className="text-diff-add-fg">+{stat.additions}</span>
          <span className="text-diff-del-fg">−{stat.deletions}</span>
        </div>
      ) : null}
      <div className="overflow-x-auto pb-1">
        {lines.map((line, index) =>
          line.text ? (
            <div key={index} className={`whitespace-pre px-3 font-mono text-xs leading-5 ${DIFF_ROW[line.kind]}`}>
              {line.text}
            </div>
          ) : (
            <div key={index} className="h-2" />
          ),
        )}
      </div>
    </div>
  );
});

export function Pre({
  children,
  settleDelay = 180,
  node: _node,
  ...rest
}: ComponentPropsWithoutRef<"pre"> & { settleDelay?: number; node?: unknown }) {
  const child = Children.toArray(children).find((node) =>
    isValidElement<{ className?: string }>(node),
  ) as ReactElement<{ className?: string }> | undefined;

  const language = /language-([^\s]+)/.exec(child?.props.className ?? "")?.[1];
  const code = toText(child ?? children).replace(/\n$/, "");
  // ```ui 不是代码：没有头栏和复制按钮，直接是界面。流式（settleDelay > 0）时
  // 传 streaming，块内会画占位而不是空白。
  if (language === "ui") {
    return (
      <Suspense fallback={<div className="iui-block my-3 h-12 rounded-lg border border-dashed border-line" aria-hidden />}>
        <LazyIntelligentUIFence code={code} streaming={settleDelay > 0} />
      </Suspense>
    );
  }
  const body =
    language === "mermaid" ? (
      <Mermaid code={code} settleDelay={settleDelay} />
    ) : isDiffFence(language) ? (
      <DiffBlock code={code} />
    ) : language && DIAGRAM_LANGUAGES.has(language) ? (
      <div className="markdown-diagram-shell" dir="ltr">
        <Diagram code={code} language={language} />
      </div>
    ) : language ? (
      <Highlighted code={code} language={language} settleDelay={settleDelay} />
    ) : (
      <pre {...rest}>{children}</pre>
    );

  return (
    <CodeFrame language={language} code={code}>
      {body}
    </CodeFrame>
  );
}
