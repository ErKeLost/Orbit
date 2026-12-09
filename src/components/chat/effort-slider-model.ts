type EffortFieldMode = "off" | "minimal" | "low" | "medium" | "high" | "extra" | "max";

const LABEL_ACCENT_STRENGTH: Record<EffortFieldMode, number> = {
  off: 0,
  minimal: 36,
  low: 42,
  medium: 48,
  high: 54,
  extra: 60,
  max: 66,
};

const VISUAL_SLOT: Record<string, number> = {
  none: 0,
  off: 0,
  minimal: 1,
  low: 1,
  medium: 2,
  high: 3,
  extra: 4,
  xhigh: 4,
  max: 5,
};

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const smoothstep = (value: number) => {
  const x = clamp(value, 0, 1);
  return x * x * (3 - 2 * x);
};
const normalize = (level?: string) => (level ?? "").trim().toLowerCase().replace(/[\s_-]+/g, "");

export function effortLabel(level?: string) {
  if (!level || level === "off") return "Off";
  if (level === "xhigh") return "XHigh";
  return level.charAt(0).toUpperCase() + level.slice(1);
}

/** Medium 是速度和质量之间的推荐档，demo 里它是轨道上那根竖条。 */
export function effortIsRecommended(level?: string) {
  return effortFieldMode(level) === "medium";
}

/**
 * 最高档启用 Galaxy 的像素网格和光柱。最高只到 High 的模型同样能看到。
 */
export function effortIsGalaxy(level: string | undefined, levels: readonly string[]) {
  return levels.length > 0 && level === levels[levels.length - 1];
}

export function effortVisualSlot(level?: string) {
  return VISUAL_SLOT[normalize(level)] ?? 0;
}

export function effortVisualPosition(level?: string) {
  return VISUAL_SLOT[normalize(level)] ?? 0;
}

export function effortFieldMode(level?: string): EffortFieldMode {
  const canonical = normalize(level);
  if (canonical === "max") return "max";
  if (canonical === "extra" || canonical === "xhigh") return "extra";
  if (canonical === "high") return "high";
  if (canonical === "medium") return "medium";
  if (canonical === "low") return "low";
  if (canonical === "minimal") return "minimal";
  return "off";
}

export function effortLabelAccentStrength(levels: readonly string[], value: number) {
  const max = Math.max(0, levels.length - 1);
  const safe = clamp(Number.isFinite(value) ? value : 0, 0, max);
  const lowerIndex = Math.floor(safe);
  const upperIndex = Math.min(lowerIndex + 1, max);
  const amount = smoothstep(safe - lowerIndex);
  const lower = LABEL_ACCENT_STRENGTH[effortFieldMode(levels[lowerIndex])];
  const upper = LABEL_ACCENT_STRENGTH[effortFieldMode(levels[upperIndex])];
  return lower + (upper - lower) * amount;
}

export function magnetizeEffort(value: number, targets: number[]) {
  if (!targets.length) return value;
  let nearest = targets[0];
  let distance = Number.POSITIVE_INFINITY;
  for (const target of targets) {
    const delta = Math.abs(value - target);
    if (delta < distance) {
      distance = delta;
      nearest = target;
    }
  }
  if (distance < 0.001 || distance > 0.5) return value;
  const delta = value - nearest;
  const strength = 1 - distance / 0.5;
  return value - delta * (0.68 + 0.42 * strength) * strength * strength;
}
