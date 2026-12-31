import type { SeasonScene } from "./seasonScene";

/**
 * 四季装饰的交互总线：Composer 的真实事件 → 正在跑的 WebGL 场景。
 * 场景可能不止一个（多窗格），所以是集合；没场景时这些调用是空操作。
 */
const scenes = new Set<SeasonScene>();
const gustListeners = new Set<() => void>();

/** 发送 / 提交：一阵风。花弯腰、叶子吹散、雪扬起、蜂群惊散、鱼惊散。 */
export function seasonGust(strength = 1) {
  for (const scene of scenes) scene.gust(strength);
  for (const listener of gustListeners) listener();
}

/** 每次输入：轻轻一抖（场景内部有限幅，连打不会越抖越大）。 */
export function seasonPulse() {
  for (const scene of scenes) scene.pulse();
}

/** 输入框聚焦：花草精神一点，摆幅放大。 */
export function seasonFocus(focused: boolean) {
  for (const scene of scenes) scene.setFocus(focused);
}

export function registerSeasonScene(scene: SeasonScene) {
  scenes.add(scene);
  return () => {
    scenes.delete(scene);
  };
}

export function onSeasonGust(listener: () => void) {
  gustListeners.add(listener);
  return () => {
    gustListeners.delete(listener);
  };
}
