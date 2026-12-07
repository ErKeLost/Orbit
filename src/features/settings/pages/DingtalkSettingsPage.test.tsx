import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import type { DingtalkConfig } from "../../../lib/dingtalk";
import { useWorkspace } from "../../../lib/store";
import { DingtalkSettingsPage } from "./DingtalkSettingsPage";

const native = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("../../../lib/native", () => native);

test("the desktop can enable personal semantic recall independently of group indexing", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { runtimeTarget } = useWorkspace.getState();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const initial: DingtalkConfig = {
    enabled: false, dwsPath: "", profile: "", mode: "draft", replyStyle: "plain", aiTag: "auto", atSender: true,
    contextMessages: 8, maxRunsPerHour: 20, maxRepliesPerHour: 12, maxMessageAgeSecs: 600, maxReplyChars: 1200,
    minConfidence: 0.7, turnTimeoutSecs: 600, unbound: "inbox", memory: true,
    bindings: [{ id: "bound", conversationId: "cid", title: "测试群", cwd: "/project", enabled: true, mode: "",
      permission: "readonly", allowedSenders: [], allowCode: false, hindsight: false, sessionPath: "" }],
  };
  let saved = initial;
  let account = "org:first";
  native.invoke.mockImplementation(async (command, args) => {
    if (command === "dingtalk_status") return { dws: { installed: true }, auth: { authenticated: true, ownerProfile: account, who: "同名用户" }, login: {}, install: {}, listener: {}, config: saved };
    if (command === "dingtalk_groups") return [{ conversationId: `group-${args.owner}`, title: `群-${args.owner}` }];
    if (command === "dingtalk_inbox") return [];
    if (command === "dingtalk_skills") return [];
    if (command === "dingtalk_employee") return { current: { revision: 0, savedAt: 0, spec: { workers: [], references: [], flows: [], fallback: "", schedules: [] } }, history: [], clocks: {}, runs: [] };
    if (command === "dingtalk_config_save") return (saved = args.config);
    throw new Error(`Unexpected command: ${command}`);
  });
  const toggle = (label: string) => host.querySelector<HTMLButtonElement>(`button[role="switch"][aria-label="${label}"]`);
  const personal = () => toggle("个人经验语义检索");
  const mount = () => root.render(<QueryClientProvider client={client}><DingtalkSettingsPage /></QueryClientProvider>);
  try {
    useWorkspace.getState().set({ runtimeTarget: "desktop" });
    await act(async () => mount());
    await vi.waitFor(() => expect(personal()?.getAttribute("aria-checked")).toBe("false"));
    expect(toggle("自动学习排查方法")?.getAttribute("aria-checked")).toBe("true");
    await act(async () => personal()!.click());
    saved = { ...saved, bindings: [{ ...saved.bindings[0], sessionPath: "/sessions/background.jsonl", mode: "auto" }] };
    const refreshed = saved;
    await act(async () => { await client.invalidateQueries({ queryKey: ["dingtalk", "status"] }); });
    await vi.waitFor(() => expect(host.textContent).toContain("background.jsonl"));
    expect(personal()?.getAttribute("aria-checked")).toBe("true");
    const save = [...host.querySelectorAll("button")].find((button) => button.textContent === "保存")!;
    await act(async () => save.click());
    await vi.waitFor(() => expect(save.disabled).toBe(true));
    expect(native.invoke).toHaveBeenCalledWith("dingtalk_config_save", { config: { ...refreshed, hindsightPersonal: true } });

    await act(async () => root.render(null));
    client.clear();
    await act(async () => mount());
    await vi.waitFor(() => expect(personal()?.getAttribute("aria-checked")).toBe("true"));
    expect(toggle("Hindsight 语义记忆 · 测试群")?.getAttribute("aria-checked")).toBe("false");
    await act(async () => toggle("项目记忆")!.click());
    expect(personal()?.disabled).toBe(true);
    expect(toggle("自动学习排查方法")?.disabled).toBe(true);
    expect(toggle("Hindsight 语义记忆 · 测试群")?.disabled).toBe(true);
    expect(native.invoke).toHaveBeenCalledWith("dingtalk_groups", { owner: "org:first" });
    account = "org:second";
    await act(async () => { await client.invalidateQueries({ queryKey: ["dingtalk", "status"] }); });
    await vi.waitFor(() => expect(native.invoke).toHaveBeenCalledWith("dingtalk_groups", { owner: account }));
  } finally {
    await act(async () => root.unmount());
    client.clear();
    host.remove();
    useWorkspace.getState().set({ runtimeTarget });
    native.invoke.mockReset();
    vi.unstubAllGlobals();
  }
});

