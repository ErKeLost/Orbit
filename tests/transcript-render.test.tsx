import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { WorkSteps, TranscriptGroupView } from "../src/features/chat/Transcript";
import { projectTurn } from "../src/features/chat/turnModel";
import type { DisplayMessage, Tool } from "../src/lib/protocol";

const item = (id: string, message: Record<string, unknown>): DisplayMessage =>
  ({ id, message }) as unknown as DisplayMessage;

/** Count occurrences a reader can actually see (accessibility labels excluded). */
const visibleCount = (html: string, needle: string) =>
  html.replace(/aria-label="[^"]*"/g, "").split(needle).length - 1;

/** The phase rows themselves — the part that now lives behind the fold. */
const renderWork = (items: DisplayMessage[], tools: Record<string, Tool>, streaming: boolean) =>
  renderToStaticMarkup(<WorkSteps steps={projectTurn(items, tools, streaming).work} tools={tools} done={!streaming} openSteps />);

/**
 * Orbit opens the run itself to its phase rows while it is live, and closes
 * everything again once it settles: level 1 is the timer, level 2 is "正在运行
 * 7 条命令", level 3 (the individual steps) stays shut until the reader asks.
 *
 * The phase rows below are tested directly, because that is where the content
 * rules live (a short block prints once, an image read renders pixels).
 */
describe("work fold rendering", () => {
  test("the live fold opens to the phase row, with its steps still shut", () => {
    const items = [
      item("m1", {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "先看一下目录。", thinkingComplete: true },
          { type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } },
        ],
      }),
    ];
    const html = renderToStaticMarkup(
      <TranscriptGroupView group={{ id: "g", items }} tools={{} as Record<string, Tool>} streaming />,
    );
    // 第二层可见：计时行展开，阶段行就在同一条折叠 rail 下面。
    expect(html).toContain('aria-label="收起过程"');
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain("zen-fold-rail");
    expect(html).toContain("shimmer-text");
    expect(html).toContain("正在运行命令");
    // 第三层（思考原文、具体命令）默认不开。
    expect(visibleCount(html, "先看一下目录。")).toBe(0);
    expect(visibleCount(html, "Run ")).toBe(0);
    expect(html).toContain('aria-label="展开 正在运行命令 的步骤"');
  });

  test("consecutive tool batches without narration share one summary row", () => {
    const items = [
      item("m1", {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "第一批。", thinkingComplete: true },
          { type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } },
          { type: "toolCall", id: "c2", name: "bash", arguments: { command: "pwd" } },
        ],
      }),
      item("m2", {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "第二批。", thinkingComplete: true },
          { type: "toolCall", id: "c3", name: "bash", arguments: { command: "git status" } },
          { type: "toolCall", id: "c4", name: "bash", arguments: { command: "git diff" } },
        ],
      }),
    ];
    const tools = {
      c1: { name: "bash", running: false, result: "ok" },
      c2: { name: "bash", running: false, result: "ok" },
      c3: { name: "bash", running: false, result: "ok" },
      c4: { name: "bash", running: false, result: "ok" },
    } as Record<string, Tool>;
    const html = renderToStaticMarkup(
      <TranscriptGroupView group={{ id: "g", items }} tools={tools} streaming />,
    );
    expect(visibleCount(html, "正在运行 4 条命令")).toBe(1);
    expect(html.split('aria-label="展开 正在运行 4 条命令 的步骤"').length - 1).toBe(1);
    expect(visibleCount(html, "运行了 2 条命令")).toBe(0);
  });

  test("a short reasoning block prints once", () => {
    const items = [
      item("m1", {
        role: "assistant",
        stopReason: "toolUse",
        content: [
          { type: "thinking", thinking: "Summarize.", thinkingComplete: true },
          { type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } },
        ],
      }),
    ];
    const html = renderWork(items, {} as Record<string, Tool>, true);
    expect(visibleCount(html, "Summarize.")).toBe(1);
  });

  test("a long reasoning block keeps its expand affordance", () => {
    const first = "我先读一下这个文件，然后核对依赖版本。";
    const thinking = `${first}\n\n然后还要看构建脚本和 CI 配置，最后给出结论。`;
    const items = [
      item("m1", {
        role: "assistant",
        stopReason: "toolUse",
        content: [
          { type: "thinking", thinking, thinkingComplete: true },
          { type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } },
        ],
      }),
    ];
    const html = renderWork(items, {} as Record<string, Tool>, true);
    // The summary line is a first-paragraph digest, so the block can expand.
    expect(html).toContain("展开思考");
    expect(visibleCount(html, first)).toBe(1);
    // The rest of the block only appears once the reader expands it.
    expect(visibleCount(html, "构建脚本")).toBe(0);
  });

  test("a short non-assistant prose phase prints once", () => {
    const items = [
      item("n1", {
        role: "custom",
        content: [
          { type: "text", text: "先看两条命令。" },
          { type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } },
        ],
      }),
      item("n2", {
        role: "custom",
        stopReason: "toolUse",
        content: [
          { type: "text", text: "Summarize." },
          { type: "toolCall", id: "c2", name: "bash", arguments: { command: "git log" } },
        ],
      }),
    ];
    const html = renderWork(items, {} as Record<string, Tool>, true);
    expect(visibleCount(html, "Summarize.")).toBe(1);
  });

  test("an image read shows the picture, not its placeholder note", () => {
    const items = [
      item("m1", {
        role: "assistant",
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "/tmp/out/preview-1.png" } }],
      }),
    ];
    const tools = {
      c1: {
        name: "read",
        running: false,
        result: [
          { type: "text", text: "Read image file [image/png]" },
          { type: "image", data: "AAAA", mimeType: "image/png" },
        ],
        images: [{ data: "AAAA", mimeType: "image/png" }],
      },
    } as unknown as Record<string, Tool>;
    const html = renderWork(items, tools, true);
    // The pixels are what the reader wants: render them, and drop the text that
    // only existed to stand in for them.
    expect(html).toContain("data:image/png;base64,AAAA");
    expect(html).not.toContain("Read image file");
    expect(html).not.toContain("未返回输出");
  });
});

/**
 * 大粘贴（/logs、整份 JSON、几十万字的文件）会被 composer 收进一张
 * `粘贴的文本` 卡片，发送时再把原文展开成消息。回到会话里时它仍然是一条
 * 巨大的用户消息：markdown 解析成本按字符数走，气泡却只露出开头，所以过了
 * 阈值就换成纯文本折叠。
 */
describe("a huge pasted prompt", () => {
  test("folds to a plain-text preview instead of parsing the whole message", () => {
    const tail = "TAIL_MARKER_AT_THE_END";
    const content = `${"语".repeat(30_000)}${tail}`;
    const html = renderToStaticMarkup(
      <TranscriptGroupView
        group={{ id: "g", items: [item("m1", { role: "user", content, timestamp: Date.now() })] }}
        tools={{} as Record<string, Tool>}
        streaming={false}
      />,
    );
    expect(html).toContain("<pre");
    expect(html).not.toContain(tail);
  });
});
