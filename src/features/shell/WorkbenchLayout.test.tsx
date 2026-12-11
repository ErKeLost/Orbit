// @vitest-environment happy-dom
import { memo } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { stableHandlerFor } from "../../shared/lib/drag";
import { defaultWorkbenchLayout } from "./shellModel";
import {
  newWorkspaceTab,
  STAGE_PANE_ID,
  useShell,
  WORKBENCH_PANELS,
} from "./shellStore";
import { openArtifactPanel } from "../artifacts/ui/openArtifact";
import { WorkbenchLayout, type BrowserSashGutter } from "./WorkbenchLayout";

let host: HTMLDivElement;
let root: Root;
let latestBrowserGutter: BrowserSashGutter | null = null;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  latestBrowserGutter = null;
  const ws1 = newWorkspaceTab("/repo/a", "c1");
  const ws2 = newWorkspaceTab("/repo/a", "c2");
  useShell.setState({
    workspaces: [ws1, ws2],
    activeWorkspaceId: ws1.id,
    activeByProject: {},
    workbenchLayout: defaultWorkbenchLayout("bottom"),
    inspectorOpen: false,
    inspectorTab: "explorer",
    inspectorArtifact: null,
    terminalOpen: false,
    terminalPosition: "bottom",
    browserTabs: [],
    browserActiveBySession: {},
    browserOpen: false,
    browserAutoReveal: true,
    browserPip: null,
  });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function renderWorkbench() {
  await act(async () => {
    root.render(
      <WorkbenchLayout
        visible
        paneDrag={null}
        onPaneDragStart={() => () => undefined}
        renderStage={({ workbenchSplit }) => (
          <div data-testid="stage-slot" data-split={String(workbenchSplit)} />
        )}
        renderInspector={({ showGrip }) => (
          <div data-testid="inspector-slot" data-grip={String(showGrip)} />
        )}
        renderTerminal={({ showGrip }) => (
          <div data-testid="terminal-slot" data-grip={String(showGrip)} />
        )}
        renderArtifact={({ showGrip }) => (
          <div data-testid="artifact-slot" data-grip={String(showGrip)} />
        )}
        renderBrowser={({ showGrip, gutter }) => {
          latestBrowserGutter = gutter;
          return <div data-testid="browser-slot" data-grip={String(showGrip)} />;
        }}
      />,
    );
  });
}

function leafEl(id: string) {
  return host.querySelector<HTMLElement>(`[data-workbench-leaf="${id}"]`)!;
}

function pct(value: string) {
  return Number.parseFloat(value.replace("%", ""));
}

