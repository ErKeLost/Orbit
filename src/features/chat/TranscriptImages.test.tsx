import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { invoke } from "../../lib/native";
import { TranscriptGroupView } from "./Transcript";

vi.mock("../../lib/native", () => ({ invoke: vi.fn() }));

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMB/aaT9FoAAAAASUVORK5CYII=";

test("opens the selected chat attachment at full size and restores focus on Escape", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const session = "/fixtures/chat.jsonl";
  const saved = { session, at: 123, ordinal: 1 };
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command === "session_image") return { mimeType: "image/png", data: png };
    throw new Error("Asset file unavailable");
  });
  try {
    const content = [
      { type: "image", url: "https://example.invalid/first.png" },
      { type: "image", ...saved },
    ];
    await act(async () => root.render(<TranscriptGroupView
      group={{ id: "prompt", items: [{ id: "prompt", message: { role: "user", content } }] }}
      tools={{}}
      streaming={false}
    />));
    const thumbnails = host.querySelectorAll<HTMLButtonElement>('button[aria-label="预览附件图片"]');
    expect(thumbnails).toHaveLength(2);
    const selected = thumbnails[1];
    selected.focus();
    await act(async () => selected.click());

    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-modal="true"]');
    expect(dialog?.querySelector("img")?.getAttribute("src")).toBe(`data:image/png;base64,${png}`);
    const close = dialog?.querySelector("button");
    expect(document.activeElement).toBe(close);
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "+" })));
    expect(dialog?.textContent).toContain("140%");
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
    expect(document.body.contains(dialog)).toBe(false);
    expect(document.activeElement).toBe(selected);

    await act(async () => thumbnails[0].click());
    const reopened = document.querySelector('[role="dialog"][aria-modal="true"]');
    expect(reopened?.querySelector("img")?.getAttribute("src")).toBe(content[0].url);
    await act(async () => reopened?.querySelector("button")?.click());
    expect(document.body.contains(reopened)).toBe(false);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.resetAllMocks();
    vi.unstubAllGlobals();
  }
});
