import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { invoke } from "../../lib/native";
import { useActiveRoot } from "../../lib/active-root";
import { useProjects } from "../../lib/projects";
import { WORKSPACE_STATUS } from "../../lib/workspace-roots";
import { TerminalDock } from "./TerminalDock";

vi.mock("../../lib/native", () => ({ invoke: vi.fn(async () => undefined) }));
vi.mock("./TerminalView", () => ({
  TerminalView: ({ cwd }: { cwd: string }) => <div data-test-terminal data-cwd={cwd} />,
}));
const native = vi.mocked(invoke);
const projectsState = useProjects.getState();
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  useProjects.setState({ projects: [{ path: "/work/app", name: "app", roots: ["/work/app", "/work/app-server"] }] });
  // 选中的 root 是全局状态：每个用例都从主目录开始，别把上一个用例的选择带进来。
  useActiveRoot.setState({ picks: {} });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  useProjects.setState({ projects: projectsState.projects });
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

async function render(cwd = "/work/app") {
  await act(async () => root.render(<TerminalDock cwd={cwd} open />));
}

function terminalCwds() {
  return [...host.querySelectorAll<HTMLElement>("[data-test-terminal]")].map(node => node.dataset.cwd);
}

function rootChip() {
  return host.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"][aria-label^="新终端目录"]');
}

async function pickRoot(name: string) {
  await act(async () => rootChip()!.click());
  const item = [...document.querySelectorAll<HTMLButtonElement>('[role="menu"] [role="menuitem"]')]
    .find(node => node.textContent?.includes(name))!;
  await act(async () => item.click());
}

test("multi-root: the + opens a shell in the root chosen from the dropdown", async () => {
  await render();
  expect(terminalCwds()).toEqual(["/work/app"]);
  expect(rootChip()?.textContent).toBe("app");

  await pickRoot("app-server");
  expect(terminalCwds()).toEqual(["/work/app", "/work/app-server"]);
  // 选过的目录被记住：+ 之后的新 shell 直接开在那里。
  expect(rootChip()?.textContent).toBe("app-server");

  const plus = host.querySelector<HTMLButtonElement>('button[aria-label="新建终端"]')!;
  await act(async () => plus.click());
  expect(terminalCwds()).toEqual(["/work/app", "/work/app-server", "/work/app-server"]);
});

test("multi-root: shells in another root stay alive, tabs say which root they are in", async () => {
  await render();
  await pickRoot("app-server");
  expect(native).not.toHaveBeenCalledWith("pty_kill", expect.anything());
  const labels = [...host.querySelectorAll("[data-terminal-root]")].map(node => node.textContent);
  expect(labels).toEqual(["app", "app-server"]);
});

test("a root that leaves the workspace retires only its own shells", async () => {
  await render();
  await pickRoot("app-server");
  expect(terminalCwds()).toEqual(["/work/app", "/work/app-server"]);

  await act(async () => useProjects.setState({ projects: [{ path: "/work/app", name: "app" }] }));
  const killed = native.mock.calls.filter(([command]) => command === "pty_kill").map(([, args]) => (args as { id: string }).id);
  expect(killed).toHaveLength(1);
  expect(terminalCwds()).toEqual(["/work/app"]);
});

test("single root keeps the strip minimal: no root dropdown, no root suffix", async () => {
  useProjects.setState({ projects: [{ path: "/work/app", name: "app" }] });
  await act(async () => root.render(<TerminalDock cwd="/work/app" open />));
  expect(rootChip()).toBeNull();
  expect(host.querySelector("[data-terminal-root]")).toBeNull();
  expect(terminalCwds()).toEqual(["/work/app"]);
});

test("⌘R reload: the dock opens before the workspace knows its cwd, and still ends up with a shell", async () => {
  // 重载后 `terminalOpen` 从 localStorage 立刻读回 true，而 cwd 要等 discovery 回来。
  // 这中间船坞已经挂上、并且是打开的：不能把这时开的 shell 当成孤儿杀掉，
  // 也不能在目录还空着的时候就开一个没有 cwd 的。
  await act(async () => root.render(<TerminalDock cwd="" open />));
  expect(terminalCwds()).toEqual([]);
  expect(native).not.toHaveBeenCalledWith("pty_kill", expect.anything());

  await act(async () => root.render(<TerminalDock cwd="/work/app" open />));
  expect(terminalCwds()).toEqual(["/work/app"]);
});

test("switching project retires the old shell and opens one in the new project", async () => {
  await render();
  expect(terminalCwds()).toEqual(["/work/app"]);

  await act(async () => root.render(<TerminalDock cwd="/work/other" open />));
  const killed = native.mock.calls.filter(([command]) => command === "pty_kill").map(([, args]) => (args as { id: string }).id);
  expect(killed).toHaveLength(1);
  expect(terminalCwds()).toEqual(["/work/other"]);
});

test("an extra root announced by the session status also gets a shell", async () => {
  useProjects.setState({ projects: [] });
  const { useWorkspace } = await import("../../lib/store");
  await act(async () => useWorkspace.setState({ statuses: { [WORKSPACE_STATUS]: JSON.stringify({ roots: ["/work/app", "/work/docs"] }) } }));
  await render();
  expect(rootChip()).not.toBeNull();
  await pickRoot("docs");
  expect(terminalCwds()).toEqual(["/work/app", "/work/docs"]);
});
