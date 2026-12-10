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
const available = ["read", "bash", "edit", "write", "grep", "find", "ls", "web_search"];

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
  mocks.request.mockClear();
});

test("adds the configured tools a long-lived session was left without", async () => {
  // 这个群早先按只读起草过：会话文件里记的是四个只读工具，进程重启后照样只有这四个。
  session(["read", "grep", "find", "ls"]);
  expect(await widenConfiguredTools(connectionId)).toEqual(["bash", "edit", "write"]);
  const sent = (mocks.request.mock.calls.at(-1)![0] as { message: string }).message;
  expect(JSON.parse(sent.replace("/gui-tools-set ", ""))).toEqual(["read", "grep", "find", "ls", "bash", "edit", "write"]);
});

test("leaves a session that already has the configured tools alone", async () => {
  session(["read", "bash", "edit", "write", "grep", "find", "ls"]);
  expect(await widenConfiguredTools(connectionId)).toEqual([]);
  expect(mocks.request).not.toHaveBeenCalled();
});

test("does nothing when the session has not published its tool list yet", async () => {
  session();
  expect(await widenConfiguredTools(connectionId)).toEqual([]);
  expect(mocks.request).not.toHaveBeenCalled();
});
