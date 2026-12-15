import { expect, test } from "vitest";
import { mergeConfiguredModels, parseModelSettings } from "./model-settings";

test("accepts arbitrary safe token limits and clears overrides with empty fields", () => {
  expect(parseModelSettings({name:" Local ",contextWindow:"1048576",maxTokens:"65536"})).toEqual({name:"Local",contextWindow:1048576,maxTokens:65536});
  expect(parseModelSettings({name:"",contextWindow:"",maxTokens:""})).toEqual({name:null,contextWindow:null,maxTokens:null});
  for(const contextWindow of ["0","-1","1.5","NaN","9007199254740992"]) expect(() => parseModelSettings({name:"",contextWindow,maxTokens:""})).toThrow();
  expect(() => parseModelSettings({name:"",contextWindow:"100",maxTokens:"101"})).toThrow();
});

test("discovery keeps metadata but explicit manual settings have priority", () => {
  const models=mergeConfiguredModels([{id:"m",context_window:128000,max_output_tokens:4096,name:"API",reasoning:true}], [{id:"m",context_window:200000,overrides:{contextWindow:1000000}},{id:"manual"}]);
  expect(models[0]).toMatchObject({name:"API",context_window:1000000,max_output_tokens:4096,reasoning:true});
  expect(models[1]?.id).toBe("manual");
});
