#!/usr/bin/env node
// Generate the Intelligent UI icon data from the pinned @iconify-json / @lobehub/icons:
//
//   src/features/iui/components/iconData.ts    curated Fluent Emoji (flat) + Catppuccin brand SVG bodies
//   src/features/iui/components/brandIcons.tsx AI / tech brand marks from @lobehub/icons (pure-SVG files only)
//
// Why not import the packages at runtime: `@iconify-json/fluent-emoji-flat/icons.json` is 9 MB and
// `@iconify-json/catppuccin/icons.json` is ~1 MB; the model only ever sees a curated list, so we
// ship exactly those bodies (a few KB). `@lobehub/icons`'s barrel evaluates `antd-style` for every
// provider (1.9 MB, see scripts/sync-model-icons.mjs); the per-brand `components/Color` and
// `components/Mono` files are plain SVG React components, so those are what we import.
//
// The curated name lists below are the single source of truth: catalog.ts reads the generated
// name arrays for the model-facing spec, and this script is what regenerates them.
//
// Usage: node scripts/sync-iui-icons.mjs [--check]
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const check = process.argv.includes("--check");

/** `<icon set="emoji" name="…">`：微软 Fluent Emoji 扁平版，32×32 彩色。按主题分组，规范里原样列出。 */
export const EMOJI_GROUPS = {
  weather: [
    "sun", "sun-behind-small-cloud", "sun-behind-cloud", "sun-behind-rain-cloud", "cloud", "cloud-with-rain", "cloud-with-lightning-and-rain",
    "cloud-with-snow", "snowflake", "snowman", "fog", "tornado", "wind-face", "droplet", "umbrella", "umbrella-with-rain-drops", "thermometer",
    "fire", "rainbow", "sunrise", "sunset", "crescent-moon", "full-moon", "star", "sparkles", "water-wave", "beach-with-umbrella", "snow-capped-mountain",
  ],
  food: [
    "red-apple", "green-apple", "banana", "lemon", "strawberry", "grapes", "watermelon", "kiwi-fruit", "avocado", "broccoli", "carrot", "tomato",
    "ear-of-corn", "potato", "cucumber", "egg", "cheese-wedge", "bread", "croissant", "bagel", "pretzel", "dumpling", "sushi", "spaghetti", "pizza",
    "hamburger", "hot-dog", "sandwich", "pancakes", "meat-on-bone", "cupcake", "birthday-cake", "pie", "doughnut", "cookie", "ice-cream", "popcorn",
    "candy", "chocolate-bar", "honey-pot", "hot-beverage", "teacup-without-handle", "teapot", "cup-with-straw", "glass-of-milk", "beer-mug", "wine-glass",
    "cocktail-glass", "bottle-with-popping-cork",
  ],
  activity: [
    "soccer-ball", "basketball", "tennis", "volleyball", "baseball", "rugby-football", "bowling", "boxing-glove", "fishing-pole", "hiking-boot",
    "running-shoe", "bicycle", "skateboard", "skis", "snowboarder", "tent", "camping", "trophy", "sports-medal", "1st-place-medal", "2nd-place-medal",
    "3rd-place-medal", "party-popper", "balloon", "wrapped-gift", "fireworks", "confetti-ball", "magic-wand", "puzzle-piece", "game-die", "joystick",
    "video-game", "open-book", "books", "closed-book", "bookmark", "artist-palette", "guitar", "musical-keyboard", "musical-note", "headphone",
    "microphone", "camera", "video-camera",
  ],
  travel: [
    "automobile", "racing-car", "taxi", "bus", "train", "airplane", "helicopter", "rocket", "ship", "sailboat", "anchor", "motorcycle", "ambulance",
    "fire-engine", "tractor", "world-map", "compass", "globe-showing-americas", "globe-showing-asia-australia", "globe-showing-europe-africa",
    "globe-with-meridians", "luggage", "ticket", "passport-control", "hotel", "house", "houses", "office-building", "hospital", "school", "bank",
    "department-store", "castle", "stadium", "station", "church", "tokyo-tower", "statue-of-liberty", "mountain", "volcano", "desert", "desert-island",
    "national-park", "cityscape",
  ],
  objects: [
    "laptop", "desktop-computer", "keyboard", "computer-mouse", "mobile-phone", "telephone", "battery", "low-battery", "antenna-bars", "envelope",
    "newspaper", "scroll", "memo", "clipboard", "file-folder", "page-facing-up", "pencil", "pen", "paintbrush", "scissors", "paperclip", "pushpin",
    "link", "locked", "key", "hammer", "wrench", "toolbox", "bug", "light-bulb", "candle", "flashlight", "alarm-clock", "mantelpiece-clock", "watch",
    "hourglass-not-done", "calendar", "tear-off-calendar", "money-bag", "dollar-banknote", "euro-banknote", "yen-banknote", "credit-card", "coin",
    "chart-increasing", "chart-decreasing", "gem-stone", "ring", "crown", "bell", "speaker-high-volume", "television", "radio", "telescope",
    "microscope", "package", "postbox",
  ],
  nature: [
    "dog", "cat", "horse", "rabbit", "bird", "fish", "whale", "dolphin", "octopus", "butterfly", "honeybee", "lady-beetle", "turtle", "penguin", "owl",
    "fox", "bear", "lion", "tiger", "elephant", "monkey", "panda", "koala", "deer", "cow", "pig", "chicken", "duck", "frog", "snake", "dragon", "unicorn",
    "paw-prints", "cherry-blossom", "tulip", "rose", "sunflower", "seedling", "evergreen-tree", "deciduous-tree", "palm-tree", "cactus", "mushroom",
    "herb", "leaf-fluttering-in-wind", "four-leaf-clover",
  ],
  people: [
    "person-raising-hand", "person-gesturing-ok", "person-gesturing-no", "person-shrugging", "waving-hand", "raised-hand", "ok-hand", "clapping-hands",
    "thumbs-up", "thumbs-down", "eyes", "eye", "brain", "flexed-biceps", "person-running", "person-swimming", "person-surfing", "person-biking",
    "person-in-lotus-position", "person-lifting-weights", "astronaut", "artist", "cook", "farmer", "firefighter", "mechanic", "pilot", "scientist",
    "singer", "teacher", "student", "detective", "health-worker", "police-officer",
  ],
  status: [
    "check-mark-button", "check-mark", "cross-mark-button", "cross-mark", "warning", "information", "red-question-mark", "prohibited", "recycling-symbol",
    "sparkle", "red-heart", "heart-with-arrow", "hundred-points", "new-button", "free-button", "ok-button", "sos-button", "zzz", "anger-symbol",
    "thought-balloon", "speech-balloon",
  ],
};

