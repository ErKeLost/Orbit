import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { workspaceStore } from "../../lib/store";
import { TranscriptGroupView } from "./Transcript";

vi.mock("../../lib/native", () => ({ invoke: vi.fn(async () => { throw new Error("no asset"); }) }));

afterEach(() => {
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const patch = ["diff --git a/src/a.ts b/src/a.ts", "--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1 +1 @@", "-const answer = 41;", "+const answer = 42;"].join("\n");

async function show(running: boolean) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  workspaceStore.setState({ ...workspaceStore.getInitialState(), cwd: "/work/app" } as never);
  await act(async () => root.render(
    <TranscriptGroupView
      group={{
        id: "turn",
        items: [{ id: "a1", message: { role: "assistant", content: [{ type: "text", text: "改好了" }, { type: "toolCall", id: "call-1", name: "edit", arguments: { path: "/work/app/src/a.ts" } }] } }],
      }}
      tools={{ "call-1": { name: "edit", details: { patch } } }}
      streaming={running}
    />,
  ));
  return { host, root };
}

test("汇总挂在 assistant 消息内部、正文之后，不再点开折叠也能看到", async () => {
  const { host, root } = await show(false);
  try {
    const card = host.querySelector("[data-turn-changes]");
    expect(card).not.toBeNull();
    expect(card?.textContent).toContain("1 个文件改动");
    // 它是这条消息里的最后一个块：正文 → 脚注 → 汇总。
    const turn = host.querySelector(".transcript-turn");
    expect(turn?.lastElementChild?.hasAttribute("data-turn-changes")).toBe(true);
  } finally {
    await act(async () => root.unmount());
  }
});

test("运行中就在，并说明本轮仍在进行", async () => {
  const { host, root } = await show(true);
  try {
    const card = host.querySelector("[data-turn-changes]");
    expect(card?.textContent).toContain("本轮仍在进行");
  } finally {
    await act(async () => root.unmount());
  }
});

test("这一轮没有改动：整块不渲染", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  workspaceStore.setState({ ...workspaceStore.getInitialState(), cwd: "/work/app" } as never);
  try {
    await act(async () => root.render(
      <TranscriptGroupView
        group={{ id: "turn", items: [{ id: "a1", message: { role: "assistant", content: [{ type: "text", text: "只是聊了两句" }] } }] }}
        tools={{}}
        streaming={false}
      />,
    ));
    expect(host.querySelector("[data-turn-changes]")).toBeNull();
  } finally {
    await act(async () => root.unmount());
  }
});
