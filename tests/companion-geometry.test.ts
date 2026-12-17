import { describe, expect, test } from "bun:test"
import {
  MIN_OVERLAY_SIZE,
  ORB_OFFSET,
  ORB_SIZE,
  RING_PAD,
  clampLocal,
  growToMinimum,
  localFrame,
  orbPosition,
  overlayRect,
  rectChanged,
  ringRect,
  toLocal,
} from "../src/features/companion/model/geometry"
import type { CompanionTarget } from "../src/features/companion/model/intents"

const FRAME = { x: 412, y: 188, w: 160, h: 28 }
const WINDOW = { x: 100, y: 80, w: 1200, h: 800 }
const target: CompanionTarget = { frame: FRAME, window: WINDOW, app: "Demo", title: "Demo" }

describe("overlayRect", () => {
  test("covers the driven window when its rectangle is known", () => {
    expect(overlayRect(target)).toEqual(WINDOW)
  })

  test("grows a lone frame to the minimum size around its centre", () => {
    expect(overlayRect({ frame: { x: 10, y: 20, w: 50, h: 20 }, app: "", title: "" })).toEqual({ x: 10 + 25 - MIN_OVERLAY_SIZE / 2, y: 20 + 10 - MIN_OVERLAY_SIZE / 2, w: MIN_OVERLAY_SIZE, h: MIN_OVERLAY_SIZE })
    expect(overlayRect({ frame: { x: 0, y: 0, w: 1000, h: 700 }, app: "", title: "" })).toEqual({ x: 0, y: 0, w: 1000, h: 700 })
  })

  test("is null with neither a window nor a frame", () => {
    expect(overlayRect(null)).toBeNull()
    expect(overlayRect({ app: "Demo", title: "Demo" })).toBeNull()
  })
})

describe("growToMinimum", () => {
  test("keeps the centre", () => {
    const grown = growToMinimum({ x: 100, y: 100, w: 10, h: 10 }, 240)
    expect(grown.x + grown.w / 2).toBe(105)
    expect(grown.y + grown.h / 2).toBe(105)
    expect(grown.w).toBe(240)
    expect(grown.h).toBe(240)
  })

  test("leaves an already large rect alone", () => {
    const big = { x: 1, y: 2, w: 500, h: 300 }
    expect(growToMinimum(big, 240)).toEqual(big)
  })
})

describe("toLocal / clampLocal", () => {
  test("shifts by the overlay origin", () => {
    expect(toLocal(FRAME, WINDOW)).toEqual({ x: 312, y: 108, w: 160, h: 28 })
    expect(toLocal(undefined, WINDOW)).toBeNull()
  })

  test("a rect entirely outside is null, a partially outside one is kept", () => {
    expect(toLocal({ x: 2000, y: 0, w: 10, h: 10 }, WINDOW)).toBeNull()
    expect(toLocal({ x: 0, y: 0, w: 50, h: 50 }, WINDOW)).toBeNull()
    expect(toLocal({ x: 80, y: 60, w: 50, h: 50 }, WINDOW)).toEqual({ x: -20, y: -20, w: 50, h: 50 })
  })

  test("clamps to the overlay and drops what is clipped away", () => {
    expect(clampLocal({ x: -100, y: -80, w: 50, h: 50 }, WINDOW)).toBeNull()
    expect(clampLocal({ x: -100, y: -80, w: 150, h: 100 }, WINDOW)).toEqual({ x: 0, y: 0, w: 50, h: 20 })
    expect(clampLocal({ x: 1100, y: 700, w: 500, h: 500 }, WINDOW)).toEqual({ x: 1100, y: 700, w: 100, h: 100 })
  })
})

describe("localFrame / ringRect", () => {
  test("the frame in local points", () => {
    expect(localFrame(target, WINDOW)).toEqual({ x: 312, y: 108, w: 160, h: 28 })
    expect(localFrame({ app: "Demo", title: "Demo" }, WINDOW)).toBeNull()
    expect(localFrame({ ...target, frame: { x: 5000, y: 5000, w: 10, h: 10 } }, WINDOW)).toBeNull()
  })

  test("the ring pads the frame and is clamped at the edges", () => {
    expect(ringRect(localFrame(target, WINDOW), WINDOW)).toEqual({ x: 312 - RING_PAD, y: 108 - RING_PAD, w: 160 + RING_PAD * 2, h: 28 + RING_PAD * 2 })
    expect(ringRect({ x: 0, y: 0, w: 20, h: 20 }, WINDOW)).toEqual({ x: 0, y: 0, w: 20 + RING_PAD, h: 20 + RING_PAD })
    expect(ringRect({ x: WINDOW.w - 20, y: WINDOW.h - 20, w: 20, h: 20 }, WINDOW)).toEqual({ x: WINDOW.w - 20 - RING_PAD, y: WINDOW.h - 20 - RING_PAD, w: 20 + RING_PAD, h: 20 + RING_PAD })
    expect(ringRect(null, WINDOW)).toBeNull()
  })
})

describe("orbPosition", () => {
  test("sits beside the ring's top-left corner", () => {
    expect(orbPosition(localFrame(target, WINDOW), WINDOW)).toEqual({ x: 312 - ORB_OFFSET, y: 108 - ORB_OFFSET })
  })

  test("is nudged back inside at every edge", () => {
    expect(orbPosition({ x: 0, y: 0, w: 10, h: 10 }, WINDOW)).toEqual({ x: 0, y: 0 })
    expect(orbPosition({ x: WINDOW.w - 5, y: WINDOW.h - 5, w: 10, h: 10 }, WINDOW)).toEqual({ x: WINDOW.w - ORB_SIZE, y: WINDOW.h - ORB_SIZE })
    expect(orbPosition({ x: -50, y: -50, w: 10, h: 10 }, WINDOW)).toEqual({ x: 0, y: 0 })
  })

  test("rests at the top-left with no frame and never leaves a tiny overlay", () => {
    expect(orbPosition(null, WINDOW)).toEqual({ x: 0, y: 0 })
    expect(orbPosition(null, { x: 0, y: 0, w: 10, h: 10 })).toEqual({ x: 0, y: 0 })
    expect(orbPosition({ x: 8, y: 8, w: 4, h: 4 }, { x: 0, y: 0, w: 40, h: 40 })).toEqual({ x: 0, y: 0 })
  })
})

describe("rectChanged", () => {
  test("null and a rect differ", () => {
    expect(rectChanged(null, WINDOW)).toBe(true)
    expect(rectChanged(WINDOW, null)).toBe(true)
    expect(rectChanged(null, null)).toBe(false)
  })

  test("sub-point differences are not worth moving the window", () => {
    expect(rectChanged(WINDOW, WINDOW)).toBe(false)
    expect(rectChanged(WINDOW, { ...WINDOW, x: WINDOW.x + 0.3, w: WINDOW.w - 0.2 })).toBe(false)
    expect(rectChanged(WINDOW, { ...WINDOW, x: WINDOW.x + 1 })).toBe(true)
    expect(rectChanged(WINDOW, { ...WINDOW, h: WINDOW.h + 2 })).toBe(true)
  })
})
