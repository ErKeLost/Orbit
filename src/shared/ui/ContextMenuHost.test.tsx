import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Markdown } from "../../components/Markdown";
import { newWorkspaceTab, useShell } from "../../features/shell/shellStore";
import { useWorkspace } from "../../lib/store";
import { closeContextImage, closeContextMenu, normalizeMenuEntries } from "./contextMenu";
import { ContextMenuHost } from "./ContextMenuHost";

let host: HTMLDivElement;
let root: Root;
let clipboardText = "";

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  clipboardText = "";
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: vi.fn(async (text: string) => {
        clipboardText = text;
      }),
      readText: vi.fn(async () => clipboardText),
    },
  });
  const workspace = newWorkspaceTab("/repo", "c1");
  useShell.setState({
    workspaces: [workspace],
    activeWorkspaceId: workspace.id,
    activeByProject: {},
    browserTabs: [],
    browserActiveBySession: {},
    browserOpen: false,
  });
  useWorkspace.setState({ cwd: "/repo" });
  closeContextMenu();
  closeContextImage();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  closeContextMenu();
  closeContextImage();
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function rightClick(element: Element) {
  return act(async () => {
    element.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 120, clientY: 80 }),
    );
  });
}

function menuItems(): HTMLButtonElement[] {
  return Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menu"] [role="menuitem"]'));
}

function menuLabels(): string[] {
  return menuItems().map((el) => el.textContent?.trim() ?? "");
}

describe("ContextMenuHost and Markdown context menus", () => {
  test("normalizeMenuEntries strips leading, trailing, and duplicate separators", () => {
    const items = normalizeMenuEntries([
      { type: "separator" },
      { label: "A", onSelect: () => {} },
      { type: "separator" },
      { type: "separator" },
      { label: "B", onSelect: () => {} },
      { type: "separator" },
    ]);
    expect(items.map((item) => item.type ?? item.label)).toEqual(["A", "separator", "B"]);
  });

  test("right-clicking a Markdown external link offers copy link and open actions", async () => {
    await act(async () => {
      root.render(
        <>
          <ContextMenuHost />
          <Markdown content="访问 [Antigravity](https://antigravity.google/docs)" links="panel" />
        </>,
      );
    });
    const anchor = host.querySelector("a")!;
    await rightClick(anchor);

    const labels = menuLabels();
    expect(labels).toContain("在右侧浏览器中打开");
    expect(labels).toContain("在系统浏览器中打开");
    expect(labels).toContain("复制链接地址");
    expect(labels).toContain("复制链接文字");
    expect(labels).toContain("复制 Markdown 链接");

    const copyLinkBtn = menuItems().find((el) => el.textContent?.includes("复制链接地址"))!;
    await act(async () => copyLinkBtn.click());
    expect(clipboardText).toBe("https://antigravity.google/docs");
    expect(document.querySelector('[role="menu"]')).toBeNull();

    // Right-click again and copy Markdown link
    await rightClick(anchor);
    const copyMdLinkBtn = menuItems().find((el) => el.textContent?.includes("复制 Markdown 链接"))!;
    await act(async () => copyMdLinkBtn.click());
    expect(clipboardText).toBe("[Antigravity](https://antigravity.google/docs)");
  });

  test("right-clicking a Markdown file link offers path copy and editor open", async () => {
    await act(async () => {
      root.render(
        <>
          <ContextMenuHost />
          <Markdown content="查看 [App](src/App.tsx#L42)" links="panel" />
        </>,
      );
    });
    const chip = host.querySelector("a.md-file-chip")!;
    await rightClick(chip);

    const labels = menuLabels();
    expect(labels).toContain("在编辑器中打开");
    expect(labels).toContain("复制完整路径");
    expect(labels).toContain("复制相对路径");
    expect(labels).toContain("复制路径与行号");

    const copyLoc = menuItems().find((el) => el.textContent?.includes("复制路径与行号"))!;
    await act(async () => copyLoc.click());
    expect(clipboardText).toBe("src/App.tsx:42");
  });

  test("right-clicking a Markdown code block copies raw code and fenced markdown", async () => {
    await act(async () => {
      root.render(
        <>
          <ContextMenuHost />
          <Markdown content={"```ts\nconst answer = 42;\n```"} links="panel" />
        </>,
      );
    });
    const codeShell = host.querySelector(".markdown-code-shell")!;
    await rightClick(codeShell);

    const labels = menuLabels();
    expect(labels).toContain("复制代码块");
    expect(labels).toContain("以 Markdown 围栏复制");
    expect(labels).toContain("引用代码到对话");

    const copyCode = menuItems().find((el) => el.textContent?.includes("复制代码块"))!;
    await act(async () => copyCode.click());
    expect(clipboardText).toBe("const answer = 42;");

    await rightClick(codeShell);
    const copyFence = menuItems().find((el) => el.textContent?.includes("以 Markdown 围栏复制"))!;
    await act(async () => copyFence.click());
    expect(clipboardText).toBe("```ts\nconst answer = 42;\n```");
  });

  test("right-clicking a Markdown table cell copies cell, row, Markdown, and TSV", async () => {
    await act(async () => {
      root.render(
        <>
          <ContextMenuHost />
          <Markdown content={"| Name | Score |\n| --- | --- |\n| Orbit | 100 |"} links="panel" />
        </>,
      );
    });
    const cell = host.querySelector("tbody td")!;
    await rightClick(cell);

    const labels = menuLabels();
    expect(labels).toContain("复制单元格");
    expect(labels).toContain("复制整行");
    expect(labels).toContain("复制表格为 Markdown");
    expect(labels).toContain("复制表格为 TSV（Excel）");

    const copyCell = menuItems().find((el) => el.textContent?.includes("复制单元格"))!;
    await act(async () => copyCell.click());
    expect(clipboardText).toBe("Orbit");

    await rightClick(cell);
    const copyTsv = menuItems().find((el) => el.textContent?.includes("复制表格为 TSV（Excel）"))!;
    await act(async () => copyTsv.click());
    expect(clipboardText).toBe("Name\tScore\nOrbit\t100");
  });

  test("global fallback opens an editable menu on textarea and pastes clipboard text", async () => {
    await act(async () => {
      root.render(
        <>
          <ContextMenuHost />
          <textarea defaultValue="hello world" />
        </>,
      );
    });
    const textarea = host.querySelector("textarea")!;
    textarea.setSelectionRange(6, 11);
    await rightClick(textarea);

    const labels = menuLabels();
    expect(labels.some((l) => l.startsWith("剪切"))).toBe(true);
    expect(labels.some((l) => l.startsWith("复制"))).toBe(true);
    expect(labels.some((l) => l.startsWith("粘贴"))).toBe(true);
    expect(labels.some((l) => l.startsWith("全选"))).toBe(true);

    const cutBtn = menuItems().find((el) => el.textContent?.startsWith("剪切"))!;
    await act(async () => cutBtn.click());
    expect(clipboardText).toBe("world");
    expect(textarea.value).toBe("hello ");
  });
});
