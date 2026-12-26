import { useEffect, useState } from "react";
import { useWorkspace } from "../lib/store";
import { installDesktopUpdate, onUpdateRestartRequested, useDesktopUpdate } from "../lib/desktop-update";
import { ConfirmDialog } from "../features/shell/ConfirmDialog";
import { LAYER } from "../shared/lib/layers";
import { GlassBackdrop } from "../shared/ui/GlassBackdrop";
import { CheckCircle, Loader, RefreshCw, X } from "../shared/ui/icons";

const runningSessionCount = () => useWorkspace.getState().liveSessions.filter(session => session.running).length;

/**
 * 「新版本就绪，重启打开」—— the pill that floats over the work area once a
 * background update is staged. It never restarts on its own: an agent task may
 * be mid-run, so the restart is always the user's click, confirmed first while
 * tasks are running. Closing the pill only hides it; the rail keeps offering the
 * restart. Also hosts restart requests coming from the rail pill and toasts.
 */
export function UpdateReadyBanner() {
  const phase = useDesktopUpdate(state => state.phase);
  const version = useDesktopUpdate(state => state.version);
  const offered = useDesktopUpdate(state => state.update !== null);
  const dismissed = useDesktopUpdate(state => state.bannerDismissed);
  const dismiss = useDesktopUpdate(state => state.dismissBanner);
  const [confirming, setConfirming] = useState(false);

  const restart = () => {
    if (useDesktopUpdate.getState().phase !== "ready") return;
    if (runningSessionCount() > 0) setConfirming(true);
    else void installDesktopUpdate();
  };

  useEffect(() => onUpdateRestartRequested(restart), []);

  const installing = phase === "installing";
  const visible = offered && !dismissed && (phase === "ready" || installing);
  if (!visible && !confirming) return null;

  return (
    <>
      {visible ? (
        <div
          role="status"
          aria-live="polite"
          data-update-ready-banner=""
          className="pointer-events-none absolute top-12 left-1/2 isolate w-max max-w-[calc(100%_-_2rem)] -translate-x-1/2"
          style={{ zIndex: LAYER.floating }}
        >
          <section className="pointer-events-auto relative isolate flex items-center overflow-hidden rounded-full border border-stroke text-ink-1 shadow-xl">
            <GlassBackdrop className="popover-backdrop" />
            <div className="update-ready-banner-content relative z-[1] flex min-w-0 items-center gap-3 py-1.5 pr-1.5 pl-3.5">
              <CheckCircle className="size-4 shrink-0 text-positive" strokeWidth={1.75} />
              <p className="min-w-0 truncate text-ui font-medium">
                {installing ? "正在安装更新，即将重启" : `新版本 ${version} 已就绪，重启打开`}
              </p>
              <button
                type="button"
                disabled={installing}
                onClick={restart}
                className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full bg-ink-1 px-3 text-xs font-medium whitespace-nowrap text-surface-canvas transition-[opacity,transform] duration-150 hover:opacity-90 active:scale-[0.98] disabled:pointer-events-none disabled:opacity-45"
              >
                {installing ? <Loader className="size-3 animate-spin" /> : <RefreshCw className="size-3" strokeWidth={1.75} />}
                {installing ? "正在重启" : "重启"}
              </button>
              {installing ? null : (
                <button
                  type="button"
                  aria-label="关闭更新提示"
                  title="稍后重启"
                  onClick={dismiss}
                  className="grid size-6 shrink-0 place-items-center rounded-full text-ink-3 transition-colors duration-150 hover:bg-fill-strong hover:text-ink-1"
                >
                  <X className="size-3.5" strokeWidth={1.75} />
                </button>
              )}
            </div>
          </section>
        </div>
      ) : null}
      {confirming ? (
        <ConfirmDialog
          title="重启以完成更新？"
          confirmLabel="重启"
          onCancel={() => setConfirming(false)}
          onConfirm={() => {
            setConfirming(false);
            void installDesktopUpdate();
          }}
        >
          还有 {runningSessionCount()} 个任务正在运行，重启 Orbit 会中断它们。更新已经下载好，重启后就是新版本。
        </ConfirmDialog>
      ) : null}
    </>
  );
}
