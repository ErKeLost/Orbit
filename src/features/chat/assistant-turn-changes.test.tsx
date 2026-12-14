import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { workspaceStore } from "../../lib/store";
import { InitialWorking, TranscriptGroupView } from "./Transcript";

vi.mock("../../lib/native", () => ({ invoke: vi.fn(async () => { throw new Error("no asset"); }) }));

afterEach(() => {
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const patch = ["diff --git a/src/a.ts b/src/a.ts", "--- a/src/a.ts", "+++ a/src/a.ts", "@@ -1 +1 @@", "-const answer = 41;", "+const answer = 42;"].join("\n");

test("改动汇总不再挂在 assistant 消息内部（改由输入框正上方紧凑展示）", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  workspaceStore.setState({ ...workspaceStore.getInitialState(), cwd: "/work/app" } as never);
  try {
    await act(async () => root.render(
      <TranscriptGroupView
        group={{
          id: "turn",
          items: [{ id: "a1", message: { role: "assistant", content: [{ type: "text", text: "改好了" }, { type: "toolCall", id: "call-1", name: "edit", arguments: { path: "/work/app/src/a.ts" } }] } }],
        }}
        tools={{ "call-1": { name: "edit", details: { patch } } }}
        streaming={false}
      />,
    ));
    expect(host.querySelector("[data-turn-changes]")).toBeNull();
  } finally {
    await act(async () => root.unmount());
  }
});

test("InitialWorking 不再显示冗余的「正在思考 / 正在运行 / 执行中」文案", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<InitialWorking startedAt={Date.now()} compacting={false} />));
    expect(host.textContent).toContain("Working");
    expect(host.textContent).not.toContain("正在思考");
    expect(host.textContent).not.toContain("正在运行");
    expect(host.textContent).not.toContain("执行");
  } finally {
    await act(async () => root.unmount());
  }
});
