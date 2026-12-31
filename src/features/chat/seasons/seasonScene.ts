/**
 * 四季装饰的 three.js 场景（原生 three，不走 R3F——几十个面片，不值得上 React 树）。
 *
 * 坐标系和 canvas 一样：y 向下，y = sky 是输入框上边缘。画布只覆盖边缘以上的天空区。
 *
 * 春天的植物是「根部锚定」的面片：几何体平移到底边在原点，position 放在边缘上，
 * rotation.z 就是绕根部摆——顶部摆得多、根部不动，不用着色器。
 * 秋天的叶子是躺在边缘上的面片：随机角度 + 纵向压扁，静态。
 * 蜂蝶 / 落叶 / 雪花是 sprite。
 *
 * 相机是 y 向下的翻转投影：所有材质必须 DoubleSide（绕序被镜像），面片贴图用 flipY=false。
 *
 * 交互入口：gust / pulse / setFocus / setWindFromPointer，由 Composer 的真实事件驱动。
 */
import * as THREE from "three";
import { AUTUMN_LEAVES, SPRING_PLANTS, SPRITES, WIND, scaleFor, skyFor, type PlantKind, type PlantSpec, type Season } from "./seasonAssets";

export interface SeasonSceneOptions {
  season: Season;
  width: number;
  sky?: number;
  dpr: number;
  /** 关掉粒子、风摆归零。 */
  still: boolean;
}

export interface SeasonScene {
  gust(strength?: number): void;
  pulse(): void;
  setFocus(focused: boolean): void;
  setWindFromPointer(dx: number): void;
  resize(width: number): void;
  dispose(): void;
}

interface Plant {
  mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;
  spec: PlantSpec;
  phase: number;
  speed: number;
}
interface Resting {
  mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;
  at: number;
  size: number;
  lift: number;
  baseRot: number;
  phase: number;
}
interface Flake {
  sprite: THREE.Sprite;
  x: number;
  y: number;
  vy: number;
  drift: number;
  phase: number;
  size: number;
}
interface FallingLeaf {
  sprite: THREE.Sprite;
  x: number;
  y: number;
  vx: number;
  vy: number;
  sway: number;
  phase: number;
  spin: number;
  size: number;
  rot: number;
}
interface Insect {
  kind: "bee" | "butterfly";
  sprite: THREE.Sprite;
  ax: number;
  ay: number;
  rx: number;
  ry: number;
  speed: number;
  phase: number;
  size: number;
  dir: number;
  lastX: number;
}

type FlatMaterial = THREE.MeshBasicMaterial;

const rand = (min: number, max: number) => min + Math.random() * (max - min);
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
/** 秋叶的色相变化：贴图是橙色，乘上这些做红 / 黄。 */
const LEAF_TINTS = [0xffffff, 0xffffff, 0xff8a6a, 0xffd98a, 0xf06a5a, 0xffe3a0];

function softDot(): THREE.Texture {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 64;
  const ctx = canvas.getContext("2d")!;
  const gradient = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
  gradient.addColorStop(0, "rgba(255,255,255,1)");
  gradient.addColorStop(0.35, "rgba(255,255,255,0.75)");
  gradient.addColorStop(1, "rgba(255,255,255,0)");
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 64, 64);
  return new THREE.CanvasTexture(canvas);
}

