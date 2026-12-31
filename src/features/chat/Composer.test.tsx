import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { RpcSessionState } from "../../lib/protocol";
import { patchConnectionSnapshot, primeConnectionSnapshot } from "../../lib/rpc";
import { workspaceStore } from "../../lib/store";
import { SessionScope } from "../shell/session-scope";
import { HOME_WORKSPACE_ID, newHomeWorkspace, useShell } from "../shell/shellStore";
import { sessionComposerKey } from "./composerModel";
import { Composer } from "./Composer";
import { setQuotes } from "./quoteStore";

type NativeDrop = { payload: { type: "drop"; position: { x: number; y: number }; paths: string[] } };
const bridge = vi.hoisted(() => ({
  invoke: vi.fn(),
  connect: vi.fn(),
  openWorkspaceConnection: vi.fn(),
  ensureSessionModes: vi.fn(),
  sendPrompt: vi.fn(),
  report: vi.fn(),
  dropListeners: new Set<(event: NativeDrop) => void>(),
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    async onDragDropEvent(listener: (event: NativeDrop) => void) {
      bridge.dropListeners.add(listener);
      return () => bridge.dropListeners.delete(listener);
    },
  }),
}));
vi.mock("../../lib/native", () => ({ invoke: bridge.invoke }));
vi.mock("../../lib/rpc", async (original) => ({
  ...await original<typeof import("../../lib/rpc")>(),
  connect: bridge.connect,
  openWorkspaceConnection: bridge.openWorkspaceConnection,
  ensureSessionModes: bridge.ensureSessionModes,
  listProjectFiles: async () => [],
  request: async () => ({ commands: [] }),
  requestWithRecovery: async () => undefined,
  sendPrompt: bridge.sendPrompt,
  report: bridge.report,
}));
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));
vi.mock("./ProjectPicker", () => ({ ProjectPicker: () => null }));
vi.mock("./WorkspaceRoots", () => ({ WorkspaceRoots: () => null }));
vi.mock("../../components/ai-elements/speech-input", () => ({ SpeechInput: () => null }));
vi.mock("../../shared/ui/ParallaxImage", () => ({ ParallaxImage: () => null }));

let host: HTMLDivElement;
let root: Root;
let queries: QueryClient;
const noop = () => undefined;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("createImageBitmap", async () => ({ width: 8, height: 8, close: noop }));
  bridge.invoke.mockReset().mockResolvedValue(undefined);
  bridge.connect.mockReset();
  bridge.openWorkspaceConnection.mockReset().mockResolvedValue("/repo#placeholder");
  bridge.ensureSessionModes.mockReset().mockResolvedValue(undefined);
  bridge.sendPrompt.mockReset();
  bridge.report.mockReset();
  workspaceStore.setState({ ...workspaceStore.getInitialState(), cwd: "/repo", runtimeTarget: "desktop" });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(async () => {
  await act(async () => root.unmount());
  queries.clear();
  host.remove();
  bridge.dropListeners.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function session(id: string): RpcSessionState {
  return {
    sessionId: id, sessionFile: `/sessions/${id}.jsonl`, thinkingLevel: "off", isStreaming: false,
    isCompacting: false, steeringMode: "one-at-a-time", followUpMode: "one-at-a-time",
    autoCompactionEnabled: false, messageCount: 0, pendingMessageCount: 0,
  };
}

function bind(connection: string, id: string) {
  patchConnectionSnapshot(connection, { state: session(id), connection: "online", draft: "" });
}

type Pane = { id: string; connection: string; visible?: boolean };

async function render(...panes: Pane[]) {
  await act(async () => root.render(
    <StrictMode>
      <QueryClientProvider client={queries}>
        {panes.map(({ id, connection, visible = true }) => (
          <section key={id} id={id} data-chat-pane aria-hidden={!visible}>
            <SessionScope connectionId={connection}>
              <Composer visible={visible} onSubmitted={noop} />
            </SessionScope>
          </section>
        ))}
      </QueryClientProvider>
    </StrictMode>,
  ));
}

const pane = (id: string) => host.querySelector<HTMLElement>(`#${id}`)!;
const field = (id: string) => pane(id).querySelector("textarea")!;
const chips = (id: string) => Array.from(pane(id).querySelectorAll('button[title="移除"]'), (button) => button.getAttribute("aria-label"));

async function paste(id: string, value: File | string) {
  const data = new DataTransfer();
  if (typeof value === "string") data.setData("text/plain", value);
  else data.items.add(value);
  await act(async () => field(id).dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data })));
}

const png = (name: string) => new File([new Uint8Array([137, 80, 78, 71])], name, { type: "image/png" });