describe("WorkbenchLayout 统一面板布局与拖拽", () => {
  test("所有面板常驻挂载（收起时仅 hidden 不卸载），只有单面板时不显示拖拽把手", async () => {
    await renderWorkbench();

    expect(leafEl(STAGE_PANE_ID).style.width).toBe("100%");
    expect(leafEl(STAGE_PANE_ID).style.height).toBe("100%");
    expect(host.querySelector('[data-testid="stage-slot"]')?.getAttribute("data-split")).toBe("false");

    // 四个外围面板均已常驻在 DOM 中，仅通过 hidden 隐藏以保活内部实例
    for (const kind of ["inspector", "terminal", "artifact", "browser"] as const) {
      const el = leafEl(WORKBENCH_PANELS[kind].id);
      expect(el).not.toBeNull();
      expect(el.hidden).toBe(true);
    }
    expect(host.querySelectorAll('[role="separator"]')).toHaveLength(0);
  });

  test("打开产物面板不再顶替文件树检视栏，两者并排共存且独立控制", async () => {
    await renderWorkbench();

    await act(async () => {
      useShell.getState().openWorkbenchPanel("inspector");
      openArtifactPanel("report-1");
    });

    const inspector = leafEl(WORKBENCH_PANELS.inspector.id);
    const artifact = leafEl(WORKBENCH_PANELS.artifact.id);
    expect(inspector.hidden).toBe(false);
    expect(artifact.hidden).toBe(false);
    expect(host.querySelector('[data-testid="inspector-slot"]')?.getAttribute("data-grip")).toBe("true");
    expect(host.querySelector('[data-testid="artifact-slot"]')?.getAttribute("data-grip")).toBe("true");
    expect(host.querySelectorAll('[role="separator"]')).toHaveLength(2);

    await act(async () => useShell.getState().closeWorkbenchPanel("artifact"));
    expect(artifact.hidden).toBe(true);
    expect(inspector.hidden).toBe(false);
  });

  test("支持任意面板四边自由拖拽换位，收起再打开保留停靠位置与比例，切会话 Tab 布局保持稳定", async () => {
    await renderWorkbench();

    // 打开文件树与终端
    await act(async () => {
      useShell.getState().toggleWorkbenchPanel("inspector");
      useShell.getState().toggleWorkbenchPanel("terminal");
    });

    // 1. 将文件树拖到主舞台左侧（占比按预设 ~22%，不会变成 50%）
    await act(async () => {
      useShell.getState().movePane(WORKBENCH_PANELS.inspector.id, "chat", "left");
    });
    expect(pct(leafEl(WORKBENCH_PANELS.inspector.id).style.left)).toBeCloseTo(0, 2);
    expect(pct(leafEl(WORKBENCH_PANELS.inspector.id).style.width)).toBeCloseTo(22, 1);
    expect(pct(leafEl(STAGE_PANE_ID).style.left)).toBeCloseTo(22, 1);

    // 2. 将终端拖到文件树下方，形成左侧上下分屏（左上文件树 + 左下终端，右侧整块给主舞台）
    await act(async () => {
      useShell.getState().movePane(WORKBENCH_PANELS.terminal.id, WORKBENCH_PANELS.inspector.id, "bottom");
    });
    expect(pct(leafEl(WORKBENCH_PANELS.inspector.id).style.height)).toBeCloseTo(50, 1);
    expect(pct(leafEl(WORKBENCH_PANELS.terminal.id).style.top)).toBeCloseTo(50, 1);
    expect(pct(leafEl(WORKBENCH_PANELS.terminal.id).style.height)).toBeCloseTo(50, 1);
    expect(pct(leafEl(STAGE_PANE_ID).style.height)).toBeCloseTo(100, 1);

    // 3. 收起终端后再重新打开，仍在文件树下方原位恢复，且 DOM 节点同一实例未卸载
    const terminalNodeBefore = host.querySelector('[data-testid="terminal-slot"]');
    await act(async () => useShell.getState().toggleWorkbenchPanel("terminal"));
    expect(leafEl(WORKBENCH_PANELS.terminal.id).hidden).toBe(true);
    expect(pct(leafEl(WORKBENCH_PANELS.inspector.id).style.height)).toBeCloseTo(100, 1);

    await act(async () => useShell.getState().toggleWorkbenchPanel("terminal"));
    expect(leafEl(WORKBENCH_PANELS.terminal.id).hidden).toBe(false);
    expect(pct(leafEl(WORKBENCH_PANELS.terminal.id).style.top)).toBeCloseTo(50, 1);
    expect(host.querySelector('[data-testid="terminal-slot"]')).toBe(terminalNodeBefore);

    // 4. 切换到第二个会话 Tab，外围面板布局完全保持不变
    const secondTab = useShell.getState().workspaces[1]!;
    await act(async () => useShell.getState().activateWorkspace(secondTab.id));
    expect(pct(leafEl(WORKBENCH_PANELS.inspector.id).style.left)).toBeCloseTo(0, 2);
    expect(pct(leafEl(WORKBENCH_PANELS.terminal.id).style.top)).toBeCloseTo(50, 1);
  });

  test("存在隐藏兄弟面板时拖拽与双击重置分割线比例精确映射，且浏览器按相邻边自动留出原生视图热区", async () => {
    await renderWorkbench();

    await act(async () => {
      useShell.getState().openWorkbenchPanel("inspector");
      useShell.getState().openBrowser("https://orbit.example");
    });

    // 默认树中 browser 在最右侧（左侧紧邻 inspector 分割线，右侧和底侧贴窗口外沿）
    expect(latestBrowserGutter).toEqual({ left: true, right: false, bottom: false });

    // 把 browser 拖到主舞台与 inspector 中间：左右两侧都接壤分割线
    await act(async () => {
      useShell.getState().movePane(WORKBENCH_PANELS.browser.id, WORKBENCH_PANELS.inspector.id, "left");
    });
    expect(latestBrowserGutter).toEqual({ left: true, right: true, bottom: false });

    // 关闭 browser（此时 wb-root 里仍有隐藏的 artifact 与 browser），调整 stage 与 inspector 之间的分割线到 70%
    await act(async () => useShell.getState().closeWorkbenchPanel("browser"));
    await act(async () => {
      useShell.getState().setWorkbenchSplitRatio("wb-root", 0, 0.7);
    });
    expect(pct(leafEl(STAGE_PANE_ID).style.width)).toBeCloseTo(70, 2);
    expect(pct(leafEl(WORKBENCH_PANELS.inspector.id).style.width)).toBeCloseTo(30, 2);

    // 双击重置恢复默认权重比例（1 : 0.26）
    await act(async () => {
      useShell.getState().resetWorkbenchSplitRatio("wb-root", 0);
    });
    expect(pct(leafEl(STAGE_PANE_ID).style.width)).toBeCloseTo((1 / 1.26) * 100, 1);
  });

  test("拖拽换位只重画框架：落点和透明度跟手画，面板内容不跟 paneDrag 重渲", async () => {
    // 壳层（App.tsx 的 WorkArea）把 paneDrag 放在自己的 state 里，落点一变整棵壳层重渲。
    // 这里按它的方式挂载：render props 每次都是新函数，handler 工厂按面板缓存闭包。
    // 每个面板内容都是一个 memo 过的计数组件：props 没变就该一次都不多渲。
    const renders: Record<string, number> = {};
    const slot = (kind: string) =>
      memo(function Slot(_props: { showGrip?: boolean; gutter?: BrowserSashGutter; onPaneDragStart?: () => void }) {
        renders[kind] = (renders[kind] ?? 0) + 1;
        return <div data-testid={`${kind}-slot`} />;
      });
    const slots = { stage: slot("stage"), inspector: slot("inspector"), terminal: slot("terminal"), artifact: slot("artifact"), browser: slot("browser") };
    const once = { stage: 1, inspector: 1, terminal: 1, artifact: 1, browser: 1 };
    const onPaneDragStart = stableHandlerFor((_fromId: string) => () => undefined);
    const mount = (paneDrag: Parameters<typeof WorkbenchLayout>[0]["paneDrag"], factory = onPaneDragStart) =>
      act(async () => {
        root.render(
          <WorkbenchLayout
            visible
            paneDrag={paneDrag}
            onPaneDragStart={factory}
            renderStage={({ workbenchSplit }) => (
              <div data-testid="stage-wrap" data-split={String(workbenchSplit)}><slots.stage /></div>
            )}
            renderInspector={(props) => <div><slots.inspector {...props} /></div>}
            renderTerminal={(props) => <div><slots.terminal {...props} /></div>}
            renderArtifact={(props) => <div><slots.artifact {...props} /></div>}
            renderBrowser={(props) => <div><slots.browser {...props} /></div>}
          />,
        );
      });

    await act(async () => {
      useShell.getState().toggleWorkbenchPanel("inspector");
      useShell.getState().toggleWorkbenchPanel("terminal");
    });
    await mount(null);
    expect(renders).toEqual(once);

    // 终端拖过舞台：左右两边各停一下，再拖到检视栏下边。
    await mount({ fromId: WORKBENCH_PANELS.terminal.id, overId: STAGE_PANE_ID, edge: "left" });
    expect(leafEl(WORKBENCH_PANELS.terminal.id).className).toContain("opacity-60");
    expect(leafEl(STAGE_PANE_ID).querySelector("[data-pane-drop-hint]")).not.toBeNull();
    await mount({ fromId: WORKBENCH_PANELS.terminal.id, overId: STAGE_PANE_ID, edge: "right" });
    await mount({ fromId: WORKBENCH_PANELS.terminal.id, overId: WORKBENCH_PANELS.inspector.id, edge: "bottom" });
    expect(leafEl(WORKBENCH_PANELS.terminal.id).className).toContain("opacity-60");
    expect(leafEl(WORKBENCH_PANELS.inspector.id).querySelector("[data-pane-drop-hint]")).not.toBeNull();
    expect(leafEl(STAGE_PANE_ID).querySelector("[data-pane-drop-hint]")).toBeNull();
    expect(leafEl(STAGE_PANE_ID).className).not.toContain("opacity-60");
    // 框架确实在跟手画，内容一次都没重渲。
    expect(renders).toEqual(once);

    // 反过来：工厂换成每次都 new 闭包的写法（WorkArea 以前的样子），memo 就被打破了。
    await mount(null, (fromId: string) => () => fromId);
    expect(renders).toEqual({ ...once, inspector: 2, terminal: 2, artifact: 2, browser: 2 });
  });
});
