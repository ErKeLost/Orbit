import { useSyncExternalStore } from "react";
import { SEASONS, type Season } from "./seasonAssets";

/**
 * 输入框四季装饰选哪个季节。
 *
 * `auto`（默认）按日历走（北半球）：3–5 春、6–8 夏、9–11 秋、12–2 冬。
 * 也可以钉死某一季，或 `off` 关掉。这是本机偏好，不进 settings.json；外观页有下拉。
 *
 * 临时看效果不用改设置：URL 带 `?season=spring` 就在这一页强制春天，
 * 刷新去掉参数即恢复。这个覆盖不落盘。
 */
export type SeasonPref = Season | "auto" | "off";

const KEY = "orbit.composer.season";
const QUERY = "season";
const CHANGE = "orbit:composer-season-change";
const VALID: readonly string[] = ["auto", "off", ...SEASONS];

function isSeason(value: unknown): value is Season {
  return typeof value === "string" && (SEASONS as readonly string[]).includes(value);
}

function isPref(value: unknown): value is SeasonPref {
  return typeof value === "string" && VALID.includes(value);
}

export function calendarSeason(date: Date = new Date()): Season {
  const month = date.getMonth();
  if (month >= 2 && month <= 4) return "spring";
  if (month >= 5 && month <= 7) return "summer";
  if (month >= 8 && month <= 10) return "autumn";
  return "winter";
}

export const SEASON_LABELS: Record<SeasonPref, string> = {
  auto: "跟随季节",
  off: "关闭",
  spring: "春",
  summer: "夏",
  autumn: "秋",
  winter: "冬",
};

function readStored(): SeasonPref {
  try {
    const stored = localStorage.getItem(KEY);
    if (isPref(stored)) return stored;
  } catch {
    /* 私密模式读不到就按 auto */
  }
  return "auto";
}

function readUrlOverride(): Season | null {
  try {
    const fromUrl = new URLSearchParams(window.location.search).get(QUERY);
    return isSeason(fromUrl) ? fromUrl : null;
  } catch {
    return null;
  }
}

let stored = readStored();
let urlOverride = readUrlOverride();
const listeners = new Set<() => void>();

/** 当前该显示哪一季；null = 关。 */
function resolve(): Season | null {
  if (stored === "off") return null;
  return urlOverride ?? (stored === "auto" ? calendarSeason() : stored);
}

/** 同步读，给非 React 的调用点用。 */
export function composerSeason(): Season | null {
  return resolve();
}

export function composerSeasonPref(): SeasonPref {
  return stored;
}

export function setComposerSeason(next: SeasonPref) {
  if (stored === next) return;
  stored = next;
  try {
    localStorage.setItem(KEY, next);
  } catch {
    /* 写不进去也认内存里这一份 */
  }
  for (const listener of listeners) listener();
  window.dispatchEvent(new Event(CHANGE));
}

/** ComposerBox 只订阅这一个值，切季节时它才重渲。 */
export function useComposerSeason(): Season | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      const onStorage = () => {
        stored = readStored();
        listener();
      };
      const onChange = () => listener();
      window.addEventListener(CHANGE, onChange);
      window.addEventListener("storage", onStorage);
      return () => {
        listeners.delete(listener);
        window.removeEventListener(CHANGE, onChange);
        window.removeEventListener("storage", onStorage);
      };
    },
    resolve,
    resolve,
  );
}

/** 外观页的下拉用：读偏好、写偏好。 */
export function useComposerSeasonPref(): [SeasonPref, (next: SeasonPref) => void] {
  const pref = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      const onStorage = () => {
        stored = readStored();
        listener();
      };
      window.addEventListener(CHANGE, onStorage);
      window.addEventListener("storage", onStorage);
      return () => {
        listeners.delete(listener);
        window.removeEventListener(CHANGE, onStorage);
        window.removeEventListener("storage", onStorage);
      };
    },
    () => stored,
    () => stored,
  );
  return [pref, setComposerSeason];
}

// 开发时在 DevTools 里直接切季节看效果：`__orbitSetSeason("summer")`，不落盘、不用刷新。
declare global {
  interface Window {
    __orbitSetSeason?: (next: Season | "auto") => void;
  }
}
if (import.meta.env.DEV && typeof window !== "undefined") {
  window.__orbitSetSeason = (next: Season | "auto") => {
    urlOverride = next === "auto" ? null : next;
    for (const listener of listeners) listener();
  };
}
