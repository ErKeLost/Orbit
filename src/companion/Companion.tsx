import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { emit, listen } from "@tauri-apps/api/event"
import { motion } from "motion/react"
import { invoke } from "../lib/native"
import {
  COMPANION_ACTION_EVENT,
  COMPANION_READY_EVENT,
  COMPANION_STATE_EVENT,
  type CompanionFrame,
} from "../features/companion/model/bridge"
import { localFrame, orbPosition, ringRect, type Rect } from "../features/companion/model/geometry"
import { OrbitBuddyAvatar } from "../features/companion/OrbitBuddyAvatar"
import {
  buddyVisualState,
  captionFor,
  frameFromPayload,
  modeOptions,
  orbColor,
  orbScale,
  ringColor,
  showConfirm,
  COLORS,
} from "./model"

const CONFIRM_SECONDS = 30

/**
 * Orbit Desktop Companion overlay:
 * Renders our Orbit Logo (`/orbit-mark.png`) with all 7 animated states
 * (Idle, Listening, Thinking, Working, Paused, Error, Done), spring flight to
 * target controls, click ripples, Guide SVG ink annotations, and a countdown
 * confirmation pill that never approves itself via Return.
 */
export function Companion() {
  const [frame, setFrame] = useState<CompanionFrame | null>(null)
  const [size, setSize] = useState(() => ({ w: window.innerWidth, h: window.innerHeight }))
  const [confirmLeft, setConfirmLeft] = useState(CONFIRM_SECONDS)
  const [confirmHover, setConfirmHover] = useState(false)
  const controls = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const stop = listen<unknown>(COMPANION_STATE_EVENT, event => {
      const next = frameFromPayload(event.payload)
      if (!next) return
      setFrame(previous => (previous && next.state.seq < previous.state.seq ? previous : next))
    })
    void emit(COMPANION_READY_EVENT, {}).catch(() => undefined)
    const onResize = () => setSize({ w: window.innerWidth, h: window.innerHeight })
    window.addEventListener("resize", onResize)
    return () => {
      void stop.then(off => off()).catch(() => undefined)
      window.removeEventListener("resize", onResize)
    }
  }, [])

  const phase = frame?.state.phase ?? "idle"
  const seq = frame?.state.seq ?? -1
  const confirming = frame ? showConfirm(frame) : false

  // Reset and tick the 30s confirmation countdown (pauses on hover).
  useEffect(() => {
    if (!confirming) {
      setConfirmLeft(CONFIRM_SECONDS)
      setConfirmHover(false)
      return
    }
    setConfirmLeft(CONFIRM_SECONDS)
  }, [confirming, frame?.state.confirm?.summary])

  useEffect(() => {
    if (!confirming || confirmHover) return
    const timer = window.setInterval(() => {
      setConfirmLeft(prev => (prev > 1 ? prev - 1 : 0))
    }, 1000)
    return () => window.clearInterval(timer)
  }, [confirming, confirmHover])

  // Report controls rectangle to Rust so click-through lifts ONLY over interactive controls.
  useLayoutEffect(() => {
    const report = () => {
      const el = controls.current
      if (!el) return
      const box = el.getBoundingClientRect()
      const pill: Rect = { x: box.left, y: box.top, w: box.width, h: box.height }
      void invoke("companion_set_pill", { pill }).catch(() => undefined)
    }
    report()
    const timer = window.setTimeout(report, 180)
    return () => {
      window.clearTimeout(timer)
      void invoke("companion_set_pill", { pill: null }).catch(() => undefined)
    }
  }, [phase, seq, confirming, size.w, size.h, frame?.voice?.status, frame?.voice?.transcript])

  const overlay: Rect = { x: window.screenX ?? 0, y: window.screenY ?? 0, w: size.w, h: size.h }
  const target = frame?.state.target ?? null
  const frameLocal = localFrame(target, overlay)
  const ring = ringRect(frameLocal, overlay)
  const guideLocal = localFrame(frame?.state.guideInk?.target ?? null, overlay)

  // When there is no target yet (pressing ⌃⇧Space to talk!), anchor the Orbit
  // mascot at a graceful lower-center dock rather than crowding (0,0) under the menu bar.
  const resting = {
    x: Math.max(24, Math.round((size.w - 380) / 2)),
    y: Math.max(24, Math.min(size.h - 148, Math.round(size.h * 0.78))),
  }
  const orb = frameLocal ? orbPosition(frameLocal, overlay) : resting

  const visualState = buddyVisualState(frame)
  const accentColor = frame ? orbColor(frame.state.phase, frame.call.state, frame.call.muted) : COLORS.idle
  const ringPaint = frame ? ringColor(frame.state.phase) : null
  const caption = frame ? captionFor(frame) : ""
  const micLevel = frame?.call.level ?? 0
  const scaled = frame ? orbScale(micLevel) : 1

  const act = (action: Record<string, unknown>) => void emit(COMPANION_ACTION_EVENT, action).catch(() => undefined)
  const talk = (pressed: boolean) => act({ type: "talk", pressed })

  const targetCenter = ring ? { x: ring.x + ring.w / 2, y: ring.y + ring.h / 2 } : null
  const guideCenter = guideLocal ? { x: guideLocal.x + guideLocal.w / 2, y: guideLocal.y + guideLocal.h / 2 } : null

  return (
    <div style={{ position: "fixed", inset: 0, pointerEvents: "none" }}>
      {/* Guide mode SVG ink layer: circle, highlight, pointing arrow, step label */}
      {guideLocal && guideCenter && frame?.state.guideInk ? (
        <svg
          data-testid="guide-ink"
          width={size.w}
          height={size.h}
          style={{ position: "fixed", inset: 0, pointerEvents: "none", overflow: "visible" }}
        >
          <defs>
            <marker id="orbit-guide-arrow" markerWidth="10" markerHeight="10" refX="8" refY="5" orient="auto">
              <path d="M 0 1 L 10 5 L 0 9 z" fill={COLORS.accent} />
            </marker>
          </defs>
          <rect
            x={guideLocal.x - 4}
            y={guideLocal.y - 4}
            width={guideLocal.w + 8}
            height={guideLocal.h + 8}
            rx={10}
            fill="rgba(99, 102, 241, 0.14)"
            stroke={COLORS.accent}
            strokeWidth={2.5}
            strokeDasharray="6 4"
          />
          <line
            x1={orb.x + 24}
            y1={orb.y + 24}
            x2={guideCenter.x}
            y2={guideCenter.y}
            stroke={COLORS.accent}
            strokeWidth={2.5}
            strokeLinecap="round"
            markerEnd="url(#orbit-guide-arrow)"
            opacity={0.85}
          />
        </svg>
      ) : null}

      {/* Target highlight ring */}
      {ring && ringPaint ? (
        <div
          data-testid="ring"
          style={{
            position: "absolute",
            left: ring.x,
            top: ring.y,
            width: ring.w,
            height: ring.h,
            borderRadius: 10,
            border: `2.5px solid ${ringPaint}`,
            background: phase === "confirming" ? "rgba(245, 158, 11, 0.10)" : "rgba(99, 102, 241, 0.08)",
            animation: phase === "planned" || phase === "confirming" ? "companion-pulse 1.4s ease-out infinite" : "none",
            opacity: 0.96,
            transition: "left 200ms ease-out, top 200ms ease-out, width 200ms ease-out, height 200ms ease-out",
          }}
        />
      ) : null}

      {/* Click ripple burst when an action just landed */}
      {phase === "acted" && targetCenter ? (
        <div
          key={`ripple-${seq}`}
          data-testid="ripple"
          style={{
            position: "absolute",
            left: targetCenter.x,
            top: targetCenter.y,
            width: 30,
            height: 30,
            borderRadius: "9999px",
            border: `2.5px solid ${COLORS.accent}`,
            animation: "companion-ripple 0.55s ease-out forwards",
            pointerEvents: "none",
          }}
        />
      ) : null}

      {/* Orbit Logo Buddy + frosted caption + confirm pill + mode dock */}
      <motion.div
        ref={controls}
        data-testid="controls"
        initial={false}
        animate={{ x: orb.x, y: orb.y }}
        transition={{ type: "spring", stiffness: 320, damping: 28, mass: 0.8 }}
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          pointerEvents: "auto",
          display: "flex",
          alignItems: "flex-start",
          gap: 10,
        }}
      >
        <div
          data-testid="orb"
          data-buddy-state={visualState}
          role="button"
          aria-label="按住说话"
          onPointerDown={event => {
            event.preventDefault()
            event.currentTarget.setPointerCapture?.(event.pointerId)
            talk(true)
          }}
          onPointerUp={() => talk(false)}
          onPointerCancel={() => talk(false)}
          style={{
            padding: 2,
            borderRadius: "9999px",
            boxShadow: `0 0 0 2px rgba(255,255,255,0.75), 0 4px 16px ${accentColor}44`,
            background: "rgba(255,255,255,0.78)",
            backdropFilter: "blur(10px)",
            transform: `scale(${visualState === "listening" ? scaled : 1})`,
            transition: "transform 90ms ease, box-shadow 180ms ease",
            cursor: "pointer",
            flex: "0 0 auto",
          }}
        >
          <OrbitBuddyAvatar state={visualState} size={44} micLevel={micLevel} interactive />
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 6, maxWidth: 370 }}>
          {caption ? (
            <div
              data-testid="caption"
              style={{
                background: COLORS.paper,
                color: COLORS.ink,
                borderRadius: 14,
                padding: "7px 12px",
                fontSize: 13,
                lineHeight: "19px",
                boxShadow: "0 4px 16px rgba(15, 23, 42, 0.16), 0 0 0 1px rgba(15, 23, 42, 0.06)",
                backdropFilter: "blur(16px)",
                whiteSpace: "pre-wrap",
                display: "flex",
                alignItems: "center",
                gap: 7,
              }}
            >
              <span
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: "9999px",
                  background: accentColor,
                  flex: "0 0 auto",
                }}
              />
              <span>{caption}</span>
            </div>
          ) : null}

          {frame && confirming && frame.state.confirm ? (
            <div
              data-testid="confirm"
              onMouseEnter={() => setConfirmHover(true)}
              onMouseLeave={() => setConfirmHover(false)}
              style={{
                background: COLORS.paper,
                color: COLORS.ink,
                borderRadius: 16,
                padding: "10px 12px",
                fontSize: 13,
                lineHeight: "18px",
                boxShadow: "0 6px 22px rgba(15, 23, 42, 0.22)",
                border: `1.5px solid ${COLORS.amber}`,
                backdropFilter: "blur(18px)",
                display: "flex",
                flexDirection: "column",
                gap: 8,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span
                  aria-label={`剩余 ${confirmLeft} 秒`}
                  style={{
                    width: 24,
                    height: 24,
                    borderRadius: "9999px",
                    border: `2px solid ${COLORS.amber}`,
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    fontSize: 11,
                    fontWeight: 700,
                    color: COLORS.amber,
                    flex: "0 0 auto",
                  }}
                >
                  {confirmLeft}
                </span>
                <span style={{ fontWeight: 500 }}>{frame.state.confirm.summary}</span>
              </div>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <div style={{ display: "flex", gap: 6 }}>
                  <button
                    type="button"
                    data-testid="confirm-yes"
                    onClick={() => act({ type: "confirm", accept: true })}
                    style={{
                      border: 0,
                      borderRadius: 9,
                      padding: "5px 12px",
                      background: COLORS.amber,
                      color: "#fff",
                      fontSize: 12,
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    可以
                  </button>
                  <button
                    type="button"
                    data-testid="confirm-no"
                    onClick={() => act({ type: "confirm", accept: false })}
                    style={{
                      border: 0,
                      borderRadius: 9,
                      padding: "5px 12px",
                      background: "#e5e7eb",
                      color: COLORS.ink,
                      fontSize: 12,
                      fontWeight: 500,
                      cursor: "pointer",
                    }}
                  >
                    不要
                  </button>
                </div>
                <span style={{ fontSize: 11, color: "#6b7280" }}>也可按住说话说「可以 / 不要」</span>
              </div>
            </div>
          ) : null}

          {frame ? (
            <div data-testid="modes" style={{ display: "flex", gap: 4, flexWrap: "wrap", alignItems: "center" }}>
              {modeOptions().map(option => {
                const active = option.mode === frame.mode
                return (
                  <button
                    type="button"
                    key={option.mode}
                    data-testid={`mode-${option.mode}`}
                    onClick={() => act({ type: "mode", mode: option.mode })}
                    style={{
                      border: 0,
                      borderRadius: 999,
                      padding: "3px 9px",
                      fontSize: 11,
                      fontWeight: active ? 600 : 500,
                      cursor: "pointer",
                      background: active ? COLORS.accent : "rgba(255,255,255,0.90)",
                      color: active ? "#fff" : COLORS.ink,
                      boxShadow: "0 1px 6px rgba(15, 23, 42, 0.14)",
                    }}
                  >
                    {option.label}
                  </button>
                )
              })}
              {frame.escX2 ? (
                <span
                  data-testid="esc-hint"
                  title="任何应用里连按两次 Esc 即可停止"
                  style={{
                    alignSelf: "center",
                    fontSize: 11,
                    color: "rgba(255,255,255,0.92)",
                    background: "rgba(17,24,39,0.78)",
                    borderRadius: 999,
                    padding: "3px 8px",
                  }}
                >
                  Esc ×2 停止
                </span>
              ) : null}
              <button
                type="button"
                data-testid="stop"
                onClick={() => act({ type: "stop" })}
                style={{
                  border: 0,
                  borderRadius: 999,
                  padding: "3px 9px",
                  fontSize: 11,
                  fontWeight: 600,
                  cursor: "pointer",
                  background: COLORS.red,
                  color: "#fff",
                  boxShadow: "0 1px 6px rgba(239, 68, 68, 0.30)",
                }}
              >
                停止
              </button>
            </div>
          ) : null}
        </div>
      </motion.div>
    </div>
  )
}
