import { create } from "zustand";
import { toast as gooeyToast } from "../shared/ui/toast";

type UpdateHandle = import("@tauri-apps/plugin-updater").Update;

/**
 * Where the offered desktop update is between "seen in the release feed" and
 * "applied by the next restart".
 *
 *   offered ──stageDesktopUpdate──▶ downloading ──▶ ready ──installDesktopUpdate──▶ installing ──▶ relaunch
 *      │                                 │
 *      │                                 └──▶ failed ──installDesktopUpdate (download + install)──▶ …
 *      └──(后台下载关闭) installDesktopUpdate (download + install)──▶ …
 *
 * The package is fetched in the background as soon as a version is offered, so
 * the only thing left for the user to do is restart — the download never waits
 * for a click, and the restart never interrupts a task on its own.
 */
export type DesktopUpdatePhase = "offered" | "downloading" | "ready" | "installing" | "failed";

export const AUTO_DOWNLOAD_KEY = "orbit.update.autoDownload";

/** Background download of a newly offered package. On unless the user turned it off. */
export function autoDownloadEnabled(): boolean {
  try { return localStorage.getItem(AUTO_DOWNLOAD_KEY) !== "false"; } catch { return true; }
}

export function setAutoDownloadEnabled(enabled: boolean): void {
  try { localStorage.setItem(AUTO_DOWNLOAD_KEY, String(enabled)); } catch { /* storage unavailable */ }
}

/** A stalled fetch must not pin the pill at「正在下载」forever; slow links get half an hour. */
export const STAGE_TIMEOUT_MS = 30 * 60_000;
/** After a failed background fetch, focus/online re-checks wait this long before trying again. */
export const STAGE_RETRY_MS = 30 * 60_000;

type DesktopUpdateState = {
  /**
   * Live updater handle; non-null from the offer until the app restarts. It is
   * the object that owns the downloaded bytes, so it stays the same object for
   * a given version (a re-check that returns a new handle for the same version
   * is closed, not stored).
   */
  update: UpdateHandle | null;
  version: string;
  body: string;
  phase: DesktopUpdatePhase;
  /** Share of the package fetched so far, 0..1 in whole percent steps; null while the size is unknown or nothing is downloading. */
  progress: number | null;
  /** The banner's close button was pressed for this version. The rail pill still offers the restart. */
  bannerDismissed: boolean;
  /** Background downloads of this version that failed; the first one is announced with the manual offer. */
  failures: number;
  /** When the last background download failed (ms epoch); gates automatic retries. */
  failedAt: number | null;
  /** Record a fresh offer; returns true when the UI should surface it (new version). */
  offer: (update: UpdateHandle, version: string, body: string) => boolean;
  dismissBanner: () => void;
};

/** Identifies the package a download belongs to; bumped whenever a different version is offered. */
let generation = 0;
/** The background download in flight, so concurrent asks share one fetch. */
let inflight: { handle: UpdateHandle; ticket: number; promise: Promise<boolean> } | null = null;
const ignore = () => undefined;

export const useDesktopUpdate = create<DesktopUpdateState>(set => ({
  update: null,
  version: "",
  body: "",
  phase: "offered",
  progress: null,
  bannerDismissed: false,
  failures: 0,
  failedAt: null,
  offer: (update, version, body): boolean => {
    const known = useDesktopUpdate.getState();
    if (known.update && known.version === version) {
      // The same package again (a focus/online re-check): keep the handle that may
      // already hold the downloaded bytes and drop the duplicate the check created.
      if (known.update !== update) void update.close().catch(ignore);
      return false;
    }
    // A different package: whatever the previous one staged is obsolete.
    generation += 1;
    void known.update?.close().catch(ignore);
    set({ update, version, body, phase: "offered", progress: null, bannerDismissed: false, failures: 0, failedAt: null });
    return true;
  },
  dismissBanner: () => set({ bannerDismissed: true }),
}));

/**
 * Fetch the offered package in the background so a restart can apply it.
 * Resolves `true` once the package is staged, `false` when there is nothing to
 * stage or the fetch failed — the manual download-and-install still works then.
 * Never rejects; concurrent calls share one download.
 */
