import { useWorkspace, type SettingsPage } from "../../lib/store";
import { useLockOverscroll } from "../../shared/hooks/useLockOverscroll";
import {
  ArrowLeft,
  Bot,
  CursorMagicSelection,
  DashboardSquare,
  Globe,
  Inbox,
  Keyboard,
  MessageSquare,
  Palette,
  Sparkles,
  SlidersHorizontal,
  Voice,
  Wrench,
  type IconComponent,
} from "../../shared/ui/icons";
import { DingTalkMark } from "../../shared/ui/DingTalkMark";
import { DouyinMark } from "../../shared/ui/DouyinMark";

type SettingsSection = { id: SettingsPage; label: string; description: string; icon: IconComponent; desktopOnly?: boolean; brand?: boolean };

const SETTINGS_GROUPS: { id: string; label: string; sections: SettingsSection[] }[] = [
  {
    id: "app",
    label: "应用",
    sections: [
      { id: "general", label: "General", description: "运行位置、Pi 能力、移动访问与更新。", icon: SlidersHorizontal },
      { id: "appearance", label: "外观", description: "主题、色调、透明度、聊天背景与 Diff 颜色。", icon: Palette },
      { id: "keybindings", label: "快捷键", description: "查看并自定义键盘快捷键，包括语音输入。", icon: Keyboard },
      { id: "screen", label: "屏幕", description: "手机端看到的电脑屏幕与小窗。", icon: DashboardSquare },
      { id: "usage", label: "用量", description: "跨会话的 token、缓存与费用统计。", icon: DashboardSquare, desktopOnly: true },
    ],
  },
  {
    id: "agents",
    label: "智能体",
    sections: [
      { id: "chat", label: "对话", description: "上下文压缩、队列、重试与历史图片上限。", icon: MessageSquare },
      { id: "voice", label: "语音", description: "语音 Agent 的 Rime 模型、音色、语言与 API Key。", icon: Voice },
      { id: "providers", label: "Providers", description: "Pi 的模型端点、API Key 与模型目录。", icon: Bot, desktopOnly: true },
      { id: "integrations", label: "第三方接入", description: "生成能力与 Web Search 的端点、开关和凭据。", icon: Wrench, desktopOnly: true },
      { id: "computer-use", label: "操作电脑", description: "让 Pi 用自然语言点选本机界面所用的决策模型。", icon: CursorMagicSelection, desktopOnly: true },
      { id: "dingtalk", label: "钉钉", description: "群里有人 @ 你时，Orbit 在对应项目里起草回复。", icon: DingTalkMark, desktopOnly: true, brand: true },
      { id: "douyin", label: "抖音", description: "作品下有新评论时，Orbit 在对应项目里起草回复。", icon: DouyinMark, desktopOnly: true, brand: true },
      { id: "browser", label: "浏览器", description: "把其他浏览器的登录导入 Orbit 自己的浏览器资料。", icon: Globe, desktopOnly: true },
      { id: "skills", label: "技能", description: "查看与管理 Pi 加载的技能和命令。", icon: Sparkles },
      { id: "pi-tools", label: "常用工具", description: "直接在终端里运行的 Pi 命令。", icon: Wrench },
      { id: "diagnostics", label: "运行诊断", description: "本机 Node 与 Pi 的路径、版本和探测结果。", icon: Wrench, desktopOnly: true },
    ],
  },
  {
    id: "workspace",
    label: "工作区",
    sections: [
      { id: "inbox", label: "Inbox", description: "管理各项目的收件箱来源与通知。", icon: Inbox },
    ],
  },
];

export const ALL_SECTIONS = SETTINGS_GROUPS.flatMap((group) => group.sections);

export function sectionOf(page: SettingsPage) {
  return ALL_SECTIONS.find((section) => section.id === page) ?? ALL_SECTIONS[0];
}

function NavRow({ label, icon: Icon, active = false, disabled = false, onClick, brand = false }: { label: string; icon: IconComponent; active?: boolean; disabled?: boolean; onClick: () => void; brand?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={disabled ? "请在电脑端管理" : undefined}
      aria-current={active ? "true" : undefined}
      className={`flex h-8 w-full items-center gap-2 rounded-control border px-2 text-left transition-[background-color,border-color,color] duration-150 disabled:cursor-default disabled:opacity-40 ${
        active
          ? "border-active-line bg-active font-medium text-ink-1"
          : "border-transparent text-ink-2 hover:bg-hover hover:text-ink-1"
      }`}
    >
      {brand ? <Icon className="size-4 shrink-0" /> : <Icon className={`size-4 shrink-0 transition-colors duration-150 ${active ? "text-ink-1" : "text-ink-3"}`} strokeWidth={1.75} />}
      <span className="min-w-0 flex-1 truncate text-ui leading-tight">{label}</span>
    </button>
  );
}

/** Body of the project rail while settings are open (Orbit `SettingsNav`). */
export function SettingsNav() {
  const page = useWorkspace((state) => state.settingsPage);
  // A phone reaches these pages over the paired socket, so only the browser
  // preview has nothing behind them.
  const target = useWorkspace((state) => state.runtimeTarget);
  const desktop = target === "desktop" || target === "mobile";
  const lockOverscroll = useLockOverscroll<HTMLDivElement>();
  return (
    <>
      <div ref={lockOverscroll} aria-label="设置" className="sidebar-scroll flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto overscroll-none px-2 py-3">
        {SETTINGS_GROUPS.map((group) => (
          <div key={group.id} className="flex flex-col gap-px">
            <div className="px-2 pb-1 text-xs font-semibold text-ink-3">{group.label}</div>
            {group.sections.map((item) => (
              <NavRow
                key={item.id}
                label={item.label}
                icon={item.icon}
                brand={item.brand}
                active={item.id === page}
                disabled={Boolean(item.desktopOnly && !desktop)}
                onClick={() => useWorkspace.getState().set({ settingsPage: item.id })}
              />
            ))}
          </div>
        ))}
      </div>
      <div className="flex shrink-0 flex-col gap-px p-2">
        <NavRow label="Back" icon={ArrowLeft} onClick={() => useWorkspace.getState().set({ panel: "chat" })} />
      </div>
    </>
  );
}
