// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { PaneSash } from "./PaneChrome";
import type { LayoutSash } from "./paneLayout";

let host: HTMLDivElement;
let root: Root;
let container: HTMLDivElement;

const rowSash: LayoutSash = {
  splitId: "split",
  index: 0,
  dir: "right",
  group: { x: 0, y: 0, w: 1, h: 1 },
  sizes: [0.5, 0.5],
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.body.style.cursor = "";
  container = document.body.appendChild(document.createElement("div"));
  vi.spyOn(container, "getBoundingClientRect").mockReturnValue({
    left: 0,
    top: 0,
    width: 1000,
    height: 800,
    right: 1000,
    bottom: 800,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  } as DOMRect);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  container.remove();
  document.body.style.cursor = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function renderSash(sash: LayoutSash = rowSash, onCommit = vi.fn()) {
  await act(async () => {
    root.render(
      <PaneSash
        sash={sash}
        containerRef={{ current: container }}
        onPreview={vi.fn()}
        onCommit={onCommit}
        onCancel={vi.fn()}
      />,
    );
  });
  const handle = host.querySelector<HTMLElement>('[role="separator"] > div')!;
  // happy-dom 没有 pointer capture；换成记录桩，让 Sash 走完整的按下 / 松开流程。
  handle.setPointerCapture = vi.fn();
  handle.releasePointerCapture = vi.fn();
  handle.hasPointerCapture = () => false;
  return { handle, onCommit };
}

function pointer(type: string, target: EventTarget, x: number, pointerId = 1) {
  target.dispatchEvent(
    Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
      button: 0,
      pointerId,
      clientX: x,
      clientY: x,
    }),
  );
}

describe("PaneSash body cursor", () => {
  test("拖分隔条时 body 是 col-resize，松手后还回原值，不留 grabbing 小手", async () => {
    const { handle, onCommit } = await renderSash();

    await act(async () => pointer("pointerdown", handle, 500));
    expect(document.body.style.cursor).toBe("col-resize");

    await act(async () => pointer("pointermove", window, 650));
    expect(document.body.style.cursor).toBe("col-resize");

    await act(async () => pointer("pointerup", window, 650));
    expect(document.body.style.cursor).toBe("");
    expect(onCommit).toHaveBeenCalledWith(0.65);
  });

  test("Esc 取消也不把 cursor 留在 body 上", async () => {
    const { handle } = await renderSash();

    await act(async () => pointer("pointerdown", handle, 500));
    await act(async () => {
      window.dispatchEvent(Object.assign(new Event("keydown", { cancelable: true }), { key: "Escape" }));
    });
    expect(document.body.style.cursor).toBe("");
  });

  test("松手时保留拖动前 body 上已有的 cursor", async () => {
    document.body.style.cursor = "grabbing";
    const { handle } = await renderSash();

    await act(async () => pointer("pointerdown", handle, 500));
    await act(async () => pointer("pointerup", window, 500));
    // 只还原拖动前真正存在的值；普通拖动（之前为空）不会被写成 grabbing。
    expect(document.body.style.cursor).toBe("grabbing");
  });

  test("上下分隔用 row-resize，松手后同样清空", async () => {
    const { handle } = await renderSash({ ...rowSash, dir: "down" });

    await act(async () => pointer("pointerdown", handle, 400));
    expect(document.body.style.cursor).toBe("row-resize");
    await act(async () => pointer("pointerup", window, 400));
    expect(document.body.style.cursor).toBe("");
  });
});
