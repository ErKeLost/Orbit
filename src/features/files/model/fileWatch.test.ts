import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { invalidateWatchedFiles, onFilesInvalidated, watchFilePath, workspaceHasBackend } from "./fileWatch";

const state = vi.hoisted(() => ({ runtimeTarget: "desktop" as string }));
const pathMeta = vi.hoisted(() => vi.fn<(path: string) => Promise<{ mtimeMs: number; size: number; isDir: boolean } | null>>());

vi.mock("../../../lib/path-meta", () => ({ pathMeta }));
vi.mock("../../../lib/store", () => ({ useWorkspace: { getState: () => state } }));

const meta = (mtimeMs: number) => ({ mtimeMs, size: 10, isDir: false });

let stops: (() => void)[];
let listener: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  stops = [];
  listener = vi.fn();
  stops.push(onFilesInvalidated(listener));
  state.runtimeTarget = "desktop";
});

afterEach(() => {
  for (const stop of stops.splice(0).reverse()) stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test("polls a registered path and emits once per real change", async () => {
  pathMeta.mockResolvedValue(meta(1));
  stops.push(watchFilePath("/a.ts"));
  await vi.advanceTimersByTimeAsync(0);
  expect(listener).not.toHaveBeenCalled();

  pathMeta.mockResolvedValue(meta(2));
  await vi.advanceTimersByTimeAsync(2_500);
  expect(listener).toHaveBeenCalledWith(["/a.ts"]);
  expect(listener).toHaveBeenCalledTimes(1);

  // 内容没变的下一次轮询不再发信号。
  await vi.advanceTimersByTimeAsync(2_500);
  expect(listener).toHaveBeenCalledTimes(1);
});

test("a deleted path emits once, then re-arms and follows it back", async () => {
  pathMeta.mockResolvedValue(meta(1));
  stops.push(watchFilePath("/a.ts"));
  await vi.advanceTimersByTimeAsync(0);

  pathMeta.mockResolvedValue(null);
  await vi.advanceTimersByTimeAsync(2_500);
  expect(listener).toHaveBeenCalledTimes(1);

  // 删除信号只发一次；git 分支切换会把文件建回来，基线重置后继续盯。
  await vi.advanceTimersByTimeAsync(2_500);
  expect(listener).toHaveBeenCalledTimes(1);

  pathMeta.mockResolvedValue(meta(5));
  await vi.advanceTimersByTimeAsync(2_500);
  expect(listener).toHaveBeenCalledTimes(1);

  pathMeta.mockResolvedValue(meta(6));
  await vi.advanceTimersByTimeAsync(2_500);
  expect(listener).toHaveBeenLastCalledWith(["/a.ts"]);
});

test("shares one poll between subscribers and stops after the last leaves", async () => {
  pathMeta.mockResolvedValue(meta(1));
  const stopFirst = watchFilePath("/a.ts");
  const stopSecond = watchFilePath("/a.ts");
  await vi.advanceTimersByTimeAsync(0);
  expect(pathMeta.mock.calls.map(([path]) => path)).toEqual(["/a.ts"]);

  stopFirst();
  pathMeta.mockResolvedValue(meta(2));
  await vi.advanceTimersByTimeAsync(2_500);
  expect(listener).toHaveBeenCalledTimes(1);

  // 最后一个订阅者离开后轮询停止：再也没有新的 stat。
  stopSecond();
  const soFar = pathMeta.mock.calls.length;
  await vi.advanceTimersByTimeAsync(7_500);
  expect(pathMeta.mock.calls.length).toBe(soFar);
  expect(listener).toHaveBeenCalledTimes(1);
});

test("the bus still works without a workspace backend, polling does not", async () => {
  state.runtimeTarget = "browser";
  expect(workspaceHasBackend()).toBe(false);
  pathMeta.mockResolvedValue(meta(1));
  stops.push(watchFilePath("/a.ts"));
  await vi.advanceTimersByTimeAsync(7_500);
  expect(pathMeta).not.toHaveBeenCalled();

  invalidateWatchedFiles(["/a.ts"]);
  expect(listener).toHaveBeenCalledWith(["/a.ts"]);
});
