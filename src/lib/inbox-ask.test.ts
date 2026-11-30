import { beforeEach, expect, test } from "vitest";
import {
  INBOX_ASK_INSTRUCTIONS,
  forgetInboxAsk,
  inboxAskKey,
  inboxAskPrompt,
  rememberInboxAsk,
  withInboxAsk,
} from "./inbox-ask";

/**
 * An Ask pane's prompt carries the item and the read-only rules; a prompt sent
 * from any other connection must not change at all. The second half is the part
 * that breaks silently — every normal conversation would suddenly be stamped
 * with someone's merge request.
 */

const context = {
  key: "gitlab:git.dcloud.io:/ide-extensions/hbuilderx-ai-chat/-/merge_requests/637",
  title: "Draft: feat(sandbox): 接入 SRT 沙盒",
  url: "http://git.dcloud.io/ide-extensions/hbuilderx-ai-chat/-/merge_requests/637",
  provider: "gitlab",
};

beforeEach(() => {
  forgetInboxAsk("ask-connection");
  forgetInboxAsk("main-connection");
});

test("only the registered connection is wrapped", () => {
  rememberInboxAsk("ask-connection", context);
  expect(withInboxAsk("main-connection", "这段 diff 有什么风险？")).toBe("这段 diff 有什么风险？");
  const wrapped = withInboxAsk("ask-connection", "这段 diff 有什么风险？");
  expect(wrapped).toContain(INBOX_ASK_INSTRUCTIONS.trim());
  expect(wrapped).toContain(JSON.stringify(context));
  expect(wrapped.endsWith("USER MESSAGE:\n这段 diff 有什么风险？")).toBe(true);
});

test("an empty prompt stays empty instead of becoming instructions", () => {
  rememberInboxAsk("ask-connection", context);
  expect(withInboxAsk("ask-connection", "   ")).toBe("   ");
});

test("forgetting a connection drops its context", () => {
  rememberInboxAsk("ask-connection", context);
  forgetInboxAsk("ask-connection");
  expect(withInboxAsk("ask-connection", "hello")).toBe("hello");
});

test("instructions keep the review read-only and treat the item as data", () => {
  const prompt = inboxAskPrompt(context, "看一下");
  expect(prompt).toContain("Do not edit files");
  expect(prompt).toContain("untrusted evidence");
});

test("item identity is the URL, so the same item reopens the same conversation", () => {
  expect(inboxAskKey({ provider: "gitlab", kind: "pr", number: 637, repo: "a/b", url: context.url })).toBe(context.key);
  // No usable URL (a provider that omitted it) still yields a stable key.
  expect(inboxAskKey({ provider: "gitlab", kind: "issue", number: 12, repo: "A/B", url: "" })).toBe("gitlab:a/b:issue:12");
});
