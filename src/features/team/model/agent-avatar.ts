/**
 * Deterministic SVG pastel blob mascot avatars (`AgentFace`), crafted to match
 * Eta's iconic organic mascot faces (Neon, Hydrogen, 金渐层, Captain) plus
 * unlimited deterministic seed variations for custom roles and one-click rerolls.
 */

type AvatarPalette = {
  body: string;
  cap: string;
  cheek: string;
  ink: string;
};

const PALETTES: readonly AvatarPalette[] = [
  { body: "#bfe3ff", cap: "#1e4e79", cheek: "#90caf9", ink: "#13293d" }, // Icy Sky
  { body: "#ffc9d6", cap: "#3a262b", cheek: "#ff9ebb", ink: "#2b191d" }, // Coral Pink
  { body: "#ffd4a3", cap: "#8c3f2b", cheek: "#ffab76", ink: "#331c14" }, // Golden Apricot
  { body: "#a9ead7", cap: "#146c60", cheek: "#76d7be", ink: "#10352f" }, // Mint Patrol
  { body: "#dcd3ff", cap: "#433878", cheek: "#b9a8ff", ink: "#231c42" }, // Lavender
  { body: "#fde68a", cap: "#92400e", cheek: "#fbbf24", ink: "#381c06" }, // Lemon Butter
  { body: "#c7f9cc", cap: "#22577a", cheek: "#80ed99", ink: "#143022" }, // Matcha
  { body: "#fbcfe8", cap: "#831843", cheek: "#f472b6", ink: "#380d20" }, // Sakura
  { body: "#bae6fd", cap: "#0f172a", cheek: "#7dd3fc", ink: "#0f172a" }, // Arctic
  { body: "#fed7aa", cap: "#7c2d12", cheek: "#fb923c", ink: "#331407" }, // Tangerine
  { body: "#e9d5ff", cap: "#581c87", cheek: "#c084fc", ink: "#290e42" }, // Taromilk
  { body: "#bbf7d0", cap: "#14532d", cheek: "#4ade80", ink: "#0e2e1b" }, // Sprout
];

const BLOB_PATHS = [
  // Organic soft pebble 1
  "M 50 7 C 76 7 93 23 93 50 C 93 77 75 93 49 93 C 23 93 7 76 7 50 C 7 24 24 7 50 7 Z",
  // Slightly tilted mochi 2
  "M 52 8 C 78 9 92 26 92 51 C 92 76 76 92 48 92 C 21 92 8 75 8 49 C 8 23 26 7 52 8 Z",
  // Pear-soft squircle 3
  "M 50 8 C 74 8 91 25 92 52 C 93 78 75 92 50 92 C 25 92 7 78 8 52 C 9 25 26 8 50 8 Z",
  // Cloud-cheek blob 4
  "M 49 8 C 77 7 93 24 92 49 C 91 75 77 93 51 92 C 24 91 7 76 8 50 C 9 23 22 9 49 8 Z",
] as const;

const CAP_PATHS = [
  // Asymmetric beret / side wave (Neon style)
  "M 14 37 C 19 16 38 7 60 8 C 75 9 86 18 89 30 C 73 24 53 25 35 33 C 26 37 19 39 14 37 Z",
  // Top-left sweeping bangs (Hydrogen style)
  "M 10 42 C 13 18 33 7 56 8 C 73 8 85 16 90 28 C 77 20 60 19 44 26 C 31 32 21 41 10 42 Z",
  // Upper-right warm patch / cat ear accent (金渐层 style)
  "M 46 8 C 69 7 87 19 91 41 C 80 35 69 29 58 22 C 51 17 47 13 46 8 Z",
  // Crisp visor / center cap (Captain style)
  "M 18 29 C 26 13 40 7 54 8 C 70 8 82 16 86 28 C 68 22 36 22 18 29 Z",
  // Minimal twin puff bangs
  "M 15 35 C 22 14 40 7 54 8 C 69 8 83 17 87 32 C 74 28 62 21 51 27 C 39 21 26 29 15 35 Z",
  // No cap (pure minimalist blob)
  "",
] as const;

