/**
 * The plain-text lead of a markdown body.
 *
 * Ported from monocode's `InboxPrOverview.tsx`: the summary shows an excerpt
 * instead of the full markdown so images, embeds and 2 MB code blocks stay
 * unloaded until the reader asks for them. "Truncated" is honest about what the
 * excerpt drops, so the "show full description" affordance appears exactly when
 * something is missing.
 */

const EXCERPT_LINES = 4;
const EXCERPT_CHARS = 360;

export type DescriptionExcerpt = {
  text: string;
  images: number;
  /** True when the excerpt drops anything the full render would show. */
  truncated: boolean;
};

export function descriptionExcerpt(body: string): DescriptionExcerpt {
  const images =
    (body.match(/!\[[^\]]*\]\([^)]*\)/g)?.length ?? 0) +
    (body.match(/<img\b/gi)?.length ?? 0) +
    (body.match(/<video\b/gi)?.length ?? 0);
  const hasBlocks = /^\s*(```|~~~|\|.*\|)/m.test(body) || /<details\b/i.test(body);
  const lines = body
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/(```|~~~)[\s\S]*?(\1|$)/g, "")
    .replace(/<details\b[\s\S]*?(<\/details>|$)/gi, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .split("\n")
    .map((line) =>
      line
        .replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+\[[ xX]\]\s+|[-*+]\s+|\d+[.)]\s+)/, "")
        .replace(/(\*\*|__|~~|`)/g, "")
        .replace(/^\s*([-*_]\s*){3,}$/, "")
        .replace(/^\s*\|.*\|\s*$/, "")
        .trim(),
    )
    .filter(Boolean);
  let text = lines.slice(0, EXCERPT_LINES).join("\n");
  const clipped = text.length > EXCERPT_CHARS;
  if (clipped) text = `${text.slice(0, EXCERPT_CHARS).trimEnd()}…`;
  return {
    text,
    images,
    truncated: clipped || lines.length > EXCERPT_LINES || images > 0 || hasBlocks,
  };
}
