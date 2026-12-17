import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { emit, listen } from "@tauri-apps/api/event";
import { invoke } from "../lib/native";
import { COMPANION_ACTION_EVENT, COMPANION_STATE_EVENT, type CompanionFrame } from "../features/companion/model/bridge";
import { localFrame, orbPosition, ringRect, type Rect } from "../features/companion/model/geometry";
import { captionFor, frameFromPayload, modeOptions, orbColor, orbScale, ringColor, showConfirm, COLORS } from "./model";

/**
 * The overlay itself: one orb, one ring, one line of text, and — only when a
 * step is waiting — a confirmation card. Everything is positioned from the
 * frame's target; nothing here knows about Pi, sessions or drivers.
 *
 * Pointer handling is split: the ring is never clickable, the controls are
 * (the window becomes opaque to the pointer over the controls' rectangle,
 * which this component reports to Rust). Holding the orb talks; the mode row
 * switches mode; the red button stops everything.
 */
export function Companion() {
  const [frame, setFrame] = useState<CompanionFrame | null>(null);
  const [size, setSize] = useState(() => ({ w: window.innerWidth, h: window.innerHeight }));
  const controls = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const stop = listen<unknown>(COMPANION_STATE_EVENT, event => {
      const next = frameFromPayload(event.payload);
      if (!next) return;
      // Only an out-of-order frame is dropped. An equal sequence is not a
      // duplicate: the call's level and mute flag change without one.
      setFrame(previous => (previous && next.state.seq < previous.state.seq ? previous : next));
    });
    const onResize = () => setSize({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => {
      void stop.then(off => off()).catch(() => undefined);
      window.removeEventListener("resize", onResize);
    };
  }, []);

  // The controls' rectangle in window-local points is what Rust toggles
  // click-through against. Reported after every layout that can move it, and
  // cleared on unmount so the window never keeps swallowing clicks.
  const phase = frame?.state.phase ?? "idle";
  const seq = frame?.state.seq ?? -1;
  const confirming = frame ? showConfirm(frame) : false;
  useLayoutEffect(() => {
    const report = () => {
      const el = controls.current;
      if (!el) return;
      const box = el.getBoundingClientRect();
      const pill: Rect = { x: box.left, y: box.top, w: box.width, h: box.height };
      void invoke("companion_set_pill", { pill }).catch(() => undefined);
    };
    report();
    return () => {
      void invoke("companion_set_pill", { pill: null }).catch(() => undefined);
    };
  }, [phase, seq, confirming, size.w, size.h]);

  // The overlay's own place on screen: Rust may have pulled the window onto
  // a display's work area, so the origin is read back rather than assumed.
  const overlay: Rect = { x: window.screenX ?? 0, y: window.screenY ?? 0, w: size.w, h: size.h };
  const target = frame?.state.target ?? null;
  const frameLocal = localFrame(target, overlay);
  const ring = ringRect(frameLocal, overlay);
  const orb = orbPosition(frameLocal, overlay);
  const color = frame ? orbColor(frame.state.phase, frame.call.state, frame.call.muted) : COLORS.idle;
  const ringPaint = frame ? ringColor(frame.state.phase) : null;
  const caption = frame ? captionFor(frame) : "";
  const level = frame ? orbScale(frame.call.level) : 1;

  const act = (action: Record<string, unknown>) => void emit(COMPANION_ACTION_EVENT, action).catch(() => undefined);
  const talk = (pressed: boolean) => act({ type: "talk", pressed });

  return (
    <div style={{ position: "fixed", inset: 0, pointerEvents: "none" }}>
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
            border: `2px solid ${ringPaint}`,
            animation: phase === "planned" || phase === "confirming" ? "companion-pulse 1.4s ease-out infinite" : "none",
            opacity: 0.95,
          }}
        />
      ) : null}

      <div
        ref={controls}
        data-testid="controls"
        style={{
          position: "absolute",
          left: orb.x,
          top: orb.y,
          pointerEvents: "auto",
          display: "flex",
          alignItems: "flex-start",
          gap: 8,
          animation: "companion-rise 140ms ease-out",
        }}
      >
        <div
          data-testid="orb"
          role="button"
          aria-label="按住说话"
          onPointerDown={event => {
            event.preventDefault();
            event.currentTarget.setPointerCapture(event.pointerId);
            talk(true);
          }}
          onPointerUp={() => talk(false)}
          onPointerCancel={() => talk(false)}
          style={{
            width: 40,
            height: 40,
            borderRadius: 20,
            background: color,
            boxShadow: `0 0 0 3px rgba(255,255,255,0.6), 0 2px 10px rgba(0,0,0,0.25)`,
            transform: `scale(${level})`,
            transition: "background 160ms, transform 90ms",
            cursor: "pointer",
            flex: "0 0 auto",
            animation: frame?.call.state === "listening" && !frame.call.muted ? "companion-breathe 1.6s ease-in-out infinite" : "none",
          }}
        />
        <div style={{ display: "flex", flexDirection: "column", gap: 6, maxWidth: 360 }}>
          {caption ? (
            <div
              data-testid="caption"
              style={{
                background: COLORS.paper,
                color: COLORS.ink,
                borderRadius: 12,
                padding: "6px 10px",
                fontSize: 13,
                lineHeight: "18px",
                boxShadow: "0 2px 10px rgba(0,0,0,0.18)",
                whiteSpace: "pre-wrap",
              }}
            >
              {caption}
            </div>
          ) : null}

          {frame && confirming && frame.state.confirm ? (
            <div
              data-testid="confirm"
              style={{
                background: COLORS.paper,
                color: COLORS.ink,
                borderRadius: 14,
                padding: 10,
                fontSize: 13,
                lineHeight: "18px",
                boxShadow: "0 4px 18px rgba(0,0,0,0.25)",
                border: `1px solid ${COLORS.amber}`,
                display: "flex",
                flexDirection: "column",
                gap: 8,
              }}
            >
              <div>{frame.state.confirm.summary}</div>
              <div style={{ display: "flex", gap: 6 }}>
                <button
                  data-testid="confirm-yes"
                  onClick={() => act({ type: "confirm", accept: true })}
                  style={{ border: 0, borderRadius: 8, padding: "4px 10px", background: COLORS.amber, color: "#fff", fontSize: 13, cursor: "pointer" }}
                >
                  可以
                </button>
                <button
                  data-testid="confirm-no"
                  onClick={() => act({ type: "confirm", accept: false })}
                  style={{ border: 0, borderRadius: 8, padding: "4px 10px", background: "#e5e7eb", color: COLORS.ink, fontSize: 13, cursor: "pointer" }}
                >
                  不要
                </button>
              </div>
            </div>
          ) : null}

          {frame ? (
            <div data-testid="modes" style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
              {modeOptions().map(option => {
                const active = option.mode === frame.mode;
                return (
                  <button
                    key={option.mode}
                    data-testid={`mode-${option.mode}`}
                    onClick={() => act({ type: "mode", mode: option.mode })}
                    style={{
                      border: 0,
                      borderRadius: 999,
                      padding: "3px 8px",
                      fontSize: 11,
                      cursor: "pointer",
                      background: active ? COLORS.accent : "rgba(255,255,255,0.85)",
                      color: active ? "#fff" : COLORS.ink,
                      boxShadow: "0 1px 4px rgba(0,0,0,0.15)",
                    }}
                  >
                    {option.label}
                  </button>
                );
              })}
              {frame.escX2 ? (
                <span data-testid="esc-hint" title="任何应用里连按两次 Esc 即可停止" style={{ alignSelf: "center", fontSize: 11, color: "rgba(255,255,255,0.9)", background: "rgba(17,24,39,0.75)", borderRadius: 999, padding: "3px 8px" }}>
                  Esc ×2 停止
                </span>
              ) : null}
              <button
                data-testid="stop"
                onClick={() => act({ type: "stop" })}
                style={{ border: 0, borderRadius: 999, padding: "3px 8px", fontSize: 11, cursor: "pointer", background: COLORS.red, color: "#fff", boxShadow: "0 1px 4px rgba(0,0,0,0.15)" }}
              >
                停止
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