/** `<brand name="…">`：Catppuccin 的开发工具 / 语言 / 平台 pastel logo。 */
export const CATPPUCCIN_BRANDS = [
  "git", "gitlab", "docker", "figma", "vercel", "vscode", "cursor", "deno", "bun", "python", "javascript",
  "typescript", "rust", "go", "java", "kotlin", "swift", "ruby", "php", "c", "cpp", "csharp", "html", "css", "vue", "angular", "svelte", "next",
  "nuxt", "vite", "webpack", "tailwind", "graphql", "gcp", "nginx", "caddy", "vim", "nix", "cmake", "gradle", "apple", "macos",
  "android",
];

/** `<brand name="…">`：@lobehub/icons 的 AI 厂商与平台 logo（导入的是纯 SVG 文件）。键是模型用的名字，值是包里的目录名。 */
export const LOBEHUB_BRANDS = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  claude: "Claude",
  gemini: "Gemini",
  deepseek: "DeepSeek",
  qwen: "Qwen",
  kimi: "Kimi",
  doubao: "Doubao",
  chatglm: "ChatGLM",
  zhipu: "Zhipu",
  grok: "Grok",
  mistral: "Mistral",
  meta: "Meta",
  ollama: "Ollama",
  huggingface: "HuggingFace",
  perplexity: "Perplexity",
  midjourney: "Midjourney",
  sora: "Sora",
  copilot: "Copilot",
  nvidia: "Nvidia",
  microsoft: "Microsoft",
  google: "Google",
  apple: "Apple",
  github: "Github",
  bytedance: "ByteDance",
  alibaba: "Alibaba",
  tencent: "Tencent",
  baidu: "Baidu",
  huawei: "Huawei",
  bilibili: "Bilibili",
  cursor: "Cursor",
  figma: "Figma",
  vercel: "Vercel",
  cloudflare: "Cloudflare",
  notion: "Notion",
  replit: "Replit",
  windsurf: "Windsurf",
  obsidian: "Obsidian",
  langchain: "LangChain",
  mastra: "Mastra",
};

const readJson = (pkg) => JSON.parse(readFileSync(join(root, "node_modules", ...pkg.split("/")), "utf8"));

function resolveIconify(json, name) {
  const direct = json.icons[name];
  if (direct) return { body: direct.body, width: Number(direct.width ?? json.width ?? 24), height: Number(direct.height ?? json.height ?? 24), left: Number(direct.left ?? 0), top: Number(direct.top ?? 0) };
  const alias = json.aliases?.[name];
  if (alias) {
    const parent = json.icons[alias.parent];
    if (!parent) return undefined;
    return { body: parent.body, width: Number(alias.width ?? parent.width ?? json.width ?? 24), height: Number(alias.height ?? parent.height ?? json.height ?? 24), left: Number(alias.left ?? parent.left ?? 0), top: Number(alias.top ?? parent.top ?? 0) };
  }
  return undefined;
}

