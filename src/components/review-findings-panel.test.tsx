import { beforeEach, expect, test, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";

/**
 * The findings panel is the visible half of the review contract: severities
 * grouped, Important preselected, Pre-existing deliberately not selected (it is
 * a real bug, but not this change's job), and the selection handed to the fix
 * loop verbatim.
 */

import { ReviewFindingsPanel } from "../features/inbox/ui/ReviewFindingsPanel";
import type { ReviewReport } from "../features/inbox/model/reviewFindings";

const report: ReviewReport = {
  summary: "有一处竞态，修掉即可合并",
  findings: [
    { severity: "nit", file: "src/c.ts", line: 9, issue: "命名不一致", why: "项目内同类函数都用动词", impact: "可读性", fix: "重命名" },
    { severity: "important", file: "src/a.ts", line: 42, issue: "Token 刷新与登出竞态", why: "两个 await 之间 logout 已清空 session", impact: "旧会话仍然有效", fix: "加锁并检查句柄" },
    { severity: "pre-existing", file: "src/b.ts", line: 7, issue: "旧的解析崩溃", why: "本次未改这段", impact: "历史问题", fix: "另开 PR" },
  ],
};

async function render(node: React.ReactNode) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(node);
  });
  return host;
}

beforeEach(() => {
  document.body.innerHTML = "";
});

test("groups severities and preselects only Important", async () => {
  const onFix = vi.fn();
  const host = await render(<ReviewFindingsPanel report={report} onFix={onFix} />);
  const text = host.textContent ?? "";
  expect(text).toContain("Important 1");
  expect(text).toContain("Pre-existing 1");
  expect(text).toContain("Nit 1");
  expect(text).toContain("src/a.ts:42");

  const boxes = [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
  expect(boxes).toHaveLength(3);
  expect(boxes.filter((box) => box.checked)).toHaveLength(1);

  const fix = [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("修复选中")) as HTMLElement;
  expect(fix.textContent).toContain("（1）");
  await act(async () => {
    fix.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  expect(onFix).toHaveBeenCalledTimes(1);
  const selected = onFix.mock.calls[0]?.[0] as { file: string }[];
  expect(selected.map((finding) => finding.file)).toEqual(["src/a.ts"]);
});

test("selecting a nit adds it to the fix request", async () => {
  const onFix = vi.fn();
  const host = await render(<ReviewFindingsPanel report={report} onFix={onFix} />);
  const boxes = [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
  // Sorted order is Important, Pre-existing, Nit.
  await act(async () => {
    boxes[2]!.click();
  });
  const fix = [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("修复选中")) as HTMLElement;
  expect(fix.textContent).toContain("（2）");
});

test("a clean review says so instead of showing an empty table", async () => {
  const host = await render(<ReviewFindingsPanel report={{ summary: "没有发现问题", findings: [] }} />);
  expect(host.textContent).toContain("没有可执行的问题");
  expect(host.textContent).toContain("没有发现问题");
});

test("the why trail is available but collapsed", async () => {
  const host = await render(<ReviewFindingsPanel report={report} />);
  const details = host.querySelectorAll("details");
  expect(details.length).toBe(3);
  expect(details[0]?.open).toBe(false);
  expect(details[0]?.textContent).toContain("为什么这样判断");
});
