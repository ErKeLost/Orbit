/**
 * Companion geometry: screen points ↔ overlay-local points.
 *
 * The overlay window is placed exactly over the driven window's rectangle,
 * so the ring around the chosen element is drawn at `frame − window.origin`
 * in CSS pixels. Retina scale never enters this file: both rectangles come
 * from the driver in screen points, and a webview's CSS pixel is a point.
 */
import type { CompanionTarget, Rect } from "./intents"

export type { Rect } from "./intents"

/** A window smaller than this gets a centred box so the orb and the pill still fit. */
export const MIN_OVERLAY_SIZE = 240
/** Breathing room between the element's frame and the ring drawn around it. */
export const RING_PAD = 6
/** The orb's edge, in points. */
export const ORB_SIZE = 56
/** How far the orb's centre sits from the ring's top-left corner. */
export const ORB_OFFSET = 18

/**
 * The rectangle the overlay window should cover, in screen points.
 *
 * With a window rectangle that is the window. With only a frame (a driver
 * that did not report window geometry) it is the frame grown to at least
 * `MIN_OVERLAY_SIZE`, centred on it. With neither there is nothing to cover.
 */
export function overlayRect(target: CompanionTarget | null): Rect | null {
  if (!target) return null
  if (target.window) return target.window
  if (!target.frame) return null
  return growToMinimum(target.frame, MIN_OVERLAY_SIZE)
}

/** Grows a rect to at least `size` on each side, keeping its centre. */
export function growToMinimum(rect: Rect, size: number): Rect {
  const w = Math.max(rect.w, size)
  const h = Math.max(rect.h, size)
  const cx = rect.x + rect.w / 2
  const cy = rect.y + rect.h / 2
  return { x: cx - w / 2, y: cy - h / 2, w, h }
}

/** Shifts a screen-points rect into the overlay's local space; null when it lies entirely outside. */
export function toLocal(rect: Rect | undefined, overlay: Rect): Rect | null {
  if (!rect) return null
  const x = rect.x - overlay.x
  const y = rect.y - overlay.y
  if (x >= overlay.w || y >= overlay.h || x + rect.w <= 0 || y + rect.h <= 0) return null
  return { x, y, w: rect.w, h: rect.h }
}

/** Clamps a local rect to the overlay's bounds; an empty result means it was clipped away entirely. */
export function clampLocal(rect: Rect, overlay: Rect): Rect | null {
  const x0 = Math.max(0, rect.x)
  const y0 = Math.max(0, rect.y)
  const x1 = Math.min(overlay.w, rect.x + rect.w)
  const y1 = Math.min(overlay.h, rect.y + rect.h)
  if (!(x1 > x0) || !(y1 > y0)) return null
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
}

/** The element's frame in overlay-local points, or null when there is nothing to point at. */
export function localFrame(target: CompanionTarget | null, overlay: Rect): Rect | null {
  const local = toLocal(target?.frame, overlay)
  return local ? clampLocal(local, overlay) : null
}

/** The ring drawn around the frame: padded, clamped, never degenerate. */
export function ringRect(frameLocal: Rect | null, overlay: Rect): Rect | null {
  if (!frameLocal) return null
  return clampLocal({ x: frameLocal.x - RING_PAD, y: frameLocal.y - RING_PAD, w: frameLocal.w + RING_PAD * 2, h: frameLocal.h + RING_PAD * 2 }, overlay)
}

/**
 * Where the orb sits: beside the ring's top-left corner, nudged back inside
 * the overlay when the ring is at an edge. With no ring it rests at the
 * overlay's top-left so the person can still see the companion is alive.
 */
export function orbPosition(frameLocal: Rect | null, overlay: Rect): { x: number; y: number } {
  const anchor = frameLocal ?? { x: 0, y: 0, w: 0, h: 0 }
  const x = Math.min(Math.max(anchor.x - ORB_OFFSET, 0), Math.max(overlay.w - ORB_SIZE, 0))
  const y = Math.min(Math.max(anchor.y - ORB_OFFSET, 0), Math.max(overlay.h - ORB_SIZE, 0))
  return { x, y }
}

/** True when two rectangles differ enough to be worth moving the window for. */
export function rectChanged(previous: Rect | null, next: Rect | null): boolean {
  if (!previous || !next) return previous !== next
  return Math.abs(previous.x - next.x) > 0.5 || Math.abs(previous.y - next.y) > 0.5 || Math.abs(previous.w - next.w) > 0.5 || Math.abs(previous.h - next.h) > 0.5
}
