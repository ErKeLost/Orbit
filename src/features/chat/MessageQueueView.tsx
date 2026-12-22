import { CornerDownRight, ListEnd, Trash } from "../../shared/ui/icons";
import { pendingQueueRows } from "./composerModel";

/**
 * Queued messages sit at the *top* of the composer box — the same hairline
 * and surface as the field, never a card riding above it and never a footer
 * under the toolbar.
 *
 * This strip is only for messages that are **not** in the conversation yet.
 * A follow-up (and an idle prompt) is drawn as a bubble the moment it is sent,
 * so it is filtered out here (see `shown`). A steer is not: until pi hands it to
 * the model after the current tool call, this row — the words and the recall —
 * is the only thing on screen showing it. Beyond that, what is left is what
 * nothing else shows: messages queued from another device, or by an extension
 * that never went through this composer.
 *
 * "Steer" promotes a follow-up; the trash removes the whole queue back into the
 * draft (Pi has no per-item delete), so it is one control per row rather than a
 * fake per-item delete.
 *
 * The leading icon is all a row says about timing (a steer waits for the current
 * tool call, a follow-up for the end of the turn). There is no 「当前步骤结束后
 * 插入」 tail on the row — just the words and their controls.
 */

export function MessageQueueView({
  steering,
  followUp,
  shown,
  onSteer,
  onClear,
}: {
  steering: string[];
  followUp: string[];
  /** 已经在会话里画出气泡的文字：它们不属于这一行。 */
  shown?: readonly string[];
  onSteer?: (text: string) => void;
  onClear?: () => void;
}) {
  const rows = pendingQueueRows(steering, followUp, shown);
  if (rows.length === 0) return null;
  return (
    <div role="group" aria-label="排队中的消息" className="border-b border-line px-2 py-1" data-message-queue>
      <ul className="max-h-32 overflow-y-auto overscroll-contain">
        {rows.map((row, index) => (
          <li
            key={`${row.kind}-${index}`}
            className="flex min-h-7 items-center gap-2 rounded-sm px-1.5 transition-colors duration-150 hover:bg-hover"
          >
            <span className="grid size-4 shrink-0 place-items-center text-ink-3" aria-hidden>
              {row.kind === "steer" ? <CornerDownRight className="size-3.5" strokeWidth={1.75} /> : <ListEnd className="size-3.5" strokeWidth={1.75} />}
            </span>
            <p className="min-w-0 flex-1 truncate text-sm leading-5 text-ink-2" title={row.text.length > 200 ? `${row.text.slice(0, 200)}…` : row.text}>
              {row.text.trim() || "附件"}
            </p>
            {row.kind === "followUp" && onSteer ? (
              <button
                type="button"
                title="改为现在引导"
                aria-label="改为现在引导"
                onClick={() => onSteer(row.text)}
                className="grid size-6 shrink-0 place-items-center rounded-sm text-ink-3 transition-colors duration-150 hover:bg-hover-strong hover:text-ink-1 focus-visible:bg-hover-strong focus-visible:text-ink-1"
              >
                <CornerDownRight className="size-3.5" strokeWidth={1.75} />
              </button>
            ) : null}
            {onClear ? (
              <button
                type="button"
                title="撤回全部排队消息"
                aria-label="撤回全部排队消息"
                onClick={onClear}
                className="grid size-6 shrink-0 place-items-center rounded-sm text-ink-3 transition-colors duration-150 hover:bg-hover-strong hover:text-ink-1 focus-visible:bg-hover-strong focus-visible:text-ink-1"
              >
                <Trash className="size-3.5" strokeWidth={1.75} />
              </button>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}
