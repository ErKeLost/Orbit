// Exercises the actual installed Pi registry, not a UI metadata mock. No network/auth required.
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { ModelRuntime } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/model-runtime.js";
import { ModelRegistry } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/model-registry.js";

const directory = mkdtempSync(join(tmpdir(), "orbit-model-overrides-"));
try {
  const provider = {
    baseUrl: "https://example.test/v1", api: "openai-completions",
    models: [{ id: "test-model", contextWindow: 128000, maxTokens: 4096 }],
    modelOverrides: { "test-model": { contextWindow: 1000000, maxTokens: 32000 } },
  };
  const modelsPath = join(directory, "models.json"), authPath = join(directory, "auth.json");
  writeFileSync(authPath, "{}");
  for (const overridden of [true, false]) {
    if (!overridden) provider.modelOverrides = {};
    writeFileSync(modelsPath, JSON.stringify({ providers: { "orbit-test": provider } }));
    const runtime = await ModelRuntime.create({modelsPath,authPath,modelsStorePath:join(directory,"store.json"),refreshOnCreate:false,allowModelNetwork:false});
    try {
      const model = new ModelRegistry(runtime).find("orbit-test", "test-model");
      assert.equal(model?.contextWindow, overridden ? 1000000 : 128000);
      assert.equal(model?.maxTokens, overridden ? 32000 : 4096);
    } finally { runtime.dispose?.(); }
  }
  console.log("Pi model overrides verified: manual context/output limits applied; reset restores defaults (no network).");
} finally { rmSync(directory, {recursive:true,force:true}); }
