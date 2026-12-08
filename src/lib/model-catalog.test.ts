import { afterEach, expect, test } from "vitest";
import type { Model } from "./protocol";
import { forgetCatalog, recallCatalog, rememberCatalog } from "./model-catalog";

const KEY = "pi-gui.modelCatalog.v1";
const model = (id: string, provider = "fixture") => ({ id, provider, name: id.toUpperCase(), reasoning: true, contextWindow: 128000, maxTokens: 8192 }) as Model;
const written = () => localStorage.getItem(KEY);

afterEach(() => {
  localStorage.clear();
  forgetCatalog();
});

test("recalls what a successful fetch remembered, synchronously and across a cold start", () => {
  expect(recallCatalog()).toBeNull();
  rememberCatalog([model("glm-5.4"), model("deepseek-chat")]);
  forgetCatalog();
  expect(recallCatalog()?.map((item) => item.id)).toEqual(["glm-5.4", "deepseek-chat"]);
  expect(JSON.parse(written()!)).toHaveLength(2);
});

test("an empty catalog never replaces the previous one", () => {
  rememberCatalog([model("glm-5.4")]);
  rememberCatalog([]);
  expect(recallCatalog()?.map((item) => item.id)).toEqual(["glm-5.4"]);
});

test("the same catalog under another array reference does not rewrite storage, a changed one does", () => {
  const first = [model("glm-5.4")];
  rememberCatalog(first);
  const json = written();
  rememberCatalog([model("glm-5.4")]);
  expect(written()).toBe(json);
  rememberCatalog([model("glm-5.4"), model("glm-4.7")]);
  expect(written()).not.toBe(json);
  expect(recallCatalog()).toHaveLength(2);
});

test("a missing, corrupted or shapeless entry reads as nothing", () => {
  expect(recallCatalog()).toBeNull();
  for (const raw of ["{not json", "[]", "{}", '[{"id":"glm-5.4"}]', "[1]"]) {
    localStorage.setItem(KEY, raw);
    forgetCatalog();
    expect(recallCatalog()).toBeNull();
  }
});
