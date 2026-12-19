import type { CSSProperties } from "react"

/**
 * The 7 companion mascot states — rendered with Orbit's own logo
 * (`/orbit-mark.png`):
 * - `idle`      follows your cursor, gentle float
 * - `listening` concentric voice-reactive rings around the Orbit logo
 * - `thinking`  diagonal glossy shimmer sweeping across the logo while planning
 * - `working`   flies to the target spot with active glow & click ripple
 * - `paused`    amber aura + pause bars badge (`||`), still — user is in charge
 * - `error`     shakes once + crimson `!` badge
 * - `done`      emerald landed ripple burst + crisp `✓` checkmark badge
 */
export type BuddyVisualState = "idle" | "listening" | "thinking" | "working" | "paused" | "error" | "done"

export const BUDDY_STATE_META: ReadonlyArray<{
  state: BuddyVisualState
  title: string
  en: string
  subtitle: string
  dotColor: string
}> = [
  { state: "idle", title: "待命", en: "Idle", subtitle: "轻盈悬浮，按住快捷键随时唤醒", dotColor: "#6366f1" },
  { state: "listening", title: "聆听中", en: "Listening", subtitle: "声波环随你的音量实时律动", dotColor: "#22c55e" },
  { state: "thinking", title: "思考规划", en: "Thinking", subtitle: "流光掠过 Logo，正在规划步骤", dotColor: "#818cf8" },
  { state: "working", title: "执行中", en: "Working", subtitle: "飞向目标元素并触发操作涟漪", dotColor: "#6366f1" },
  { state: "paused", title: "等待确认", en: "Paused", subtitle: "琥珀静候，由你掌控是否继续", dotColor: "#f59e0b" },
  { state: "error", title: "遇到问题", en: "Error", subtitle: "轻震提示并用大白话说明原因", dotColor: "#ef4444" },
  { state: "done", title: "已完成", en: "Done", subtitle: "落点扩散翠绿波纹并打勾核验", dotColor: "#10b981" },
]

type OrbitBuddyAvatarProps = {
  state: BuddyVisualState
  size?: number
  micLevel?: number
  showShadow?: boolean
  interactive?: boolean
  style?: CSSProperties
}

function glowShadow(state: BuddyVisualState): string {
  switch (state) {
    case "listening":
      return "drop-shadow(0 4px 14px rgba(34, 197, 94, 0.45))"
    case "thinking":
      return "drop-shadow(0 4px 14px rgba(129, 140, 248, 0.55))"
    case "working":
      return "drop-shadow(0 6px 18px rgba(99, 102, 241, 0.58))"
    case "paused":
      return "drop-shadow(0 4px 16px rgba(245, 158, 11, 0.58))"
    case "error":
      return "drop-shadow(0 4px 14px rgba(239, 68, 68, 0.52))"
    case "done":
      return "drop-shadow(0 4px 14px rgba(16, 185, 129, 0.52))"
    default:
      return "drop-shadow(0 4px 12px rgba(99, 102, 241, 0.34))"
  }
}

function badgeSpec(state: BuddyVisualState): { bg: string; kind: "pause" | "error" | "done" } | null {
  if (state === "paused") return { bg: "#f59e0b", kind: "pause" }
  if (state === "error") return { bg: "#ef4444", kind: "error" }
  if (state === "done") return { bg: "#10b981", kind: "done" }
  return null
}

/** Shared CSS keyframes injected once so both the companion window and Settings showcase animate identically. */
export const ORBIT_BUDDY_KEYFRAMES = `
@keyframes orbit-buddy-float {
  0%, 100% { transform: translateY(0px) scale(1); }
  50% { transform: translateY(-3px) scale(1.02); }
}
@keyframes orbit-buddy-shimmer {
  0% { transform: translateX(-140%) rotate(25deg); }
  100% { transform: translateX(220%) rotate(25deg); }
}
@keyframes orbit-buddy-ring {
  0% { transform: scale(0.92); opacity: 0.7; }
  100% { transform: scale(1.75); opacity: 0; }
}
@keyframes orbit-buddy-burst {
  0% { transform: scale(0.65); opacity: 0.8; }
  100% { transform: scale(1.85); opacity: 0; }
}
@keyframes orbit-buddy-shake {
  0%, 100% { transform: translateX(0); }
  20% { transform: translateX(-4px); }
  45% { transform: translateX(4px); }
  70% { transform: translateX(-2.5px); }
  88% { transform: translateX(2px); }
}
@keyframes orbit-buddy-work {
  0%, 100% { transform: rotate(-6deg) scale(1.03); }
  50% { transform: rotate(-2deg) scale(1.07); }
}
`

