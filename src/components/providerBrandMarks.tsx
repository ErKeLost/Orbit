/**
 * `@lobehub/icons` 没收录的品牌，标记内置在这里，而不是退回到字母兜底。
 *
 * 每个标记只保留官方标识的轮廓路径，尺寸交给外面的
 * `.provider-brand-mark svg` 控制（16 / 26 px），所以这里不写死宽高。
 * 单色标记用 `currentColor`，跟随主题；带品牌色的标记直接写死色值。
 */
type MarkProps = { size?: number };

/** DCloud（uniapp / uniCloud 背后的公司）：官网 dcloud.io 的橙色多边形「D」字标。 */
export function DCloudMark({ size = 18 }: MarkProps) {
  return (
    <svg viewBox="0 0 56 58" width={size} height={size} xmlns="http://www.w3.org/2000/svg" aria-hidden="true" focusable="false">
      <path
        fill="#ec6a17"
        fillRule="evenodd"
        clipRule="evenodd"
        d="M0 0h29l27 29-22.5 29H0V0zm3.5 3.5v51h28.3L51.2 29 27.5 3.5H3.5z"
      />
    </svg>
  );
}

/** Radius（Pi 的合作伙伴网关）：radius.earendil.com 的官方 favicon 轮廓。 */
export function RadiusMark({ size = 18 }: MarkProps) {
  return (
    <svg viewBox="0 0 560 560" width={size} height={size} xmlns="http://www.w3.org/2000/svg" fill="currentColor" aria-hidden="true" focusable="false">
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M560 140h-70c0 71.3-21.4 137.7-58 193l128 128-99 99-128-128a348 348 0 0 1-193 58v70H0V140h140V0h420zm-420 0v210c116 0 210-94 210-210z"
      />
    </svg>
  );
}