test("default skills are picked once and a group can replace them with its own choice", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { runtimeTarget } = useWorkspace.getState();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const initial: DingtalkConfig = {
    enabled: true, dwsPath: "", profile: "", mode: "draft", replyStyle: "plain", aiTag: "auto", atSender: true,
    contextMessages: 8, maxRunsPerHour: 20, maxRepliesPerHour: 12, maxMessageAgeSecs: 600, maxReplyChars: 1200,
    minConfidence: 0.7, turnTimeoutSecs: 600, unbound: "inbox", memory: true,
    bindings: [{ id: "bound", conversationId: "cid", title: "测试群", cwd: "/project", enabled: true, mode: "",
      permission: "readonly", allowedSenders: [], allowCode: false, sessionPath: "" }],
  };
  let saved = initial;
  const user = { name: "deliver-mr", description: "需求交付", path: "/Users/me/.agents/skills/deliver-mr/SKILL.md", dir: "/Users/me/.agents/skills/deliver-mr", scope: "user" };
  const team = { name: "ide-agent-team", description: "IDE 组规范", path: "/project/.agents/skills/ide-agent-team/SKILL.md", dir: "/project/.agents/skills/ide-agent-team", scope: "project" };
  native.invoke.mockImplementation(async (command, args) => {
    if (command === "dingtalk_status") return { dws: { installed: true }, auth: { authenticated: true, ownerProfile: "org:first", who: "我" }, login: {}, install: {}, listener: {}, config: saved };
    if (command === "dingtalk_inbox") return [];
    if (command === "dingtalk_config_save") return (saved = args.config);
    if (command === "dingtalk_skills") return args.cwd ? [user, team] : [user];
    throw new Error(`Unexpected command: ${command}`);
  });
  const toggle = (label: string) => host.querySelector<HTMLButtonElement>(`button[role="switch"][aria-label="${label}"]`);
  const radio = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('[role="radiogroup"][aria-label="测试群的技能"] [role="radio"]')].find((button) => button.textContent === label);
  const mount = () => root.render(<QueryClientProvider client={client}><DingtalkSettingsPage /></QueryClientProvider>);
  try {
    useWorkspace.getState().set({ runtimeTarget: "desktop" });
    await act(async () => mount());
    await vi.waitFor(() => expect(toggle("默认技能 · deliver-mr")).toBeTruthy());
    expect(host.textContent).toContain("→ 不用技能");
    await act(async () => toggle("默认技能 · deliver-mr")!.click());
    await vi.waitFor(() => expect(host.textContent).toContain("→ deliver-mr"));
    await act(async () => radio("本群指定")!.click());
    await vi.waitFor(() => expect(toggle("测试群的技能 · ide-agent-team")).toBeTruthy());
    expect(toggle("测试群的技能 · deliver-mr")?.getAttribute("aria-checked"), "the group starts from the effective list").toBe("true");
    await act(async () => toggle("测试群的技能 · deliver-mr")!.click());
    await act(async () => toggle("测试群的技能 · ide-agent-team")!.click());
    const save = [...host.querySelectorAll("button")].find((button) => button.textContent === "保存")!;
    await act(async () => save.click());
    await vi.waitFor(() => expect(save.disabled).toBe(true));
    expect(saved.defaultSkills).toEqual(["deliver-mr"]);
    expect(saved.bindings[0].skills).toEqual(["ide-agent-team"]);
    await act(async () => radio("跟随默认")!.click());
    await act(async () => save.click());
    await vi.waitFor(() => expect(saved.bindings[0]!.skills).toBeUndefined());
  } finally {
    await act(async () => root.unmount());
    client.clear();
    host.remove();
    useWorkspace.getState().set({ runtimeTarget });
    native.invoke.mockReset();
    vi.unstubAllGlobals();
  }
});
