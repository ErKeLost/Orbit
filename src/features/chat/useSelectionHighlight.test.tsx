import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { useSelectionHighlight } from "../../hooks/use-selection-highlight";

class FakeHighlight {
  ranges: Range[];
  constructor(...ranges: Range[]) {
    this.ranges = ranges;
  }
}

let host: HTMLDivElement;
let root: Root;
let highlights: Map<string, FakeHighlight>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  highlights = new Map();
  vi.stubGlobal("Highlight", FakeHighlight);
  vi.stubGlobal("CSS", { highlights });
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    cb(0);
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function Pane({ text, visible = true }: { text: string; visible?: boolean }) {
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  useSelectionHighlight(visible ? el : null);
  return <div ref={setEl}>{text}</div>;
}

test("attaches once scroller mounts and keeps highlight alive with multiple keep-alive panes", async () => {
  await act(async () => {
    root.render(
      <>
        <Pane text="Tab One" visible={false} />
        <Pane text="Tab Two" visible />
      </>,
    );
  });

  const panes = host.querySelectorAll("div");
  expect(panes[0].classList.contains("custom-selection-highlight")).toBe(false);
  expect(panes[1].classList.contains("custom-selection-highlight")).toBe(true);

  const range = document.createRange();
  range.selectNodeContents(panes[1].firstChild!);
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);

  await act(async () => {
    document.dispatchEvent(new Event("selectionchange"));
  });

  const active = highlights.get("chat-selection");
  expect(active).toBeDefined();
  expect(active?.ranges).toHaveLength(1);
});