const emoji = readJson("@iconify-json/fluent-emoji-flat/icons.json");
const catppuccin = readJson("@iconify-json/catppuccin/icons.json");
const missingEmoji = Object.values(EMOJI_GROUPS).flat().filter((name) => !resolveIconify(emoji, name));
const missingCat = CATPPUCCIN_BRANDS.filter((name) => !resolveIconify(catppuccin, name));
const lobehubDir = join(root, "node_modules", "@lobehub", "icons", "es");
const brandVariant = Object.entries(LOBEHUB_BRANDS).map(([key, dir]) => {
  const color = existsSync(join(lobehubDir, dir, "components", "Color.js"));
  const mono = existsSync(join(lobehubDir, dir, "components", "Mono.js"));
  return { key, dir, variant: color ? "Color" : mono ? "Mono" : null };
});
const missingLobe = brandVariant.filter((entry) => !entry.variant);
if (missingEmoji.length || missingCat.length || missingLobe.length) {
  console.error("Missing names:", { emoji: missingEmoji, catppuccin: missingCat, lobehub: missingLobe.map((e) => `${e.key}→${e.dir}`) });
  if (!check) process.exit(1);
}

const iconEntry = (icon) => `{ body: ${JSON.stringify(icon.body)}, width: ${icon.width}, height: ${icon.height}, left: ${icon.left}, top: ${icon.top} }`;
const groups = Object.entries(EMOJI_GROUPS)
  .map(([group, names]) => `  ${group}: ${JSON.stringify(names)},`)
  .join("\n");
const emojiData = Object.values(EMOJI_GROUPS)
  .flat()
  .map((name) => `  ${JSON.stringify(name)}: ${iconEntry(resolveIconify(emoji, name))},`)
  .join("\n");
const catData = CATPPUCCIN_BRANDS.filter((name) => resolveIconify(catppuccin, name))
  .map((name) => `  ${JSON.stringify(name)}: ${iconEntry(resolveIconify(catppuccin, name))},`)
  .join("\n");

const namesFile = `/* GENERATED by scripts/sync-iui-icons.mjs — do not edit by hand. */

/** \`<icon set="emoji" name="…">\` 的名字，按主题分组；规范按这个分组列给模型。 */
export const EMOJI_GROUPS: Record<string, string[]> = {
${groups}
};

/** \`<brand name="…">\`：Catppuccin 的开发工具 / 平台 logo 名字。 */
export const CATPPUCCIN_BRAND_NAMES: string[] = ${JSON.stringify(CATPPUCCIN_BRANDS.filter((name) => resolveIconify(catppuccin, name)))};

/** \`<brand name="…">\`：AI 厂商与平台 logo 名字（@lobehub/icons）。 */
export const LOBEHUB_BRAND_NAMES: string[] = ${JSON.stringify(brandVariant.filter((entry) => entry.variant).map((entry) => entry.key))};
`;

const dataFile = `/* GENERATED by scripts/sync-iui-icons.mjs — do not edit by hand. SVG bodies only; names live in iconNames.ts. */
export interface IconBody {
  body: string;
  width: number;
  height: number;
  left: number;
  top: number;
}

/** Fluent Emoji 扁平版（32×32 彩色）的 SVG 正文。 */
export const EMOJI_ICONS: Record<string, IconBody> = {
${emojiData}
};

/** Catppuccin 的开发工具 / 平台 logo（pastel）。 */
export const CATPPUCCIN_BRANDS: Record<string, IconBody> = {
${catData}
};
`;

const lobeImports = brandVariant
  .filter((entry) => entry.variant)
  .map((entry) => `import ${entry.dir}${entry.variant} from "@lobehub/icons/es/${entry.dir}/components/${entry.variant}";`)
  .join("\n");
const lobeEntries = brandVariant
  .filter((entry) => entry.variant)
  .map((entry) => `  ${JSON.stringify(entry.key)}: ${entry.dir}${entry.variant},`)
  .join("\n");
const brandFile = `/* GENERATED by scripts/sync-iui-icons.mjs — do not edit by hand. */
import type { ComponentType } from "react";
${lobeImports}

/**
 * \`<brand name="…">\` 的 AI 厂商与平台 logo：@lobehub/icons 的纯 SVG 组件。
 * 只按文件导入 Color / Mono，绝不碰 barrel（它会带进 1.9 MB 的 antd 运行时）。
 */
export const LOBEHUB_BRANDS: Record<string, ComponentType<{ size?: number }>> = {
${lobeEntries}
};
`;

const namesPath = join(root, "src", "features", "iui", "components", "iconNames.ts");
const dataPath = join(root, "src", "features", "iui", "components", "iconData.ts");
const brandPath = join(root, "src", "features", "iui", "components", "brandIcons.tsx");
if (check) {
  const same = readFileSync(dataPath, "utf8") === dataFile && readFileSync(brandPath, "utf8") === brandFile && readFileSync(namesPath, "utf8") === namesFile;
  if (!same) {
    console.error("Intelligent UI icon data is out of date. Run: npm run icons:iui");
    process.exit(1);
  }
  console.log("Intelligent UI icon data is up to date");
} else {
  writeFileSync(namesPath, namesFile);
  writeFileSync(dataPath, dataFile);
  writeFileSync(brandPath, brandFile);
  console.log(`Wrote ${dataPath} (${EMOJI_GROUPS && Object.values(EMOJI_GROUPS).flat().length} emoji, ${CATPPUCCIN_BRANDS.length} catppuccin) and ${brandPath} (${brandVariant.filter((e) => e.variant).length} lobehub brands)`);
}
