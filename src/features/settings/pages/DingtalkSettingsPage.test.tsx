import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import type { DingtalkConfig } from "../../../lib/dingtalk";
import { useWorkspace } from "../../../lib/store";
import { DingtalkSettingsPage } from "./DingtalkSettingsPage";

const native = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("../../../lib/native", () => native);

const legacyConfig: DingtalkConfig = {
  enabled: false, dwsPath: "", profile: "", mode: "draft", replyStyle: "plain", aiTag: "auto", atSender: true,
  contextMessages: 8, maxRunsPerHour: 20, maxRepliesPerHour: 12, maxMessageAgeSecs: 600, maxReplyChars: 1200,
  minConfidence: 0.7, turnTimeoutSecs: 600, unbound: "inbox", memory: true,
  bindings: [{ id: "bound", conversationId: "cid", title: "测试群", cwd: "/project", enabled: true, mode: "",
    permission: "readonly", allowedSenders: [], allowCode: false, hindsight: false, sessionPath: "" }],
};

test("the desktop can enable personal semantic recall independently of group indexing", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { runtimeTarget } = useWorkspace.getState();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  let saved = legacyConfig;
  let account = "org:first";
  native.invoke.mockImplementation(async (command, args) => {
    if (command === "list_provider_profiles") return [{ id: "relay", name: "团队网关", modelCount: 2, models: [{ id: "standard", name: "常规模型" }, { id: "advanced", name: "高级模型", reasoning: true, context_window: 1_000_000 }] }];
    if (command === "list_session_worktree_refs") return { hasHead: true, headCommit: "abcd12345678", currentBranch: "release/qa", refs: ["refs/heads/release/qa"] };
    if (command === "dingtalk_status") return { supportsOpenProject: true, dws: { installed: true }, auth: { authenticated: true, ownerProfile: account, who: "同名用户" }, login: {}, install: {}, listener: {}, config: saved };
    if (command === "dingtalk_persona") return args.update
      ? { ...args.update, revision: args.update.revision + 1 }
      : { revision: 0, replyStyle: args.owner, replyExample: "" };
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
    const modelPicker = () => host.querySelector<HTMLButtonElement>('button[aria-label="会话模型与思考强度"]')!;
    const pickModel = async (label: string) => {
      if (modelPicker().getAttribute("aria-expanded") !== "true") {
        await act(async () => modelPicker().click());
      }
      let option: HTMLButtonElement | undefined;
      await vi.waitFor(() => {
        option = [...document.querySelectorAll<HTMLButtonElement>(".composer-model-row")].find((item) => item.textContent?.includes(label));
        expect(option).toBeTruthy();
      });
      await act(async () => option!.click());
    };
    expect(modelPicker().textContent).toContain("跟随 Pi 会话设置");
    const bases = [...host.querySelectorAll("button")].find(button => button.textContent === "开发基线分支")!;
    await act(async () => bases.click());
    await vi.waitFor(() => expect(host.textContent).toContain("当前检出：release/qa · abcd1234"));
    expect(host.querySelector<HTMLInputElement>('input[aria-label="/project 的基线分支"]')?.placeholder).toBe("跟随当前检出（自动）");
    await pickModel("advanced");
    // 选完支持思考的模型后默认落到 Medium 且底部保留 EffortSlider，直接按键调到 High。
    expect(modelPicker().textContent).toContain("Medium");
    const effortRange = document.querySelector<HTMLInputElement>('input[type="range"][aria-label="Effort"]')!;
    expect(effortRange).toBeTruthy();
    await act(async () => {
      effortRange.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(modelPicker().textContent).toContain("High");
    // 再点一次已选模型收起菜单。
    await pickModel("advanced");
    expect(toggle("本人电脑指令 · 测试群")?.getAttribute("aria-checked")).toBe("false");
    const styleField = () => host.querySelector<HTMLTextAreaElement>('textarea[aria-label="表达偏好"]');
    await vi.waitFor(() => expect(styleField()?.value).toBe(account));
    await act(async () => {
      const input = styleField()!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "先说结论");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // 只填表达偏好、回复示例留空也能存；存完后按钮变灰，但旁边的提示要说清楚是「已保存」而不是不让存。
    expect(host.textContent).toContain("有没保存的修改");
    const savePersona = [...host.querySelectorAll("button")].find(button => button.textContent === "保存分身偏好")!;
    expect(savePersona.disabled).toBe(false);
    await act(async () => savePersona.click());
    await vi.waitFor(() => expect(native.invoke).toHaveBeenCalledWith("dingtalk_persona",
      { owner: account, update: { revision: 0, replyStyle: "先说结论", replyExample: "" } }));
    await vi.waitFor(() => expect(host.textContent).toContain("偏好已保存，从下一次普通群聊起草开始生效。"));
    expect(savePersona.disabled).toBe(true);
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
    expect(native.invoke).toHaveBeenCalledWith("dingtalk_config_save", { config: { ...refreshed, hindsightPersonal: true, sessionProvider: "relay", sessionModel: "advanced", sessionThinkingLevel: "high" } });

    await act(async () => root.render(null));
    client.clear();
    await act(async () => mount());
    await vi.waitFor(() => expect(personal()?.getAttribute("aria-checked")).toBe("true"));
    expect(modelPicker().textContent).toContain("advanced");
    expect(modelPicker().textContent).toContain("High");
    await pickModel("跟随 Pi 会话设置");
    await act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent === "保存")!.click());
    await vi.waitFor(() => expect(saved).toMatchObject({ sessionProvider: "", sessionModel: "", sessionThinkingLevel: "" }));
    expect(toggle("Hindsight 语义记忆 · 测试群")?.getAttribute("aria-checked")).toBe("false");
    await act(async () => toggle("项目记忆")!.click());
    expect(personal()?.disabled).toBe(true);
    expect(toggle("自动学习排查方法")?.disabled).toBe(true);
    expect(toggle("Hindsight 语义记忆 · 测试群")?.disabled).toBe(true);
    expect(native.invoke).toHaveBeenCalledWith("dingtalk_groups", { owner: "org:first" });
    account = "org:second";
    await act(async () => { await client.invalidateQueries({ queryKey: ["dingtalk", "status"] }); });
    await vi.waitFor(() => expect(native.invoke).toHaveBeenCalledWith("dingtalk_groups", { owner: account }));
    await vi.waitFor(() => expect(styleField()?.value).toBe("org:second"));
  } finally {
    await act(async () => root.unmount());
    client.clear();
    host.remove();
    useWorkspace.getState().set({ runtimeTarget });
    native.invoke.mockReset();
    vi.unstubAllGlobals();
  }
});

test("a group can allow automatic development independently of its effective reply mode", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { runtimeTarget } = useWorkspace.getState();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  let saved = legacyConfig;
  native.invoke.mockImplementation(async (command, args) => {
    if (command === "dingtalk_status") return { dws: { installed: false }, auth: {}, login: {}, install: {}, listener: {}, config: saved };
    if (command === "dingtalk_config_save") return (saved = args.config);
    if (command === "dingtalk_inbox" || command === "dingtalk_skills") return [];
    throw new Error(`Unexpected command: ${command}`);
  });
  const radio = (group: string, label: string) => [...host.querySelectorAll<HTMLButtonElement>(`[role="radiogroup"][aria-label="${group}"] [role="radio"]`)].find(button => button.textContent === label)!;
  const allow = (name: string) => host.querySelector<HTMLButtonElement>(`[role="switch"][aria-label="允许自动开发 · ${name}"]`)!;
  const button = (label: string) => [...host.querySelectorAll("button")].find(item => item.textContent?.trim() === label)!;
  try {
    useWorkspace.getState().set({ runtimeTarget: "desktop" });
    await act(async () => root.render(<QueryClientProvider client={client}><DingtalkSettingsPage /></QueryClientProvider>));
    await vi.waitFor(() => expect(allow("测试群")?.getAttribute("aria-checked")).toBe("false"));
    expect(host.textContent).toContain("继承全局设置，确认后发送");
    await act(async () => radio("默认回复方式", "直接发送").click());
    expect(host.textContent).toContain("继承全局设置，直接发送");
    expect(allow("测试群").getAttribute("aria-checked")).toBe("false");
    await act(async () => radio("测试群的回复方式", "确认后发送").click());
    await act(async () => allow("测试群").click());
    expect(host.textContent).toContain("本群单独设置，确认后发送");
    await act(async () => button("手动添加").click());
    expect(allow("这个群").getAttribute("aria-checked")).toBe("false");
    await act(async () => button("保存").click());
    await vi.waitFor(() => expect(saved.bindings).toHaveLength(2));
    expect(saved.mode).toBe("auto");
    expect(saved.bindings[0]).toMatchObject({ mode: "draft", allowAutoDevelop: true });
    expect(saved.bindings[1]).toMatchObject({ mode: "", allowAutoDevelop: false });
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

test("group search, drafts and employee data stay separate for groups sharing a project", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { runtimeTarget } = useWorkspace.getState();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const owner = "org:me";
  let saved = { ...legacyConfig, bindings: [legacyConfig.bindings[0], { ...legacyConfig.bindings[0], id: "delivery", title: "交付群", conversationId: "cid2" }] };
  const loaded: string[] = [];
  native.invoke.mockImplementation(async (command, args) => {
    if (command === "dingtalk_status") return { dws: { installed: true }, auth: { authenticated: true, ownerProfile: owner }, login: {}, install: {}, listener: {}, config: saved };
    if (command === "dingtalk_employee") {
      loaded.push(args.scope.bindingId);
      return { current: { revision: 1, savedAt: 0, spec: { workers: [], references: [], flows: [], fallback: "", schedules: [] } }, history: [], clocks: {}, runs: [] };
    }
    if (command === "dingtalk_config_save") {
      const config = args.config as DingtalkConfig;
      saved = { ...config, bindings: config.bindings.map(binding => binding.id ? binding : { ...binding, id: "saved-" + binding.conversationId }) };
      return saved;
    }
    if (command === "dingtalk_inbox" || command === "dingtalk_skills" || command === "dingtalk_groups") return [];
    throw new Error(`Unexpected command: ${command}`);
  });
  // 面板跟着选中的群换，员工定义是异步读的：先等按钮出现再点，别依赖上一帧刚好渲染完。
  const click = async (label: string) => {
    const find = () => [...host.querySelectorAll("button")].find(el => el.getAttribute("aria-label") === label || el.textContent?.trim() === label);
    await vi.waitFor(() => expect(find(), label).toBeTruthy());
    await act(async () => { find()!.click(); });
  };
  const field = (label: string) => host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  const input = (label: string, value: string) => act(async () => {
    const el = field(label);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  try {
    useWorkspace.getState().set({ runtimeTarget: "desktop" });
    await act(async () => root.render(<QueryClientProvider client={client}><DingtalkSettingsPage /></QueryClientProvider>));
    await vi.waitFor(() => expect(loaded).toEqual(["bound"]));
    expect(field("openConversationId").readOnly).toBe(true);
    await click("数字员工 · 岗位 / 路由 / 流程 · 测试群");
    await click("添加岗位");
    await input("群名", "研发群");
    await input("搜索绑定群", "交付");
    await vi.waitFor(() => expect(loaded).toEqual(["bound", "delivery"]));
    expect(field("群名").value).toBe("交付群");
    await input("搜索绑定群", "/project");
    await click("选择群 · 研发群");
    expect(field("群名").value).toBe("研发群");
    await click("数字员工 · 岗位 / 路由 / 流程 · 测试群");
    expect(host.querySelector('input[aria-label="岗位名称"]')).toBeTruthy();

    await click("手动添加");
    expect(field("openConversationId").readOnly).toBe(false);
    await input("openConversationId", "cid3");
    await input("群名", "售前群");
    await click("手动添加");
    await input("openConversationId", "cid4");
    await click("选择群 · 售前群");
    saved = { ...saved, profile: "default" };
    await act(async () => { await client.invalidateQueries({ queryKey: ["dingtalk", "status"] }); });
    expect(field("openConversationId").value).toBe("cid3");
    expect(loaded).toEqual(["bound", "delivery"]);
    await click("保存");
    await vi.waitFor(() => expect(field("openConversationId").readOnly).toBe(true));
    expect(saved.bindings.map(({ title, conversationId }) => [title, conversationId])).toEqual([["研发群", "cid"], ["交付群", "cid2"], ["售前群", "cid3"], ["", "cid4"]]);
    expect(field("群名").value).toBe("售前群");
    expect(loaded).toContain("saved-cid3");
  } finally {
    await act(async () => root.unmount());
    client.clear();
    host.remove();
    useWorkspace.getState().set({ runtimeTarget });
    native.invoke.mockReset();
    vi.unstubAllGlobals();
  }
});