export function stageDesktopUpdate(): Promise<boolean> {
  const state = useDesktopUpdate.getState();
  const { update } = state;
  if (!update) return Promise.resolve(false);
  if (state.phase === "ready" || state.phase === "installing") return Promise.resolve(true);
  if (inflight?.handle === update && inflight.ticket === generation) return inflight.promise;

  const ticket = generation;
  const record: { handle: UpdateHandle; ticket: number; promise: Promise<boolean> } = {
    handle: update,
    ticket,
    promise: Promise.resolve(false),
  };
  const run = async (): Promise<boolean> => {
    useDesktopUpdate.setState({ phase: "downloading", progress: null });
    let received = 0;
    let total: number | null = null;
    try {
      await update.download(event => {
        if (event.event === "Started") {
          received = 0;
          total = event.data.contentLength ?? null;
        } else if (event.event === "Progress") {
          received += event.data.chunkLength;
        } else {
          return;
        }
        const current = useDesktopUpdate.getState();
        if (current.update !== update || current.phase !== "downloading") return;
        const next = total ? Math.min(1, Math.floor((received / total) * 100) / 100) : null;
        if (next !== current.progress) useDesktopUpdate.setState({ progress: next });
      }, { timeout: STAGE_TIMEOUT_MS });
    } catch {
      if (inflight === record) inflight = null;
      if (ticket === generation && useDesktopUpdate.getState().update === update) {
        useDesktopUpdate.setState({
          phase: "failed",
          progress: null,
          failures: useDesktopUpdate.getState().failures + 1,
          failedAt: Date.now(),
        });
      }
      return false;
    }
    if (inflight === record) inflight = null;
    if (ticket !== generation || useDesktopUpdate.getState().update !== update) {
      // A newer version was offered while this was downloading: nobody will
      // install these bytes, so hand them back instead of holding them until exit.
      await update.close().catch(ignore);
      return false;
    }
    useDesktopUpdate.setState({ phase: "ready", progress: 1 });
    return true;
  };
  record.promise = run();
  inflight = record;
  return record.promise;
}

const failureText = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

/**
 * Apply the offered update, then relaunch. A staged package is installed as-is;
 * otherwise (后台下载 is off, or the background fetch failed) this is the
 * one-shot download-and-install with its progress toast. Ignored while one is
 * already running.
 */
export async function installDesktopUpdate(): Promise<void> {
  const state = useDesktopUpdate.getState();
  const { update } = state;
  if (!update || state.phase === "installing") return;
  if (state.phase === "downloading") {
    // Asked to restart while the fetch is still running: let it finish first.
    await stageDesktopUpdate();
    return installDesktopUpdate();
  }
  if (state.phase === "ready") {
    useDesktopUpdate.setState({ phase: "installing" });
    try {
      await update.install();
      const { relaunch } = await import("@tauri-apps/plugin-process");
      await relaunch();
    } catch (cause) {
      // The plugin only drops the staged bytes after a successful install, so
      // the restart can simply be pressed again.
      if (useDesktopUpdate.getState().update === update) useDesktopUpdate.setState({ phase: "ready" });
      gooeyToast.error("更新安装失败", {
        description: `${failureText(cause)}。可以再点一次「重启」；或在设置里打开发布页手动下载安装包。`,
        showTimestamp: false,
      });
    }
    return;
  }
  const previous = state.phase;
  // The banner belongs to a staged package; this path never shows it.
  useDesktopUpdate.setState({ phase: "installing", bannerDismissed: true, progress: null });
  try {
    const installation = update.downloadAndInstall();
    gooeyToast.promise(installation, {
      loading: "正在下载更新",
      success: "更新已安装，正在重启",
      error: cause => ({
        title: "更新安装失败",
        description: `${failureText(cause)}。多为网络/代理无法稳定下载 GitHub 更新包，可稍后重试；或在设置里打开发布页手动下载安装包。`,
        showTimestamp: false,
      }),
      showTimestamp: false,
    });
    await installation;
    const { relaunch } = await import("@tauri-apps/plugin-process");
    await relaunch();
  } catch {
    // gooeyToast.promise already surfaced the failure; keep the offer so the
    // sidebar button (or a later check) can retry.
    if (useDesktopUpdate.getState().update === update) useDesktopUpdate.setState({ phase: previous });
  }
}

const restartListeners = new Set<() => void>();

/**
 * Restart into the staged update from anywhere (rail pill, toast). Unlike
 * `installDesktopUpdate`, this goes through the banner host, which confirms
 * first while agent tasks are still running.
 */
export function requestUpdateRestart(): void {
  for (const listener of restartListeners) listener();
}

export function onUpdateRestartRequested(listener: () => void): () => void {
  restartListeners.add(listener);
  return () => {
    restartListeners.delete(listener);
  };
}
