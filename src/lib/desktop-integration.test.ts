import { expect, test, vi } from "vitest";
import { installQuickComposerShortcut } from "./desktop-integration";

const shortcut = vi.hoisted(() => ({
  isRegistered: vi.fn().mockResolvedValue(false),
  register: vi.fn(),
  unregister: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@tauri-apps/api/core", async original => ({ ...await original<object>(), isTauri: () => true }));
vi.mock("@tauri-apps/plugin-global-shortcut", () => shortcut);

test("a remount during native registration cannot leave an old or missing shortcut", async () => {
  const pending = Promise.withResolvers<void>();
  shortcut.register.mockReturnValueOnce(pending.promise).mockResolvedValue(undefined);
  const close = installQuickComposerShortcut();
  await vi.waitFor(() => expect(shortcut.register).toHaveBeenCalledTimes(1));
  close();
  const closeAgain = installQuickComposerShortcut();
  pending.resolve();
  await vi.waitFor(() => expect(shortcut.register).toHaveBeenCalledTimes(2));
  expect(shortcut.unregister).toHaveBeenCalledTimes(1);
  expect(shortcut.unregister.mock.invocationCallOrder[0]).toBeLessThan(shortcut.register.mock.invocationCallOrder[1]);
  closeAgain();
  await vi.waitFor(() => expect(shortcut.unregister).toHaveBeenCalledTimes(2));
});
