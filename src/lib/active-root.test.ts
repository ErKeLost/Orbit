import { afterEach, beforeEach, expect, test } from "vitest";
import { activeRootIn, rootForPath, selectActiveRoot, useActiveRoot } from "./active-root";

const roots = ["/work/app", "/work/app-server", "/work/app-web"];

beforeEach(() => useActiveRoot.setState({ picks: {} }));
afterEach(() => useActiveRoot.setState({ picks: {} }));

test("没有选过的时候就是主目录", () => {
  expect(activeRootIn("/work/app", roots)).toBe("/work/app");
});

test("选过的那颗 root 就是当前的 root，且按项目分开记", () => {
  selectActiveRoot("/work/app", "/work/app-server");
  expect(activeRootIn("/work/app", roots)).toBe("/work/app-server");
  expect(activeRootIn("/work/other", ["/work/other"])).toBe("/work/other");
});

test("选中的 root 从工作区里消失后落回主目录", () => {
  selectActiveRoot("/work/app", "/work/app-web");
  expect(activeRootIn("/work/app", ["/work/app", "/work/app-server"])).toBe("/work/app");
});

test("同一颗 root 重复选不产生新的状态对象", () => {
  selectActiveRoot("/work/app", "/work/app-server");
  const picks = useActiveRoot.getState().picks;
  selectActiveRoot("/work/app", "/work/app-server");
  expect(useActiveRoot.getState().picks).toBe(picks);
});

test("没有项目时不给 root", () => {
  expect(activeRootIn("", roots)).toBe("");
  expect(activeRootIn(null, roots)).toBe("");
});

test("文件按最长前缀归到它所在的那颗 root", () => {
  const list = ["/work/app", "/work/app/packages/ui", "/work/app-server"];
  expect(rootForPath("/work/app/packages/ui/src/button.tsx", list, "/work/app")).toBe("/work/app/packages/ui");
  expect(rootForPath("/work/app/src/index.ts", list, "/work/app")).toBe("/work/app");
  expect(rootForPath("/work/app-server/main.rs", list, "/work/app")).toBe("/work/app-server");
  // 不属于任何 root 的路径（比如主目录里的笔记）用当前 root 兜底。
  expect(rootForPath("/Users/me/notes.md", list, "/work/app")).toBe("/work/app");
  expect(rootForPath(String.raw`C:\work\app-server\main.rs`, ["C:/work/app", "C:/work/app-server"], "C:/work/app")).toBe("C:/work/app-server");
});
