import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useWorkspace } from "../../../lib/store";
import { useShell } from "../shellStore";
import { MobileShell } from "./MobileShell";

vi.mock("../../chat/ChatPane", () => ({ ChatPane: () => <input aria-label="Chat draft" /> }));
vi.mock("../lazySurfaces", () => ({
  FileView: () => <label>File contents<input aria-label="Editor draft" /></label>, SettingsView: () => <span>Settings content</span>,
  InboxView: () => <span>Inbox content</span>, VoicePage: () => <canvas aria-label="Voice canvas" />,
  SearchView: () => <span>Search content</span>, AutomationsView: () => <span>Automations content</span>,
  DesktopCompanionPage: () => <span>DesktopCompanion content</span>,
  DingtalkView: () => <span>Dingtalk content</span>, DouyinView: () => <span>Douyin content</span>,
}));
vi.mock("../../../hooks/use-project-sessions", () => ({ useProjectSession: () => undefined }));
vi.mock("../../inbox/model/inboxSeen", () => ({ useInboxUnseenCount: () => 0 }));
vi.mock("../../../lib/keyboard-inset", () => ({ observeKeyboardInset: () => undefined }));
vi.mock("../../../lib/system-insets", () => ({ observeSystemBarInsets: () => undefined }));
vi.mock("../../../lib/back-gesture", () => ({ installBackGesture: () => undefined, registerBackHandler: () => undefined }));
vi.mock("../../../lib/voice-wake", () => ({ installVoiceWake: () => undefined, onVoiceWake: () => undefined }));
vi.mock("./MobileProjectList", () => ({ MobileProjectList: () => null }));
vi.mock("../sessions/SessionSidebar", () => ({ SessionSidebar: () => null }));
vi.mock("../../inbox/ui/LinkedWorkItemUpdateNotice", () => ({ ScopedLinkedWorkItemNotice: () => null }));
vi.mock("../chrome", () => ({ TitleIconButton: ({ label, onClick }: { label: string; onClick: () => void }) => <button aria-label={label} onClick={onClick} /> }));

it("keeps the selected panel when switching layouts and reveals subsequent file opens", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const workspace = useWorkspace.getState(), shell = useShell.getState();
  const host = document.createElement("div"), root = createRoot(host);
  try {
    shell.openFile("/work/already-open.txt");
    shell.setSidebarTab("files");
    workspace.set({ panel: "settings" });
    await act(async () => root.render(<MobileShell onSearch={() => undefined} />));
    expect(useWorkspace.getState().panel).toBe("settings");
    expect(useShell.getState().sidebarTab).toBe("files");
    expect(host.textContent).toContain("Settings content");
    await act(async () => shell.openFile("/work/already-open.txt"));
    expect(useWorkspace.getState().panel).toBe("chat");
    expect(host.textContent).toContain("File contents");
    const editor = host.querySelector<HTMLInputElement>('[aria-label="Editor draft"]')!;
    editor.value = "local edit";
    await act(async () => host.querySelector<HTMLButtonElement>('header button[aria-label="返回会话"]')!.click());
    const composer = host.querySelector<HTMLInputElement>('[aria-label="Chat draft"]')!;
    composer.value = "unsent";
    await act(async () => shell.openFile("/work/already-open.txt"));
    for (const [panel, title, body] of [
      ["settings", "设置", "Settings"], ["inbox", "收件箱", "Inbox"], ["search", "搜索", "Search"],
      ["automations", "自动化", "Automations"], ["dingtalk", "钉钉", "Dingtalk"], ["douyin", "抖音", "Douyin"],
    ] as const) {
      await act(async () => workspace.set({ panel }));
      expect(host.querySelector("header")?.textContent).toBe(title);
      expect(host.querySelector("main")?.textContent).toContain(body + " content");
      expect(editor.closest("[inert]")).toBeTruthy();
      expect(composer.closest("[inert]")).toBeTruthy();
    }
    await act(async () => workspace.set({ panel: "voice" }));
    const canvas = host.querySelector("canvas");
    await act(async () => workspace.set({ panel: "chat" }));
    expect(host.querySelector("canvas")).toBe(canvas);
    expect(canvas?.closest("[inert]")).toBeTruthy();
    expect(host.querySelector('[aria-label="Editor draft"]')).toBe(editor);
    expect(editor.value).toBe("local edit");
    expect(editor.closest("[inert]")).toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>('header button[aria-label="返回会话"]')!.click());
    expect(host.querySelector('[aria-label="Chat draft"]')).toBe(composer);
    expect(composer.value).toBe("unsent");
    expect(composer.closest("[inert]")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    useShell.setState(shell);
    shell.setSidebarTab(shell.sidebarTab);
    useWorkspace.setState(workspace);
    vi.unstubAllGlobals();
  }
});
