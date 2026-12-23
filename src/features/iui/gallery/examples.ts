/**
 * 画廊里的手写程序：每一个都是模型「应该写出来」的样子。
 *
 * 两部分：文章里的 7 个回答示例（证明表达力够），和目录里每个组件的最小用法
 * （证明零属性默认值好看）。改了组件默认值，先来这里看一眼再走——这是 OpenUI
 * 的 `/gallery` 和 OpenAI 的「零属性也要好看」在 Orbit 的落点。
 */

export interface GalleryExample {
  id: string;
  title: string;
  note: string;
  source: string;
}

const fence = (body: string) => "```ui\n" + body.trim() + "\n```";

export const ANSWER_EXAMPLES: GalleryExample[] = [
  {
    id: "trails",
    title: "星轨为什么是弯的",
    note: "svg + slider：属性绑定表达式，图解跟着状态动。",
    source: `星轨会弯，是因为**地球在自转**。离北极星越远，弧线越长。

${fence(`
:::js
const [minutes, setMinutes] = useState(15)
const base = [-150, -110, -70, -30, 10]
const polar = (r, a) => [200 + r * Math.cos((a - 90) * Math.PI / 180), 130 + r * Math.sin((a - 90) * Math.PI / 180)]
const pt = (r, a) => polar(r, a).map((n) => n.toFixed(1)).join(" ")
const arc = (r, a0, a1) => "M" + pt(r, a0) + " A" + r + " " + r + " 0 " + (Math.abs(a1 - a0) > 180 ? 1 : 0) + " 1 " + pt(r, a1)
:::

<figure caption="朝正北拍摄（50°N），弧长随曝光时间增长">
  <svg viewBox="0 0 400 260" height={240} label="星轨示意图">
    <circle cx="200" cy="130" r="28" opacity="0.3" stroke-dasharray="2 4" />
    <circle cx="200" cy="130" r="56" opacity="0.3" stroke-dasharray="2 4" />
    <circle cx="200" cy="130" r="84" opacity="0.3" stroke-dasharray="2 4" />
    <circle cx="200" cy="130" r="112" opacity="0.3" stroke-dasharray="2 4" />
    <circle cx="200" cy="130" r="140" opacity="0.3" stroke-dasharray="2 4" />
    <path d={arc(28, base[0], base[0] + minutes * 1.4)} stroke-width="2.4" />
    <path d={arc(56, base[1], base[1] + minutes * 1.4)} stroke-width="2.4" opacity="0.85" />
    <path d={arc(84, base[2], base[2] + minutes * 1.4)} stroke-width="2.4" opacity="0.7" />
    <path d={arc(112, base[3], base[3] + minutes * 1.4)} stroke-width="2.4" opacity="0.55" />
    <path d={arc(140, base[4], base[4] + minutes * 1.4)} stroke-width="2.4" opacity="0.4" />
    <circle cx="200" cy="130" r="3.5" fill="var(--accent)" />
    <svgtext x="211" y="127" fill="var(--ink-3)">北极星</svgtext>
  </svg>
  <slider value={minutes} min={5} max={60} step={5} label="曝光时间" format={(m) => m + " 分钟"} onChange={setMinutes} />
</figure>
`)}`,
  },
  {
    id: "recipe",
    title: "把 3 个贝果的配方换成 7 个",
    note: "stepper + Markdown 表格里的活值。",
    source: `7 个贝果 = 把 3 个的配方乘以 **7/3**。点 ± 改数量。

${fence(`
:::js
const [n, setN] = useState(7)
const factor = n / 3
:::

<box row gap="12" align="center">
  <stepper value={n} min={1} max={24} onChange={setN} label="贝果数量" />
  <text weight="semibold">{n} 个贝果</text>
  <text tone="muted">× {factor.toFixed(2)} 倍</text>
</box>

<card title="🥯 贝果配方">
| 材料 | 3 个 | {n} 个 |
|------|------|--------|
| 高筋面粉 | 525 g | **{Math.round(525 * factor)} g** |
| 水 | 315 g | **{Math.round(315 * factor)} g** |
| 盐 | 14 g | **{Math.round(14 * factor)} g** |
| 酵母 | 4 g | **{Math.max(4, Math.round(4 * factor))} g** |
</card>
`)}`,
  },
  {
    id: "runs",
    title: "最近八次 5 公里",
    note: "chart 高亮点 + buttongroup + metric。",
    source: `从 **28:10** 到 **25:40**，八次快了 2 分半。点编号看每一次。

${fence(`
:::js
const runs = [1690, 1665, 1640, 1615, 1600, 1585, 1565, 1540]
const [sel, setSel] = useState(7)
const fmt = (s) => Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0")
const data = runs.map((s, i) => ({ run: i + 1, seconds: s }))
:::

<box row justify="between" align="center" gap="12" wrap>
  <metric value={fmt(runs[sel])} label={"第 " + (sel + 1) + " 次 · 比第一次快 " + fmt(runs[0] - runs[sel])} />
  <buttongroup value={sel} options={[1, 2, 3, 4, 5, 6, 7, 8]} onChange={setSel} />
</box>
<chart type="line" data={data} x="run" y="seconds" selected={sel} format={fmt} height={200} />
`)}`,
  },
  {
    id: "timezone",
    title: "和伦敦同事什么时候都醒着",
    note: "slider 驱动的 svg 时间带 + Markdown 里的 {expr}。",
    source: `${fence(`
:::js
const [wake, setWake] = useState(8)
const start = Math.max(wake, 0)
const end = Math.min(23, 16)
const overlap = Math.max(0, end - start)
const hr = (v) => v === 12 ? "12:00 pm" : v < 12 ? v + ":00 am" : (v - 12) + ":00 pm"
:::

按旧金山 **{hr(wake)}–11:00 pm** 的作息，你们重叠 **{overlap} 小时**。

<slider value={wake} min={5} max={12} label="旧金山起床" format={hr} onChange={setWake} />

<svg viewBox="0 0 480 92" height={92} label="两座城市的清醒时段">
  <svgtext x="0" y="10" fill="var(--ink-3)">旧金山 · PDT</svgtext>
  <rect x="0" y="14" width="480" height="14" rx="4" fill="var(--fill-weak)" />
  <rect x={wake / 24 * 480} y="14" width={(23 - wake) / 24 * 480} height="14" rx="4" fill="var(--ink-2)" />
  <svgtext x="0" y="46" fill="var(--ink-3)">伦敦 · BST</svgtext>
  <rect x="0" y="50" width="480" height="14" rx="4" fill="var(--fill-weak)" />
  <rect x="0" y="50" width={16 / 24 * 480} height="14" rx="4" fill="var(--ink-2)" />
  <rect x={start / 24 * 480} y="14" width={overlap / 24 * 480} height="50" rx="4" fill="var(--accent)" opacity="0.25" />
</svg>

<callout tone="info" title="最佳窗口">把会约在旧金山 **8–10 am**（伦敦 4–6 pm），双方都在工作时间的尾巴上。</callout>
`)}`,
  },
  {
    id: "diff",
    title: "这份公告改了什么",
    note: "diff：词级增删 + 原文 / 修改后切换。",
    source: `两处改动：上线日期从周二改到**周四**，签核人新增了**客服**。

${fence(`
<diff before="内测周二开放。上线前需要设计的签核。邀请 50 个团队。" after="内测周四开放。上线前需要设计和客服的签核。邀请 50 个团队。" />
`)}`,
  },
  {
    id: "rhythm",
    title: "教我拍三对二",
    note: "pager + 条件色调 + primary 按钮。",
    source: `左手每 **2** 拍一下，右手每 **3** 拍一下，6 拍一个循环。

${fence(`
:::js
const [pulse, setPulse] = useState(1)
const left = [1, 3, 5]
const right = [1, 4]
:::

<pager step={pulse} total={6} onChange={setPulse} />

<box row gap="12">
  <card title="左手 · 2"><text size="lg" tone={left.includes(pulse) ? "accent" : "muted"}>{left.includes(pulse) ? "拍手" : "—"}</text></card>
  <card title="右手 · 3"><text size="lg" tone={right.includes(pulse) ? "accent" : "muted"}>{right.includes(pulse) ? "拍手" : "—"}</text></card>
</box>

<box row justify="end">
  <button variant="primary" icon="play" onClick={() => setPulse(pulse % 6 + 1)}>下一个节拍</button>
</box>
`)}`,
  },
  {
    id: "compare",
    title: "周天西雅图 vs 波特兰",
    note: "comparison + item + badge + callout 收尾。",
    source: `周天两地都干爽，**波特兰更暖、上午更晴**。

${fence(`
<comparison>
  <item title="西雅图，WA">
    <metric value="53°F" label="☁️ 雾转晴 · 最低 38°F" />
    <progress value={2} />
    <text tone="muted">降雨概率 2% · 最佳日照 1–5 PM</text>
  </item>
  <item title="波特兰，OR" badge="更优">
    <metric value="56°F" label="☀️ 大部晴朗 · 最低 39°F" />
    <progress value={3} />
    <text tone="muted">降雨概率 3% · 最佳日照 9 AM–5 PM</text>
  </item>
</comparison>

- **更暖**：波特兰高约 3°F
- **更晴**：波特兰上午就出太阳；西雅图上午有雾

<callout tone="success" title="结论">户外活动选波特兰；西雅图等下午雾散再出门。</callout>
`)}`,
  },
  {
    id: "models",
    title: "三家旗舰模型对比（品牌 logo + 指标网格 + 图表）",
    note: "`<brand>` 用 @lobehub/icons 的 AI 厂商 logo；`<icon set=\"emoji\">` 用 Fluent Emoji。",
    source: `数据是编的，只看格式。如果你最在意推理和代码，选 A 家；最在意价格，选 C 家。\n\n${fence(`
<box row gap="16" align="center" wrap>
  <brand name="openai" size={20} />
  <brand name="anthropic" size={20} />
  <brand name="gemini" size={20} />
  <brand name="deepseek" size={20} />
  <brand name="qwen" size={20} />
  <brand name="kimi" size={20} />
</box>

<comparison>
  <item title="A 家旗舰" badge="推理最强">
    <box row gap="8"><brand name="openai" size={14} /><text weight="semibold">旗舰</text></box>
    <metric value="$2 / 1M" label="输入价（编）" />
    <progress value={92} />
    <text tone="muted" size="sm">代码 · 推理 · 长上下文</text>
  </item>
  <item title="B 家旗舰">
    <box row gap="8"><brand name="anthropic" size={14} /><text weight="semibold">旗舰</text></box>
    <metric value="$3 / 1M" label="输入价（编）" />
    <progress value={90} />
    <text tone="muted" size="sm">写作 · 工具调用 · 安全</text>
  </item>
  <item title="C 家旗舰" badge="最便宜">
    <box row gap="8"><brand name="deepseek" size={14} /><text weight="semibold">旗舰</text></box>
    <metric value="$0.3 / 1M" label="输入价（编）" />
    <progress value={86} />
    <text tone="muted" size="sm">性价比 · 中文 · 开源可部署</text>
  </item>
</comparison>

<chart type="bar" data={[{ m: "A", s: 92 }, { m: "B", s: 90 }, { m: "C", s: 86 }]} x="m" y="s" height={140} />
`)}

- **分数**是综合基准，编的；**价格**也是编的，只看格式。
- 开发工具链用 Catppuccin：<brand name="github" /> <brand name="docker" /> <brand name="figma" /> <brand name="vercel" />`,
  },
  {
    id: "weekend",
    title: "周末天气与出行（彩色 emoji 图标 + 清单）",
    note: "天气 / 活动 / 食物这类象形图用 `icon set=\"emoji\"`，比线条图标直观。",
    source: `周六下雨、周日放晴——**出门安排在周日**，周六适合室内。\n\n${fence(`
<grid cols="3">
  <card>
    <box row gap="8" align="center"><icon set="emoji" name="cloud-with-rain" size={28} /><text weight="semibold">周六</text></box>
    <metric value="12°" label="小雨 · 降水 80%" />
    <box row gap="6"><icon set="emoji" name="umbrella" size={16} /><icon set="emoji" name="hot-beverage" size={16} /><icon set="emoji" name="puzzle-piece" size={16} /></box>
  </card>
  <card>
    <box row gap="8" align="center"><icon set="emoji" name="sun-behind-small-cloud" size={28} /><text weight="semibold">周日</text></box>
    <metric value="18°" label="晴间多云 · 降水 10%" />
    <box row gap="6"><icon set="emoji" name="bicycle" size={16} /><icon set="emoji" name="beach-with-umbrella" size={16} /><icon set="emoji" name="hiking-boot" size={16} /></box>
  </card>
  <card title="出门清单">
    <checkbox value={true} label="防晒霜" />
    <checkbox value={true} label="水壶" />
    <checkbox value={false} label="野餐垫" />
  </card>
</grid>

<timeline events={[{ title: "9:00", description: "骑行 · 河边小路" }, { title: "12:00", description: "野餐 · 公园" }, { title: "16:00", description: "日落前回家" }]} />
`)}`,
  },
];

