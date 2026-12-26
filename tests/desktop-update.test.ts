import { beforeEach, describe, expect, mock, test } from "bun:test";

/**
 * 桌面更新的「后台静默下载 → 重启生效」状态机（src/lib/desktop-update.ts）。
 *
 * 下载好的安装包挂在 `Update` 这个 JS 对象上（插件把字节存在 Rust 资源表里，
 * `install()` 只认下载过的那个对象）。所以同一版本重复检查时必须留住原对象、
 * 关掉新查出来的那个；换了版本则要把旧包的字节还回去，不能等到退出才释放。
 */

type Event =
  | { event: "Started"; data: { contentLength?: number } }
  | { event: "Progress"; data: { chunkLength: number } }
  | { event: "Finished" };

const toast = { error: mock(() => 1), promise: mock((promise: Promise<unknown>) => promise) };
mock.module("../src/shared/ui/toast", () => ({ toast }));
const relaunch = mock(async () => undefined);
mock.module("@tauri-apps/plugin-process", () => ({ relaunch }));

const { installDesktopUpdate, onUpdateRestartRequested, requestUpdateRestart, stageDesktopUpdate, useDesktopUpdate } = await import("../src/lib/desktop-update");
type UpdateHandle = import("@tauri-apps/plugin-updater").Update;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** 一个 updater 句柄：下载停在测试手里，由测试喂进度事件、决定成败。 */
function fakeUpdate(version: string) {
  const handle = {
    version,
    pending: null as null | ReturnType<typeof deferred<void>>,
    listener: null as null | ((event: Event) => void),
    download: mock((listener?: (event: Event) => void) => {
      handle.listener = listener ?? null;
      handle.pending = deferred<void>();
      return handle.pending.promise;
    }),
    install: mock(async () => undefined),
    downloadAndInstall: mock(async () => undefined),
    close: mock(async () => undefined),
    emit: (event: Event) => handle.listener?.(event),
    finish: () => handle.pending!.resolve(),
    fail: (cause: Error) => handle.pending!.reject(cause),
  };
  return handle;
}

const offer = (handle: ReturnType<typeof fakeUpdate>, version: string) =>
  useDesktopUpdate.getState().offer(handle as unknown as UpdateHandle, version, "notes");

async function stageReady(handle: ReturnType<typeof fakeUpdate>, version: string) {
  offer(handle, version);
  const staging = stageDesktopUpdate();
  handle.finish();
  expect(await staging).toBe(true);
}

