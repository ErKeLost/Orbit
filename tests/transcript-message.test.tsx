import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { WorkSteps, TranscriptGroupView } from "../src/features/chat/Transcript";
import { buildPhases, formatWorkingDuration, projectTurn, proseSummary, workCategory, workSummaryLine } from "../src/features/chat/turnModel";
import type { DisplayMessage, Tool } from "../src/lib/protocol";

const text = (html: string) => html.replace(/<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, "");

function render(items: DisplayMessage[], tools: Record<string, Tool> = {}, streaming = false, elapsedMs?: number) {
  return renderToStaticMarkup(
    <TranscriptGroupView group={{ id: items[0]?.id ?? "g", items, elapsedMs }} tools={tools} streaming={streaming} />,
  );
}

const phases: DisplayMessage[] = [
  { id: "first", message: { role: "assistant", stopReason: "toolUse", content: [
    { type: "thinking", thinking: "第一轮思考", thinkingComplete: true },
    { type: "text", text: "先检查实现" },
    { type: "toolCall", id: "read", name: "read", arguments: { path: "src/app.ts" } },
  ] } },
  { id: "second", message: { role: "assistant", stopReason: "toolUse", content: [
    { type: "text", text: "现在运行验证" },
    { type: "toolCall", id: "test", name: "bash", arguments: { command: "bun test" } },
  ] } },
  { id: "final", message: { role: "assistant", stopReason: "stop", content: [
    { type: "thinking", thinking: "准备总结", thinkingComplete: true },
    { type: "text", text: "最终结果：已完成" },
  ] } },
];

const phaseTools: Record<string, Tool> = {
  read: { name: "read", running: false, result: "source" },
  test: { name: "bash", running: false, result: "passed" },
};

describe("user messages", () => {
  test("corrupt history timestamps leave messages readable and epoch zero renders a time", () => {
    const group = (role: string, timestamp: number) => [{ id: "m", message: { role, timestamp, content: "display this" } }];
    for (const role of ["user", "assistant"]) {
      expect(render(group(role, Number.MAX_VALUE))).toContain("display this");
    }
    expect(render(group("user", 0))).toContain('dateTime="1970-01-01T00:00:00.000Z"');
  });
  test("renders a Orbit chat bubble with copy and time below it", () => {
    const html = render([{ id: "u", message: { role: "user", content: "你好", timestamp: Date.UTC(2026, 8, 17, 6, 0) } }]);
    expect(html).toContain("user-message-bubble");
    expect(html).toContain("rounded-full");
    expect(html).toContain('aria-label="复制消息"');
    expect(html).toContain("<time");
  });

  test("uses a rounded card instead of a pill for multi-line prompts", () => {
    const html = render([{ id: "u", message: { role: "user", content: "第一行\n第二行" } }]);
    expect(html).toContain("rounded-xl");
    expect(html).not.toContain("rounded-full");
  });

  test("uses a rounded card for long single-line Chinese prompts that wrap visually", () => {
    const html = render([{ id: "u", message: { role: "user", content: "这是一条超过二十一个汉字的单行中文提问，用来验证不会误挂胶囊圆角变成大药丸" } }]);
    expect(html).toContain("rounded-xl");
    expect(html).not.toContain("rounded-full");
  });

  test("renders the prompt as markdown", () => {
    const html = render([{ id: "u", message: { role: "user", content: "**重点**\n\n- 一\n- 二" } }]);
    expect(html).toContain("<strong>重点</strong>");
    expect(html).toContain("<ul>");
    // 渲染后只剩正文（星号是语法，不是字）；「复制消息」复制的仍是原文。
    expect(text(html)).toContain("重点");
    expect(text(html)).not.toContain("**");
  });

  test("clamps a long prompt until 显示全部", () => {
    const html = render([{ id: "u", message: { role: "user", content: "第一行\n第二行" } }]);
    expect(html).toContain("user-message-markdown");
    expect(html).toContain("max-h-20 overflow-hidden");
  });
});

