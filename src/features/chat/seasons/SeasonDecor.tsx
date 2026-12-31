import { useEffect, useRef, useState } from "react";
import { SPRING_VINES, SPRITES, TEXTURES, skyFor, type Season } from "./seasonAssets";
import { onSeasonGust, registerSeasonScene } from "./seasonBus";
import { createSeasonScene, prefersReducedMotion, type SeasonScene } from "./seasonScene";
import { SnowCap } from "./SnowCap";
import { WaterCap } from "./WaterCap";

/*
 * 输入框四季装饰，三块：
 *   SeasonSky   —— bezel 外面、上边缘以上：SVG 雪盖 / 水盖 + WebGL（植物 / 散叶 / 粒子）
 *   SeasonEdge  —— bezel 里面、贴着上边缘往下垂的东西（春天的藤蔓），被圆角裁掉
 *   SeasonGlass —— 卡片里面、文字下面：冬天的角落霜花、夏天水面下的水色和小鱼
 * 全部 pointer-events 关掉，不碰输入。交互入口在 seasonBus.ts。
 */

// ---------- SeasonSky ----------

export function SeasonSky({ season, lively }: { season: Season; lively: boolean }) {
  const rootRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const sceneRef = useRef<SeasonScene | null>(null);
  const [width, setWidth] = useState(0);
  const [failed, setFailed] = useState(false);
  const ready = width > 0;
  const sky = skyFor(width);
  // 夏天边缘以上只有 SVG 水盖，不开 WebGL
  const needsCanvas = season !== "summer";

  useEffect(() => {
    const root = rootRef.current;
    if (!root || typeof ResizeObserver === "undefined") return;
    // observe 本身会回调一次初始尺寸，不用同步量。
    const observer = new ResizeObserver(() => setWidth(Math.round(root.clientWidth)));
    observer.observe(root);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    sceneRef.current?.resize(width);
  }, [width]);

  // 按季节 / 模式建场景；尺寸变化走 resize()，不重建上下文——所以 width 不进依赖。
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !ready || !needsCanvas) return;
    try {
      const scene = createSeasonScene(canvas, {
        season,
        width,
        sky,
        dpr: Math.min(2, window.devicePixelRatio || 1),
        still: !lively || prefersReducedMotion(),
      });
      sceneRef.current = scene;
      const unregister = registerSeasonScene(scene);
      if (import.meta.env.DEV) (window as unknown as { __seasonScene?: SeasonScene }).__seasonScene = scene;
      return () => {
        sceneRef.current = null;
        unregister();
        scene.dispose();
      };
    } catch (error) {
      console.warn("[season] WebGL 不可用，边缘以上不画", error);
      setFailed(true);
    }
  }, [season, lively, ready, needsCanvas]); // eslint-disable-line react-hooks/exhaustive-deps -- width 故意不进

  // 鼠标在输入框一带划过：风向跟着光标走。
  useEffect(() => {
    if (!lively) return;
    const host = rootRef.current?.parentElement ?? null;
    if (!host) return;
    let lastX: number | null = null;
    const onMove = (event: PointerEvent) => {
      if (lastX !== null) sceneRef.current?.setWindFromPointer(event.clientX - lastX);
      lastX = event.clientX;
    };
    const onLeave = () => {
      lastX = null;
    };
    host.addEventListener("pointermove", onMove);
    host.addEventListener("pointerleave", onLeave);
    return () => {
      host.removeEventListener("pointermove", onMove);
      host.removeEventListener("pointerleave", onLeave);
    };
  }, [lively, ready]);

  return (
    <div ref={rootRef} className="season-sky" aria-hidden="true">
      {needsCanvas && !failed ? <canvas ref={canvasRef} className="season-canvas" style={{ top: -sky, height: sky }} /> : null}
      {season === "winter" && ready ? <SnowCap width={width} /> : null}
      {season === "summer" && ready ? <WaterCap width={width} /> : null}
    </div>
  );
}

// ---------- SeasonEdge ----------

