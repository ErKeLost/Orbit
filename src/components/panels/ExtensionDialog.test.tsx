import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { UiRequest } from "../../lib/protocol";
import { answerDialog } from "../../lib/rpc";
import { ExtensionDialog } from "./ExtensionDialog";

vi.mock("../../lib/rpc", () => ({ answerDialog: vi.fn(async () => undefined), report: vi.fn() }));
const answer = vi.mocked(answerDialog);
let host: HTMLDivElement;
let root: Root;

const secretDialog = {
  type: "extension_ui_request",
  id: "secret-1",
  method: "input",
  title: "orbit:secret:用于把 DeepSeek provider 以「API Key 模式」写入 auth.json",
  placeholder: "粘贴 DeepSeek API Key",
} as unknown as UiRequest;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

async function render(dialog: UiRequest = secretDialog) {
  await act(async () => root.render(<ExtensionDialog dialog={dialog} embedded />));
}

function field() {
  return host.querySelector<HTMLInputElement>("[data-secret-field] input")!;
}

async function type(value: string) {
  const input = field();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

test("a key prompt is one framed field with an inline save, not a bare input plus a footer button", async () => {
  await render();
  const frame = host.querySelector("[data-secret-field]")!;
  expect(frame).not.toBeNull();
  expect(field().type).toBe("password");
  // 标题里那段 orbit:secret 前缀不该漏到界面上。
  expect(host.textContent).not.toContain("orbit:secret");
  expect(host.textContent).toContain("只保存在这台机器上，不会写入对话");
  const saves = [...host.querySelectorAll("button")].filter(button => button.textContent === "保存");
  expect(saves).toHaveLength(1);
  expect(frame.contains(saves[0])).toBe(true);
  expect(saves[0].disabled).toBe(true);
});

test("the reveal toggle unmasks the pasted key without touching its value", async () => {
  await render();
  const toggle = host.querySelector<HTMLButtonElement>('button[aria-label="显示密钥"]')!;
  await type("sk-deepseek-123");
  await act(async () => toggle.click());
  expect(field().type).toBe("text");
  expect(field().value).toBe("sk-deepseek-123");
  expect(host.querySelector<HTMLButtonElement>('button[aria-label="隐藏密钥"]')).not.toBeNull();
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="隐藏密钥"]')!.click());
  expect(field().type).toBe("password");
});

test("saving sends the key as the answer and skipping cancels", async () => {
  await render();
  await type("sk-deepseek-123");
  await act(async () => host.querySelector<HTMLButtonElement>("button[type=submit]")!.click());
  expect(answer).toHaveBeenCalledWith(secretDialog, { value: "sk-deepseek-123" });

  answer.mockClear();
  await act(async () => [...host.querySelectorAll("button")].find(button => button.textContent === "Skip")!.click());
  expect(answer).toHaveBeenCalledWith(secretDialog, { cancelled: true });
});

test("other input prompts keep the textarea and the footer button", async () => {
  await render({ type: "extension_ui_request", id: "input-1", method: "input", title: "输入提交信息" } as unknown as UiRequest);
  expect(host.querySelector("[data-secret-field]")).toBeNull();
  expect(host.querySelector("textarea")).not.toBeNull();
  expect(host.textContent).toContain("Continue");
});