describe("turn projection", () => {
  const notes = (turn: ReturnType<typeof projectTurn>) => turn.work.filter((step) => step.kind === "note").map((step) => step.text);

  test("only the trailing prose is the answer; narration before a tool call stays on the work timeline", () => {
    const turn = projectTurn(phases, phaseTools, false);
    expect(turn.answer.map((step) => step.text)).toEqual(["最终结果：已完成"]);
    expect(turn.work.some((step) => step.kind === "tool")).toBe(true);
    // 后面还跟着工具调用的叙述留在有序时间线里，跟随折叠区一起收起。
    expect(notes(turn)).toEqual(["先检查实现", "现在运行验证"]);
    // 没有旁白隔开的连续思考/工具批次合并成一个工作块，只有一条摘要行。
    expect(turn.timeline.map((segment) => segment.kind)).toEqual(["work", "prose", "work", "prose", "work", "prose"]);
    expect(turn.timeline.filter((segment) => segment.kind === "prose").map((segment) => segment.step.text)).toEqual(["先检查实现", "现在运行验证", "最终结果：已完成"]);
    expect(buildPhases(turn.work, phaseTools).map((phase) => phase.headline?.text)).toEqual([undefined, undefined]);
  });

  test("a turn that ends on a tool call has no answer; its prose is all narration", () => {
    const turn = projectTurn(phases.slice(0, 2), phaseTools, false);
    expect(turn.answer).toEqual([]);
    expect(notes(turn)).toEqual(["先检查实现", "现在运行验证"]);
  });

  test("live prose streams in the answer area and drops back onto the timeline once a call follows it", () => {
    const live: DisplayMessage[] = [
      { id: "a1", message: { role: "assistant", stopReason: "toolUse", content: [
        { type: "text", text: "第一段小结" },
        { type: "toolCall", id: "read", name: "read", arguments: { path: "src/app.ts" } },
      ] } },
      { id: "a2", message: { role: "assistant", content: [{ type: "text", text: "第二段小结，还在流式输出" }] } },
    ];
    // 最终回答要逐字出现：流式中（还未 message_end）尾部正文就提升到回答区。
    const streamingTurn = projectTurn(live, phaseTools, true);
    expect(streamingTurn.answer.map((step) => step.text)).toEqual(["第二段小结，还在流式输出"]);
    // 前面那段后面已经跟了工具调用，所以它是时间线上的叙述，不在回答区。
    expect(notes(streamingTurn)).toEqual(["第一段小结"]);

    // message_end 之后依然无工具 → 尾部正文继续留在回答区。
    const settledTurn = projectTurn(
      live.map((item, index) => (index === live.length - 1 ? { ...item, settled: true } : item)),
      phaseTools,
      true,
    );
    expect(settledTurn.answer.map((step) => step.text)).toEqual(["第二段小结，还在流式输出"]);
    expect(notes(settledTurn)).toEqual(["第一段小结"]);
  });

  test("a live message that ends on a tool call shows its prose as narration on the open timeline", () => {
    const live: DisplayMessage[] = [
      { id: "t1", message: { role: "assistant", content: [
        { type: "text", text: "我先看一下入口" },
        { type: "toolCall", id: "read", name: "read", arguments: { path: "src/app.ts" } },
      ] } },
    ];
    const tools = { read: { name: "read", running: true } } as Record<string, Tool>;
    const turn = projectTurn(live, tools, true);
    expect(turn.answer).toEqual([]);
    expect(notes(turn)).toEqual(["我先看一下入口"]);
    // 运行中折叠区默认展开，正文在折叠 rail 里整段可见。
    const html = render(live, tools, true);
    expect(html).toContain("zen-fold-rail");
    expect(text(html)).toContain("我先看一下入口");
    expect(html).toContain('data-chat-message-role="assistant"');
  });

  test("a settled message that ends on a tool call keeps its prose as narration", () => {
    const live: DisplayMessage[] = [
      { id: "s1", settled: true, message: { role: "assistant", stopReason: "toolUse", content: [
        { type: "text", text: "中间叙述，后面还有工具" },
        { type: "toolCall", id: "test", name: "bash", arguments: { command: "bun test" } },
      ] } },
    ];
    const turn = projectTurn(live, { ...phaseTools, test: { ...phaseTools.test, running: true } }, true);
    expect(turn.answer).toEqual([]);
    expect(notes(turn)).toEqual(["中间叙述，后面还有工具"]);
  });

  test("successful image generations lift out of the work fold as content", () => {
    const messages: DisplayMessage[] = [
      { id: "img1", message: { role: "assistant", stopReason: "toolUse", content: [
        { type: "text", text: "给你生成" },
        { type: "toolCall", id: "img", name: "generate_image", arguments: { prompt: "猫" } },
      ] } },
      { id: "img2", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "图片好了" }] } },
    ];
    const ok: Record<string, Tool> = { img: { name: "generate_image", running: false, images: [{ data: "x", mimeType: "image/png" }] } };
    const turn = projectTurn(messages, ok, false);
    expect(turn.images).toHaveLength(1);
    expect(turn.work.some((step) => step.part?.id === "img")).toBe(false);

    const failed: Record<string, Tool> = { img: { name: "generate_image", running: false, isError: true } };
    const broken = projectTurn(messages, failed, false);
    expect(broken.images).toHaveLength(0);
    expect(broken.work.some((step) => step.part?.id === "img")).toBe(true);
  });

  test("non-assistant narration still starts a new phase and titles it", () => {
    const steps = [
      { key: "n1", kind: "note" as const, text: "先检查实现", messageIndex: 0, role: "custom", live: false },
      { key: "t1", kind: "tool" as const, part: { type: "toolCall", id: "read", name: "read", arguments: { path: "src/app.ts" } }, messageIndex: 0, role: "assistant", live: false },
      { key: "n2", kind: "note" as const, text: "现在运行验证", messageIndex: 1, role: "custom", live: false },
      { key: "t2", kind: "tool" as const, part: { type: "toolCall", id: "test", name: "bash", arguments: { command: "bun test" } }, messageIndex: 1, role: "assistant", live: false },
    ];
    const built = buildPhases(steps, phaseTools);
    expect(built.map((phase) => phase.headline?.text)).toEqual(["先检查实现", "现在运行验证"]);
    expect(built[0]?.kind).toBe("research");
    expect(built[1]?.kind).toBe("run");
  });

  test("thinking and tool calls between narration form one work group", () => {
    const steps = [
      { key: "t1", kind: "note" as const, text: "先检查实现", messageIndex: 0, role: "assistant", live: false },
      { key: "r1", kind: "tool" as const, part: { type: "toolCall" as const, id: "read", name: "read", arguments: { path: "src/app.ts" } }, messageIndex: 0, role: "assistant", live: false },
      { key: "k2", kind: "think" as const, text: "想一下怎么验证", messageIndex: 1, role: "assistant", live: false },
      { key: "t2", kind: "note" as const, text: "现在运行验证", messageIndex: 1, role: "assistant", live: false },
      { key: "r2", kind: "tool" as const, part: { type: "toolCall" as const, id: "test", name: "bash", arguments: { command: "bun test" } }, messageIndex: 1, role: "assistant", live: false },
    ];
    const built = buildPhases(steps, phaseTools);
    // assistant 叙述是独立时间线段；它引出的连续思考/工具步骤合成一个工作块。
    expect(built.map((phase) => phase.headline?.text)).toEqual([undefined]);
    expect(built[0]?.steps.map((step) => step.key)).toEqual(["r1", "k2", "r2"]);
  });

  test("summarises work the way Orbit does, in Chinese", () => {
    const turn = projectTurn(phases, phaseTools, false);
    expect(workSummaryLine(turn.work, phaseTools)).toBe("读取了 1 个文件 · 运行了命令");
    expect(workSummaryLine([], {}, true)).toBe("正在思考");
  });

  test("a browser or desktop `*_task` is a tool, not a delegated sub-agent", () => {
    expect(workCategory("browser_task")).toBe("computer");
    expect(workCategory("gui_task")).toBe("computer");
    expect(workCategory("spawn_agent")).toBe("agent");
    expect(workCategory("wait_agent")).toBe("agent");
    expect(workCategory("delegate")).toBe("agent");
  });

  test("the fold line never claims a sub-agent for a browser task", () => {
    const items: DisplayMessage[] = [
      { id: "a", message: { role: "assistant", stopReason: "toolUse", content: [
        { type: "toolCall", id: "bt", name: "browser_task", arguments: { goal: "打开页面" } },
        { type: "toolCall", id: "sh", name: "bash", arguments: { command: "ls" } },
      ] } },
    ];
    const tools: Record<string, Tool> = {
      bt: { name: "browser_task", running: false, result: "ok" },
      sh: { name: "bash", running: false, result: "ok" },
    };
    const line = workSummaryLine(projectTurn(items, tools, false).work, tools);
    expect(line).not.toContain("子 agent");
    expect(line).toContain("操作了电脑");
  });

  test("strips markdown from narration summaries", () => {
    expect(proseSummary("## 计划\n\n先看 `src/app.ts` 的 **入口**")).toBe("计划");
    expect(proseSummary("先看 `src/app.ts` 的 **入口**")).toBe("先看 src/app.ts 的 入口");
  });

  test("formats the fold line like Orbit", () => {
    expect(formatWorkingDuration(14_000, "GPT-6.1-Sol", true)).toBe("GPT-6.1-Sol worked for 14s");
    expect(formatWorkingDuration(95_000, undefined, true)).toBe("Worked for 1m 35s");
    expect(formatWorkingDuration(null, "Pi", false)).toBe("Pi working…");
  });
});