export function OrbitBuddyAvatar({
  state,
  size = 48,
  micLevel = 0,
  showShadow = false,
  interactive = false,
  style,
}: OrbitBuddyAvatarProps) {
  const clampedLevel = Number.isFinite(micLevel) ? Math.min(Math.max(micLevel, 0), 1) : 0
  const badge = badgeSpec(state)
  const badgeSize = Math.max(15, Math.round(size * 0.34))
  const bodyAnim =
    state === "idle"
      ? "orbit-buddy-float 2.6s ease-in-out infinite"
      : state === "thinking"
        ? "orbit-buddy-float 1.6s ease-in-out infinite"
        : state === "working"
          ? "orbit-buddy-work 1.1s ease-in-out infinite"
          : state === "error"
            ? "orbit-buddy-shake 0.42s ease-out 1"
            : "none"

  return (
    <div
      style={{
        position: "relative",
        width: size,
        height: size,
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        cursor: interactive ? "pointer" : "default",
        flex: "0 0 auto",
        ...style,
      }}
    >
      {/* Listening: dual voice-reactive concentric rings */}
      {state === "listening" ? (
        <>
          <span
            aria-hidden
            style={{
              position: "absolute",
              inset: -2,
              borderRadius: "9999px",
              border: "2px solid rgba(34, 197, 94, 0.72)",
              transform: `scale(${1.04 + clampedLevel * 0.55})`,
              opacity: 0.48 + clampedLevel * 0.42,
              transition: "transform 80ms linear, opacity 80ms linear",
              pointerEvents: "none",
            }}
          />
          <span
            aria-hidden
            style={{
              position: "absolute",
              inset: -2,
              borderRadius: "9999px",
              border: "1.5px solid rgba(99, 102, 241, 0.45)",
              animation: "orbit-buddy-ring 1.5s ease-out infinite",
              pointerEvents: "none",
            }}
          />
        </>
      ) : null}

      {/* Working: active halo pulse */}
      {state === "working" ? (
        <span
          aria-hidden
          style={{
            position: "absolute",
            inset: -3,
            borderRadius: "9999px",
            border: "2px solid rgba(99, 102, 241, 0.55)",
            animation: "orbit-buddy-ring 1.2s ease-out infinite",
            pointerEvents: "none",
          }}
        />
      ) : null}

      {/* Paused / Confirming: warm steady amber halo */}
      {state === "paused" ? (
        <span
          aria-hidden
          style={{
            position: "absolute",
            inset: -3,
            borderRadius: "9999px",
            border: "2px solid rgba(245, 158, 11, 0.75)",
            boxShadow: "0 0 12px rgba(245, 158, 11, 0.32)",
            pointerEvents: "none",
          }}
        />
      ) : null}

      {/* Done: emerald landed burst ring */}
      {state === "done" ? (
        <span
          aria-hidden
          style={{
            position: "absolute",
            inset: -2,
            borderRadius: "9999px",
            border: "2.5px solid rgba(16, 185, 129, 0.85)",
            animation: "orbit-buddy-burst 0.7s ease-out forwards",
            pointerEvents: "none",
          }}
        />
      ) : null}

      {/* Mascot body: Orbit's own logo (`/orbit-mark.png`) */}
      <div
        style={{
          position: "relative",
          width: size,
          height: size,
          borderRadius: "9999px",
          overflow: "hidden",
          animation: bodyAnim,
          filter: glowShadow(state),
          transform: state === "listening" ? `scale(${1 + clampedLevel * 0.14})` : undefined,
          transition: "filter 180ms ease, transform 90ms ease",
        }}
      >
        <img
          src="/orbit-mark.png"
          alt="Orbit"
          draggable={false}
          style={{
            width: "100%",
            height: "100%",
            objectFit: "contain",
            display: "block",
            filter: state === "paused" ? "saturate(0.88) sepia(0.18)" : state === "error" ? "saturate(0.9) hue-rotate(-14deg)" : "none",
          }}
        />
        {/* Thinking: diagonal luminous shimmer sweeping across Orbit's logo */}
        {state === "thinking" ? (
          <span
            aria-hidden
            style={{
              position: "absolute",
              inset: "-30%",
              width: "46%",
              background: "linear-gradient(90deg, transparent, rgba(255,255,255,0.88), rgba(165,180,252,0.55), transparent)",
              animation: "orbit-buddy-shimmer 1.15s ease-in-out infinite",
              pointerEvents: "none",
              mixBlendMode: "screen",
            }}
          />
        ) : null}
      </div>

      {/* State corner glyph badge: pause bars `||`, error `!`, done `✓` */}
      {badge ? (
        <span
          data-testid={`buddy-badge-${badge.kind}`}
          style={{
            position: "absolute",
            right: -2,
            bottom: -2,
            width: badgeSize,
            height: badgeSize,
            borderRadius: "9999px",
            background: badge.bg,
            border: "2px solid #ffffff",
            boxShadow: "0 2px 6px rgba(15, 23, 42, 0.28)",
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            color: "#ffffff",
            fontWeight: 800,
            fontSize: Math.max(9, Math.round(badgeSize * 0.56)),
            lineHeight: 1,
            pointerEvents: "none",
          }}
        >
          {badge.kind === "pause" ? (
            <span style={{ display: "inline-flex", gap: 2 }}>
              <span style={{ width: 2.2, height: Math.max(6, Math.round(badgeSize * 0.42)), borderRadius: 1, background: "#fff" }} />
              <span style={{ width: 2.2, height: Math.max(6, Math.round(badgeSize * 0.42)), borderRadius: 1, background: "#fff" }} />
            </span>
          ) : badge.kind === "done" ? (
            "✓"
          ) : (
            "!"
          )}
        </span>
      ) : null}

      {/* Soft elliptical ground shadow for showcase / floating idle feel */}
      {showShadow ? (
        <span
          aria-hidden
          style={{
            position: "absolute",
            bottom: -Math.round(size * 0.2),
            width: Math.round(size * 0.62),
            height: Math.max(6, Math.round(size * 0.12)),
            borderRadius: "9999px",
            background: "radial-gradient(ellipse at center, rgba(99, 102, 241, 0.24), transparent 72%)",
            pointerEvents: "none",
          }}
        />
      ) : null}
    </div>
  )
}
