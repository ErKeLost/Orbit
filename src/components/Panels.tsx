import { lazy, Suspense, type ReactElement } from "react";
import { type Panel as PanelName } from "../lib/store";
import { useLockOverscroll } from "../shared/hooks/useLockOverscroll";

import { AutomationsView, DesktopCompanionPage, DingtalkView, DouyinView, InboxView, SearchView, SettingsView } from "../features/shell/lazySurfaces";
import { ErrorBoundary } from "../shared/ui/ErrorBoundary";

const CommandsPanel = lazy(() => import("./panels/CommandsPanel").then((module) => ({ default: module.CommandsPanel })));
const MobileAccessPanel = lazy(() => import("./panels/MobileAccessPanel").then((module) => ({ default: module.MobileAccessPanel })));
const NotesPanel = lazy(() => import("./panels/NotesPanel").then((module) => ({ default: module.NotesPanel })));
const ArtifactsPanel = lazy(() => import("./panels/ArtifactsPanel").then((module) => ({ default: module.ArtifactsPanel })));
const PiToolsPage = lazy(() => import("../features/settings/pages/PiToolsPage").then((module) => ({ default: module.PiToolsPage })));
const SessionsPage = lazy(() => import("../features/settings/pages/SessionsPage").then((module) => ({ default: module.SessionsPage })));
const TreePanel = lazy(() => import("./panels/TreePanel").then((module) => ({ default: module.TreePanel })));
const ChangesPanel = lazy(() => import("./panels/ChangesPanel").then((module) => ({ default: module.ChangesPanel })));
const IntelligentUIGallery = lazy(() => import("../features/iui/gallery/IntelligentUIGallery").then((module) => ({ default: module.IntelligentUIGallery })));

/** Full-page routes occupy the same surface on either side of the layout breakpoint. */
export const fullPagePanels: Partial<Record<PanelName, { title: string; view: ReactElement }>> = {
  settings: { title: "设置", view: <SettingsView /> },
  inbox: { title: "收件箱", view: <ErrorBoundary key="inbox" label="收件箱"><InboxView /></ErrorBoundary> },
  search: { title: "搜索", view: <SearchView /> },
  automations: { title: "自动化", view: <AutomationsView /> },
  "desktop-companion": { title: "桌面操控", view: <ErrorBoundary key="desktop-companion" label="桌面操控"><DesktopCompanionPage /></ErrorBoundary> },
  dingtalk: { title: "钉钉", view: <ErrorBoundary key="dingtalk" label="钉钉"><DingtalkView /></ErrorBoundary> },
  douyin: { title: "抖音", view: <ErrorBoundary key="douyin" label="抖音"><DouyinView /></ErrorBoundary> },
};

function panelComponent(panel: PanelName) {
  if (panel === "commands") return <CommandsPanel />;
  if (panel === "mobile-access") return <MobileAccessPanel />;
  if (panel === "notes") return <NotesPanel />;
  if (panel === "artifacts") return <ArtifactsPanel />;
  if (panel === "pi-tools") return <PiToolsPage />;
  if (panel === "sessions") return <SessionsPage />;
  if (panel === "tree") return <TreePanel />;
  if (panel === "changes") return <ChangesPanel />;
  if (panel === "iui-gallery") return <IntelligentUIGallery />;
  return null;
}

/** A full-page Orbit surface opened from the project rail. */
export function Panel({ panel }: { panel: PanelName }) {
  const lockOverscroll = useLockOverscroll<HTMLDivElement>();
  const content = panelComponent(panel);
  if (!content) return null;
  // Notes is a two-pane surface with its own scrolling; it wants the full
  // bleed instead of the constrained settings column.
  const fullBleed = panel === "notes" || panel === "artifacts" || panel === "iui-gallery";
  return (
    <div ref={lockOverscroll} className={fullBleed ? "flex min-h-0 flex-1 flex-col" : "min-h-0 flex-1 overflow-y-auto overscroll-none"}>
      {fullBleed ? (
        // 整页面板是 lazy chunk：fallback 必须是块占位，不能是 null——null 会让这块
        // 在 chunk 到达前塌成背景色，切页面时看起来像"闪了一下黑"。
        <Suspense fallback={<div className="min-h-0 flex-1" />}>{content}</Suspense>
      ) : (
        <section className="panel-surface">
          <Suspense fallback={null}>{content}</Suspense>
        </section>
      )}
    </div>
  );
}
