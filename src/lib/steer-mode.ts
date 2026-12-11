import { useSyncExternalStore } from "react";
import { persistState } from "./persistent";

/**
 * 「引导模式」：一轮正在跑的时候，回车发出去的消息往哪儿去。
 *
 * pi 给了两种投递方式（`rpc-commands.md` 的 `steer` / `follow_up`），但它们
 * 是两条 RPC，不是 pi 的偏好：`set_steering_mode` 只管「一次送几条」，决定
 * 不了「这条该不该插进当前回合」。所以这是 Orbit 自己的本机偏好，不进
 * settings.json，也不跟着配对走。
 *
 * 关掉（默认）：回车排队，等这一轮把工具调用跑完、没有更多引导消息之后再由 pi
 * 取走——就是 `follow_up`。
 * 打开：回车插进当前回合，工具调用一结束、下一次 LLM 调用之前就送到——`steer`。
 *
 * 两种情况里 ⌥Enter 都是反过来的那个，所以任何一端都不必进设置页才能用另一种。
 */
const KEY = "orbit.steerMode";
const CHANGE = "orbit:steer-mode-change";

function read(): boolean {
  try {
    // 默认开：Enter 就是引导。以前默认关（排队到本轮结束），结果是「我发了 steering，
    // 怎么等这么久」——那其实一条都没插进去，全都排在这一轮最后。显式存过 "false"
    // 的用户仍然按他选的来。
    return localStorage.getItem(KEY) !== "false";
  } catch {
    // 私密模式：读不到就按默认（引导）算。
    return true;
  }
}

let enabled = read();
const listeners = new Set<() => void>();

/** 同步读，给非 React 的调用点（测试、快捷键处理）用。 */
export function steerModeEnabled(): boolean {
  return enabled;
}

export function setSteerMode(on: boolean) {
  if (enabled === on) return;
  enabled = on;
  try {
    localStorage.setItem(KEY, String(on));
  } catch {
    /* 写不进去也认内存里这一份，下次启动回到默认 */
  }
  persistState(KEY, String(on));
  for (const listener of listeners) listener();
  window.dispatchEvent(new Event(CHANGE));
}

/** Composer 只订阅这一个布尔值，切开关时它才重渲。 */
export function useSteerMode(): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      const onStorage = () => listener();
      window.addEventListener(CHANGE, onStorage);
      window.addEventListener("storage", onStorage);
      return () => {
        listeners.delete(listener);
        window.removeEventListener(CHANGE, onStorage);
        window.removeEventListener("storage", onStorage);
      };
    },
    () => enabled,
    () => enabled,
  );
}
