import { useState, type ReactNode } from "react";
import { CircleCheckIcon, CircleXIcon } from "lucide-react";
import { Columns } from "./primitives";
import { Metric } from "./data";
import { entriesOf, num, text } from "./shared";

/**
 * 复合组件：把文章里反复出现的几种「形状」收成一个标签——对比、Diff、测验、
 * 时间线、指标网格。它们都只是原语的组合，但省 token、默认值也更稳。
 */

export function Comparison({ children }: { children?: ReactNode }) {
  return <Columns>{children}</Columns>;
}

export function Item({ children, title, badge }: { children?: ReactNode; title?: unknown; badge?: unknown }) {
  const heading = text(title);
  const tag = text(badge);
  return (
    <section className={`min-w-0 rounded-lg border bg-surface-card p-4 ${tag ? "border-accent" : "border-line"}`}>
      {heading || tag ? (
        <h4 className="mb-2.5 flex items-center justify-between gap-2 text-sm font-semibold leading-5 text-ink-1">
          <span className="min-w-0 truncate">{heading}</span>
          {tag ? (
            <span className="shrink-0 rounded-full px-2 py-0.5 text-2xs font-medium leading-4 text-accent-ink" style={{ background: "color-mix(in srgb, var(--accent) 14%, transparent)" }}>
              {tag}
            </span>
          ) : null}
        </h4>
      ) : null}
      <div className="flex min-w-0 flex-col gap-2">{children}</div>
    </section>
  );
}

/* ------------------------------------------------------------------ diff */

type Op = { kind: "same" | "del" | "ins"; text: string };

function tokenize(text: string): string[] {
  return text.split(/(\s+)/).filter(Boolean);
}

function diffWords(before: string, after: string): Op[] {
  const a = tokenize(before);
  const b = tokenize(after);
  if (a.length * b.length > 400_000) return [{ kind: "del", text: before }, { kind: "ins", text: after }];
  const table: Uint32Array[] = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  const ops: Op[] = [];
  const push = (kind: Op["kind"], value: string) => {
    const last = ops[ops.length - 1];
    if (last && last.kind === kind) last.text += value;
    else ops.push({ kind, text: value });
  };
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      push("same", a[i]);
      i += 1;
      j += 1;
    } else if (table[i + 1][j] >= table[i][j + 1]) {
      push("del", a[i]);
      i += 1;
    } else {
      push("ins", b[j]);
      j += 1;
    }
  }
  while (i < a.length) push("del", a[i++]);
  while (j < b.length) push("ins", b[j++]);
  return ops;
}

const DIFF_TABS = [["diff", "Diff"], ["before", "原文"], ["after", "修改后"]] as const;

export function Diff({ before, after, mode = "diff" }: { before?: unknown; after?: unknown; mode?: unknown }) {
  const original = text(before);
  const revised = text(after);
  const ops = diffWords(original, revised);
  const additions = ops.filter((op) => op.kind === "ins").length;
  const deletions = ops.filter((op) => op.kind === "del").length;
  const initial = text(mode);
  const [tab, setTab] = useState<string>(DIFF_TABS.some(([key]) => key === initial) ? initial : "diff");
  return (
    <div className="min-w-0 overflow-hidden rounded-lg border border-line bg-surface-card">
      <div role="tablist" className="flex items-center gap-0.5 border-b border-line px-3">
        {DIFF_TABS.map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={tab === key}
            onClick={() => setTab(key)}
            className={`-mb-px border-b-2 px-2.5 py-2 text-xs transition-colors ${tab === key ? "border-accent font-medium text-ink-1" : "border-transparent text-ink-2 hover:text-ink-1"}`}
          >
            {label}
          </button>
        ))}
        {tab === "diff" && (additions || deletions) ? (
          <span className="ml-auto shrink-0 text-2xs tabular-nums">
            {deletions ? <span className="text-diff-del-fg">−{deletions}</span> : null}
            {additions ? <span className="ml-1.5 text-diff-add-fg">+{additions}</span> : null}
          </span>
        ) : null}
      </div>
      <div className="px-3.5 py-3 text-sm leading-6 text-ink-1">
        {tab === "before" ? original : null}
        {tab === "after" ? revised : null}
        {tab === "diff"
          ? ops.map((op, index) =>
              op.kind === "same" ? (
                // eslint-disable-next-line react/no-array-index-key
                <span key={index}>{op.text}</span>
              ) : op.kind === "del" ? (
                // eslint-disable-next-line react/no-array-index-key
                <del key={index} className="rounded-sm bg-diff-del-bg px-0.5 text-diff-del-fg no-underline line-through">
                  {op.text}
                </del>
              ) : (
                // eslint-disable-next-line react/no-array-index-key
                <ins key={index} className="rounded-sm bg-diff-add-bg px-0.5 text-diff-add-fg no-underline">
                  {op.text}
                </ins>
              ),
            )
          : null}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ quiz */

