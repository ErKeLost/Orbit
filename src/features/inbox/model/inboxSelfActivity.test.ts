import { beforeEach, describe, expect, it } from "vitest";
import { clearPendingInboxSelfActivity, consumeInboxSelfActivity, recordInboxSelfActivity } from "./inboxSelfActivity";

const item = { provider: "gitlab", kind: "pr", repo: "ide-extensions/hbuilderx-ai-chat", number: 637 };

describe("inbox self activity", () => {
  beforeEach(() => clearPendingInboxSelfActivity());

  it("consumes the revision that follows a mutation made from the inbox", () => {
    recordInboxSelfActivity({ provider: "gitlab", repo: "ide-extensions/hbuilderx-ai-chat", number: 637 });
    expect(consumeInboxSelfActivity(item)).toBe(true);
    // The next revision is somebody else's again.
    expect(consumeInboxSelfActivity(item)).toBe(false);
  });

  it("matches repository names case-insensitively but keeps providers apart", () => {
    recordInboxSelfActivity({ provider: "gitlab", repo: "IDE-Extensions/HBuilderX-AI-Chat", number: 637 });
    expect(consumeInboxSelfActivity(item)).toBe(true);
    recordInboxSelfActivity({ provider: "github", repo: "ide-extensions/hbuilderx-ai-chat", number: 637 });
    expect(consumeInboxSelfActivity(item)).toBe(false);
  });

  it("expires stale records instead of swallowing a much later update", () => {
    const now = Date.now();
    recordInboxSelfActivity({ provider: "gitlab", number: 637 }, now - 11 * 60_000);
    expect(consumeInboxSelfActivity(item, now)).toBe(false);
  });

  it("does not match a different item", () => {
    recordInboxSelfActivity({ provider: "gitlab", repo: "ide-extensions/hbuilderx-ai-chat", number: 636 });
    expect(consumeInboxSelfActivity(item)).toBe(false);
  });
});
