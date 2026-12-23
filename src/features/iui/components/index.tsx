import type { ComponentType } from "react";
import { Comparison, Diff, Item, Quiz, StatGrid, Timeline } from "./composite";
import { Button, ButtonGroup, Checkbox, Input, Radio, Select, Slider, Stepper, Toggle } from "./controls";
import { Chart, Metric, Progress } from "./data";
import { Brand, Circle, Ellipse, G, Icon, Image, Line, Path, Polygon, Polyline, Rect, Svg, SvgText } from "./media";
import { Collapse, Pager, Tab, Tabs } from "./panels";
import { Badge, Box, Callout, Card, Columns, Divider, Each, Figure, Grid, Kbd, Md, Scroll, Spacer, Text } from "./primitives";

/**
 * 标签名 → React 组件。和 `catalog.ts` 的键一一对应；渲染器对目录里有、这里没有的
 * 名字会降级为 box，所以新增组件的正确顺序是：先写组件，再登记到这里和目录。
 *
 * 整个文件只被 `render/UiTree` 以 lazy 方式引用：聊天里没出现 ```ui 之前，这些代码
 * 和 lucide 图标都不会进主包。
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const UI_COMPONENTS: Record<string, ComponentType<any>> = {
  box: Box,
  grid: Grid,
  columns: Columns,
  scroll: Scroll,
  divider: Divider,
  spacer: Spacer,
  each: Each,
  card: Card,
  tabs: Tabs,
  tab: Tab,
  pager: Pager,
  collapse: Collapse,
  text: Text,
  md: Md,
  callout: Callout,
  badge: Badge,
  kbd: Kbd,
  figure: Figure,
  image: Image,
  icon: Icon,
  brand: Brand,
  svg: Svg,
  g: G,
  path: Path,
  circle: Circle,
  ellipse: Ellipse,
  rect: Rect,
  line: Line,
  polyline: Polyline,
  polygon: Polygon,
  svgtext: SvgText,
  chart: Chart,
  metric: Metric,
  progress: Progress,
  button: Button,
  buttongroup: ButtonGroup,
  slider: Slider,
  stepper: Stepper,
  toggle: Toggle,
  checkbox: Checkbox,
  radio: Radio,
  select: Select,
  input: Input,
  comparison: Comparison,
  item: Item,
  diff: Diff,
  quiz: Quiz,
  timeline: Timeline,
  statgrid: StatGrid,
};