export function Quiz({ question, options, answer, explain }: { question?: unknown; options?: unknown; answer?: unknown; explain?: unknown }) {
  const list = entriesOf<unknown>(options).map(text);
  const right = num(answer, -1);
  const [picked, setPicked] = useState<number | null>(null);
  const note = text(explain);
  return (
    <div className="flex min-w-0 flex-col gap-2.5">
      <p className="m-0 text-sm font-medium leading-5 text-ink-1">{text(question)}</p>
      <div role="group" className="flex flex-col gap-1.5">
        {list.map((option, index) => {
          const settled = picked !== null;
          const isRight = settled && index === right;
          const isWrong = settled && index === picked && index !== right;
          return (
            <button
              // eslint-disable-next-line react/no-array-index-key
              key={index}
              type="button"
              disabled={settled}
              aria-pressed={picked === index}
              onClick={() => setPicked(index)}
              className={`flex items-center gap-2 rounded-md border px-3 py-1.5 text-left text-xs transition-colors focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-default ${
                isRight
                  ? "border-positive/40 bg-positive/10 text-positive"
                  : isWrong
                    ? "border-negative/40 bg-negative/10 text-negative"
                    : "border-line text-ink-1 hover:bg-fill-strong"
              }`}
            >
              <span className="font-mono text-ink-3">{String.fromCharCode(65 + index)}</span>
              <span className="min-w-0 flex-1">{option}</span>
              {isRight ? <CircleCheckIcon size={14} aria-hidden /> : null}
              {isWrong ? <CircleXIcon size={14} aria-hidden /> : null}
            </button>
          );
        })}
      </div>
      {picked !== null && note ? <p className="m-0 text-xs leading-5 text-ink-2">{note}</p> : null}
    </div>
  );
}

/* -------------------------------------------------------------- timeline */

export function Timeline({ events }: { events?: unknown }) {
  const list = entriesOf<Record<string, unknown>>(events);
  return (
    <ol className="m-0 flex min-w-0 list-none flex-col gap-3 p-0">
      {list.map((event, index) => (
        // eslint-disable-next-line react/no-array-index-key
        <li key={index} className="relative pl-5">
          <span className="absolute left-0 top-1.5 size-2 rounded-full bg-accent" aria-hidden />
          {index < list.length - 1 ? <span className="absolute left-[3.5px] top-4 bottom-[-12px] w-px bg-line" aria-hidden /> : null}
          <div className="text-sm font-medium leading-5 text-ink-1">{text(event.title) || text(event.label)}</div>
          {text(event.description) ? <div className="text-xs leading-5 text-ink-2">{text(event.description)}</div> : null}
        </li>
      ))}
    </ol>
  );
}

/* ------------------------------------------------------------- stat grid */

export function StatGrid({ items }: { items?: unknown }) {
  const list = entriesOf<Record<string, unknown>>(items);
  return (
    <div className="grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,120px),1fr))] gap-3">
      {list.map((item, index) => (
        // eslint-disable-next-line react/no-array-index-key
        <Metric key={index} value={item.value} label={item.label} delta={item.delta} deltaTone={item.deltaTone ?? item.tone} />
      ))}
    </div>
  );
}
