import { useId, useMemo } from "react";
import { SHELL_RADIUS } from "./seasonAssets";

/**
 * 冬天的雪盖：程序化 SVG。路径底边严格沿 bezel 的顶边和两个 24px 圆角走，
 * 顶边是几组正弦叠出来的微波浪，两端顺着圆角收薄——所以任何宽度都贴着框，不会出现直角切边。
 * SVG 坐标系里 bezel 顶边在 y = LIFT；挂在天空层时 top = -LIFT，圆角那截正好盖在 bezel 的角上。
 */
const LIFT = 20;
const THICKNESS = 14;
const ICICLE_MAX = 18;

export const SNOWCAP_HEIGHT = LIFT + SHELL_RADIUS + ICICLE_MAX;

function capPaths(width: number, radius: number) {
  const top = LIFT;
  const r = Math.min(radius, width / 2);
  const left = r;
  const right = width - r;
  const capTop = top - THICKNESS;
  const ridge: string[] = [];
  for (let x = right; x >= left; x -= 8) {
    const k = (x - left) / Math.max(1, right - left);
    const taper = Math.sin(k * Math.PI) ** 0.4; // 中间厚、两端薄
    const wave = 1.5 * Math.sin(x / 43) + 1.1 * Math.sin(x / 19 + 1.3) + 0.7 * Math.sin(x / 7.3 + 0.4);
    ridge.push(`L${x.toFixed(1)} ${(capTop + wave - 3.5 * taper).toFixed(2)}`);
  }
  const ridgePath = ridge.join(" ");
  const rightShoulder = `C${width} ${top + r * 0.12} ${width - r * 0.28} ${capTop - 3.5} ${right} ${capTop - 3.5}`;
  const leftShoulder = `C${r * 0.28} ${capTop - 3.5} 0 ${top + r * 0.12} 0 ${top + r}`;
  const cap = [`M0 ${top + r}`, `A${r} ${r} 0 0 1 ${left} ${top}`, `L${right} ${top}`, `A${r} ${r} 0 0 1 ${width} ${top + r}`, rightShoulder, ridgePath, leftShoulder, "Z"].join(" ");
  // 只画顶脊那条线，用来加一道高光
  const crest = [`M${width} ${top + r}`, rightShoulder, ridgePath, leftShoulder].join(" ");
  return { cap, crest };
}

interface Icicle {
  x: number;
  h: number;
  w: number;
}

function icicles(width: number, radius: number): Icicle[] {
  const r = Math.min(radius, width / 2);
  const corners = [10, 30, 48].map((offset, index) => ({ offset, h: [15, 10, 7][index] }));
  return [
    ...corners.map((item) => ({ x: r + item.offset, h: item.h, w: 2.2 + item.h * 0.12 })),
    ...corners.map((item) => ({ x: width - r - item.offset, h: item.h, w: 2.2 + item.h * 0.12 })),
    { x: width * 0.43, h: 6, w: 2.6 },
    { x: width * 0.62, h: 8, w: 2.8 },
  ];
}

function iciclePath({ x, h, w }: Icicle) {
  const top = LIFT - 1;
  return `M${x - w} ${top} Q${x - w * 0.55} ${top + h * 0.62} ${x} ${top + h} Q${x + w * 0.55} ${top + h * 0.62} ${x + w} ${top} Z`;
}

export function SnowCap({ width }: { width: number }) {
  const id = useId();
  const geometry = useMemo(() => ({ ...capPaths(width, SHELL_RADIUS), icicles: icicles(width, SHELL_RADIUS) }), [width]);
  return (
    <svg className="season-snowcap" width={width} height={SNOWCAP_HEIGHT} viewBox={`0 0 ${width} ${SNOWCAP_HEIGHT}`} style={{ top: -LIFT }} aria-hidden="true">
      <defs>
        <linearGradient id={`${id}-cap`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="var(--snow-top)" />
          <stop offset="1" stopColor="var(--snow-bottom)" />
        </linearGradient>
        <linearGradient id={`${id}-ice`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="var(--ice-top)" />
          <stop offset="1" stopColor="var(--ice-bottom)" />
        </linearGradient>
      </defs>
      {geometry.icicles.map((item, index) => (
        <path key={index} d={iciclePath(item)} fill={`url(#${id}-ice)`} />
      ))}
      <path d={geometry.cap} fill={`url(#${id}-cap)`} />
      <path d={geometry.crest} fill="none" stroke="var(--snow-line)" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  );
}
