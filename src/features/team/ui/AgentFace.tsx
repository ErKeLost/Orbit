import { memo, useMemo } from "react";
import { buildAgentAvatarDataUri } from "../model/agent-avatar";

export const AgentFace = memo(function AgentFace({
  seed,
  size = 26,
  working = false,
  className = "",
  alt = "",
}: {
  seed: string;
  size?: number;
  working?: boolean;
  className?: string;
  alt?: string;
}) {
  const src = useMemo(() => buildAgentAvatarDataUri(seed), [seed]);
  return (
    <img
      src={src}
      alt={alt}
      draggable={false}
      width={size}
      height={size}
      style={{ width: size, height: size }}
      className={`shrink-0 select-none rounded-full ${working ? "team-face-working" : ""} ${className}`}
    />
  );
});

/** Overlapping mini-avatar stack shown on left-rail team rows and chat headers. */
export const AgentAvatarStack = memo(function AgentAvatarStack({
  seeds,
  size = 17,
  max = 3,
}: {
  seeds: readonly string[];
  size?: number;
  max?: number;
}) {
  const visible = seeds.slice(0, max);
  const extra = seeds.length - visible.length;
  return (
    <span className="inline-flex shrink-0 items-center -space-x-1.5">
      {visible.map((seed, index) => (
        <span
          key={`${seed}-${index}`}
          className="inline-flex rounded-full ring-[1.5px] ring-[var(--team-sidebar)]"
          style={{ zIndex: visible.length - index }}
        >
          <AgentFace seed={seed} size={size} />
        </span>
      ))}
      {extra > 0 ? (
        <span
          className="team-tabular inline-flex items-center justify-center rounded-full bg-[var(--team-chip)] px-1 text-[9.5px] font-medium text-[var(--team-muted)] ring-[1.5px] ring-[var(--team-sidebar)]"
          style={{ height: size, minWidth: size }}
        >
          +{extra}
        </span>
      ) : null}
    </span>
  );
});
