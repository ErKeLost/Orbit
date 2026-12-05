import { useMemo } from "react";
import { renderSVG } from "uqr";

/**
 * A pairing QR code as inline SVG.
 *
 * This used to be `antd`'s `<QRCode>`, and antd was the only reason the whole
 * library was in the tree: `antd/es/qr-code` drags in antd's core (`@ant-design/icons`,
 * `rc-*`, cssinjs, …) as a 1.8 MB chunk that is parsed the first time the settings
 * page opens. `uqr` is a 27 KB encoder with no dependencies; the glyph is identical
 * (byte mode, ECC level M) and still drawn as crisp vector modules.
 */
export function QrCode({ value, size, color = "#111111", background = "#ffffff" }: { value: string; size: number; color?: string; background?: string }) {
  const svg = useMemo(() => renderSVG(value, { ecc: "M", border: 0, pixelSize: 1, blackColor: color, whiteColor: background }), [value, color, background]);
  return (
    <div
      role="img"
      aria-label="配对二维码"
      className="[&_svg]:size-full [&_svg]:[shape-rendering:crispEdges]"
      style={{ width: size, height: size, background }}
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}
