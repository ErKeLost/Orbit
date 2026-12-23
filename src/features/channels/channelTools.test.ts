import { afterEach, expect, test, vi } from "vitest";
import { connections, fresh, snapshots } from "../../lib/rpc-core";
import { TOOLS_STATUS, widenConfiguredTools } from "./channelTools";

const mocks = vi.hoisted(() => ({ request: vi.fn(async () => ({})) }));

vi.mock("../../lib/rpc", async () => {
  const core = await import("../../lib/rpc-core");
  return {
    connectionSnapshot: (id: string) => core.snapshots.get(id),
    request: mocks.request,
  };
});

const connectionId = "background";
const available = ["read", "bash", "edit", "write", "grep", "find", "ls", "web_search", "spawn_agent", "mcp__gitlab__list_mr"];

function session(active?: string[]) {
  connections.set(connectionId, { cwd: "/project", token: Symbol() });
  snapshots.set(connectionId, {
    ...fresh(),
    connection: "online",
    ...(active && { statuses: { [TOOLS_STATUS]: JSON.stringify({ active, tools: available.map((name) => ({ name })) }) } }),
  });
}

afterEach(() => {
  snapshots.clear();
  connections.clear();
  mocks.request.mockReset();
  mocks.request.mockResolvedValue({});
});

test("restores every available tool a long-lived full-tool session was left without", async () => {
  // 这个群早先按只读起草过：会话文件里只剩四个只读工具，切回「全部工具」后必须把 bash、web_search、子 agent、MCP 全补回。
  session(["read", "grep", "find", "ls"]);
  expect(await widenConfiguredTools(connectionId)).toEqual(["bash", "edit", "write", "web_search", "spawn_agent", "mcp__gitlab__list_mr"]);
  const sent = (mocks.request.mock.calls.at(-1)![0] as { message: string }).message;
  expect(JSON.parse(sent.replace("/gui-tools-set ", ""))).toEqual([
    "read", "grep", "find", "ls", "bash", "edit", "write", "web_search", "spawn_agent", "mcp__gitlab__list_mr",
  ]);
});

test("leaves a session that already has all available tools alone", async () => {
  session(available);
  expect(await widenConfiguredTools(connectionId)).toEqual([]);
  expect(mocks.request).not.toHaveBeenCalled();
});

test("probes /gui-tools when the snapshot has not published its tool list yet", async () => {
  session();
  mocks.request.mockImplementationOnce(async () => {
    const snap = snapshots.get(connectionId)!;
    snapshots.set(connectionId, {
      ...snap,
      statuses: { [TOOLS_STATUS]: JSON.stringify({ active: ["read"], tools: available.map((name) => ({ name })) }) },
    });
    return {};
  });
  expect(await widenConfiguredTools(connectionId)).toEqual(available.filter((name) => name !== "read"));
  expect(mocks.request).toHaveBeenNthCalledWith(1, { type: "prompt", message: "/gui-tools" }, 10_000, connectionId);
  expect((mocks.request.mock.calls[1]![0] as { message: string }).message).toContain("/gui-tools-set ");
});
