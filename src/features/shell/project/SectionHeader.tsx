import { useRef, useState, type ReactNode } from "react";
import { Popover } from "../../../shared/ui/Popover";
import { MenuItem } from "../../../shared/ui/controls";
import { FolderPlus, Plus } from "../../../shared/ui/icons";

/**
 * 侧栏里一个分区的标题：小号灰字 + 右侧一个加号。
 *
 * 「项目」和「无项目对话」共用这一个：两段是并列的范围，标题长得一样，上边距
 * （`pt-3`）也一样——这样它们和上面的导航行之间保持同一种呼吸，不会一段贴一段。
 *
 * 加号有两种形态：`onAdd` 是「打开文件夹…」那种带子菜单的，`onNewSession` 是直接
 * 开一条新会话（无项目对话用），没有子菜单。
 */
export function SectionHeader({
  label,
  onAdd,
  extraItem,
  onNewSession,
}: {
  label: string;
  onAdd?: () => void;
  extraItem?: { label: string; icon: ReactNode; onClick: () => void };
  onNewSession?: () => void;
}) {
  const anchor = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState(false);
  const plusClass = "grid size-5.5 shrink-0 place-items-center rounded-keycap text-ink-3 transition-[background-color,color] duration-150 hover:bg-hover hover:text-ink-1 aria-expanded:bg-active aria-expanded:text-ink-1";
  return (
    <div className="flex h-8 items-center gap-1 px-3 pb-1 pt-3">
      <span className="min-w-0 flex-1 truncate px-0.5 text-2xs font-medium leading-5 text-ink-3">{label}</span>
      {onNewSession ? (
        <button type="button" title="在主目录新建会话" aria-label="在主目录新建会话" onClick={onNewSession} className={plusClass}>
          <Plus className="size-3.5" strokeWidth={1.75} />
        </button>
      ) : onAdd ? (
        <>
          <button
            ref={anchor}
            type="button"
            title="打开项目"
            aria-label="打开项目"
            aria-haspopup="menu"
            aria-expanded={menu}
            onClick={() => setMenu((value) => !value)}
            className={plusClass}
          >
            <Plus className="size-3.5" strokeWidth={1.75} />
          </button>
          {menu ? (
            <Popover anchor={anchor} align="start" width={230} onDismiss={() => setMenu(false)} role="menu" aria-label="打开项目" className="p-1.5">
              <MenuItem icon={<FolderPlus strokeWidth={1.75} />} onClick={() => { setMenu(false); onAdd(); }}>
                打开文件夹…
              </MenuItem>
              {extraItem ? (
                <MenuItem icon={extraItem.icon} onClick={() => { setMenu(false); extraItem.onClick(); }}>
                  {extraItem.label}
                </MenuItem>
              ) : null}
            </Popover>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