describe("assistant turns", () => {
  test("folds settled narration and work behind the worked-for line; only the final answer stays", () => {
    const html = render(phases, phaseTools, false, 14_000);
    expect(text(html)).toContain("Worked for 14s");
    expect(html).toContain('aria-label="展开过程"');
    // 收起后旁白、工具行和思考原文一起收掉，只留最终回答。
    expect(html).not.toContain("zen-fold-rail");
    expect(html).not.toContain("agent-chat-typing-dot");
    expect(text(html)).not.toContain("先检查实现");
    expect(text(html)).not.toContain("现在运行验证");
    expect(text(html)).not.toContain("Run ");
    expect(text(html)).not.toContain("Read ");
    expect(text(html)).not.toContain("第一轮思考");
    expect(text(html)).not.toContain("准备总结");
    expect(text(html)).toContain("最终结果：已完成");
    expect(html).toContain('aria-label="复制回复"');
    expect(html).toContain('aria-label="分支到新聊天"');
  });

  test("a closed fold does not mount narration or codemode scripts", () => {
    const items: DisplayMessage[] = [
      { id: "code-narr", message: { role: "assistant", stopReason: "toolUse", content: [
        { type: "text", text: "我先运行一段脚本" },
        { type: "toolCall", id: "code-1", name: "codemode", arguments: { code: "// 脚本标题\nreturn SECRET_SCRIPT_BODY" } },
      ] } },
      { id: "code-done", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "完成了" }] } },
    ];
    const tools = { "code-1": { name: "codemode", running: false, result: "ok" } } as Record<string, Tool>;
    const html = render(items, tools, false, 3_000);
    expect(text(html)).not.toContain("我先运行一段脚本");
    expect(text(html)).toContain("完成了");
    expect(html).not.toContain("SECRET_SCRIPT_BODY");
  });

  test("a settled turn with no narration folds the whole work area away", () => {
    const items: DisplayMessage[] = [
      { id: "tools-only", message: { role: "assistant", stopReason: "stop", content: [
        { type: "toolCall", id: "read", name: "read", arguments: { path: "src/app.ts" } },
        { type: "text", text: "直接回复" },
      ] } },
    ];
    const html = render(items, phaseTools, false, 3_000);
    expect(text(html)).toContain("直接回复");
    expect(html).not.toContain("zen-fold-rail");
    expect(text(html)).not.toContain("Read ");
  });

  test("narration renders in full inside the open fold while live, and folds up once settled", () => {
    const items: DisplayMessage[] = [
      { id: "n1", message: { role: "assistant", stopReason: "toolUse", content: [
        { type: "text", text: "先看 `src/app.ts` 的入口，**再**跑测试。" },
        { type: "toolCall", id: "read", name: "read", arguments: { path: "src/app.ts" } },
      ] } },
    ];
    const streamingHtml = render(items, phaseTools, true);
    // 整段 markdown 都在，不是 proseSummary 的一行摘要。
    expect(text(streamingHtml)).toContain("先看 src/app.ts 的入口，再跑测试。");
    // 旁白在折叠 rail 里，不在步骤开关按钮里（要能选、能复制）。
    expect(streamingHtml).toContain("zen-fold-rail");
    expect(streamingHtml).not.toContain("zen-phase-step");
    expect(streamingHtml).not.toContain("展开这段叙述之后的步骤");

    const settledHtml = render(items, phaseTools, false, 3_000);
    expect(text(settledHtml)).not.toContain("先看 src/app.ts 的入口，再跑测试。");
    expect(settledHtml).toContain('aria-label="展开过程"');
  });

  test("opens a live turn to its phase row, with the step detail still shut", () => {
    const live: DisplayMessage[] = [{ id: "live", message: { role: "assistant", content: [
      { type: "thinking", thinking: "正在检查" },
      { type: "toolCall", id: "run", name: "bash", arguments: { command: "bun test" } },
    ] } }];
    const html = render(live, { run: { name: "bash", running: true } }, true);
    expect(html).toContain("shimmer-text");
    expect(text(html)).toContain("Working");
    // 层级：计时行是展开的，第二层（正在做什么）一眼可见，第三层（每一步）
    // 默认收着；折行上也不再拼一句尾啜摘要。
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain("zen-fold-rail");
    // 计时行不再带三个呼吸点：shimmer 已经说明它在跑，点只是多一层重绘。
    expect(html).not.toContain("agent-chat-typing-dot");
    // 步骤（thinking + bash）在第二层默认收起：计时行下显示摘要行，细节要展开才看。
    expect(text(html)).toContain("正在运行命令");
    expect(html).toContain('aria-label="展开 正在运行命令 的步骤"');
    expect(html).not.toContain('aria-label="复制回复"');
  });

  test("a settled turn folds narration and work with the final answer kept outside", () => {
    const items: DisplayMessage[] = [
      { id: "t1", message: { role: "assistant", stopReason: "toolUse", content: [
        { type: "text", text: "先核对数据库导入结果。" },
        { type: "toolCall", id: "c1", name: "bash", arguments: { command: "gzip -cd dump.sql.gz | mysql" } },
        { type: "toolCall", id: "c2", name: "read", arguments: { path: "logs/import.log" } },
      ] } },
      { id: "t2", message: { role: "assistant", stopReason: "toolUse", content: [
        { type: "text", text: "数据库导入已经完成，我继续检查助手服务。" },
        { type: "toolCall", id: "c3", name: "bash", arguments: { command: "curl localhost:8080/health" } },
      ] } },
      { id: "t3", message: { role: "assistant", stopReason: "stop", content: [
        { type: "text", text: "数据库已经导入完成，但助手服务还没就绪。" },
      ] } },
    ];
    const tools: Record<string, Tool> = {
      c1: { name: "bash", running: false, result: "ok" },
      c2: { name: "read", running: false, result: "ok" },
      c3: { name: "bash", running: false, result: "connection refused" },
    };
    const html = render(items, tools, false, 64_000);
    const plain = text(html);
    expect(plain).toContain("Worked for 1m 4s");
    expect(html).toContain('aria-label="展开过程"');
    // 中间旁白和工具步骤都随折叠区收起，只剩最终回答。
    expect(html).not.toContain("zen-fold-rail");
    expect(html).not.toContain("zen-phase-body");
    expect(plain).not.toContain("先核对数据库导入结果。");
    expect(plain).not.toContain("数据库导入已经完成，我继续检查助手服务。");
    expect(plain).toContain("数据库已经导入完成，但助手服务还没就绪。");
    expect(plain).not.toContain("curl localhost:8080/health");
  });

  test("historical narration stays static while tools run (no streaming restyle replay)", () => {
    const items: DisplayMessage[] = [
      { id: "r1", message: { role: "assistant", stopReason: "toolUse", content: [
        { type: "text", text: "第 1 次调用：运行 ls。" },
        { type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } },
      ] } },
      { id: "r2", message: { role: "assistant", content: [
        { type: "text", text: "第 2 次调用：运行 pwd。" },
        { type: "toolCall", id: "c2", name: "bash", arguments: { command: "pwd" } },
      ] } },
    ];
    const tools = {
      c1: { name: "bash", running: false, result: "ok" },
      c2: { name: "bash", running: true },
    } as Record<string, Tool>;
    const html = render(items, tools, true);
    expect(text(html)).toContain("第 1 次调用：运行 ls。");
    expect(text(html)).toContain("第 2 次调用：运行 pwd。");
    // 工具执行期间没有流式正文，历史旁白必须保持静态，不能挂上流式入场标记。
    expect(html).not.toContain('data-streaming=""');
    expect(html).not.toContain("is-streaming");
  });

  test("only the live tail answer carries the streaming flag", () => {
    const items: DisplayMessage[] = [
      { id: "r1", message: { role: "assistant", stopReason: "toolUse", content: [
        { type: "text", text: "先看目录。" },
        { type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } },
      ] } },
      { id: "r2", message: { role: "assistant", content: [{ type: "text", text: "正在写最终总结" }] } },
    ];
    const tools = { c1: { name: "bash", running: false, result: "ok" } } as Record<string, Tool>;
    const html = render(items, tools, true);
    expect(text(html)).toContain("先看目录。");
    expect(text(html)).toContain("正在写最终总结");
    expect(html.split('data-streaming=""').length - 1).toBe(1);
  });

  test("streams an unanswered reply as full-size prose in the answer area", () => {
    // 回归：之前要等 message_end 才把正文提升到回答区，整段回答就一次性出现
    // （“不是流式输出了”）。流式中的尾部正文必须立即在回答区渲染 markdown。
    const prose = "第一段流式正文，还在继续输出";
    const html = render([{ id: "live-plain", message: { role: "assistant", content: [{ type: "text", text: prose }] } }], {}, true);
    expect(text(html)).toContain(prose);
    expect(html).toContain("agent-markdown");
    expect(html).toContain("is-streaming");
    expect(html).toContain('data-chat-message-role="assistant"');
    // 没有工作步骤时不渲染折叠过程区。
    expect(html).not.toContain("zen-phase-body");
  });

  test("a plain reply has no work fold, only the answer and footer", () => {
    const html = render([{ id: "plain", message: { role: "assistant", stopReason: "stop", content: "直接回复" } }], {}, false, 3_000);
    expect(text(html)).toContain("直接回复");
    expect(html).not.toContain("zen-fold-rail");
    expect(text(html)).toContain("Worked for 3s");
  });

  test("marks failed tool rows in red with an error glyph", () => {
    const items: DisplayMessage[] = [{ id: "failed", message: { role: "assistant", stopReason: "toolUse", content: [
      { type: "toolCall", id: "run-failed", name: "bash", arguments: { command: "bun test" } },
    ] } }];
    const tools = { "run-failed": { name: "bash", running: false, result: "failed", isError: true } } as unknown as Record<string, Tool>;
    // 步骤行现在默认折起来，所以直接渲染过程内容本身。
    const html = renderToStaticMarkup(<WorkSteps steps={projectTurn(items, tools, true).work} tools={tools} done={false} />);
    expect(html).toContain("失败的工具调用");
    expect(html).toContain("text-negative");
  });

  test("does not turn transient provider errors into answers", () => {
    const html = render([{ id: "err", message: { role: "assistant", content: [], errorMessage: "Our servers are currently overloaded." } }], {}, true);
    expect(html).not.toContain("最终结果");
  });

  test("a failed edit never renders the requested replacement as a successful diff", () => {
    const items: DisplayMessage[] = [
      { id: "a1", message: { role: "assistant", stopReason: "toolUse", content: [
        { type: "toolCall", id: "failed-edit", name: "edit", arguments: { path: "/work/app/src/a.ts", oldText: "old", newText: "new" } },
      ] } },
    ];
    const tools: Record<string, Tool> = {
      "failed-edit": { name: "edit", running: false, isError: true, result: "oldText not found" },
    };
    const html = render(items, tools, false, 2_000);
    expect(html).not.toContain("text-diff-add-fg");
    expect(html).not.toContain("text-diff-del-fg");
  });
});
