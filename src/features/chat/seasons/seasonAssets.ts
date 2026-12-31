/**
 * 输入框四季装饰的素材与构图。
 *
 * 原则：**不贴整条照片**。所有季节都是「沿输入框上边缘程序化摆放的单体」：
 *   冬：SVG 雪盖沿圆角走 + 角落霜花 + 稀疏雪花
 *   春：几株单体植物以根部锚在边缘上各自摇摆 + 藤蔓垂进框里 + 蜂蝶
 *   夏：SVG 折射亮线沿圆角走 + 框内水色 / 焦散 / 光柱 / 小鱼
 *   秋：二十来片单叶散落在边缘上 + 打旋的落叶
 * 图都是黑底写实照片抠出来的 alpha PNG（scripts/season-key-assets.mjs）。
 */
export type Season = "spring" | "summer" | "autumn" | "winter";

export const SEASONS: readonly Season[] = ["spring", "summer", "autumn", "winter"];

export const SPRITES = {
  bee: "/seasons/bee.png",
  butterfly: "/seasons/butterfly.png",
  leaf: "/seasons/leaf.png",
  fish: "/seasons/fish.png",
  daisy: "/seasons/daisy.png",
  cosmos: "/seasons/cosmos.png",
  lavender: "/seasons/lavender.png",
  grass: "/seasons/grass.png",
  buttercup: "/seasons/buttercup.png",
  leafy: "/seasons/leafy.png",
  vine: "/seasons/vine.png",
} as const;

export const TEXTURES = {
  frost: "/seasons/frost.jpg",
} as const;

/** bezel 的圆角半径（tokens.css 里的 rounded-shell）。SVG 路径要沿它走。 */
export const SHELL_RADIUS = 24;

/** 天空区的基础高度（px）；实际高度见 skyFor()。 */
export const SKY = 150;

/** 单体按框宽等比缩放：900px 宽时 1:1，窄不小于 0.8，宽不大于 1.4。 */
export const scaleFor = (width: number) => Math.min(1.4, Math.max(0.8, width / 900));

/** 天空区高度：够放最高的植物（~145px × 缩放）再留一点。 */
export function skyFor(width: number) {
  return Math.round(Math.max(SKY, 145 * scaleFor(width) + 20));
}

/** 每季基础风力（弧度级摆幅系数）。雪和水没有可摆的东西。 */
export const WIND: Record<Season, number> = { spring: 1, summer: 0, autumn: 0.15, winter: 0 };

export type PlantKind = "daisy" | "cosmos" | "lavender" | "grass" | "buttercup" | "leafy";

export interface PlantSpec {
  kind: PlantKind;
  /** 0–1，相对输入框宽度的位置。 */
  at: number;
  height: number;
  /** 摆幅系数：草最软、花头重。 */
  sway: number;
}

/** 确定性伪随机（mulberry32），刷新布局不变。 */
function prng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const MID_FLOWERS: PlantKind[] = ["cosmos", "buttercup", "daisy", "cosmos", "cosmos"];

/**
 * 一片草地：占 [from, to] 这段边缘，分三层——后面几株高花、中间一层中等的花、前面一整层矮草和叶子。
 * 紧紧叠在一起，清单里靠后的画在前面。height 是 900px 宽时的显示高度（px）。
 */
function meadow(from: number, to: number, backs: PlantKind[], mids: number, fronts: number, seed: number): PlantSpec[] {
  const rand = prng(seed);
  const r = (min: number, max: number) => min + (max - min) * rand();
  const span = to - from;
  const at = (index: number, count: number, jitter: number) => Math.min(0.99, Math.max(0.01, from + (span * (index + 0.5 + r(-jitter, jitter))) / count));
  const out: PlantSpec[] = [];
  for (const [index, kind] of backs.entries()) out.push({ kind, at: at(index, backs.length, 0.35), height: r(120, 145), sway: 0.85 });
  for (let index = 0; index < mids; index += 1) {
    out.push({ kind: MID_FLOWERS[Math.floor(rand() * MID_FLOWERS.length)], at: at(index, mids, 0.4), height: r(78, 108), sway: 0.95 });
  }
  for (let index = 0; index < fronts; index += 1) {
    const leafy = index % 4 === 1;
    out.push({ kind: leafy ? "leafy" : "grass", at: at(index, fronts, 0.3), height: leafy ? r(30, 40) : r(46, 66), sway: leafy ? 0.6 : 1.3 });
  }
  return out;
}

/** 春天：左右两片大草地 + 中间一处低凹，照原版的比例——每丛占框宽的三四成。 */
export const SPRING_PLANTS: PlantSpec[] = [
  ...meadow(0.02, 0.38, ["lavender", "daisy", "daisy", "cosmos", "lavender", "daisy"], 9, 9, 7),
  { kind: "grass", at: 0.41, height: 40, sway: 1.3 },
  { kind: "leafy", at: 0.44, height: 32, sway: 0.6 },
  { kind: "cosmos", at: 0.47, height: 60, sway: 0.9 },
  { kind: "buttercup", at: 0.5, height: 52, sway: 1 },
  { kind: "grass", at: 0.53, height: 36, sway: 1.3 },
  ...meadow(0.56, 0.98, ["cosmos", "daisy", "lavender", "daisy", "cosmos", "lavender", "daisy"], 10, 10, 11),
];

/** 秋天散叶：左右两堆、中间几片。 */
export const AUTUMN_LEAVES = 26;

/** 春天垂进框里的藤蔓（DOM，被 bezel 圆角裁）。 */
export const SPRING_VINES = [
  { at: 0.3, height: 58, delay: 0 },
  { at: 0.57, height: 72, delay: -1.7 },
  { at: 0.8, height: 50, delay: -0.6 },
] as const;