/** 春天：几根藤蔓从边缘垂进框里，慢慢晃。 */
export function SeasonEdge({ season }: { season: Season }) {
  if (season !== "spring") return null;
  return (
    <>
      {SPRING_VINES.map((vine, index) => (
        <img
          key={index}
          className="season-vine"
          src={SPRITES.vine}
          alt=""
          draggable={false}
          style={{ left: `${vine.at * 100}%`, height: vine.height, animationDelay: `${vine.delay}s` }}
        />
      ))}
    </>
  );
}

// ---------- SeasonGlass ----------

export function SeasonGlass({ season }: { season: Season }) {
  if (season === "autumn") return null;
  return (
    <div className="season-glass" data-season={season} aria-hidden="true">
      {season === "winter" ? (
        <>
          <div className="season-frost-corner bl" style={{ backgroundImage: `url(${TEXTURES.frost})` }} />
          <div className="season-frost-corner br" style={{ backgroundImage: `url(${TEXTURES.frost})` }} />
          <div className="season-frost-corner tr" style={{ backgroundImage: `url(${TEXTURES.frost})` }} />
        </>
      ) : null}
      {season === "spring" ? <Dew /> : null}
      {season === "summer" ? (
        <>
          <div className="season-water-tint" />
          <Fish />
        </>
      ) : null}
    </div>
  );
}

/** 春天：玻璃顶边上一排细小的露珠，各自闪。 */
const DEW = Array.from({ length: 22 }, (_, index) => ({
  left: ((index * 37 + 11) % 100),
  top: 2 + ((index * 13) % 14),
  size: 1.5 + ((index * 7) % 3) * 0.6,
  delay: -((index * 0.9) % 4),
}));

function Dew() {
  return (
    <>
      {DEW.map((drop, index) => (
        <span
          key={index}
          className="season-dew"
          style={{ left: `${drop.left}%`, top: drop.top, width: drop.size, height: drop.size, animationDelay: `${drop.delay}s` }}
        />
      ))}
    </>
  );
}

/** 夏天：三条小鱼紧贴水面下游，2D canvas，发送时被阵风吓一跳游快。 */
function Fish() {
  const ref = useRef<HTMLCanvasElement>(null);
  const dart = useRef(0);

  useEffect(() => onSeasonGust(() => {
    dart.current = 1;
  }), []);

  useEffect(() => {
    const canvas = ref.current;
    const parent = canvas?.parentElement;
    if (!canvas || !parent || prefersReducedMotion()) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const image = new Image();
    let ready = false;
    image.onload = () => {
      ready = true;
    };
    image.src = SPRITES.fish;
    const fish = Array.from({ length: 3 }, (_, index) => ({
      x: Math.random() * 400 + index * 200,
      row: 0.16 + (0.14 * index) / 2,
      size: 12 + Math.random() * 3,
      vx: (Math.random() < 0.5 ? 1 : -1) * (10 + Math.random() * 6),
      phase: Math.random() * Math.PI * 2,
    }));
    let w = 0;
    let h = 0;
    const resize = () => {
      w = parent.clientWidth;
      h = parent.clientHeight;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(resize);
    observer?.observe(parent);
    let raf = 0;
    let last = performance.now();
    let t = 0;
    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      if (document.hidden) return;
      const dt = Math.max(0, Math.min(0.05, (now - last) / 1000));
      last = now;
      t += dt;
      dart.current *= Math.exp(-1.5 * dt);
      ctx.clearRect(0, 0, w, h);
      if (!ready || !w || !image.width) return;
      for (const f of fish) {
        f.x += f.vx * (1 + dart.current * 3) * dt;
        if (f.x > w + 30) f.x = -30;
        else if (f.x < -30) f.x = w + 30;
        const y = h * f.row + Math.sin(t * 1.8 + f.phase) * 2;
        const scale = f.size / image.width;
        ctx.save();
        ctx.translate(f.x, y);
        ctx.globalAlpha = 0.5;
        if (f.vx < 0) ctx.scale(-1, 1);
        ctx.drawImage(image, (-image.width * scale) / 2, (-image.height * scale) / 2, image.width * scale, image.height * scale);
        ctx.restore();
      }
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      observer?.disconnect();
    };
  }, []);

  return <canvas ref={ref} className="season-fish" />;
}
