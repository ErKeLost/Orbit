import { useId, useMemo } from "react";
import { SHELL_RADIUS } from "./seasonAssets";

/**
 * 夏天的「水盖」：和冬天的雪盖对称——盖在输入框上边缘的一层水。
 * 路径底边严格沿 bezel 的顶边和两个 24px 圆角走，顶边是几组正弦叠出的微波浪，
 * 两端顺着圆角收薄。半透明的浅青渐变能透出框的边，顶脊一道高光，水面上几处闪光。
 * SVG 坐标系里 bezel 顶边在 y = LIFT；挂在天空层时 top = -LIFT。
 */
const LIFT = 20;
const THICKNESS = 12;

export const WATERCAP_HEIGHT = LIFT + SHELL_RADIUS + 4;

const GLINTS = [
  { at: 0.16, length: 26, delay: 0 },
  { at: 0.33, length: 14, delay: -1.8 },
  { at: 0.58, length: 30, delay: -3.1 },
  { at: 0.74, length: 18, delay: -0.9 },
  { at: 0.9, length: 22, delay: -2.4 },
];

function capPaths(width: number, radius: number) {
  const top = LIFT;
  const r = Math.min(radius, width / 2);
  const left = r;
  const right = width - r;
  const capTop = top - THICKNESS;
  const ridge: string[] = [];
  for (let x = right; x >= left; x -= 8) {
    const k = (x - left) / Math.max(1, right - left);
    const taper = Math.sin(k * Math.PI) ** 0.45;
    const wave = 1.4 * Math.sin(x / 51) + 1 * Math.sin(x / 23 + 1.3) + 0.6 * Math.sin(x / 9.1 + 0.4);
    ridge.push(`L${x.toFixed(1)} ${(capTop + wave - 3 * taper).toFixed(2)}`);
  }
  const ridgePath = ridge.join(" ");
  const rightShoulder = `C${width} ${top + r * 0.12} ${width - r * 0.28} ${capTop - 3} ${right} ${capTop - 3}`;
  const leftShoulder = `C${r * 0.28} ${capTop - 3} 0 ${top + r * 0.12} 0 ${top + r}`;
  const cap = [`M0 ${top + r}`, `A${r} ${r} 0 0 1 ${left} ${top}`, `L${right} ${top}`, `A${r} ${r} 0 0 1 ${width} ${top + r}`, rightShoulder, ridgePath, leftShoulder, "Z"].join(" ");
  const crest = [`M${width} ${top + r}`, rightShoulder, ridgePath, leftShoulder].join(" ");
  const edge = [`M0 ${top + r}`, `A${r} ${r} 0 0 1 ${left} ${top}`, `L${right} ${top}`, `A${r} ${r} 0 0 1 ${width} ${top + r}`].join(" ");
  return { cap, crest, edge };
}

export function WaterCap({ width }: { width: number }) {
  const id = useId();
  const paths = useMemo(() => capPaths(width, SHELL_RADIUS), [width]);
  return (
    <svg className="season-watercap" width={width} height={WATERCAP_HEIGHT} viewBox={`0 0 ${width} ${WATERCAP_HEIGHT}`} style={{ top: -LIFT }} aria-hidden="true">
      <defs>
        <linearGradient id={`${id}-band`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="var(--water-top)" />
          <stop offset="0.5" stopColor="var(--water-mid)" />
          <stop offset="1" stopColor="var(--water-under)" />
        </linearGradient>
        <linearGradient id={`${id}-fade`} x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor="#fff" stopOpacity="0" />
          <stop offset="0.05" stopColor="#fff" stopOpacity="1" />
          <stop offset="0.95" stopColor="#fff" stopOpacity="1" />
          <stop offset="1" stopColor="#fff" stopOpacity="0" />
        </linearGradient>
        <mask id={`${id}-mask`}>
          <rect width={width} height={WATERCAP_HEIGHT} fill={`url(#${id}-fade)`} />
        </mask>
      </defs>
      <g mask={`url(#${id}-mask)`}>
        {/* 水层本体 */}
        <path d={paths.cap} fill={`url(#${id}-band)`} />
        {/* 水面下的那道阴影线，给水一点重量 */}
        <path d={paths.edge} fill="none" stroke="var(--water-underside)" strokeWidth="1" />
        {/* 顶脊高光 */}
        <path d={paths.crest} fill="none" stroke="var(--water-line)" strokeWidth="1.5" strokeLinecap="round" />
        {/* 水面上的闪光 */}
        {GLINTS.map((glint, index) => (
          <line
            key={index}
            x1={glint.at * width - glint.length / 2}
            x2={glint.at * width + glint.length / 2}
            y1={LIFT - THICKNESS * 0.45}
            y2={LIFT - THICKNESS * 0.45 - 0.6}
            stroke="var(--water-shine)"
            strokeWidth="1.6"
            strokeLinecap="round"
            className="season-watercap-glint"
            style={{ animationDelay: `${glint.delay}s` }}
          />
        ))}
      </g>
    </svg>
  );
}