test("each paste attaches to the receiving composer alone with tabs and split panes kept mounted", async () => {
  const a = { id: "first", connection: "paste-1" };
  const b = { id: "split", connection: "paste-2" };
  const c = { id: "other-tab", connection: "paste-3", visible: false };
  [a, b, c].forEach(({ connection }) => bind(connection, connection));
  await render(a, b, c);

  await paste(a.id, png("one.png"));
  await paste(a.id, "x".repeat(1200));
  expect(chips(a.id)).toEqual(["移除 one.png", "移除 粘贴的文本"]);
  expect(chips(b.id)).toEqual([]);
  expect(chips(c.id)).toEqual([]);

  await render({ ...a, visible: false }, { ...b, visible: false }, { ...c, visible: true });
  await paste(c.id, png("two.png"));
  expect(chips(c.id)).toEqual(["移除 two.png"]);
  await render(a, b, c);
  expect(chips(a.id)).toEqual(["移除 one.png", "移除 粘贴的文本"]);
});

test("the native drop reaches only the hit pane, and replayed mount effects release their listeners", async () => {
  const a = { id: "left", connection: "drop-1" };
  const b = { id: "right", connection: "drop-2" };
  const c = { id: "behind", connection: "drop-3", visible: false };
  [a, b, c].forEach(({ connection }) => bind(connection, connection));
  await render(a, b, c);
  expect(bridge.dropListeners.size).toBe(2);

  vi.stubGlobal("devicePixelRatio", 2);
  const hit = vi.spyOn(document, "elementFromPoint").mockReturnValue(field(b.id));
  const drop = async () => {
    await act(async () => bridge.dropListeners.forEach((listener) => {
      listener({ payload: { type: "drop", paths: ["/repo/right.pdf"], position: { x: 700, y: 120 } } });
    }));
  };
  await drop();
  expect(hit).toHaveBeenCalledWith(350, 60);
  expect(chips(a.id)).toEqual([]);
  expect(chips(b.id)).toEqual(["移除 right.pdf"]);
  expect(chips(c.id)).toEqual([]);

  hit.mockReturnValue(host);
  await drop();
  expect(chips(a.id)).toEqual([]);
  expect(chips(b.id)).toEqual(["移除 right.pdf"]);
});

test("switching sessions on the same connection recalls only that session's draft and late attachments", async () => {
  const a = { id: "current", connection: "reused" };
  bind(a.connection, "existing");
  await render(a);
  await paste(a.id, png("existing.png"));
  const clipboard = Promise.withResolvers<string[]>();
  bridge.invoke.mockImplementation((command) => command === "clipboard_file_paths" ? clipboard.promise : Promise.resolve());
  await paste(a.id, "");

  await act(async () => bind(a.connection, "new"));
  expect(chips(a.id)).toEqual([]);
  await act(async () => clipboard.resolve(["/repo/late.pdf"]));
  expect(chips(a.id)).toEqual([]);
  await paste(a.id, png("new.png"));

  await act(async () => bind(a.connection, "existing"));
  expect(chips(a.id)).toEqual(["移除 existing.png", "移除 late.pdf"]);
  bind("reconnected", "existing");
  await render({ ...a, connection: "reconnected" });
  expect(chips(a.id)).toEqual(["移除 existing.png", "移除 late.pdf"]);
  await act(async () => bind("reconnected", "new"));
  expect(chips(a.id)).toEqual(["移除 new.png"]);
});

