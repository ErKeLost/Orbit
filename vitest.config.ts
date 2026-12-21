import path from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// The imported UI tests use Vitest mocks and need a browser DOM. Keep them
// isolated from Bun's protocol/runtime tests and from reference checkouts.
export default defineConfig({
  plugins: [react()],
  resolve: { alias: { "@": path.resolve(import.meta.dirname, "src") } },
  test: {
    include: [
      "src-tauri/resources/browser-use/native/**/*.test.ts",
      "src/features/source-control/ui/**/*.test.ts",
      "src/features/source-control/ui/**/*.test.tsx",
      "src/features/files/**/*.test.ts",
      "src/features/inbox/**/*.test.ts",
      "src/features/inbox/**/*.test.tsx",
      "src/features/channels/**/*.test.ts",
      "src/features/dingtalk/**/*.test.ts",
      "src/features/dingtalk/**/*.test.tsx",
      "src/features/douyin/**/*.test.ts",
      "src/features/douyin/**/*.test.tsx",
      "src/features/iui/**/*.test.ts",
      "src/features/iui/**/*.test.tsx",
      "src-tauri/resources/intelligent-ui*.test.ts",
      "src/features/settings/**/*.test.tsx",
      "src/shared/hooks/**/*.test.ts",
      "src/shared/lib/**/*.test.ts",
      "src/shared/ui/**/*.test.tsx",
      "src/lib/**/*.test.ts",
      "src/features/shell/**/*.test.tsx",
      "src/features/artifacts/**/*.test.tsx",
      "src/features/chat/**/*.test.tsx",
      "src/features/terminal/**/*.test.tsx",
      "src/features/voice/**/*.test.ts",
      "src/features/providers/**/*.test.ts",
      "src/features/providers/**/*.test.tsx",
      "src/components/**/*.test.tsx",
    ],
    environment: "happy-dom",
  },
});
