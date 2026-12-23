/**
 * 模型真实写出来的样本：2026-12-21 glm-5.4 在开发版里对 7 个提示词的回答。
 *
 * 这是回归集，不是示例：每一条都曾经把我们某个地方写崩（正则字面量、中文对象键、
 * `Number()` 当函数调用、围栏外的 `{expr}`）。改解释器或解析器之前先跑这里——
 * 模型不会按我们的规范一字不差地写，样本比规范更能说明「宽容」要到什么程度。
 */

interface ModelSample {
  id: string;
  title: string;
  source: string;
  /** 渲染后必须出现的文字。 */
  expect: string[];
  /** 渲染后不能出现的文字。 */
  reject: string[];
}

export const MODEL_SAMPLES: ModelSample[] = [
  {
    id: "glm-recipe",
    title: "贝果配方（正则字面量、围栏外 {expr}）",
    expect: ["875 g", "375 g", "16.3 g", "2.33 倍"],
    reject: ["Intelligent UI 诊断", "暂无数据"],
    source: `7 个贝果 = 把 3 个的配方乘以 **7/3 ≈ 2.33**。点 ± 改数量，表格会实时换算。

\`\`\`ui
:::js
const [n, setN] = useState(7)
const factor = n / 3
const recipe = [
  { name: '高筋面粉', base: 375, unit: 'g' },
  { name: '水（约 60% 含水量）', base: 225, unit: 'g' },
  { name: '干酵母', base: 3, unit: 'g' },
  { name: '盐', base: 7, unit: 'g' },
  { name: '糖或麦芽糖', base: 11, unit: 'g' },
]
const scaled = (v) => (Math.round(v * factor * 10) / 10).toString().replace(/\\.0$/, '')
:::

<box row gap="12" align="center">
  <stepper value={n} min={1} max={24} onChange={setN} label="数量" />
  <text weight="semibold">{n} 个贝果</text>
  <text tone="muted">× {factor.toFixed(2)} 倍</text>
</box>

<card title="配方">
| 材料 | 3 个 | {n} 个 |
|------|------|--------|
| 高筋面粉 | 375 g | **{scaled(375)} g** |
| 水（约 60% 含水量） | 225 g | **{scaled(225)} g** |
| 干酵母 | 3 g | **{scaled(3)} g** |
| 盐 | 7 g | **{scaled(7)} g** |
| 糖或麦芽糖 | 11 g | **{scaled(11)} g** |
</card>
\`\`\`

- 面团总重约 {Math.round(621 * (7/3))} g（按 7 个计）。`,
  },
  {
    id: "glm-runs",
    title: "五公里配速（Number() 可调用、reduce）",
    expect: ["25:40", "5:08", "第1次"],
    reject: ["Intelligent UI 诊断", "暂无数据"],
    source: `\`\`\`ui
:::js
const runs = ['28:10', '27:45', '27:20', '26:55', '26:40', '26:25', '26:05', '25:40']
const toSec = (t) => t.split(':').reduce((acc, v) => acc * 60 + Number(v), 0)
const pad = (n) => ('0' + n).slice(-2)
const fmt = (s) => Math.floor(s / 60) + ':' + pad(s % 60)
const data = runs.map((t, i) => ({ run: '第' + (i + 1) + '次', sec: toSec(t) }))
const delta = data.map((d, i) => i === 0 ? '—' : '−' + (data[i - 1].sec - d.sec) + ' s')
const gain = data[0].sec - data[7].sec
const avgGain = Math.round(gain / 7)
const pace = (s) => fmt(Math.round(s / 5)) + ' /km'
:::

<grid cols="3">
  <metric value={fmt(data[7].sec)} label="最新用时" delta={'−' + fmt(gain) + ' 对比第一次'} deltaTone="positive" />
  <metric value={'−' + avgGain + ' s'} label="平均每次进步" />
  <metric value={fmt(Math.round(data[7].sec / 5)) + ' /km'} label="最新配速" delta="从 5:38 降下来" deltaTone="positive" />
</grid>

<figure caption="线往下走 = 用时变短 = 变快">
  <chart type="line" data={data} x="run" y="sec" height={220} format={fmt} />
</figure>

<card title="每次明细">
| # | 用时 | 配速 | 比上次 |
|---|------|------|--------|
| 1 | 28:10 | {pace(data[0].sec)} | {delta[0]} |
| 8 | 25:40 | {pace(data[7].sec)} | {delta[7]} |
</card>
\`\`\``,
  },
  {
    id: "glm-quiz",
    title: "三对二测验（quiz）",
    expect: ["篮球三对二快攻", "A. 自己强突上篮"],
    reject: ["Intelligent UI 诊断"],
    source: `\`\`\`ui
<quiz question="篮球三对二快攻：中路持球人推进到罚球线附近，两名防守人一左一右落位，两侧队友已跑到 45° 和底角。此时最合理的首选是？" options={['A. 自己强突上篮，搏一次犯规或打进', 'B. 继续推进吸引防守，再把球分给漏防那一侧的队友终结', 'C. 减速等防守全部落位，重新打阵地', 'D. 往回传给跟进的后卫，重新组织']} answer={1} explain="正确答案是 B。" />
\`\`\``,
  },
  {
    id: "glm-timezone",
    title: "时区重叠（slider disabled、多状态）",
    expect: ["7 小时", "08:00 – 15:00", "只看工作时间"],
    reject: ["Intelligent UI 诊断"],
    source: `\`\`\`ui
:::js
const [wake, setWake] = useState(8)
const [sleep, setSleep] = useState(23)
const [work, setWork] = useState(false)
const off = 8
const w = work ? 9 : wake
const s = work ? 18 : sleep
const x = (h) => 80 + h * 16
const fmt = (h) => (h < 10 ? '0' : '') + h + ':00'
const overlap = s - off - w
const bw = Math.max(overlap, 0) * 16
:::

<grid cols="3">
  <toggle value={work} label="只看工作时间（9–18）" onChange={setWork} />
  <slider value={wake} min={5} max={12} step={1} label="起床" format={fmt} onChange={setWake} disabled={work} />
  <slider value={sleep} min={18} max={24} step={1} label="睡觉" format={fmt} onChange={setSleep} disabled={work} />
</grid>

<grid cols="3">
  <metric value={overlap > 0 ? overlap + ' 小时' : '没有重叠'} label="两人都醒着" />
  <metric value={fmt(w) + ' – ' + fmt(s - off)} label="你的时间（旧金山）" />
  <metric value={fmt(w + off) + ' – ' + fmt(s)} label="同事的时间（伦敦）" />
</grid>

<figure caption="横轴是旧金山时间">
<svg viewBox="0 0 480 96" width="100%" height="96" label="清醒时段重叠">
  <line x1={x(0)} y1="6" x2={x(0)} y2="70" stroke="currentColor" opacity="0.25" />
  <rect x={x(w)} y="12" width={(s - w) * 16} height="20" rx="4" fill="currentColor" opacity="0.35" />
  <svgtext x={x(24)} y="86" font-size="10" text-anchor="middle" fill="currentColor" opacity="0.7">24</svgtext>
</svg>
</figure>
\`\`\``,
  },
  {
    id: "glm-weather",
    title: "西雅图 vs 波特兰（中文对象键、多系列图表、tabs 当选择器）",
    expect: ["<path", "小到中雨", "零星阵雨", "10.3 mm", "逐时气温"],
    reject: ["Intelligent UI 诊断", "暂无数据"],
    source: `\`\`\`ui
:::js
const [view, setView] = useState('temp')
const hours = [6, 8, 10, 12, 14, 16, 18, 20, 22]
const sea = [5, 5, 6, 7, 8, 9, 8, 7, 6]
const pdx = [5, 6, 7, 8, 9, 10, 9, 8, 7]
const rainSea = [1.2, 1.5, 2.0, 1.8, 1.0, 0.6, 0.4, 0.8, 1.0]
const rainPdx = [0.4, 0.6, 0.8, 1.2, 1.0, 0.5, 0.2, 0.3, 0.4]
const sum = (a) => a.reduce((x, y) => x + y, 0)
const temp = hours.map((h, i) => ({ hour: h + ':00', 西雅图: sea[i], 波特兰: pdx[i] }))
const rain = hours.map((h, i) => ({ hour: h + ':00', 西雅图: rainSea[i], 波特兰: rainPdx[i] }))
const series = view === 'temp' ? temp : rain
const unit = view === 'temp' ? '°' : ' mm'
:::

<comparison>
  <item title="西雅图" badge="小到中雨">
- **气温** 5–9 °C
- **降水量** {sum(rainSea).toFixed(1)} mm
  </item>
  <item title="波特兰" badge="零星阵雨">
- **气温** 5–10 °C
  </item>
</comparison>

<tabs value={view} onChange={setView}>
  <tab label="逐时气温" value="temp" />
  <tab label="逐时降水量" value="rain" />
</tabs>

<figure caption="两城同时间段对比，切换标签看气温或雨量">
<chart type={view === 'temp' ? 'line' : 'bar'} data={series} x="hour" y={['西雅图', '波特兰']} height={200} format={(v) => v + unit} />
</figure>
\`\`\``,
  },
  {
    id: "glm-rhythm",
    title: "三对二节奏（多行数组、条件透明度）",
    expect: ["右手 · 3", "右手 3", "第 1 步"],
    reject: ["Intelligent UI 诊断"],
    source: `\`\`\`ui
:::js
const [step, setStep] = useState(1)
const x = (i) => 60 + i * 66
const showR = step >= 1 ? 1 : 0.12
const showL = step >= 2 ? 1 : 0.12
const tips = [
  '第 1 步：右手在同一段时间里匀速拍 3 下，嘴上数「1-2-3」，先拍稳。',
  '第 2 步：左手在同样的时间里匀速拍 2 下，数「1-2」。',
]
:::

<pager step={step} total={4} labels={['右手 3', '左手 2', '对齐 6 格', '念口诀合手']} onChange={setStep} />

<callout tone="info">{tips[step - 1]}</callout>

<figure caption="三对二对位图">
<svg viewBox="0 0 480 150" width="100%" height="150" label="三对二节奏对位图">
  <svgtext x="0" y="30" font-size="11" fill="currentColor">右手 · 3</svgtext>
  <g fill="currentColor" opacity={showR}>
    <circle cx={x(0)} cy="26" r="10" />
    <circle cx={x(2)} cy="26" r="10" />
  </g>
  <g fill="currentColor" opacity={showL}>
    <circle cx={x(0)} cy="58" r="10" />
  </g>
</svg>
</figure>
\`\`\``,
  },
  {
    id: "france-budget",
    title: "法国旅游推演（卡片参数区、statgrid、each 动态明细、多系列图例、回发按钮）",
    expect: ["参数设置", "¥41,062", "€5,727", "国际机票往返", "穷游", "舒适", "按此方案排行程"],
    reject: ["Intelligent UI 诊断", "未知组件", "暂无数据"],
    source: `按默认 **2 人 10 天** 估算，总计约 **¥4.1 万**。

\`\`\`ui
:::js
const [days, setDays] = useState(10)
const [people, setPeople] = useState(2)
const [shop, setShop] = useState(2000)
const [hotel, setHotel] = useState("mid")
const hotelNight = hotel === "eco" ? 700 : hotel === "mid" ? 1290 : 2600
const total = 11000 + 1900 + 200 + 359 + Math.round(hotelNight * (days - 1)) + 860 * days + 803 + 2581 + shop * people + 9
const items = [
  { name: "国际机票往返", cost: 11000 },
  { name: "住宿", cost: Math.round(hotelNight * (days - 1)) },
  { name: "购物", cost: shop * people },
]
const curve = [5, 7, 10, 14].map((d) => ({ 天数: d + "天", 穷游: +(d * 0.25).toFixed(1), 舒适: +(d * 0.42).toFixed(1) }))
:::

<card title="参数设置">
  <grid cols={2}>
    <stepper value={days} min={3} max={21} onChange={setDays} label="天数" />
    <stepper value={people} min={1} max={8} onChange={setPeople} label="人数" />
    <select value={hotel} options={[{ value: "eco", label: "经济" }, { value: "mid", label: "舒适 3★" }, { value: "lux", label: "豪华 5★" }]} onChange={setHotel} label="住宿档次" />
    <input type="number" value={shop} onChange={setShop} label="人均购物（元）" error={shop < 0 ? "不能为负数" : ""} />
  </grid>
</card>

<statgrid items={[{ value: fmtCurrency(total), label: "合计" }, { value: fmtCurrency(Math.round(total / people)), label: "人均" }, { value: fmtCurrency(Math.round(total / 7.17), "EUR"), label: "折合欧元" }]} />

<card title="重点支出">
  <grid cols={3}>
    <each items={items} as="row">
      <metric value={fmtCurrency(row.cost)} label={row.name} />
    </each>
  </grid>
</card>

<card title="不同天数趋势（万元）">
  <chart type="line" data={curve} x="天数" y={["穷游", "舒适"]} height={180} />
</card>

<box row justify="end">
  <button variant="primary" prompt={"按 " + days + " 天、" + people + " 人、总预算 " + fmtCurrency(total) + " 生成法国每日行程"}>按此方案排行程</button>
</box>
\`\`\``,
  },
];
