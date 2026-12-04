import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { useWorkspace } from "../../lib/store";
import { SettingsNav } from "./SettingsNav";
import { SettingsView } from "./SettingsView";

vi.mock("./pages/DouyinSettingsPage", () => ({
  get DouyinSettingsPage() {
    throw new TypeError("Failed to fetch dynamically imported module");
  },
}));
vi.mock("./pages/GeneralSettingsPage", () => ({ GeneralSettingsPage: () => <p>常规设置内容</p> }));

test("keeps settings navigation available when the Douyin page fails to load", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(console, "error").mockImplementation(() => {});
  const reload = vi.spyOn(window.location, "reload").mockImplementation(() => {});
  const { runtimeTarget, settingsPage } = useWorkspace.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    useWorkspace.getState().set({ runtimeTarget: "desktop", settingsPage: "douyin" });
    await act(async () => root.render(<><SettingsNav /><SettingsView /></>));
    const alert = () => host.querySelector('[role="alert"]');
    await vi.waitFor(() => expect(alert()?.textContent).toContain("抖音设置出错了"));

    const refresh = alert()?.querySelector("button");
    expect(refresh?.textContent).toBe("刷新界面");
    refresh?.click();
    expect(reload).toHaveBeenCalledOnce();

    const general = [...host.querySelectorAll("button")].find((button) => button.textContent === "General");
    expect(general).toBeDefined();
    await act(async () => general?.click());
    await vi.waitFor(() => expect(host.textContent).toContain("常规设置内容"));
    expect(alert()).toBeNull();
  } finally {
    await act(async () => root.unmount());
    useWorkspace.getState().set({ runtimeTarget, settingsPage });
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
