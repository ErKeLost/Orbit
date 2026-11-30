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

function rowFor(name: string) {
  return [...host.querySelectorAll<HTMLElement>("[data-workspace-root]")]
    .find(row => row.querySelector("span")?.textContent === name);
}

test("every root shows its own folder name and branch", async () => {
  useWorkspace.setState({ statuses: { [WORKSPACE_STATUS]: JSON.stringify({ roots: ["/work/app", "/work/app-server", "/work/docs"] }) } });
  await render();
  const rows = host.querySelectorAll("[data-workspace-root]");
  expect(rows).toHaveLength(3);
  expect(rowFor("app")?.textContent).toBe("appmain");
  expect(rowFor("app-server")?.textContent).toBe("app-serverserver-wip");
  // 不是 git 仓库的 root 只画名字，不画一个空的分支入口。
  expect(rowFor("docs")?.textContent).toBe("docs");
});

test("switching one root's branch leaves the other roots alone", async () => {
  await render();
  const server = rowFor("app-server")!.querySelector<HTMLButtonElement>("[aria-label*='分支']")!;
  expect(server.getAttribute("aria-label")).toBe("app-server 分支 server-wip");
  await act(async () => server.click());
  await act(async () => vi.advanceTimersByTimeAsync(10));
  const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="分支 · app-server"]')!;
  const feature = [...dialog.querySelectorAll<HTMLButtonElement>('button[role="option"]')].find(option => option.textContent === "feature")!;
  await act(async () => feature.click());
  await act(async () => vi.advanceTimersByTimeAsync(10));

  expect(native).toHaveBeenCalledWith("git_checkout", { cwd: "/work/app-server", name: "feature", remote: null });
  expect(branches["/work/app"]).toBe("main");
  expect(branches["/work/app-server"]).toBe("feature");
  expect(rowFor("app")?.textContent).toBe("appmain");
  expect(rowFor("app-server")?.textContent).toBe("app-serverfeature");
});

test("hides the primary folder name when the project picker already shows it", async () => {
  await render({ hidePrimaryName: true });
  expect(rowFor("app")).toBeUndefined();
  expect(host.textContent).toBe("mainapp-serverserver-wip");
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

test("clicking a root name makes it the workspace root", async () => {
  useProjects.setState({ projects: [{ path: "/work/app", name: "app", roots: ["/work/app", "/work/app-server"] }] });
  await render();
  const chips = [...host.querySelectorAll<HTMLButtonElement>("[data-workspace-root] button[aria-pressed]")];
  expect(chips.map(chip => chip.getAttribute("aria-pressed"))).toEqual(["true", "false"]);

  const server = chips.find(chip => chip.textContent === "app-server")!;
  await act(async () => server.click());
  expect(activeRootIn("/work/app", ["/work/app", "/work/app-server"])).toBe("/work/app-server");
  expect([...host.querySelectorAll("[data-workspace-root] button[aria-pressed]")].map(chip => chip.getAttribute("aria-pressed")))
    .toEqual(["false", "true"]);
});

test("empty session: picking another root leaves a way back to the main one", async () => {
  useProjects.setState({ projects: [{ path: "/work/app", name: "app", roots: ["/work/app", "/work/app-server"] }] });
  await render({ hidePrimaryName: true });
  // 主目录就是当前 root：名字由 ProjectPicker 负责，这里不重复画。
  expect(rowFor("app")).toBeUndefined();

  const server = rowFor("app-server")!.querySelector<HTMLButtonElement>("button[aria-pressed]")!;
  await act(async () => server.click());
  expect(activeRootIn("/work/app", ["/work/app", "/work/app-server"])).toBe("/work/app-server");

  // 看的是附加 root 时，「主目录」筹码出现，点回去就回到主目录。
  const back = rowFor("主目录")!.querySelector<HTMLButtonElement>("button[aria-pressed]")!;
  await act(async () => back.click());
  expect(activeRootIn("/work/app", ["/work/app", "/work/app-server"])).toBe("/work/app");
});
