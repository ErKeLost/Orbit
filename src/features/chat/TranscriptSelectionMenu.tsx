import { useEffect, useState } from "react";
import { MessageSquarePlus } from "../../shared/ui/icons";
import { Popover } from "../../shared/ui/Popover";
import { clampQuoteText } from "./quote";
import { addQuoteToActive } from "./quoteStore";
import type { TranscriptSelection } from "./useTranscriptSelection";

type Props = {
  selection: TranscriptSelection | null;
  onDismiss: () => void;
  /** Defaults to adding the quote to the active session's draft. */
  onAddToChat?: (quotedText: string) => void;
  /** Opens a side chat seeded with the quote; resolves true once it is open. */
  onAskInSideChat?: (quotedText: string) => Promise<boolean>;
};

const BUTTON =
  "flex h-7 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 font-sans text-ui leading-none text-ink-1 outline-none ring-accent/40 transition-colors duration-150 hover:bg-fill focus-visible:ring-2 disabled:opacity-60";

/**
 * 选中回答文字后浮在选区末端旁的胶囊（Cindy `SelectionQuoteButton`）：
 * 「添加到对话」把文字作为引用挂到草稿；「在侧边聊天中提问」带着这段文字
 * 另开一个侧边会话。按住胶囊不会丢选区，打开侧边聊天期间按钮禁用并显示「正在打开…」。
 */
export function TranscriptSelectionMenu({ selection, onDismiss, onAddToChat, onAskInSideChat }: Props) {
  const [opening, setOpening] = useState(false);

  // 滚动或改变窗口大小后，文字已经从胶囊底下移走，选区随之失效；直接收起。
  useEffect(() => {
    if (!selection) return;
    window.addEventListener("scroll", onDismiss, true);
    window.addEventListener("resize", onDismiss);
    return () => {
      window.removeEventListener("scroll", onDismiss, true);
      window.removeEventListener("resize", onDismiss);
    };
  }, [onDismiss, selection]);

  const clearSelection = () => window.getSelection()?.removeAllRanges();
  if (!selection) return null;

  return (
    <Popover
      anchor={selection.edge}
      side="top"
      align="center"
      gap={8}
      rounded="rounded-full"
      onDismiss={(reason) => {
        if (reason === "escape") clearSelection();
        onDismiss();
      }}
      role="toolbar"
      aria-label="选中文字操作"
      onMouseDown={(event) => event.preventDefault()}
      className="flex items-center gap-1 p-1"
    >
      <button
        type="button"
        onClick={() => {
          const text = clampQuoteText(selection.text);
          if (onAddToChat) onAddToChat(text);
          else addQuoteToActive({ role: "assistant", text });
          clearSelection();
          onDismiss();
        }}
        className={BUTTON}
      >
        <MessageSquarePlus aria-hidden className="size-3.5" strokeWidth={1.75} />
        添加到对话
      </button>
      {onAskInSideChat ? (
        <button
          type="button"
          disabled={opening}
          onClick={async () => {
            setOpening(true);
            try {
              if (await onAskInSideChat(clampQuoteText(selection.text))) {
                clearSelection();
                onDismiss();
              }
            } finally {
              setOpening(false);
            }
          }}
          className={BUTTON}
        >
          {opening ? "正在打开…" : "在侧边聊天中提问"}
        </button>
      ) : null}
    </Popover>
  );
}
