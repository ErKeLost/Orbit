import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { IntelligentUIBlock } from "./IntelligentUIBlock";
import { MODEL_SAMPLES } from "./__fixtures__/model-samples";

/**
 * 模型真实输出的回归：每条样本都对应一次开发版里实际写崩过的情况。
 * 「必须出现」的文字证明了表达式求值正确；「Intelligent UI 诊断」不出现证明没有降级。
 */
describe("模型真实样本", () => {
  for (const sample of MODEL_SAMPLES) {
    test(`${sample.id}：${sample.title}`, () => {
      let html = "";
      expect(() => {
        html = renderToStaticMarkup(<IntelligentUIBlock source={sample.source} />);
      }, sample.id).not.toThrow();
      for (const text of sample.expect) expect(html, `${sample.id} 缺「${text}」`).toContain(text);
      for (const text of sample.reject) expect(html, `${sample.id} 不该有「${text}」`).not.toContain(text);
    });
  }

  test("样本里的围栏外 {expr} 按规范原样保留（不求值），这是模型该避免的写法", () => {
    const html = renderToStaticMarkup(<IntelligentUIBlock source={MODEL_SAMPLES[0]!.source} />);
    expect(html).toContain("{Math.round(621 * (7/3))}");
  });
});