describe("desktop update staging", () => {
  beforeEach(() => {
    useDesktopUpdate.setState({
      update: null, version: "", body: "", phase: "offered", progress: null, bannerDismissed: false, failures: 0, failedAt: null,
    });
    relaunch.mockClear();
    toast.error.mockClear();
    toast.promise.mockClear();
  });

  test("nothing is staged without an offer", async () => {
    expect(await stageDesktopUpdate()).toBe(false);
  });

  test("the same version offered again keeps the handle that owns the staged bytes", async () => {
    const first = fakeUpdate("1.1.0");
    const duplicate = fakeUpdate("1.1.0");
    await stageReady(first, "1.1.0");
    expect(useDesktopUpdate.getState().offer(duplicate as unknown as UpdateHandle, "1.1.0", "notes")).toBe(false);
    expect(useDesktopUpdate.getState().update).toBe(first);
    expect(duplicate.close).toHaveBeenCalledTimes(1);
    expect(first.close).not.toHaveBeenCalled();
    expect(duplicate.download).not.toHaveBeenCalled();
  });

  test("a newer version supersedes a download in flight and frees its bytes", async () => {
    const old = fakeUpdate("1.1.0");
    const next = fakeUpdate("1.2.0");
    offer(old, "1.1.0");
    const staging = stageDesktopUpdate();
    expect(useDesktopUpdate.getState().phase).toBe("downloading");
    offer(next, "1.2.0");
    expect(useDesktopUpdate.getState()).toMatchObject({ update: next, version: "1.2.0", phase: "offered", progress: null });
    expect(old.close).toHaveBeenCalledTimes(1);
    old.emit({ event: "Finished" });
    old.finish();
    expect(await staging).toBe(false);
    // The finished download must not report into the new version's state.
    expect(useDesktopUpdate.getState()).toMatchObject({ update: next, phase: "offered", progress: null });
    // ...and its bytes are handed back instead of sitting in the resource table until exit.
    expect(old.close).toHaveBeenCalledTimes(2);
  });

  test("reports progress in whole percents and shares one download between concurrent asks", async () => {
    const handle = fakeUpdate("1.1.0");
    offer(handle, "1.1.0");
    const first = stageDesktopUpdate();
    const second = stageDesktopUpdate();
    expect(handle.download).toHaveBeenCalledTimes(1);
    expect(useDesktopUpdate.getState().phase).toBe("downloading");
    handle.emit({ event: "Started", data: { contentLength: 200 } });
    expect(useDesktopUpdate.getState().progress).toBe(0);
    handle.emit({ event: "Progress", data: { chunkLength: 67 } });
    expect(useDesktopUpdate.getState().progress).toBe(0.33);
    handle.emit({ event: "Progress", data: { chunkLength: 1 } });
    expect(useDesktopUpdate.getState().progress).toBe(0.34);
    handle.emit({ event: "Progress", data: { chunkLength: 0.5 } });
    expect(useDesktopUpdate.getState().progress).toBe(0.34);
    handle.finish();
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(useDesktopUpdate.getState()).toMatchObject({ phase: "ready", progress: 1 });
    expect(await stageDesktopUpdate()).toBe(true);
    expect(handle.download).toHaveBeenCalledTimes(1);
  });

  test("an unknown size keeps the indeterminate progress", async () => {
    const handle = fakeUpdate("1.1.0");
    offer(handle, "1.1.0");
    const staging = stageDesktopUpdate();
    handle.emit({ event: "Started", data: {} });
    handle.emit({ event: "Progress", data: { chunkLength: 4096 } });
    expect(useDesktopUpdate.getState().progress).toBeNull();
    handle.finish();
    expect(await staging).toBe(true);
  });

  test("a failed fetch falls back to the manual path and can be retried", async () => {
    const handle = fakeUpdate("1.1.0");
    offer(handle, "1.1.0");
    const staging = stageDesktopUpdate();
    handle.fail(new Error("offline"));
    expect(await staging).toBe(false);
    expect(useDesktopUpdate.getState()).toMatchObject({ phase: "failed", progress: null, failures: 1, update: handle });
    expect(useDesktopUpdate.getState().failedAt).not.toBeNull();
    const retry = stageDesktopUpdate();
    expect(useDesktopUpdate.getState().phase).toBe("downloading");
    handle.finish();
    expect(await retry).toBe(true);
    expect(useDesktopUpdate.getState()).toMatchObject({ phase: "ready", failures: 1 });
  });

  test("a staged package installs in place and relaunches", async () => {
    const handle = fakeUpdate("1.1.0");
    await stageReady(handle, "1.1.0");
    await installDesktopUpdate();
    expect(handle.install).toHaveBeenCalledTimes(1);
    expect(handle.downloadAndInstall).not.toHaveBeenCalled();
    expect(relaunch).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();
  });

  test("a failed install keeps the package staged so 重启 can be pressed again", async () => {
    const handle = fakeUpdate("1.1.0");
    await stageReady(handle, "1.1.0");
    handle.install.mockImplementationOnce(async () => { throw new Error("EACCES"); });
    await installDesktopUpdate();
    expect(useDesktopUpdate.getState().phase).toBe("ready");
    expect(relaunch).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledTimes(1);
    await installDesktopUpdate();
    expect(handle.install).toHaveBeenCalledTimes(2);
    expect(relaunch).toHaveBeenCalledTimes(1);
  });

  test("without a staged package the one-shot download-and-install runs", async () => {
    const handle = fakeUpdate("1.1.0");
    offer(handle, "1.1.0");
    useDesktopUpdate.getState().dismissBanner();
    await installDesktopUpdate();
    expect(handle.downloadAndInstall).toHaveBeenCalledTimes(1);
    expect(handle.install).not.toHaveBeenCalled();
    expect(relaunch).toHaveBeenCalledTimes(1);
    expect(toast.promise).toHaveBeenCalledTimes(1);
    expect(useDesktopUpdate.getState().phase).toBe("installing");
  });

  test("a failed one-shot install returns to the phase it came from", async () => {
    const handle = fakeUpdate("1.1.0");
    offer(handle, "1.1.0");
    const staging = stageDesktopUpdate();
    handle.fail(new Error("offline"));
    await staging;
    handle.downloadAndInstall.mockImplementationOnce(async () => { throw new Error("offline"); });
    await installDesktopUpdate();
    expect(useDesktopUpdate.getState()).toMatchObject({ phase: "failed", update: handle });
    expect(relaunch).not.toHaveBeenCalled();
  });

  test("a restart asked for while downloading waits for the fetch, then installs", async () => {
    const handle = fakeUpdate("1.1.0");
    offer(handle, "1.1.0");
    void stageDesktopUpdate();
    const installing = installDesktopUpdate();
    handle.finish();
    await installing;
    expect(handle.install).toHaveBeenCalledTimes(1);
    expect(handle.downloadAndInstall).not.toHaveBeenCalled();
    expect(relaunch).toHaveBeenCalledTimes(1);
  });

  test("a newer offer resets the banner and the failure bookkeeping", async () => {
    const handle = fakeUpdate("1.1.0");
    offer(handle, "1.1.0");
    const staging = stageDesktopUpdate();
    handle.fail(new Error("offline"));
    await staging;
    useDesktopUpdate.getState().dismissBanner();
    expect(useDesktopUpdate.getState()).toMatchObject({ phase: "failed", failures: 1, bannerDismissed: true });
    const next = fakeUpdate("1.2.0");
    offer(next, "1.2.0");
    expect(useDesktopUpdate.getState()).toMatchObject({ phase: "offered", failures: 0, failedAt: null, bannerDismissed: false });
    expect(handle.close).toHaveBeenCalledTimes(1);
  });

  test("restart requests reach the banner host and can be unsubscribed", () => {
    const listener = mock(() => undefined);
    const stop = onUpdateRestartRequested(listener);
    requestUpdateRestart();
    expect(listener).toHaveBeenCalledTimes(1);
    stop();
    requestUpdateRestart();
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
