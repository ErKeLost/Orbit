// 把「纯黑底写实素材」抠成真 alpha PNG，供输入框四季装饰使用。
//
// 用法：node scripts/season-key-assets.mjs [<素材目录>] [--lo 10] [--hi 40]
//   素材目录默认 ~/.pi/agent/orbit-media（generate_image 的落盘位置）。
//   抠图原理：像素亮度 = max(r,g,b)，< lo 全透明、> hi 全不透明，中间线性过渡——
//   主体够亮，只有背景和 JPEG 噪点落在 lo 以下。裁掉四周透明边。
//   jpeg: true 的条目不抠，直接缩放输出 JPG（黑底纹理，页面上用 mix-blend-mode 叠）。
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PNG } from "pngjs";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? Number(args[index + 1]) : fallback;
};
const positional = args.filter((arg, index) => !arg.startsWith("--") && !(index > 0 && args[index - 1].startsWith("--")));
const SRC = path.resolve(positional[0] ?? path.join(process.env.HOME ?? "~", ".pi/agent/orbit-media"));
const OUT = path.resolve(import.meta.dirname, "../public/seasons");
const LO = flag("lo", 10);
const HI = flag("hi", 40);
const PAD = 2;

const ASSETS = [
  // 春：单体植物，根部在图底
  { name: "daisy", file: "image-1798696107065-1.jpg", width: 240 },
  { name: "cosmos", file: "image-1798696107066-1.jpg", width: 240 },
  { name: "lavender", file: "image-1798696102985-1.jpg", width: 240 },
  { name: "grass", file: "image-1798696101310-1.jpg", width: 240 },
  { name: "buttercup", file: "image-1798696104350-1.jpg", width: 240 },
  { name: "vine", file: "image-1798696104348-1.jpg", width: 200 },
  { name: "leafy", file: "image-1798699829891-1.jpg", width: 240 },
  // 粒子精灵
  { name: "bee", file: "image-1798690169556-1.jpg", width: 320 },
  { name: "butterfly", file: "image-1798691875195-1.jpg", width: 320 },
  { name: "leaf", file: "image-1798690167505-1.jpg", width: 320 },
  { name: "fish", file: "image-1798690170881-1.jpg", width: 320 },
  // 玻璃上的整幅纹理
  { name: "frost", file: "image-1798691876584-1.jpg", width: 960, jpeg: true },

];

function decode(file, width) {
  const png = `${tmpdir()}/season-${path.basename(file, ".jpg")}-${width}.png`;
  execFileSync("sips", ["-s", "format", "png", file, "--out", png], { stdio: "ignore" });
  execFileSync("sips", ["--resampleWidth", String(width), png], { stdio: "ignore" });
  const image = PNG.sync.read(readFileSync(png));
  rmSync(png, { force: true });
  return image;
}

function key(image) {
  const out = new PNG({ width: image.width, height: image.height });
  const { data } = image;
  for (let i = 0; i < data.length; i += 4) {
    const luminance = Math.max(data[i], data[i + 1], data[i + 2]);
    const alpha = Math.min(1, Math.max(0, (luminance - LO) / (HI - LO)));
    out.data[i] = data[i];
    out.data[i + 1] = data[i + 1];
    out.data[i + 2] = data[i + 2];
    out.data[i + 3] = Math.round(alpha * 255);
  }
  return out;
}

/** 裁到非透明内容的包围盒（外扩 PAD 像素）。 */
function trim(image) {
  const { width, height, data } = image;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (data[(y * width + x) * 4 + 3] > 8) {
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x);
        maxY = Math.max(maxY, y);
      }
    }
  }
  if (maxX < 0) return image;
  minX = Math.max(0, minX - PAD);
  minY = Math.max(0, minY - PAD);
  maxX = Math.min(width - 1, maxX + PAD);
  maxY = Math.min(height - 1, maxY + PAD);
  const w = maxX - minX + 1;
  const h = maxY - minY + 1;
  const out = new PNG({ width: w, height: h });
  PNG.bitblt(image, out, minX, minY, w, h, 0, 0);
  return out;
}

mkdirSync(OUT, { recursive: true });
const report = [];
for (const asset of ASSETS) {
  if (asset.jpeg) {
    const target = path.join(OUT, `${asset.name}.jpg`);
    execFileSync("sips", ["--resampleWidth", String(asset.width), path.join(SRC, asset.file), "--out", target], { stdio: "ignore" });
    report.push(`${asset.name.padEnd(10)} jpg ${String(readFileSync(target).length / 1024).padStart(4)} KB`);
    continue;
  }
  const keyed = key(decode(path.join(SRC, asset.file), asset.width));
  const image = trim(keyed);
  const target = path.join(OUT, `${asset.name}.png`);
  writeFileSync(target, PNG.sync.write(image));
  report.push(`${asset.name.padEnd(10)} ${String(image.width).padStart(4)}x${String(image.height).padEnd(4)} ${(readFileSync(target).length / 1024).toFixed(0).padStart(4)} KB`);
}
console.log(report.join("\n"));