export function createSeasonScene(canvas: HTMLCanvasElement, options: SeasonSceneOptions): SeasonScene {
  const { season, dpr, still } = options;
  let width = options.width;
  let sky = options.sky ?? skyFor(width);
  const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, premultipliedAlpha: true });
  renderer.setPixelRatio(dpr);
  renderer.setClearColor(0x000000, 0);
  const scene = new THREE.Scene();
  const camera = new THREE.OrthographicCamera(0, width, 0, sky, -10, 10);
  const loader = new THREE.TextureLoader();
  const textures: THREE.Texture[] = [];
  const materials: THREE.Material[] = [];
  const meshes: THREE.Mesh[] = [];
  const flat = (map: THREE.Texture): FlatMaterial => {
    const material = new THREE.MeshBasicMaterial({ map, transparent: true, depthWrite: false, depthTest: false, side: THREE.DoubleSide });
    materials.push(material);
    return material;
  };

  // ---------- 春：根部锚定的植物 ----------
  const plants: Plant[] = [];
  if (season === "spring") {
    const plantsByKind = new Map<PlantKind, Plant[]>();
    const kindTextures = new Map<PlantKind, THREE.Texture>();
    const textureFor = (kind: PlantKind) => {
      let texture = kindTextures.get(kind);
      if (texture) return texture;
      // 每种植物一张贴图；到了之后按真实高宽比重算这一种的所有几何（底边挪到原点，整株朝 -y）
      texture = loader.load(SPRITES[kind], (loaded) => {
        loaded.flipY = false;
        const image = loaded.image as { width: number; height: number };
        for (const plant of plantsByKind.get(kind) ?? []) {
          const w = (plant.spec.height * image.width) / image.height;
          plant.mesh.geometry.dispose();
          plant.mesh.geometry = new THREE.PlaneGeometry(w, plant.spec.height).translate(0, -plant.spec.height / 2, 0);
        }
      });
      texture.flipY = false;
      kindTextures.set(kind, texture);
      textures.push(texture);
      return texture;
    };
    for (const spec of SPRING_PLANTS) {
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(spec.height * 0.4, spec.height).translate(0, -spec.height / 2, 0), flat(textureFor(spec.kind)));
      mesh.frustumCulled = false;
      // 几何底边在原点，统一缩放就是绕根部缩
      mesh.scale.setScalar(scaleFor(width));
      // 清单里靠后的画在前面（丛里：高花在后、矮叶在前）
      mesh.position.set(spec.at * width, sky, plants.length * 0.01);
      scene.add(mesh);
      meshes.push(mesh);
      const plant: Plant = { mesh, spec, phase: rand(0, Math.PI * 2), speed: rand(0.9, 1.5) };
      plants.push(plant);
      plantsByKind.set(spec.kind, [...(plantsByKind.get(spec.kind) ?? []), plant]);
    }
  }

  // ---------- 秋：躺在边缘上的叶子 ----------
  const resting: Resting[] = [];
  if (season === "autumn") {
    const leafTexture = loader.load(SPRITES.leaf);
    leafTexture.flipY = false;
    textures.push(leafTexture);
    for (let i = 0; i < AUTUMN_LEAVES; i += 1) {
      // 70% 落在左右两堆，30% 散在中间
      const cluster = Math.random();
      const at = cluster < 0.35 ? rand(0.03, 0.27) : cluster < 0.7 ? rand(0.73, 0.97) : rand(0.3, 0.7);
      const size = rand(14, 22);
      const lift = rand(0, 7);
      const material = flat(leafTexture);
      material.color.setHex(LEAF_TINTS[Math.floor(Math.random() * LEAF_TINTS.length)]);
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(size, size * 1.2), material);
      mesh.frustumCulled = false;
      const baseRot = rand(-0.5, 0.5) + (Math.random() < 0.5 ? 0 : Math.PI);
      const scale = scaleFor(width);
      mesh.position.set(at * width, sky - size * 0.28 * scale - lift * scale, 1 + lift / 100);
      mesh.rotation.z = baseRot;
      mesh.scale.set(scale, 0.72 * scale, 1);
      scene.add(mesh);
      meshes.push(mesh);
      resting.push({ mesh, at, size, lift, baseRot, phase: rand(0, Math.PI * 2) });
    }
  }

  // ---------- sprite 粒子 ----------
  const dot = softDot();
  textures.push(dot);
  const flakes: Flake[] = [];
  const leaves: FallingLeaf[] = [];
  const insects: Insect[] = [];
  const beeTexture = loader.load(SPRITES.bee);
  const beeFlipped = loader.load(SPRITES.bee, (texture) => {
    texture.wrapS = THREE.RepeatWrapping;
    texture.repeat.x = -1;
    texture.offset.x = 1;
    texture.needsUpdate = true;
  });
  const butterflyTexture = loader.load(SPRITES.butterfly);
  const fallingLeafTexture = loader.load(SPRITES.leaf);
  textures.push(beeTexture, beeFlipped, butterflyTexture, fallingLeafTexture);
  const spriteMaterial = (map: THREE.Texture, opacity = 1) => {
    const material = new THREE.SpriteMaterial({ map, transparent: true, opacity, depthWrite: false, depthTest: false, side: THREE.DoubleSide });
    materials.push(material);
    return material;
  };

  if (!still) {
    if (season === "winter") {
      const flakeMaterials = [0.35, 0.6, 0.9].map((opacity) => spriteMaterial(dot, opacity));
      for (let i = 0; i < 70; i += 1) {
        const sprite = new THREE.Sprite(flakeMaterials[i % flakeMaterials.length]);
        scene.add(sprite);
        flakes.push({ sprite, x: rand(-20, width + 20), y: rand(0, sky), vy: rand(16, 40), drift: rand(6, 14), phase: rand(0, Math.PI * 2), size: rand(2.5, 7) });
      }
    }
    if (season === "autumn") {
      for (let i = 0; i < 7; i += 1) {
        const sprite = new THREE.Sprite(spriteMaterial(fallingLeafTexture));
        scene.add(sprite);
        leaves.push({ sprite, x: rand(0, width), y: rand(0, sky * 0.9), vx: 0, vy: rand(22, 40), sway: rand(18, 36), phase: rand(0, Math.PI * 2), spin: rand(-1.8, 1.8), size: rand(12, 18), rot: rand(0, Math.PI * 2) });
      }
    }
    if (season === "spring") {
      const band = Math.max(40, sky - 110 * scaleFor(width));
      const spawnInsect = (kind: "bee" | "butterfly") => {
        const sprite = new THREE.Sprite(spriteMaterial(kind === "bee" ? beeTexture : butterflyTexture));
        const size = kind === "bee" ? rand(16, 20) : rand(14, 18);
        sprite.scale.set(size, size, 1);
        scene.add(sprite);
        const ax = rand(width * 0.12, width * 0.88);
        insects.push({ kind, sprite, ax, ay: rand(14, band), rx: rand(30, kind === "bee" ? 90 : 60), ry: rand(10, kind === "bee" ? 28 : 18), speed: rand(0.3, 0.6), phase: rand(0, Math.PI * 2), size, dir: 1, lastX: ax });
      };
      for (let i = 0; i < 3; i += 1) spawnInsect("bee");
      for (let i = 0; i < 2; i += 1) spawnInsect("butterfly");
    }
  }

  // ---------- 状态 ----------
  let gust = 0;
  let pointerWind = 0;
  let pointerDir = 1;
  let dir = 1;
  let focus = false;
  let scared = 0;
  let last = performance.now();
  let time = 0;
  let raf = 0;

  renderer.setSize(width, sky, false);

  function tick(now: number) {
    raf = requestAnimationFrame(tick);
    if (document.hidden) return;
    const dt = Math.max(0, Math.min(0.05, (now - last) / 1000));
    last = now;
    time += dt;
    gust *= Math.exp(-2.4 * dt);
    pointerWind *= Math.exp(-3.5 * dt);
    scared *= Math.exp(-1.8 * dt);
    dir += (pointerDir - dir) * Math.min(1, dt * 4);
    const wind = (still ? 0 : WIND[season]) * (focus ? 1.35 : 1) + pointerWind * 0.6;

    // 根部锚定：rotation.z 绕原点（根）转；阵风加大幅度并带方向
    for (const plant of plants) {
      plant.mesh.rotation.z = Math.sin(time * plant.speed + plant.phase) * 0.055 * plant.spec.sway * wind + gust * 0.045 * plant.spec.sway * dir;
    }
    for (const leaf of resting) {
      leaf.mesh.rotation.z = leaf.baseRot + Math.sin(time * 1.3 + leaf.phase) * 0.03 * gust * dir;
    }
    for (const f of flakes) {
      f.y += f.vy * dt;
      f.x += Math.sin(time * 0.9 + f.phase) * f.drift * dt + gust * 90 * dir * dt;
      if (f.y > sky) {
        f.y = rand(-10, 0);
        f.x = rand(-20, width + 20);
      }
      // 落到边缘附近缩没，像落进雪堆里
      const s = f.size * clamp((sky - f.y) / 22, 0, 1);
      f.sprite.scale.set(s, s, 1);
      f.sprite.position.set(f.x, f.y, 1);
    }
    for (const l of leaves) {
      l.vx += (Math.sin(time * 1.2 + l.phase) * l.sway * 0.15 + gust * 120 * dir) * dt * 4 - l.vx * dt * 1.5;
      l.vy += gust * -160 * dt;
      l.vy += (34 - l.vy) * dt * 1.2;
      l.x += l.vx * dt * 4;
      l.y += l.vy * dt;
      l.rot += l.spin * dt + Math.sin(time * 2.2 + l.phase) * 0.8 * dt;
      if (l.y > sky - 4) {
        l.y = rand(-30, -5);
        l.x = rand(0, width);
      }
      const land = clamp((sky - l.y) / 20, 0, 1);
      // 一会儿正面一会儿侧面：横向压扁随角度摆
      const flip = 0.5 + 0.5 * Math.abs(Math.cos(l.rot * 0.7 + l.phase));
      l.sprite.scale.set(l.size * flip * land, l.size * 1.2 * land, 1);
      l.sprite.material.rotation = l.rot;
      l.sprite.position.set(l.x, l.y, 1);
    }
    for (const insect of insects) {
      const boost = 1 + scared * 2.2;
      const x = insect.ax + Math.sin(time * insect.speed * boost + insect.phase) * insect.rx;
      const y = insect.ay + Math.sin(time * insect.speed * 1.9 * boost + insect.phase * 2) * insect.ry;
      if (Math.abs(x - insect.lastX) > 0.2) insect.dir = x > insect.lastX ? 1 : -1;
      insect.lastX = x;
      const flap = Math.sin(time * 36 * boost + insect.phase);
      if (insect.kind === "bee") {
        // 蜂图朝左；往右飞换镜像贴图
        (insect.sprite.material as THREE.SpriteMaterial).map = insect.dir === 1 ? beeFlipped : beeTexture;
        insect.sprite.scale.set(insect.size, insect.size * (1 + 0.07 * flap), 1);
        insect.sprite.material.rotation = Math.sin(time * 2 + insect.phase) * 0.1 * insect.dir;
      } else {
        // 俯视蝴蝶：翅膀开合 = 横向缩放
        insect.sprite.scale.set(insect.size * (0.35 + 0.65 * Math.abs(flap)), insect.size, 1);
        insect.sprite.material.rotation = Math.sin(time * 1.5 + insect.phase) * 0.25;
      }
      insect.sprite.position.set(x, y, 1);
    }
    renderer.render(scene, camera);
  }
  raf = requestAnimationFrame(tick);

  return {
    gust(strength = 1) {
      gust = Math.min(4, gust + strength * 2.6);
      scared = Math.min(1, scared + strength);
    },
    pulse() {
      // 连打时限幅在 0.9 以下，不然越打越狂风
      if (gust < 0.9) gust += 0.3;
    },
    setFocus(value) {
      focus = value;
    },
    setWindFromPointer(dx) {
      const strength = clamp(Math.abs(dx) / 30, 0, 1.6);
      if (strength < 0.08) return;
      pointerWind = Math.max(pointerWind, strength * 2.2);
      pointerDir = dx >= 0 ? 1 : -1;
    },
    resize(nextWidth: number) {
      width = nextWidth;
      sky = skyFor(width);
      renderer.setSize(width, sky, false);
      camera.right = width;
      camera.bottom = sky;
      camera.updateProjectionMatrix();
      const scale = scaleFor(width);
      for (const plant of plants) {
        plant.mesh.position.x = plant.spec.at * width;
        plant.mesh.position.y = sky;
        plant.mesh.scale.setScalar(scale);
      }
      for (const leaf of resting) {
        leaf.mesh.position.x = leaf.at * width;
        leaf.mesh.position.y = sky - leaf.size * 0.28 * scale - leaf.lift * scale;
        leaf.mesh.scale.set(scale, 0.72 * scale, 1);
      }
    },
    dispose() {
      cancelAnimationFrame(raf);
      for (const material of materials) material.dispose();
      for (const mesh of meshes) mesh.geometry.dispose();
      for (const texture of textures) texture.dispose();
      renderer.dispose();
    },
  };
}

export function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}
