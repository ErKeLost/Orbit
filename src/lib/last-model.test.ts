import { afterEach, expect, test } from "vitest";
import type { RpcSessionState } from "./protocol";
import { forgetRecalledModel, recallModel, rememberModel } from "./last-model";

const KEY = "pi-gui.lastModel.v1";
const model = { provider: "fixture", id: "glm-5.4", name: "GLM 5.4", reasoning: true };
const state = (patch: Partial<RpcSessionState> = {}): RpcSessionState => ({
  model, thinkingLevel: "high", isStreaming: false, isCompacting: false, steeringMode: "one-at-a-time", followUpMode: "one-at-a-time",
  sessionId: "session-1", autoCompactionEnabled: false, messageCount: 0, pendingMessageCount: 0, ...patch,
});

afterEach(() => {
  localStorage.clear();
  forgetRecalledModel();
});

test("remembers a confirmed state and recalls it synchronously, even before the cache is warm", () => {
  expect(recallModel()).toBeNull();
  rememberModel(state());
  forgetRecalledModel();
  expect(recallModel()).toEqual({ provider: "fixture", id: "glm-5.4", name: "GLM 5.4", reasoning: true, thinkingLevel: "high" });
  expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual({ provider: "fixture", id: "glm-5.4", name: "GLM 5.4", reasoning: true, thinkingLevel: "high" });
});

test("a later state replaces it and an unchanged one does not rewrite storage", () => {
  rememberModel(state());
  const written = localStorage.getItem(KEY);
  rememberModel(state({ sessionId: "session-2", messageCount: 4 }));
  expect(localStorage.getItem(KEY)).toBe(written);
  rememberModel(state({ model: { ...model, id: "other", name: undefined }, thinkingLevel: "off" }));
  expect(recallModel()).toMatchObject({ id: "other", thinkingLevel: "off" });
  expect(recallModel()).not.toHaveProperty("name");
});

test("states without a model leave the remembered one alone", () => {
  rememberModel(state());
  rememberModel(state({ model: undefined }));
  rememberModel(null);
  rememberModel(undefined);
  expect(recallModel()?.id).toBe("glm-5.4");
});

test("a missing, corrupted or incomplete entry reads as nothing", () => {
  expect(recallModel()).toBeNull();
  for (const raw of ["{not json", "[]", '{"provider":"fixture"}', '{"id":"glm-5.4"}', '{"provider":"","id":"glm-5.4"}', "null"]) {
    localStorage.setItem(KEY, raw);
    forgetRecalledModel();
    expect(recallModel()).toBeNull();
  }
});
