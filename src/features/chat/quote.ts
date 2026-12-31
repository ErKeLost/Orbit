/**
 * A quote is structured context, not a markdown block the bubble has to render.
 *
 * Pi only accepts text, so quotes ride in the prompt behind markers the
 * transcript strips before markdown. The model still sees the words; the
 * reader sees cards. Several quotes stack in order, each in its own block,
 * all ahead of the body (Cindy's `formatQuotesForSend`).
 */

export type Quote = { role: "user" | "assistant"; text: string };

const OPEN = "<<<orbit-quote ";
const CLOSE = "<<<end-orbit-quote>>>";
const MAX_QUOTE = 4_000;

export function quoteExcerpt(text: string, max = 280): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** A quote longer than this is cut with an ellipsis rather than refused (Cindy `QUOTE_MAX_CHARS`). */
export function clampQuoteText(text: string): string {
  const flat = text.replace(/\r\n/g, "\n").trim();
  return flat.length > MAX_QUOTE ? `${flat.slice(0, MAX_QUOTE)}…` : flat;
}

function encodeBlock(quote: Quote): string {
  const role = quote.role === "assistant" ? "assistant" : "user";
  return `${OPEN}role="${role}">>>\n${quote.text}\n${CLOSE}`;
}

/** Every quote in its own block, in order, then the body. Empty quotes drop out. */
export function encodeQuotes(quotes: readonly Quote[], body: string): string {
  const blocks: string[] = [];
  for (const quote of quotes) {
    const text = clampQuoteText(quote.text);
    if (text) blocks.push(encodeBlock({ role: quote.role, text }));
  }
  const rest = body.trim();
  if (blocks.length === 0) return rest || body;
  return rest ? `${blocks.join("\n\n")}\n\n${rest}` : blocks.join("\n\n");
}

/** Single-quote form kept for callers that only ever attach one. */
export function encodeQuote(quote: Quote, body: string): string {
  return clampQuoteText(quote.text) ? encodeQuotes([quote], body) : body;
}

function parseBlock(text: string): { quote: Quote; rest: string } | null {
  const headerEnd = text.indexOf(">>>\n");
  if (headerEnd < 0) return null;
  const header = text.slice(OPEN.length, headerEnd);
  const role = /role="assistant"/.test(header) ? "assistant" : "user";
  const after = text.slice(headerEnd + 4);
  const closeAt = after.indexOf(`\n${CLOSE}`);
  if (closeAt < 0) return null;
  const quoted = after.slice(0, closeAt).trim();
  if (!quoted) return null;
  // Blocks are separated by blank lines; so is the body, which may also open with its own.
  const rest = after.slice(closeAt + CLOSE.length + 1).replace(/^\n+/, "");
  return { quote: { role, text: quoted }, rest };
}

/**
 * Leading quote blocks, then what is left. An opener that never closes leaves
 * the text exactly as it was, so a stray marker is still shown to the reader.
 */
export function splitQuotes(text: string): { quotes: Quote[]; body: string } {
  if (!text.startsWith(OPEN)) return { quotes: [], body: text };
  const quotes: Quote[] = [];
  let rest = text;
  while (rest.startsWith(OPEN)) {
    const parsed = parseBlock(rest);
    if (!parsed) return quotes.length ? { quotes, body: rest } : { quotes: [], body: text };
    quotes.push(parsed.quote);
    rest = parsed.rest;
  }
  return { quotes, body: rest };
}

/** Single-quote form: the first block, with everything after it left untouched. */
export function splitQuote(text: string): { quote: Quote | null; body: string } {
  if (!text.startsWith(OPEN)) return { quote: null, body: text };
  const parsed = parseBlock(text);
  return parsed ? { quote: parsed.quote, body: parsed.rest } : { quote: null, body: text };
}
