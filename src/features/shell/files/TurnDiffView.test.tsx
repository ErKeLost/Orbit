import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { newWorkspaceTab, useShell } from "../shellStore";
import { openTurnDiff, turnDiffSnapshot } from "../../chat/turnDiffTab";
import { TurnDiffView } from "./TurnDiffView";

vi.mock("../../../components/LazyCodeChange", () => ({
  CodeChange: ({ change }: { change: { kind: string; before?: string; after?: string } }) => (
    <div data-test-code-change data-kind={change.kind}>{`${change.before ?? ""}>${change.after ?? ""}`}</div>
  ),
}));

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const workspace = newWorkspaceTab("/work/app", "c1");
  useShell.setState({ workspaces: [workspace], activeWorkspaceId: workspace.id, entering: {} });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const openedTabs = () => Object.values(useShell.getState().workspaces[0]!.panes).flatMap((pane) => pane.files);
const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.includes(label));

test("标签页画的是打开那一刻的快照：路径、总行数，一轮里改了几次就排几段", async () => {
  openTurnDiff({
    path: "/work/app/src/a.ts",
    additions: 7,
    deletions: 5,
    changes: [
      { kind: "snippet", name: "/work/app/src/a.ts", before: "a", after: "b" },
      { kind: "snippet", name: "/work/app/src/a.ts", before: "c", after: "d" },
    ],
  });
  const tab = openedTabs()[0]!;
  await act(async () => root.render(<TurnDiffView path={tab.path} relative="src/a.ts" turn={tab.turn!} />));

  expect(host.textContent).toContain("src/a.ts");
  expect(host.textContent).toContain("+7");
  expect(host.textContent).toContain("−5");
  expect(host.textContent).toContain("本轮改动");
  expect(host.textContent).toContain("第 1 次改动 · 共 2 次");
  expect(host.querySelectorAll("[data-test-code-change]")).toHaveLength(2);
});

test("快照不在了（应用重载过）：说明原因，并能退回到这个文件现在的工作区差异", async () => {
  expect(turnDiffSnapshot("turn:nope")).toBeUndefined();
  await act(async () => root.render(<TurnDiffView path="/work/app/src/a.ts" relative="src/a.ts" turn="turn:nope" />));
  expect(host.textContent).toContain("这一轮的改动记录已经不在了");

  await act(async () => button("工作区差异")?.click());
  expect(openedTabs()[0]).toMatchObject({ path: "/work/app/src/a.ts", diff: "unstaged" });
  expect(openedTabs()[0]?.turn).toBeUndefined();
});

test("「工作区差异」把这个标签页换成现在相对 Git 的样子；快照还在，卡片再点一次能开回来", async () => {
  openTurnDiff({ path: "/work/app/src/a.ts", additions: 1, deletions: 0, changes: [{ kind: "snippet", name: "/work/app/src/a.ts", before: "a", after: "b" }] });
  const tab = openedTabs()[0]!;
  await act(async () => root.render(<TurnDiffView path={tab.path} relative="src/a.ts" turn={tab.turn!} />));

  await act(async () => button("工作区差异")?.click());
  // 同一个标签页换成工作区差异；快照本身还在，卡片再点一次仍能开回来。
  expect(openedTabs()).toHaveLength(1);
  expect(openedTabs()[0]).toMatchObject({ path: "/work/app/src/a.ts", diff: "unstaged" });
  expect(turnDiffSnapshot(tab.turn!)).toBeDefined();
});
