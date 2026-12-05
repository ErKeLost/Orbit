import type { Event } from "../../../lib/protocol";
import type { DingtalkLessonCandidate, DingtalkReadWitness } from "../../../lib/dingtalk";

type ReadCall = { root: string; path: string; offset: number };
type ObservedRead = ReadCall & { lines: string[] };

const MAX_READS = 20;
const normal = (path: string) => path.replace(/\\/g, "/").replace(/\/$/, "");

/** Only the DingTalk adapter creates one of these, for one fresh, scoped turn. */
export class DraftReads {
  private readonly pending = new Map<string, ReadCall>();
  private readonly reads: ObservedRead[] = [];
  private readonly roots: string[];
  private readonly cwd: string;

  constructor(cwd: string, extras: string[]) {
    this.cwd = normal(cwd);
    this.roots = [this.cwd, ...extras.map(normal)].sort((a, b) => b.length - a.length);
  }

  observe(event: Event) {
    const id = event.toolCallId;
    if (!id) return;
    if (event.type === "tool_execution_start" && event.toolName === "read") {
      if (typeof event.args?.path !== "string" || this.pending.size >= MAX_READS) return;
      const input = normal(event.args.path.replace(/^@/, "")).replace(/^\.\//, "");
      const absolute = /^(?:\/|[A-Za-z]:\/)/.test(input) ? input : `${this.cwd}/${input}`;
      const root = this.roots.find((dir) => absolute.startsWith(`${dir}/`));
      const offset = event.args.offset ?? 1;
      if (root && typeof offset === "number" && Number.isSafeInteger(offset) && offset > 0) {
        this.pending.set(id, { root, path: absolute.slice(root.length + 1), offset });
      }
      return;
    }
    if (event.type !== "tool_execution_end") return;
    const read = this.pending.get(id);
    this.pending.delete(id);
    if (!read || event.isError || (event.toolName && event.toolName !== "read")) return;
    const result = event.result as { content?: { type: string; text?: string }[] } | undefined;
    const part = result?.content?.length === 1 ? result.content[0] : undefined;
    if (part?.type !== "text" || typeof part.text !== "string") return;
    // Pi appends a continuation notice to limited reads. It is not source text.
    const text = part.text.slice(0, 52_000).replace(/\n\n\[(?:Showing lines |\d+ more lines in file\.)[^\n]*\]$/u, "");
    this.reads.push({ ...read, lines: text.split("\n", 2000) });
    if (this.reads.length > MAX_READS) this.reads.shift();
  }

  candidate(basis: string | null): DingtalkLessonCandidate | null {
    const match = /^(.+?)\s*[|｜]\s*([^|｜\r\n]+)$/u.exec(basis ?? "");
    if (!match) return null;
    const method = match[2].trim();
    if (!method || [...method].length > 320) return null;
    const citations = match[1].split(/[,，、;；]/u);
    if (citations.length > 2) return null;
    const sources: DingtalkReadWitness[] = [];
    for (const citation of citations) {
      const parsed = /^(.+):([1-9]\d*)$/u.exec(citation.trim().replace(/`/g, ""));
      if (!parsed) return null;
      const name = normal(parsed[1]).replace(/^\.\//, "");
      const line = Number(parsed[2]);
      const matches = this.reads.filter((r) => (name === r.path || name === `${r.root.split("/").at(-1)}/${r.path}` || name === `${r.root}/${r.path}`)
        && line >= r.offset && line < r.offset + r.lines.length);
      const read = matches.at(-1);
      if (!read || matches.some((r) => r.root !== read.root || r.path !== read.path)) return null;
      const text = read.lines[line - read.offset].trim();
      if (!text || text.length > 800) return null;
      sources.push({ root: read.root, path: read.path, line, text });
    }
    return { method, sources };
  }
}
