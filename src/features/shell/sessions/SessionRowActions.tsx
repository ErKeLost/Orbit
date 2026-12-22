import type { ReactNode } from "react";
import { archiveSession } from "../../../lib/session-archive";
import { Archive } from "../../../shared/ui/icons";
import { toast } from "../../../shared/ui/toast";

export function SessionRowActions({ path, children }: { path?: string; children: ReactNode }) {
  return (
    <span className="relative flex min-w-6 shrink-0 items-center justify-end gap-1">
      <span className={path ? "session-row-status" : undefined}>{children}</span>
      {path && (
        <button
          type="button"
          title="归档聊天"
          aria-label="归档聊天"
          onClick={event => {
            event.stopPropagation();
            try {
              archiveSession(path);
              toast.success("聊天已归档");
            } catch (error) {
              toast.error("归档失败", { description: String(error) });
            }
          }}
          className="session-archive-button grid size-6 shrink-0 place-items-center rounded-keycap text-ink-3 outline-none transition-[background-color,color] duration-120 hover:bg-hover-strong hover:text-ink-1 focus-visible:ring-1 focus-visible:ring-focus-ring"
        >
          <Archive className="size-3.5" strokeWidth={1.75} />
        </button>
      )}
    </span>
  );
}
