export const PALETTE_STOPS = [50, 100, 200, 300, 400, 500, 600, 700, 800, 900] as const;

export type PaletteRamp = readonly [string, string, string, string, string, string, string, string, string, string];

/** Reference colors in 50–900 order. The screenshots skip card 04. */
export const PASTEL_RAMPS = [
  { id: "sage-green", label: "Sage Green", colors: ["#f4fbf2", "#e7f4e1", "#d2eac9", "#a8cba0", "#86b97d", "#6aa565", "#52924f", "#3f7a3d", "#30612f", "#214b21"] },
  { id: "baby-blue", label: "Baby Blue", colors: ["#eef6ff", "#dbeafe", "#bfdbfe", "#93c5fd", "#60a5fa", "#3b82f6", "#2563eb", "#1d4ed8", "#1e40af", "#172554"] },
  { id: "lavender-mist", label: "Lavender Mist", colors: ["#f6f3ff", "#ede6ff", "#e0d4ff", "#d8c8ff", "#c7b4fa", "#b496f5", "#9f7bef", "#875fe6", "#6d43de", "#5327cc"] },
  { id: "mint-breeze", label: "Mint Breeze", colors: ["#e6fff1", "#cfffe0", "#a7fad2", "#b6f7d4", "#86efac", "#4de880", "#22c55e", "#16a34a", "#15803d", "#14532a"] },
  { id: "rose-blush", label: "Rose Blush", colors: ["#fef2f6", "#fde1ec", "#fccadc", "#f9a8c4", "#f482a9", "#ec5e94", "#dc3d7c", "#c92866", "#a91f54", "#86193f"] },
  { id: "sage-meadow", label: "Sage Meadow", colors: ["#f5fbf3", "#ebf5e8", "#e3eedd", "#dcebd7", "#c8e0c2", "#afcfa8", "#92bb8d", "#6fa070", "#527d54", "#3c5f3e"] },
  { id: "indigo-dusk", label: "Indigo Dusk", colors: ["#f5f5ff", "#e9e8ff", "#d9d8ff", "#c7c5ff", "#afaafe", "#948ef7", "#7a73e8", "#6159d5", "#4944b8", "#342f97"] },
  { id: "lavender-haze", label: "Lavender Haze", colors: ["#f6f4ff", "#eee8ff", "#e3d9ff", "#d8c9ff", "#c6b3ff", "#ae95ff", "#9675f4", "#7d57e3", "#623fca", "#4c2e9e"] },
  { id: "amber-glow", label: "Amber Glow", colors: ["#fff9eb", "#fff1d6", "#ffe7b8", "#ffd28a", "#ffc464", "#ffb340", "#f59e2b", "#e6891d", "#c97415", "#9b5a0e"] },
] as const satisfies readonly { id: string; label: string; colors: PaletteRamp }[];

export type PastelThemeId = (typeof PASTEL_RAMPS)[number]["id"];
