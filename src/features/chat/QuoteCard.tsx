import { Quote, X } from "../../shared/ui/icons";
import { quoteExcerpt, type Quote as QuoteData } from "./quote";

/**
 * The quotes attached to the draft, as reply strips in the composer's chip
 * row: a thin accent rule on the left (the universal "quoted" mark), the
 * words in `ink-2` on the field's soft fill, one line, and a small `×`.
 * Same height and radius family as attachment chips, so files and quotes
 * read as one row. No card, no shadow: context is marked by the rule and the
 * ink, never by a box.
 */
export function ComposerQuotes({
  quotes,
  onRemove,
}: {
  quotes: readonly QuoteData[];
  onRemove: (index: number) => void;
}) {
  if (quotes.length === 0) return null;
  return (
    <div role="group" aria-label="引用" data-composer-quote className="flex flex-wrap gap-1.5 px-3 pt-2">
      {quotes.map((quote, index) => (
        <ComposerQuoteStrip key={`${index}:${quote.text}`} quote={quote} onRemove={() => onRemove(index)} />
      ))}
    </div>
  );
}

function ComposerQuoteStrip({ quote, onRemove }: { quote: QuoteData; onRemove: () => void }) {
  const excerpt = quoteExcerpt(quote.text, 160);
  return (
    <div
      className={`group flex h-7 min-w-0 max-w-[min(100%,24rem)] items-center gap-2 rounded-r-sm border-l-2 bg-fill/70 pl-2.5 pr-1 transition-colors duration-150 hover:bg-fill ${
        quote.role === "assistant" ? "border-l-accent/70" : "border-l-ink-3/60"
      }`}
      title={`引用：${quoteExcerpt(quote.text, 400)}`}
    >
      <span className="min-w-0 flex-1 truncate font-sans text-xs leading-4 text-ink-2">{excerpt}</span>
      <button
        type="button"
        title="移除引用"
        aria-label="移除引用"
        onClick={onRemove}
        className="grid size-4.5 shrink-0 place-items-center rounded-full text-ink-3 transition-[background-color,color] duration-150 hover:bg-hover-strong hover:text-ink-1"
      >
        <X className="size-3" strokeWidth={2} />
      </button>
    </div>
  );
}

/** Sent quotes stay in the message flow, above the bubble. */
export function QuoteCard({
  text,
  onClear,
  lines = 2,
  className = "",
}: {
  text: string;
  onClear?: () => void;
  lines?: 2 | 4;
  className?: string;
}) {
  const excerpt = quoteExcerpt(text, lines === 2 ? 220 : 420);
  return (
    <div
      role="group"
      aria-label="引用"
      className={`flex w-fit max-w-[min(100%,36rem)] items-center gap-2.5 rounded-card border border-line bg-surface-card py-2 pl-3 shadow-card dark:bg-surface-raised ${
        onClear ? "pr-1.5" : "pr-3"
      } ${className}`}
    >
      <Quote className="size-3.5 shrink-0 text-ink-3" aria-hidden />
      <p title={excerpt.endsWith("\u2026") ? excerpt : undefined} className={`min-w-0 break-words text-sm font-medium leading-5 text-ink-1 ${lines === 4 ? "line-clamp-4" : "line-clamp-2"}`}>
        {excerpt}
      </p>
      {onClear ? (
        <button
          type="button"
          title="取消引用"
          aria-label="取消引用"
          onClick={onClear}
          className="grid size-6 shrink-0 place-items-center rounded-full text-ink-3 transition-colors duration-150 hover:bg-hover hover:text-ink-1"
        >
          <X className="size-3.5" />
        </button>
      ) : null}
    </div>
  );
}
