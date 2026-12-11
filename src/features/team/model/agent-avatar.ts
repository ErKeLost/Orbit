/**
 * Deterministic animal mascot avatars (`AgentFace`) built on DiceBear's
 * Bears / Cats / Dogs styles. The same seed always produces the same animal,
 * so role identities stay stable across restarts while the avatar roller can
 * still hand out fresh faces.
 *
 * Seeds are stored as `animal:<style>:<seed>`. Legacy `preset:*` seeds and
 * plain seeds keep working: presets map to the four default team animals, any
 * other seed deterministically falls back to one of the three styles.
 */
import { Avatar, Style } from "@dicebear/core";
import bearsDefinition from "@dicebear/styles/bears.json";
import catsDefinition from "@dicebear/styles/cats.json";
import dogsDefinition from "@dicebear/styles/dogs.json";

export type AgentAvatarStyle = "bears" | "cats" | "dogs";

export const AGENT_AVATAR_STYLES = [
  { id: "bears", label: "小熊" },
  { id: "cats", label: "小猫" },
  { id: "dogs", label: "小狗" },
] as const satisfies readonly { id: AgentAvatarStyle; label: string }[];

const STYLE_DEFINITIONS = {
  bears: bearsDefinition,
  cats: catsDefinition,
  dogs: dogsDefinition,
} as const;

const STYLES: Record<AgentAvatarStyle, Style> = {
  bears: new Style<unknown>(STYLE_DEFINITIONS.bears),
  cats: new Style<unknown>(STYLE_DEFINITIONS.cats),
  dogs: new Style<unknown>(STYLE_DEFINITIONS.dogs),
};

type AvatarSpec = {
  style: AgentAvatarStyle;
  innerSeed: string;
  /** Forced fur color keeps the default team members recognizable. */
  furColor?: string;
  backgroundColor?: string;
};

/** 天枢 / 天璇 / 天玑 / 天权 — one animal per default teammate. */
const PRESET_SPECS: Record<string, AvatarSpec> = {
  "preset:neon": {
    style: "bears",
    innerSeed: "天枢",
    furColor: "#8a5a3b",
    backgroundColor: "#bfe3ff",
  },
  "preset:hydrogen": {
    style: "dogs",
    innerSeed: "天璇",
    furColor: "#e0b771",
    backgroundColor: "#ffc9d6",
  },
  "preset:golden-cat": {
    style: "cats",
    innerSeed: "天玑",
    furColor: "#f0dcb1",
    backgroundColor: "#ffd4a3",
  },
  "preset:captain": {
    style: "bears",
    innerSeed: "天权",
    furColor: "#eadcc6",
    backgroundColor: "#a9ead7",
  },
};

function isAgentAvatarStyle(value: string): value is AgentAvatarStyle {
  return value === "bears" || value === "cats" || value === "dogs";
}

function hashSeed(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function specOf(seed: string): AvatarSpec {
  const key = seed.trim() || "agent";
  const preset = PRESET_SPECS[key];
  if (preset) return preset;

  if (key.startsWith("animal:")) {
    const [, style, ...rest] = key.split(":");
    if (style && isAgentAvatarStyle(style)) {
      return { style, innerSeed: rest.join(":") || "agent" };
    }
  }

  return { style: avatarStyleOf(key), innerSeed: key };
}

/** Which animal style a stored avatar seed renders with. */
export function avatarStyleOf(seed: string): AgentAvatarStyle {
  const key = seed.trim() || "agent";
  const preset = PRESET_SPECS[key];
  if (preset) return preset.style;

  const style = key.startsWith("animal:") ? key.split(":")[1] : undefined;
  if (style && isAgentAvatarStyle(style)) return style;

  return AGENT_AVATAR_STYLES[hashSeed(key) % AGENT_AVATAR_STYLES.length]!.id;
}

/** Keep the same face, swap the species (used by the avatar style picker). */
export function withAvatarStyle(seed: string, style: AgentAvatarStyle): string {
  return `animal:${style}:${specOf(seed).innerSeed}`;
}

/** A fresh face. Pass the current style so rerolls stay the same species. */
export function randomAvatarSeed(style?: AgentAvatarStyle): string {
  const nextStyle =
    style ?? AGENT_AVATAR_STYLES[Math.floor(Math.random() * AGENT_AVATAR_STYLES.length)]!.id;
  return `animal:${nextStyle}:seed-${Math.random().toString(36).slice(2, 9)}`;
}

const svgCache = new Map<string, string>();

export function buildAgentAvatarDataUri(seed: string): string {
  const spec = specOf(seed);
  const cacheKey = [spec.style, spec.innerSeed, spec.furColor ?? "", spec.backgroundColor ?? ""].join(
    "\u0000",
  );
  const cached = svgCache.get(cacheKey);
  if (cached) return cached;

  const options: Record<string, unknown> = {
    seed: spec.innerSeed,
    size: 100,
  };
  // The standing scene and floor props add noise at 26px; the pastel
  // background alone reads better in the member list and the composer strip.
  if (spec.style === "cats" || spec.style === "dogs") {
    options.sceneProbability = 0;
    options.toyProbability = 0;
  }
  if (spec.furColor) options.furColor = [spec.furColor];
  if (spec.backgroundColor) options.backgroundColor = [spec.backgroundColor];

  const uri = new Avatar(STYLES[spec.style], options).toDataUri();
  if (svgCache.size > 400) svgCache.clear();
  svgCache.set(cacheKey, uri);
  return uri;
}
