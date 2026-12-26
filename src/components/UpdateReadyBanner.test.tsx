// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LiveSession } from "../lib/store";

const installDesktopUpdate = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../lib/desktop-update", async importOriginal => ({
  ...await importOriginal<typeof import("../lib/desktop-update")>(),
  installDesktopUpdate,
}));

import { UpdateReadyBanner } from "./UpdateReadyBanner";
import { requestUpdateRestart, useDesktopUpdate } from "../lib/desktop-update";
import { useWorkspace } from "../lib/store";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useDesktopUpdate.setState({
    update: null, version: "", body: "", phase: "offered", progress: null, bannerDismissed: false, failures: 0, failedAt: null,
  });
  useWorkspace.getState().set({ liveSessions: [] });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.querySelectorAll(".fixed.inset-0").forEach(node => node.remove());
  vi.unstubAllGlobals();
  installDesktopUpdate.mockClear();
});

const pill = () => host.querySelector<HTMLElement>("[data-update-ready-banner]");
const button = (scope: ParentNode, label: string) =>
  [...scope.querySelectorAll("button")].find(node => node.textContent?.trim() === label) ?? null;
const click = async (node: HTMLElement | null) => {
  if (!node) throw new Error("button not found");
  await act(async () => node.click());
};
const stage = async (version = "1.1.0") => {
  await act(async () => {
    useDesktopUpdate.setState({
      update: { version, close: async () => undefined } as unknown as import("@tauri-apps/plugin-updater").Update,
      version,
      phase: "ready",
      progress: 1,
    });
  });
};

it("stays hidden until a package is staged, then offers the restart", async () => {
  await act(async () => root.render(<UpdateReadyBanner />));
  expect(pill()).toBeNull();
  await act(async () => useDesktopUpdate.setState({ update: { close: async () => undefined } as never, version: "1.1.0", phase: "downloading", progress: 0.2 }));
  expect(pill()).toBeNull();
  await stage();
  expect(pill()?.textContent).toContain("新版本 1.1.0 已就绪，重启打开");
  expect(installDesktopUpdate).not.toHaveBeenCalled();
  await click(button(pill()!, "重启"));
  expect(installDesktopUpdate).toHaveBeenCalledTimes(1);
});

it("closing the pill only hides it; the rail can still trigger the restart", async () => {
  await act(async () => root.render(<UpdateReadyBanner />));
  await stage();
  await click(pill()!.querySelector<HTMLButtonElement>('button[aria-label="关闭更新提示"]'));
  expect(pill()).toBeNull();
  expect(useDesktopUpdate.getState()).toMatchObject({ phase: "ready", bannerDismissed: true });
  await act(async () => requestUpdateRestart());
  expect(installDesktopUpdate).toHaveBeenCalledTimes(1);
});

it("confirms before restarting while agent tasks are running", async () => {
  const running: LiveSession = { path: "/s/a.jsonl", cwd: "/proj", title: "a", running: true };
  const idle: LiveSession = { path: "/s/b.jsonl", cwd: "/proj", title: "b", running: false };
  useWorkspace.getState().set({ liveSessions: [running, idle] });
  await act(async () => root.render(<UpdateReadyBanner />));
  await stage();
  await click(button(pill()!, "重启"));
  expect(installDesktopUpdate).not.toHaveBeenCalled();
  const dialog = [...document.body.querySelectorAll('[role="dialog"]')].at(-1);
  expect(dialog?.textContent).toContain("重启以完成更新？");
  expect(dialog?.textContent).toContain("还有 1 个任务正在运行");
  await click(button(dialog!, "取消"));
  expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  expect(installDesktopUpdate).not.toHaveBeenCalled();
  expect(pill()).not.toBeNull();
  await click(button(pill()!, "重启"));
  await click(button([...document.body.querySelectorAll('[role="dialog"]')].at(-1)!, "重启"));
  expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  expect(installDesktopUpdate).toHaveBeenCalledTimes(1);
});

it("restart requests are ignored while nothing is staged", async () => {
  await act(async () => root.render(<UpdateReadyBanner />));
  await act(async () => requestUpdateRestart());
  expect(installDesktopUpdate).not.toHaveBeenCalled();
  expect(document.body.querySelector('[role="dialog"]')).toBeNull();
});
