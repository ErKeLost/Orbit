import { memo, type ReactNode } from "react";

/**
 * Circular SVG context-window gauge wrapping an `AgentFace` (ported from Eta's `ContextRing`).
 *
 * - Draws a subtle circular track + a blue arc starting from 12 o'clock (`-90deg`).
 * - While `compacting` is true, dims the held arc and spins a 25% blue sweep arc.
 */
export const ContextRing = memo(function ContextRing({
  fraction,
  size = 38,
  compacting = false,
  working = false,
  title,
  children,
}: {
  fraction?: number | null;
  size?: number;
  compacting?: boolean;
  working?: boolean;
  title?: string;
  children: ReactNode;
}) {
  const stroke = 2.4;
  const center = size / 2;
  const radius = center - stroke;
  const circumference = 2 * Math.PI * radius;
  const clamped = fraction == null ? 0 : Math.min(1, Math.max(0, fraction));
  const dashOffset = circumference * (1 - clamped);
  const sweepDash = `${circumference * 0.25} ${circumference * 0.75}`;

  return (
    <div
      title={
        title ??
        (compacting
          ? "正在压缩上下文…"
          : fraction != null
            ? `上下文占用 ${Math.round(clamped * 100)}%`
            : undefined)
      }
      style={{ width: size, height: size }}
      className="relative inline-flex shrink-0 items-center justify-center"
    >
      <svg
        width={size}
        height={size}
        viewBox={`0 0 ${size} ${size}`}
        aria-hidden
        className="pointer-events-none absolute inset-0"
      >
        <circle
          cx={center}
          cy={center}
          r={radius}
          fill="none"
          stroke="var(--team-ink)"
          strokeOpacity={working ? 0.1 : 0.06}
          strokeWidth={stroke}
        />
        {clamped > 0 ? (
          <circle
            cx={center}
            cy={center}
            r={radius}
            fill="none"
            stroke="var(--team-blue)"
            strokeOpacity={compacting ? 0.32 : 0.92}
            strokeWidth={stroke}
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={dashOffset}
            transform={`rotate(-90 ${center} ${center})`}
            style={{ transition: "stroke-dashoffset 240ms cubic-bezier(0.2, 0, 0, 1)" }}
          />
        ) : null}
        {compacting ? (
          <circle
            cx={center}
            cy={center}
            r={radius}
            fill="none"
            stroke="var(--team-blue)"
            strokeWidth={stroke}
            strokeLinecap="round"
            strokeDasharray={sweepDash}
            className="origin-center animate-spin"
            style={{ animationDuration: "1.1s" }}
          />
        ) : null}
      </svg>
      {children}
    </div>
  );
});
