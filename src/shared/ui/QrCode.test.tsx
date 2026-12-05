import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { QrCode } from "./QrCode";

describe("QrCode", () => {
  test("draws an inline SVG that fills the requested box (no antd, no image request)", () => {
    const html = renderToStaticMarkup(<QrCode value="orbit://pair?host=192.168.1.20&token=abcd" size={176} />);
    expect(html).toContain('role="img"');
    expect(html).toContain("width:176px;height:176px");
    const svg = html.slice(html.indexOf("<svg"));
    expect(svg.startsWith("<svg")).toBe(true);
    expect(svg).toMatch(/viewBox="0 0 (\d+) \1"/);
    // One dark module path; the finder patterns are the first three 7x7 blocks, so
    // the dark path must begin at the top-left corner of the matrix.
    expect(svg).toContain('fill="#111111"');
    expect(svg).toContain("M0,0h1v1h-1z");
    expect(html).not.toContain("<img");
  });

  test("different values produce different glyphs and the background is configurable", () => {
    const a = renderToStaticMarkup(<QrCode value="orbit://pair?token=a" size={64} />);
    const b = renderToStaticMarkup(<QrCode value="orbit://pair?token=b" size={64} background="#000000" />);
    expect(a).not.toBe(b);
    expect(b).toContain("background:#000000");
  });
});