/** 目录里每个组件的最小用法（围栏内部）。 */
export const COMPONENT_EXAMPLES: Record<string, string> = {
  box: `<box row gap="8"><badge>标签</badge><text>文字</text><button size="sm">按钮</button></box>`,
  grid: `<grid cols={3}><card>1</card><card>2</card><card>3</card></grid>`,
  columns: `<columns><card title="左">窄屏自动堆叠</card><card title="右">宽屏并排</card></columns>`,
  scroll: `<scroll><badge>一</badge><badge>二</badge><badge>三</badge><badge>四</badge><badge>五</badge><badge>六</badge><badge>七</badge><badge>八</badge></scroll>`,
  divider: `<text>上方</text>\n<divider />\n<text tone="muted">下方</text>`,
  spacer: `<box row><text>左</text><spacer /><text>右</text></box>`,
  each: `<grid cols={3}><each items={["巴黎", "里昂", "尼斯"]} as="city" index="i"><card title={(i + 1) + ". " + city}><text tone="muted">动态列表项</text></card></each></grid>`,
  card: `<card title="标题">surface 底、边线、圆角；零属性就是这样。</card>`,
  tabs: `<tabs><tab label="概览"><text>第一个默认选中</text></tab><tab label="明细"><text>第二页</text></tab><tab label="设置"><text>第三页</text></tab></tabs>`,
  tab: `<tabs><tab label="一"><text>第一页</text></tab><tab label="二"><text>第二页</text></tab></tabs>`,
  pager: `<pager total={4} step={2} />`,
  collapse: `<collapse title="展开说明"><text>默认收起，点开后显示这段。</text></collapse>`,
  text: `<box><text size="xl">大 24px</text><text weight="semibold">半粗 semibold</text><text tone="muted">弱化 muted</text><text mono>等宽 mono</text></box>`,
  md: `<md>**加粗**、\`code\` 和列表：\n\n- 第一项\n- 第二项\n</md>`,
  callout: `<box>\n<callout tone="info" title="信息">默认 tone</callout>\n<callout tone="success" title="成功">tone=success</callout>\n<callout tone="warning" title="注意">tone=warning</callout>\n<callout tone="danger" title="危险">tone=danger</callout>\n</box>`,
  badge: `<box row><badge>默认</badge><badge tone="accent">强调</badge><badge tone="positive">成功</badge><badge tone="negative">失败</badge></box>`,
  kbd: `<text>按 <kbd>⌘</kbd> <kbd>K</kbd> 搜索</text>`,
  figure: `<figure caption="图 + 居中说明"><svg viewBox="0 0 200 70"><path d="M20 60 Q100 -10 180 60" /></svg></figure>`,
  image: `<image query="星轨 长曝光 北极星" alt="星轨" />`,
  icon: `<box row gap="12"><icon name="sun" /><icon name="cloud" /><icon name="map-pin" tone="accent" /><icon set="emoji" name="sun" size={20} /><icon set="emoji" name="cloud-with-rain" size={20} /><icon set="emoji" name="pizza" size={20} /><icon set="emoji" name="soccer-ball" size={20} /></box>`,
  brand: `<box row gap="12"><brand name="openai" /><brand name="anthropic" /><brand name="gemini" /><brand name="deepseek" /><brand name="qwen" /><brand name="github" size={20} /><brand name="docker" size={20} /><brand name="figma" size={20} /></box>`,
  svg: `<svg viewBox="0 0 240 110" height={110} label="绘图原语">\n  <rect x="10" y="10" width="60" height="40" rx="6" />\n  <circle cx="120" cy="30" r="20" />\n  <line x1="10" y1="80" x2="230" y2="80" />\n  <polyline points="10,60 60,40 110,70" stroke-width="2" />\n  <polygon points="150,60 180,30 210,60" />\n  <ellipse cx="200" cy="80" rx="14" ry="6" />\n  <svgtext x="10" y="104">svgtext</svgtext>\n</svg>`,
  g: `<svg viewBox="0 0 240 60" height={60}>\n  <g stroke="var(--accent)" fill="none" stroke-width="2"><circle cx="30" cy="30" r="18" /><circle cx="80" cy="30" r="18" /></g>\n  <g opacity="0.4"><circle cx="130" cy="30" r="18" /><circle cx="180" cy="30" r="18" /></g>\n</svg>`,
  path: `<svg viewBox="0 0 240 70" height={70}>\n  <path d="M10 60 C60 -10, 120 90, 230 20" stroke-width="2" />\n  <path d="M10 60 Q100 -10 180 60" stroke-dasharray="4 4" opacity="0.5" />\n</svg>`,
  circle: `<svg viewBox="0 0 240 60" height={60}><circle cx="30" cy="30" r="18" /><circle cx="80" cy="30" r="18" stroke-width="3" /><circle cx="130" cy="30" r="18" stroke-dasharray="3 3" /><circle cx="180" cy="30" r="18" fill="var(--accent)" opacity="0.4" /></svg>`,
  ellipse: `<svg viewBox="0 0 240 60" height={60}><ellipse cx="60" cy="30" rx="40" ry="16" /><ellipse cx="170" cy="30" rx="40" ry="16" fill="var(--fill-weak)" /></svg>`,
  rect: `<svg viewBox="0 0 240 60" height={60}><rect x="20" y="12" width="50" height="36" rx="6" /><rect x="90" y="12" width="50" height="36" fill="var(--fill-weak)" /><rect x="160" y="12" width="50" height="36" rx="6" fill="var(--accent)" opacity="0.5" /></svg>`,
  line: `<svg viewBox="0 0 240 60" height={60}><line x1="20" y1="30" x2="100" y2="30" stroke-width="2" /><line x1="120" y1="10" x2="220" y2="50" stroke-dasharray="4 4" /></svg>`,
  polyline: `<svg viewBox="0 0 240 70" height={70}><polyline points="10,60 60,20 110,45 160,10 230,40" stroke-width="2" /></svg>`,
  polygon: `<svg viewBox="0 0 240 70" height={70}><polygon points="20,60 70,10 120,60" /><polygon points="130,60 180,10 230,60" fill="var(--accent)" opacity="0.4" /></svg>`,
  svgtext: `<svg viewBox="0 0 240 70" height={70}>\n  <svgtext x="10" y="30">左对齐 start</svgtext>\n  <svgtext x="120" y="30" text-anchor="middle" font-weight="semibold">居中 middle</svgtext>\n  <svgtext x="230" y="30" text-anchor="end" fill="var(--accent)">右对齐 end</svgtext>\n  <svgtext x="10" y="60" font-size="16">16px</svgtext>\n</svg>`,
  chart: `<chart type="bar" data={[{ m: "一", v: 3 }, { m: "二", v: 5 }, { m: "三", v: 2 }, { m: "四", v: 6 }, { m: "五", v: 4 }]} x="m" y="v" height={160} />`,
  metric: `<box row gap="24" wrap>\n<metric value="25:40" label="最近一次" />\n<metric value="−2:30" label="对比首次" delta="▲ 持续进步" deltaTone="up" />\n<metric value="+3°F" label="波特兰更暖" delta="▼ 西雅图更凉" deltaTone="down" />\n</box>`,
  progress: `<box><progress value={62} /><progress value={85} tone="positive" /><progress value={12} tone="negative" /></box>`,
  button: `<box row wrap gap="8"><button variant="primary" icon="check">primary</button><button>secondary</button><button variant="ghost">ghost</button><button variant="danger" icon="x">danger</button></box>`,
  buttongroup: `<buttongroup value="周" options={["日", "周", "月"]} />`,
  slider: `<slider value={40} label="数量" min={0} max={100} />`,
  stepper: `<stepper value={3} min={0} max={10} label="数量" />`,
  toggle: `<box row gap="24"><toggle value={true} label="通知" /><toggle value={false} label="自动更新" /></box>`,
  checkbox: `<box row gap="16"><checkbox value={true} label="已选" /><checkbox label="未选" /></box>`,
  radio: `<radio value="b" options={["a", "b", "c"]} label="单选组" />`,
  select: `<select value="b" options={[{ value: "a", label: "选项 A" }, { value: "b", label: "选项 B" }]} label="下拉" />`,
  input: `<box row gap="12"><input value="" placeholder="输入框" label="姓名" /><input value={30} type="number" label="数量" /></box>`,
  comparison: `<comparison><item title="西雅图"><metric value="53°F" label="雾转晴" /></item><item title="波特兰" badge="更优"><metric value="56°F" label="大部晴朗" /></item></comparison>`,
  item: `<comparison><item title="A 方案" badge="推荐"><text>性价比高</text></item><item title="B 方案"><text>性能更强</text></item></comparison>`,
  diff: `<diff before="内测周二开放。需要设计签核。" after="内测周四开放。需要设计和客服签核。" />`,
  quiz: `<quiz question="三对二里，两只手第一次同时拍手是第几拍？" options={["第 2 拍", "第 1 拍", "第 3 拍"]} answer={1} explain="左手 1、3、5，右手 1、4：第一次同时拍手是第 1 拍。" />`,
  timeline: `<timeline events={[{ title: "周二", description: "设计签核" }, { title: "周三", description: "客服签核" }, { title: "周四", description: "内测开放" }]} />`,
  statgrid: `<statgrid items={[{ value: "8", label: "重叠小时" }, { value: "7h", label: "时差" }, { value: "2", label: "城市" }, { value: "50", label: "团队" }]} />`,
};
