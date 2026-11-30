import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { invoke } from "../../lib/native";
import { activeRootIn, useActiveRoot } from "../../lib/active-root";
import { useProjects } from "../../lib/projects";
import { useWorkspace } from "../../lib/store";
import { WORKSPACE_STATUS } from "../../lib/workspace-roots";
import { WorkspaceRoots } from "./WorkspaceRoots";

vi.mock("../../lib/native", () => ({ invoke: vi.fn() }));
const native = vi.mocked(invoke);
const original = useWorkspace.getState();
const projects = useProjects.getState();
let host: HTMLDivElement;
let root: Root;
let client: QueryClient;
let branches: Record<string, string | null>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useWorkspace.setState({ runtimeTarget: "desktop" });
  useProjects.setState({ projects: [{ path: "/work/app", name: "app", roots: ["/work/app", "/work/app-server"] }] });
  useActiveRoot.setState({ picks: {} });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // 三个目录：主目录在 git 里，后端仓库在另一个分支，第三个不是 git 仓库。
  branches = { "/work/app": "main", "/work/app-server": "server-wip", "/work/docs": null };
  native.mockImplementation(async (command, args) => {
    const cwd = String(args?.cwd);
    switch (command) {
      case "git_current_branch": return branches[cwd];
      case "git_branches":
        return { branches: ["main", "feature"].map(name => ({ name, current: branches[cwd] === name, remote: null })) };
      case "git_checkout":
        branches[cwd] = String(args?.name);
        return branches[cwd];
      default: throw new Error(`Unexpected Git command ${command}`);
    }
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  host.remove();
  useWorkspace.setState(original);
  useProjects.setState({ projects: projects.projects });
  vi.resetAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function render(props: { hidePrimaryName?: boolean } = {}) {
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <WorkspaceRoots projectFolder="/work/app" homeDir="/home/me" {...props} />
    </QueryClientProvider>,
  ));
  await act(async () => vi.advanceTimersByTimeAsync(10));
}

function trigger() {
  return host.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"][aria-label^="App Root"]');
}

function options() {
  return [...document.querySelectorAll<HTMLButtonElement>('[role="listbox"] [role="option"]')];
}

async function selectRoot(path: string) {
  await act(async () => trigger()!.click());
  const option = options().find((entry) => entry.querySelector('[title]')?.getAttribute('title') === path)!;
  await act(async () => option.click());
  await act(async () => vi.advanceTimersByTimeAsync(10));
}

test("only the current root and its branch are shown until the dropdown opens", async () => {
  useWorkspace.setState({ statuses: { [WORKSPACE_STATUS]: JSON.stringify({ roots: ["/work/app", "/work/app-server", "/work/docs"] }) } });
  await render();
  expect(host.textContent).toBe("appmain");
  expect(native).toHaveBeenCalledWith("git_current_branch", { cwd: "/work/app" });
  expect(native).not.toHaveBeenCalledWith("git_current_branch", { cwd: "/work/app-server" });
  expect(options()).toHaveLength(0);

  await act(async () => trigger()!.click());
  expect(options().map((option) => option.querySelector('[title]')?.getAttribute('title')))
    .toEqual(["/work/app", "/work/app-server", "/work/docs"]);
  expect(options().map((option) => option.getAttribute("aria-selected"))).toEqual(["true", "false", "false"]);
  await act(async () => options()[2]!.click());
  await act(async () => vi.advanceTimersByTimeAsync(10));
  expect(host.textContent).toBe("docs");
  expect(options()).toHaveLength(0);
});

test("switching the active root's branch leaves the other roots alone", async () => {
  await render();
  await selectRoot("/work/app-server");
  const server = host.querySelector<HTMLButtonElement>("[aria-label='app-server 分支 server-wip']")!;
  await act(async () => server.click());
  await act(async () => vi.advanceTimersByTimeAsync(10));
  const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="分支 · app-server"]')!;
  const feature = [...dialog.querySelectorAll<HTMLButtonElement>('button[role="option"]')].find(option => option.textContent === "feature")!;
  await act(async () => feature.click());
  await act(async () => vi.advanceTimersByTimeAsync(10));

  expect(native).toHaveBeenCalledWith("git_checkout", { cwd: "/work/app-server", name: "feature", remote: null });
  expect(branches["/work/app"]).toBe("main");
  expect(branches["/work/app-server"]).toBe("feature");
  expect(host.textContent).toBe("app-serverfeature");
});

test("the single-root empty session lets the project picker show the project name", async () => {
  useProjects.setState({ projects: [{ path: "/work/app", name: "app" }] });
  await render({ hidePrimaryName: true });
  expect(trigger()).toBeNull();
  expect(host.textContent).toBe("main");
  expect(host.querySelector("[aria-label='app 分支 main']")).not.toBeNull();
});

test("home mode keeps a single branch entry for the home folder", async () => {
  branches["/home/me"] = "scratch";
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <WorkspaceRoots projectFolder="/home/me" homeDir="/home/me" />
    </QueryClientProvider>,
  ));
  await act(async () => vi.advanceTimersByTimeAsync(10));
  expect(host.querySelector("[data-workspace-roots]")).toBeNull();
  expect(host.textContent).toBe("scratch");
});

test("keyboard selection changes the shared workspace root and restores trigger focus", async () => {
  await render();
  await act(async () => trigger()!.click());
  const list = document.querySelector<HTMLElement>('[role="listbox"]')!;
  expect(document.activeElement).toBe(list);
  await act(async () => {
    list.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  });
  await act(async () => {
    list.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  expect(activeRootIn("/work/app", ["/work/app", "/work/app-server"])).toBe("/work/app-server");
  expect(document.activeElement).toBe(trigger());
  expect(trigger()?.getAttribute("aria-expanded")).toBe("false");
});

test("the multi-root empty session can switch to an extra root and back", async () => {
  await render({ hidePrimaryName: true });
  expect(trigger()?.textContent).toBe("主目录");

  await selectRoot("/work/app-server");
  expect(host.textContent).toBe("app-serverserver-wip");

  await selectRoot("/work/app");
  expect(activeRootIn("/work/app", ["/work/app", "/work/app-server"])).toBe("/work/app");
  expect(host.textContent).toBe("主目录main");
});
