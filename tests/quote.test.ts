import { describe, expect, test } from "bun:test";
import { clampQuoteText, encodeQuote, encodeQuotes, quoteExcerpt, splitQuote, splitQuotes } from "../src/features/chat/quote";
import { applyFileDrag, downloadUrl, fileUrl } from "../src/lib/file-drag";
import { otherComposerTargets, sessionComposerKey } from "../src/features/chat/composerModel";
import { previewKind } from "../src/features/files/preview/kind";

describe("quote marker", () => {
  test("round-trips a quote without leaving it in the body", () => {
    const encoded = encodeQuote({ role: "assistant", text: "先看 diff" }, "为什么这里改了？");
    const split = splitQuote(encoded);
    expect(split.quote).toEqual({ role: "assistant", text: "先看 diff" });
    expect(split.body).toBe("为什么这里改了？");
    expect(split.body.includes("```")).toBe(false);
  });

  test("leaves an ordinary message alone", () => {
    expect(splitQuote("hello\n<<<orbit-quote role=\"user\">>>")).toEqual({
      quote: null,
      body: "hello\n<<<orbit-quote role=\"user\">>>",
    });
  });

  test("folds whitespace in the card excerpt", () => {
    expect(quoteExcerpt("一\n\n二")).toBe("一 二");
  });

  test("stacks several quotes in order ahead of the body and reads them all back", () => {
    const encoded = encodeQuotes(
      [
        { role: "assistant", text: "先看 diff" },
        { role: "user", text: "为什么这里改了？\n第二行" },
        { role: "assistant", text: "   " },
      ],
      "这两处有关联吗",
    );
    const split = splitQuotes(encoded);
    expect(split.quotes).toEqual([
      { role: "assistant", text: "先看 diff" },
      { role: "user", text: "为什么这里改了？\n第二行" },
    ]);
    expect(split.body).toBe("这两处有关联吗");
    expect(encoded.startsWith('<<<orbit-quote role="assistant">>>\n先看 diff\n<<<end-orbit-quote>>>\n\n<<<orbit-quote role="user">>>')).toBe(true);
    // 单条形式只取第一块，剩余原样交回。
    expect(splitQuote(encoded)).toEqual({ quote: split.quotes[0], body: encoded.slice(encoded.indexOf("\n\n") + 2) });
  });

  test("a quote with no body still encodes; an empty quote leaves the body alone", () => {
    expect(encodeQuotes([{ role: "user", text: "只有引用" }], "")).toBe('<<<orbit-quote role="user">>>\n只有引用\n<<<end-orbit-quote>>>');
    expect(encodeQuote({ role: "assistant", text: "  " }, "正文")).toBe("正文");
  });

  test("an opener that never closes is shown to the reader, not swallowed", () => {
    const text = "<<<orbit-quote role=\"assistant\">>>\n没有结尾";
    expect(splitQuotes(text)).toEqual({ quotes: [], body: text });
    expect(splitQuote(text)).toEqual({ quote: null, body: text });
  });

  test("cuts a quote at 4000 characters with an ellipsis and folds CRLF", () => {
    const cut = clampQuoteText(`  ${"字".repeat(4100)}\r\n  `);
    expect(cut.length).toBe(4001);
    expect(cut.endsWith("…")).toBe(true);
    expect(cut.startsWith("字")).toBe(true);
  });
});

describe("file drag payload", () => {
  test("encodes a path Finder can take", () => {
    expect(fileUrl("/tmp/a b.png")).toBe("file:///tmp/a%20b.png");
    expect(downloadUrl("/tmp/a b.png")).toBe("application/octet-stream:a%20b.png:file:///tmp/a%20b.png");
  });

  test("writes the three payloads a drop reads", () => {
    const data = new Map<string, string>();
    const transfer = {
      effectAllowed: "",
      setData(type: string, value: string) {
        data.set(type, value);
      },
    } as DataTransfer;
    applyFileDrag(transfer, "/Users/me/note.md");
    expect(data.get("text/plain")).toBe("/Users/me/note.md");
    expect(data.get("DownloadURL")).toContain("note.md");
    expect(data.get("text/uri-list")).toBe("file:///Users/me/note.md");
  });
});

describe("copy a screenshot to another composer", () => {
  test("lists each other session once, keyed by its file", () => {
    const targets = otherComposerTargets(sessionComposerKey("/s/a")!, [
      { path: "/s/a", title: "当前" },
      { path: "/s/b", title: "另一条" },
      { path: "/s/b", title: "重复" },
    ]);
    expect(targets).toEqual([{ key: sessionComposerKey("/s/b"), title: "另一条" }]);
  });
});

describe("preview kind", () => {
  test("names the formats the file view previews instead of opening as text", () => {
    expect(previewKind("/a/book.epub")).toBe("epub");
    expect(previewKind("/a/notes.ipynb")).toBe("notebook");
    expect(previewKind("/a/app.sqlite")).toBe("sqlite");
    expect(previewKind("/a/sheet.xlsx")).toBe("sheet");
    expect(previewKind("/a/sheet.csv")).toBe("sheet");
    expect(previewKind("/a/deck.pptx")).toBe("slides");
    expect(previewKind("/a/memo.docx")).toBe("document");
    expect(previewKind("/a/pack.zip")).toBe("archive");
    expect(previewKind("/a/Display.woff2")).toBe("font");
    expect(previewKind("/a/main.ts")).toBe(null);
  });
});
