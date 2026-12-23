type UiSourceSegment =
  | { kind: "markdown"; value: string }
  | { kind: "ui"; code: string; closed: boolean };

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/;
const UI_FENCE_HINT = /(?:^|\n) {0,3}(?:`{3,}|~{3,})[ \t]*ui[ \t]*(?:\r?\n|$)/;

/** 快速预检文本里是否可能包含 ```ui / ~~~ui 围栏（无额外依赖，给 Markdown 走快路径用）。 */
export function hasUiFence(source: string): boolean {
  return UI_FENCE_HINT.test(source);
}

/**
 * 把整段回答切成顶层 Markdown 段和 ```ui 段；没闭合的 ```ui 围栏算一段（流式中）。
 * 跟踪其他语言的代码围栏，避免把 ```markdown 示例里的 ```ui 误切出来。
 */
export function splitUiSource(source: string): UiSourceSegment[] {
  const lines = source.split("\n");
  const out: UiSourceSegment[] = [];
  let markdown: string[] = [];
  const flush = () => {
    if (markdown.length) out.push({ kind: "markdown", value: markdown.join("\n") });
    markdown = [];
  };
  let index = 0;
  let outerFence: { char: string; len: number } | null = null;
  while (index < lines.length) {
    const line = lines[index]!;
    if (outerFence) {
      markdown.push(line);
      const close = new RegExp(`^ {0,3}\\${outerFence.char}{${outerFence.len},}[ \\t]*\\r?$`);
      if (close.test(line)) outerFence = null;
      index += 1;
      continue;
    }
    const open = FENCE_OPEN.exec(line);
    if (!open) {
      markdown.push(line);
      index += 1;
      continue;
    }
    const fence = open[1]!;
    const info = open[2]!.trim();
    if (info !== "ui") {
      if (fence[0] === "`" && info.includes("`")) {
        markdown.push(line);
        index += 1;
        continue;
      }
      outerFence = { char: fence[0]!, len: fence.length };
      markdown.push(line);
      index += 1;
      continue;
    }
    flush();
    const close = new RegExp(`^ {0,3}\\${fence[0]}{${fence.length},}[ \\t]*\\r?$`);
    let end = index + 1;
    while (end < lines.length && !close.test(lines[end]!)) end += 1;
    const closed = end < lines.length;
    out.push({ kind: "ui", code: lines.slice(index + 1, end).join("\n"), closed });
    index = closed ? end + 1 : lines.length;
  }
  flush();
  return out;
}
