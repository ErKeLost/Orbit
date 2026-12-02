export const GRADIENT_POSITIONS = [0, 25, 50, 75, 100] as const;

export type GradientColors = readonly [string, string, string, string, string];

// The labeled color stops from Damir Sokolovsky's "20 textured gradients".
// https://x.com/heydamir/status/2127852614994075657
export const GRADIENT_PRESETS = [
  { id: "indigo-hour", label: "Indigo Hour", colors: ["#23284f", "#403d6e", "#826897", "#dba29e", "#f4c99e"], accent: 2 },
  { id: "cedar-smoke", label: "Cedar Smoke", colors: ["#1e1a17", "#3a312a", "#685b50", "#a09487", "#cfc6ba"], accent: 2 },
  { id: "moon-haze", label: "Moon Haze", colors: ["#3a404e", "#a19d98", "#e2d8c7", "#747883", "#232836"], accent: 3 },
  { id: "kyoto-dusk", label: "Kyoto Dusk", colors: ["#0a1633", "#1e3d6e", "#8294a8", "#ebae7e", "#e66c27"], accent: 4 },
  { id: "harbor-dawn", label: "Harbor Dawn", colors: ["#0f1a30", "#263953", "#62687c", "#b28887", "#d9ab9e"], accent: 3 },
  { id: "moss-light", label: "Moss Light", colors: ["#dfe3d3", "#a6b79c", "#5d765d", "#223225", "#090d0a"], accent: 2 },
  { id: "yuzu-grove", label: "Yuzu Grove", colors: ["#f3efd2", "#e9dea1", "#cfc770", "#99a454", "#5b6e3b"], accent: 3 },
  { id: "aurora-field", label: "Aurora Field", colors: ["#8aaedb", "#9bc79f", "#487f48", "#0f271a", "#050807"], accent: 2 },
  { id: "sage-horizon", label: "Sage Horizon", colors: ["#0e1a31", "#2b4872", "#7c9fc4", "#9dbb87", "#6f9658"], accent: 4 },
  { id: "kelp-forest", label: "Kelp Forest", colors: ["#08130f", "#15332f", "#51664d", "#a5a36e", "#e3d7a4"], accent: 3 },
  { id: "low-tide", label: "Low Tide", colors: ["#c8d5c7", "#86b1ac", "#3e767e", "#173c4a", "#0a1a24"], accent: 2 },
  { id: "fuji-morning", label: "Fuji Morning", colors: ["#f4eae2", "#ecc8b8", "#c0b7be", "#7989a7", "#3e5079"], accent: 3 },
  { id: "snow-country", label: "Snow Country", colors: ["#d6dadf", "#c7cdd4", "#9ba2ac", "#59606b", "#252a32"], accent: 2 },
  { id: "lantern-dusk", label: "Lantern Dusk", colors: ["#28344f", "#65637a", "#c1ac9a", "#bda6a3", "#8e939e"], accent: 1 },
  { id: "tottori-dunes", label: "Tottori Dunes", colors: ["#1a2b4a", "#476285", "#b2b4af", "#cca371", "#a9733f"], accent: 4 },
  { id: "autumn-ridge", label: "Autumn Ridge", colors: ["#24160f", "#5d2e1c", "#a45631", "#d38d5c", "#eac08c"], accent: 2 },
  { id: "persimmon-haze", label: "Persimmon Haze", colors: ["#c4ccd3", "#d3beb8", "#e0a68f", "#e28058", "#d45530"], accent: 4 },
  { id: "plum-ember", label: "Plum Ember", colors: ["#2a0e16", "#8f302b", "#bb866c", "#8cbbc4", "#d8d3dc"], accent: 2 },
  { id: "shrine-gate", label: "Shrine Gate", colors: ["#10121e", "#2d1827", "#7c2d32", "#c57b71", "#e2d3ce"], accent: 3 },
  { id: "red-horizon", label: "Red Horizon", colors: ["#0c0b0c", "#7a2621", "#d7585e", "#eeb0bd", "#c2c6cd"], accent: 2 },
] as const satisfies readonly { id: string; label: string; colors: GradientColors; accent: 0 | 1 | 2 | 3 | 4 }[];

export type GradientThemeId = (typeof GRADIENT_PRESETS)[number]["id"];

export function gradientCss(colors: GradientColors, direction: "to right" | "to bottom" = "to bottom") {
  const stops = GRADIENT_POSITIONS.map((position, index) => `${colors[index]} ${position}%`);
  return `linear-gradient(${direction}, ${stops.join(", ")})`;
}
