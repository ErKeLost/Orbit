import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import type { DingtalkBinding, DingtalkTeamFact, DingtalkTeamFactUpsert } from "../../lib/dingtalk";
import { useWorkspace } from "../../lib/store";
import { TeamFactsPanel } from "./TeamFactsPanel";

const api = vi.hoisted(() => ({
  list: vi.fn(),
  upsert: vi.fn(),
  remove: vi.fn(),
}));

vi.mock("../../lib/dingtalk", async (original) => ({
  ...await original<typeof import("../../lib/dingtalk")>(),
  dingtalkListTeamFacts: api.list,
  dingtalkUpsertTeamFact: api.upsert,
  dingtalkRemoveTeamFact: api.remove,
}));

const binding: DingtalkBinding = {
  id: "b-1",
  conversationId: "cid-1",
  title: "研发大群",
  cwd: "/repo/app",
  enabled: true,
  mode: "",
  permission: "readonly",
  allowedSenders: [],
  allowCode: false,
  sessionPath: "",
};

const cleanupTasks: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanupTasks.length) await cleanupTasks.pop()?.();
  vi.clearAllMocks();
});

async function flush() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

test("TeamFactsPanel lists, adds, edits and removes L2 team facts", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let stored: DingtalkTeamFact[] = [
    {
      id: "f-0",
      conversationId: "cid-1",
      category: "release_branch",
      key: "4.35",
      value: "本周封版分支",
      branch: "release/4.35",
      revision: 1,
      authority: "lead",
      updatedAt: Date.now(),
    },
  ];
  api.list.mockImplementation(async () => [...stored]);
  api.upsert.mockImplementation(async (_bindingId: string, fact: DingtalkTeamFactUpsert) => {
    const existing = stored.find((item) => item.category === fact.category && item.key === fact.key);
    const next: DingtalkTeamFact = {
      id: existing?.id ?? `f-${stored.length + 1}`,
      conversationId: fact.projectWide ? "*" : "cid-1",
      category: fact.category,
      key: fact.key,
      value: fact.value,
      branch: fact.branch,
      revision: (existing?.revision ?? 0) + 1,
      previousValue: existing?.value,
      authority: "owner",
      updatedAt: Date.now(),
    };
    stored = [...stored.filter((item) => item.id !== next.id), next];
    return next;
  });
  api.remove.mockImplementation(async (id: string) => {
    stored = stored.filter((item) => item.id !== id);
    return { removed: true };
  });

  const previousTarget = useWorkspace.getState().runtimeTarget;
  useWorkspace.getState().set({ runtimeTarget: "desktop" });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  cleanupTasks.push(async () => {
    await act(async () => root.unmount());
    host.remove();
    useWorkspace.getState().set({ runtimeTarget: previousTarget });
    vi.unstubAllGlobals();
  });

  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <TeamFactsPanel binding={binding} />
    </QueryClientProvider>,
  ));
  await flush();

  const toggle = [...host.querySelectorAll("button[aria-expanded]")].find((el) => el.textContent?.includes("动态事实与黑话表 · 1 条")) as HTMLButtonElement | undefined;
  expect(toggle).toBeTruthy();
  await act(async () => toggle!.click());
  await flush();
  expect(host.textContent).toContain("本周封版分支");
  expect(host.textContent).toContain("分支 release/4.35");

  const keyInput = host.querySelector('input[aria-label="词条名称"]') as HTMLInputElement;
  const valueInput = host.querySelector('input[aria-label="词条说明"]') as HTMLInputElement;
  await act(async () => {
    setInputValue(keyInput, "老支付弹窗");
    setInputValue(valueInput, "对应 src/pay/CheckoutModalV2.tsx");
  });
  const addBtn = [...host.querySelectorAll("button")].find((el) => el.textContent?.trim() === "新增词条") as HTMLButtonElement;
  await act(async () => addBtn.click());
  await flush();

  expect(api.upsert).toHaveBeenCalledWith("b-1", expect.objectContaining({
    category: "glossary",
    key: "老支付弹窗",
    value: "对应 src/pay/CheckoutModalV2.tsx",
  }));
  expect(host.textContent).toContain("对应 src/pay/CheckoutModalV2.tsx");

  const removeBtn = host.querySelector('button[aria-label="删除词条 4.35"]') as HTMLButtonElement;
  await act(async () => removeBtn.click());
  await flush();
  expect(api.remove).toHaveBeenCalledWith("f-0");
  expect(host.textContent).not.toContain("本周封版分支");
});
