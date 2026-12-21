import type { ReactNode } from "react";
import {
  ArrowRightIcon, BarChart3Icon, BookOpenIcon, BriefcaseIcon, CalendarIcon, CameraIcon, ChartPieIcon, CheckIcon,
  ChevronDownIcon, ChevronRightIcon, CircleCheckIcon, CircleXIcon, ClockIcon, CoffeeIcon, CompassIcon, CopyIcon,
  DropletIcon, DumbbellIcon, ExternalLinkIcon, FlagIcon, GlobeIcon, HeartIcon, HomeIcon, InfoIcon, LayersIcon,
  LightbulbIcon, ListIcon, MailIcon, MapIcon, MapPinIcon, MessageCircleIcon, MinusIcon, MoonIcon, MusicIcon,
  NavigationIcon, PauseIcon, PlayIcon, PlusIcon, RotateCcwIcon, SearchIcon, SettingsIcon, SparklesIcon, StarIcon,
  SunIcon, TargetIcon, ThermometerIcon, TrendingDownIcon, TrendingUpIcon, TriangleAlertIcon, UploadIcon, UserIcon,
  WindIcon, XIcon, ZapIcon, type LucideIcon,
} from "lucide-react";
import { text, toneStyle } from "./shared";

/** 按名字取 lucide 图标；不认识的退化为一个圆点，不报错。 */

const ICONS: Record<string, LucideIcon> = {
  "alert-triangle": TriangleAlertIcon,
  "arrow-right": ArrowRightIcon,
  "bar-chart": BarChart3Icon,
  book: BookOpenIcon,
  briefcase: BriefcaseIcon,
  calendar: CalendarIcon,
  camera: CameraIcon,
  check: CheckIcon,
  "chevron-down": ChevronDownIcon,
  "chevron-right": ChevronRightIcon,
  "circle-check": CircleCheckIcon,
  "circle-x": CircleXIcon,
  clock: ClockIcon,
  coffee: CoffeeIcon,
  compass: CompassIcon,
  copy: CopyIcon,
  droplet: DropletIcon,
  dumbbell: DumbbellIcon,
  "external-link": ExternalLinkIcon,
  flag: FlagIcon,
  globe: GlobeIcon,
  heart: HeartIcon,
  home: HomeIcon,
  info: InfoIcon,
  layers: LayersIcon,
  lightbulb: LightbulbIcon,
  list: ListIcon,
  mail: MailIcon,
  map: MapIcon,
  "map-pin": MapPinIcon,
  "message-circle": MessageCircleIcon,
  minus: MinusIcon,
  moon: MoonIcon,
  music: MusicIcon,
  navigation: NavigationIcon,
  pause: PauseIcon,
  "pie-chart": ChartPieIcon,
  play: PlayIcon,
  plus: PlusIcon,
  "rotate-ccw": RotateCcwIcon,
  search: SearchIcon,
  settings: SettingsIcon,
  sparkles: SparklesIcon,
  star: StarIcon,
  sun: SunIcon,
  target: TargetIcon,
  thermometer: ThermometerIcon,
  "trending-down": TrendingDownIcon,
  "trending-up": TrendingUpIcon,
  upload: UploadIcon,
  user: UserIcon,
  wind: WindIcon,
  x: XIcon,
  zap: ZapIcon,
};

/** 按名字取 lucide 图标；不认识的退化为一个圆点，不报错。 */
export function Glyph({ name, size = 16, tone, className = "" }: { name: unknown; size?: number; tone?: unknown; className?: string }) {
  const key = text(name);
  const Icon = ICONS[key];
  const style = tone ? toneStyle(tone) : undefined;
  if (!Icon) {
    return <span aria-hidden className={`inline-block rounded-full bg-current ${className}`} style={{ width: Math.max(4, size / 3), height: Math.max(4, size / 3), ...style }} />;
  }
  return <Icon aria-hidden size={size} strokeWidth={1.8} className={`shrink-0 ${className}`} style={style} />;
}

export function Center({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <div className={`grid place-items-center ${className}`}>{children}</div>;
}