test("an unbound new pane starts empty and its pending attachment follows its own startup", async () => {
  const a = { id: "old-pane", connection: "old-connection" };
  const b = { id: "new-pane", connection: "" };
  workspaceStore.setState({ state: session("old"), connection: "online", connectionId: a.connection, draft: "old extension draft" });
  bind(a.connection, "old");
  await render(a, b);
  await paste(a.id, png("old.png"));
  expect(chips(b.id)).toEqual([]);
  expect(field(b.id).value).toBe("");

  const starting = { ...b, connection: "starting" };
  primeConnectionSnapshot(starting.connection);
  await render(a, starting);
  await act(async () => {
    const textarea = field(b.id);
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "Unsaved during startup");
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await paste(b.id, png("while-starting.png"));
  await act(async () => bind(starting.connection, "started"));
  expect(field(b.id).value).toBe("Unsaved during startup");
  expect(chips(b.id)).toEqual(["移除 while-starting.png"]);
  expect(chips(a.id)).toEqual(["移除 old.png"]);
});

test("a send waiting on a connection switch restores the attachment to its original session", async () => {
  const a = { id: "sending", connection: "send-connection" };
  bind(a.connection, "sender");
  await render(a);
  await paste(a.id, png("send-me.png"));
  const ready = Promise.withResolvers<void>();
  bridge.ensureSessionModes.mockReturnValue(ready.promise);
  await act(async () => pane(a.id).querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click());
  expect(bridge.ensureSessionModes).toHaveBeenCalledWith(a.connection);
  expect(chips(a.id)).toEqual([]);

  await act(async () => bind(a.connection, "another-session"));
  await paste(a.id, png("keep-me-here.png"));
  await act(async () => ready.resolve());
  expect(bridge.sendPrompt).not.toHaveBeenCalled();
  expect(bridge.report).toHaveBeenCalledWith(expect.objectContaining({ message: "会话已切换，请返回原会话重试" }));
  expect(chips(a.id)).toEqual(["移除 keep-me-here.png"]);

  await act(async () => bind(a.connection, "sender"));
  expect(chips(a.id)).toEqual(["移除 send-me.png"]);
});

test("mode toggles and instant send work on a connecting empty desktop tab, while historical connecting tabs wait", async () => {
  patchConnectionSnapshot("starting", { connection: "connecting", draft: "", state: null });
  await render({ id: "starting-pane", connection: "starting" });
  const toggleOn = pane("starting-pane").querySelector<HTMLButtonElement>('button[aria-label="多 agent 协作（已开启）"]')!;
  expect(toggleOn.disabled).toBe(false);
  await act(async () => toggleOn.click());
  // 开关值先落在本地（连上后 `ensureSessionModes` 推给 Pi），chip 立刻切换状态。
  expect(workspaceStore.getState().multiAgentEnabled).toBe(false);
  const toggleOff = pane("starting-pane").querySelector<HTMLButtonElement>('button[aria-label="开启多 agent 协作"]')!;
  expect(toggleOff).not.toBeNull();
  await act(async () => toggleOff.click());
  expect(workspaceStore.getState().multiAgentEnabled).toBe(true);
  expect(pane("starting-pane").querySelector('button[aria-label="多 agent 协作（已开启）"]')).not.toBeNull();
  // 桌面端全新空会话即使在连接收尾期间也能立刻发送，不让用户感知启动过程。
  await type("starting-pane", "第一句");
  expect(pane("starting-pane").querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.disabled).toBe(false);

  // 历史会话仍在连接时仍等待在线，避免历史装载覆盖预览。
  patchConnectionSnapshot("starting", {
    connection: "connecting",
    draft: "",
    state: null,
    transcript: {
      ...workspaceStore.getInitialState().transcript,
      messages: [{ id: "m1", message: { role: "user", content: "old", timestamp: 1 } }],
    },
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(pane("starting-pane").querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.disabled).toBe(true);
  localStorage.removeItem("pi-gui.multiAgentEnabled");
  workspaceStore.setState({ multiAgentEnabled: true });
});

/** 敲一句进去（走 textarea 的 input，和真人打字同一条路径）。 */
async function type(id: string, text: string) {
  await act(async () => {
    const textarea = field(id);
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, text);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const pressEnter = async (id: string) => {
  await act(async () => {
    field(id).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
};

test("a new session with no worker sends anyway: the first message starts pi", async () => {
  // 新会话 / 主目录：这条面背后没有进程，也没有绑定连接（`connection: "offline"`）。
  bridge.connect.mockImplementation(async () => {
    workspaceStore.setState({
      ...workspaceStore.getState(),
      connection: "online",
      connectionId: "/repo#fresh",
      state: session("fresh"),
    });
  });
  // 一条还没有连接、范围相同的空会话面（就是「新建会话」那张页面）。
  useShell.setState({ workspaces: [{ ...newHomeWorkspace("/repo"), connectionId: "" }], activeWorkspaceId: HOME_WORKSPACE_ID } as never);

  await render({ id: "fresh", connection: "" });

  await type("fresh", "第一句");
  expect(pane("fresh").querySelector<HTMLButtonElement>('button[aria-label="发送"]')?.disabled).toBe(false);
  await pressEnter("fresh");

  // 页面本身不预先挂 runtime：连接是在这一下按发送才起来的。
  expect(bridge.connect).toHaveBeenCalledWith("/repo", "project");
  expect(bridge.sendPrompt).toHaveBeenCalledOnce();
  expect(bridge.sendPrompt.mock.calls[0]?.[1]).toBe("/repo#fresh");
  expect(JSON.stringify(bridge.sendPrompt.mock.calls[0]?.[0])).toContain("第一句");
  // 面跟着绑到那条连接上，否则消息送出去了、屏幕上还是空的。
  expect(useShell.getState().workspaces[0]?.connectionId).toBe("/repo#fresh");
});

test("the draft survives the connection appearing: the typed words are not stranded", async () => {
  bridge.connect.mockImplementation(async () => {
    workspaceStore.setState({
      ...workspaceStore.getState(),
      connection: "online",
      connectionId: "/repo#fresh",
      state: session("fresh"),
    });
  });
  await render({ id: "fresh", connection: "" });
  await type("fresh", "别丢了我");
  await pressEnter("fresh");
  expect(JSON.stringify(bridge.sendPrompt.mock.calls[0]?.[0])).toContain("别丢了我");
  // 发出去之后框里是空的，不会留下一条「已经发过的草稿」。
  expect(field("fresh").value).toBe("");
});

test("a phone cannot start a worker of its own, so the composer stays disabled", async () => {
  workspaceStore.setState({ ...workspaceStore.getState(), runtimeTarget: "mobile", cwd: "/repo" });
  await render({ id: "phone", connection: "" });
  await type("phone", "手机上发不出去");
  expect(pane("phone").querySelector<HTMLButtonElement>('button[aria-label="发送"]')?.disabled).toBe(true);
  await pressEnter("phone");
  expect(bridge.connect).not.toHaveBeenCalled();
  expect(bridge.sendPrompt).not.toHaveBeenCalled();
});

test("placeholder lazy tab shows the user's message immediately without a skeleton while Pi connects", async () => {
  const placeholderId = "/repo#lazy-1";
  primeConnectionSnapshot(placeholderId);
  patchConnectionSnapshot(placeholderId, { connection: "offline", cwd: "/repo", draft: "", state: null });
  const ready = Promise.withResolvers<string>();
  bridge.openWorkspaceConnection.mockReturnValue(ready.promise);

  await render({ id: "lazy", connection: placeholderId });
  await type("lazy", "马上出现，不要骨架屏");
  await pressEnter("lazy");

  // 连接尚未完成，但占位连接的草稿已清空、乐观气泡已写入且不显示骨架屏。
  expect(bridge.openWorkspaceConnection).toHaveBeenCalledWith("/repo", placeholderId, { keepTranscript: true });
  expect(field("lazy").value).toBe("");
  const { connectionSnapshot } = await import("../../lib/rpc");
  const snap = connectionSnapshot(placeholderId);
  expect(snap?.transcript.loading).toBe(false);
  expect(snap?.transcript.submitted).toBe(true);
  expect(snap?.transcript.messages.length).toBe(1);

  await act(async () => {
    patchConnectionSnapshot(placeholderId, { connection: "online", state: session("lazy-1") });
    ready.resolve(placeholderId);
  });
  expect(bridge.sendPrompt).toHaveBeenCalledOnce();
});

test("引用按会话各自堆叠、保持顺序，全部走在正文前；移除一张只少一张", async () => {
  const a = { id: "first", connection: "quotes-1" };
  const b = { id: "split", connection: "quotes-2" };
  [a, b].forEach(({ connection }) => bind(connection, connection));
  await render(a, b);
  const cards = (id: string) => Array.from(pane(id).querySelectorAll("[data-composer-quote] > div"), (card) => card.textContent);

  await act(async () => {
    setQuotes(sessionComposerKey("/sessions/quotes-1.jsonl"), [
      { role: "assistant", text: "先看 diff" },
      { role: "user", text: "为什么这里改了" },
      { role: "assistant", text: "第三处" },
    ]);
  });
  expect(cards(a.id)).toEqual(["先看 diff", "为什么这里改了", "第三处"]);
  expect(cards(b.id)).toEqual([]);

  await act(async () => pane(a.id).querySelectorAll<HTMLButtonElement>('button[aria-label="移除引用"]')[1]!.click());
  expect(cards(a.id)).toEqual(["先看 diff", "第三处"]);

  await type(a.id, "这两处有关联吗");
  await pressEnter(a.id);
  expect(bridge.sendPrompt).toHaveBeenCalledOnce();
  const prompt = JSON.stringify(bridge.sendPrompt.mock.calls[0]?.[0]);
  expect(prompt.indexOf("先看 diff")).toBeLessThan(prompt.indexOf("第三处"));
  expect(prompt.indexOf("第三处")).toBeLessThan(prompt.indexOf("这两处有关联吗"));
  expect(prompt).toContain('<<<orbit-quote role=\\"assistant\\">>>');
  // 另一个 pane 的草稿不受影响；发出去的引用从草稿上摘掉。
  expect(cards(b.id)).toEqual([]);
  expect(cards(a.id)).toEqual([]);
});
