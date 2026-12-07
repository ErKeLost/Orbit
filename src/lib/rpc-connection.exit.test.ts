import { expect, it, vi } from "vitest";
import { useWorkspace } from "./store";
import { activateConnection, startConnection } from "./rpc-connection";
import { current, sessionOwners } from "./rpc-core";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("./native", () => ({ invoke }));
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...await original<typeof import("@tauri-apps/api/core")>(), Channel: class {},
}));

it("keeps the final uncommitted frame when a desktop worker exits", async () => {
  const id = "worker-exit";
  const sessionFile = "/fixture/session.jsonl";
  let channel: { onmessage(event: unknown): void };
  invoke.mockImplementation(async (name, args) => {
    if (name === "pi_connect") { channel = args.onEvent; return; }
    if (name === "session_stamp") return { size: 0, mtimeMs: 1 };
    if (name === "session_project") return { exact: true, messages: [], count: 0 };
    if (name !== "pi_send") throw new Error(`unexpected request ${name}`);
    const command = args.command;
    const data = command.type === "get_state" ? { sessionFile, messageCount: 0, isStreaming: false, isCompacting: false }
      : command.type === "get_messages" ? { messages: [] } : {};
    channel.onmessage({ kind: "rpc", payload: { type: "response", id: command.id, command: command.type, success: true, data } });
  });
  await startConnection("/fixture", id, { background: true });
  channel!.onmessage({ kind: "rpc", payload: { type: "message_start", message: { role: "assistant", content: [] } } });
  channel!.onmessage({ kind: "rpc-batch", payloads: [{ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "final output" } }] });
  channel!.onmessage({ kind: "exit", code: 1 });
  expect(current(id).connection).toBe("offline");
  expect(sessionOwners.has(sessionFile)).toBe(false);
  expect(current(id).transcript.messages[0].message.content).toEqual([{ type: "text", text: "final output" }]);
});


it("preserves the selected panel when a connection is projected after startup", () => {
  useWorkspace.getState().set({ panel: "settings" });
  activateConnection("startup", "/fixture");
  expect(useWorkspace.getState().panel).toBe("settings");
});