function hashSeed(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function renderEyes(kind: number, ink: string): string {
  switch (kind % 4) {
    case 0:
      // Classic cute vertical ovals
      return `<ellipse cx="37" cy="52" rx="3.4" ry="4.4" fill="${ink}"/><ellipse cx="63" cy="52" rx="3.4" ry="4.4" fill="${ink}"/>`;
    case 1:
      // Cheerful slightly wider dots with tiny sparkle
      return `<circle cx="36" cy="53" r="3.8" fill="${ink}"/><circle cx="64" cy="53" r="3.8" fill="${ink}"/><circle cx="34.8" cy="51.6" r="1.1" fill="#ffffff"/><circle cx="62.8" cy="51.6" r="1.1" fill="#ffffff"/>`;
    case 2:
      // Calm focused eyes + subtle brow
      return `<circle cx="37" cy="53" r="3.5" fill="${ink}"/><circle cx="63" cy="53" r="3.5" fill="${ink}"/><path d="M 32 45 Q 37 43 42 45" stroke="${ink}" stroke-width="2" stroke-linecap="round" fill="none"/><path d="M 58 45 Q 63 43 68 45" stroke="${ink}" stroke-width="2" stroke-linecap="round" fill="none"/>`;
    default:
      // Gentle relaxed arc-dots
      return `<ellipse cx="38" cy="52" rx="3.2" ry="3.8" fill="${ink}"/><ellipse cx="62" cy="52" rx="3.2" ry="3.8" fill="${ink}"/>`;
  }
}

function renderMouth(kind: number, ink: string): string {
  switch (kind % 4) {
    case 0:
      // Gentle U-smile
      return `<path d="M 44 63 Q 50 69 56 63" stroke="${ink}" stroke-width="2.6" stroke-linecap="round" fill="none"/>`;
    case 1:
      // Side smirk-smile
      return `<path d="M 44 64 Q 51 68 58 61.5" stroke="${ink}" stroke-width="2.5" stroke-linecap="round" fill="none"/>`;
    case 2:
      // Cat ω smile (金渐层!)
      return `<path d="M 42.5 63.5 Q 46.2 67.5 50 63.5 Q 53.8 67.5 57.5 63.5" stroke="${ink}" stroke-width="2.4" stroke-linecap="round" fill="none"/>`;
    default:
      // Calm confident micro-smile
      return `<path d="M 45 64 Q 50 67.5 55 64" stroke="${ink}" stroke-width="2.5" stroke-linecap="round" fill="none"/>`;
  }
}

type AvatarSpec = {
  palette: AvatarPalette;
  blobPath: string;
  capPath: string;
  eyesKind: number;
  mouthKind: number;
  clipId: string;
};

function resolveSpec(seed: string): AvatarSpec {
  const key = seed.trim() || "agent";
  const clipId = `af-${hashSeed(key).toString(36)}`;

  // Bespoke 1:1 presets matching the 4 characters in the Eta screenshot!
  if (key === "preset:neon" || key.toLowerCase() === "neon") {
    return {
      palette: PALETTES[0]!,
      blobPath: BLOB_PATHS[0]!,
      capPath: CAP_PATHS[0]!,
      eyesKind: 0,
      mouthKind: 1,
      clipId,
    };
  }
  if (key === "preset:hydrogen" || key.toLowerCase() === "hydrogen") {
    return {
      palette: PALETTES[1]!,
      blobPath: BLOB_PATHS[1]!,
      capPath: CAP_PATHS[1]!,
      eyesKind: 1,
      mouthKind: 0,
      clipId,
    };
  }
  if (key === "preset:golden-cat" || key === "金渐层") {
    return {
      palette: PALETTES[2]!,
      blobPath: BLOB_PATHS[2]!,
      capPath: CAP_PATHS[2]!,
      eyesKind: 1,
      mouthKind: 2,
      clipId,
    };
  }
  if (key === "preset:captain" || key.toLowerCase() === "captain") {
    return {
      palette: PALETTES[3]!,
      blobPath: BLOB_PATHS[3]!,
      capPath: CAP_PATHS[3]!,
      eyesKind: 2,
      mouthKind: 3,
      clipId,
    };
  }

  const h = hashSeed(key);
  return {
    palette: PALETTES[h % PALETTES.length]!,
    blobPath: BLOB_PATHS[(h >>> 4) % BLOB_PATHS.length]!,
    capPath: CAP_PATHS[(h >>> 7) % CAP_PATHS.length]!,
    eyesKind: (h >>> 11) % 4,
    mouthKind: (h >>> 14) % 4,
    clipId,
  };
}

const svgCache = new Map<string, string>();

export function buildAgentAvatarDataUri(seed: string): string {
  const cached = svgCache.get(seed);
  if (cached) return cached;
  const spec = resolveSpec(seed);
  const { palette, blobPath, capPath, eyesKind, mouthKind, clipId } = spec;

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="4 4 92 92" width="100" height="100">`,
    `<defs><clipPath id="${clipId}"><path d="${blobPath}"/></clipPath></defs>`,
    `<path d="${blobPath}" fill="${palette.body}"/>`,
    `<g clip-path="url(#${clipId})">`,
    capPath ? `<path d="${capPath}" fill="${palette.cap}"/>` : "",
    `<ellipse cx="29" cy="59" rx="5.2" ry="3.2" fill="${palette.cheek}" opacity="0.55"/>`,
    `<ellipse cx="71" cy="59" rx="5.2" ry="3.2" fill="${palette.cheek}" opacity="0.55"/>`,
    renderEyes(eyesKind, palette.ink),
    renderMouth(mouthKind, palette.ink),
    `</g>`,
    `</svg>`,
  ].join("");

  const uri = `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
  if (svgCache.size > 400) svgCache.clear();
  svgCache.set(seed, uri);
  return uri;
}

export function randomAvatarSeed(): string {
  return `seed-${Math.random().toString(36).slice(2, 9)}`;
}
