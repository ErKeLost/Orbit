import { useEffect, useRef } from "react";
import { patch } from "../lib/rpc";
import { useWorkspace } from "../lib/store";
import { Toaster, toast } from "../shared/ui/toast";

function clearActiveField(value: { error: null } | { notices: string[] }) {
  const id = useWorkspace.getState().connectionId;
  if (id) patch(id, value);
  else useWorkspace.getState().set(value);
}

/** Bridges protocol-level notifications into the single app-wide toast surface. */
export function ToastHost() {
  const error = useWorkspace((state) => state.error);
  const notices = useWorkspace((state) => state.notices);
  const lastError = useRef<string | null>(null);

  useEffect(() => {
    if (error && error !== lastError.current) {
      lastError.current = error;
      toast.error(error, { description: "操作未完成", duration: 6000 });
      clearActiveField({ error: null });
    } else if (!error) {
      lastError.current = null;
    }
  }, [error]);

  useEffect(() => {
    if (!notices.length) return;
    notices.forEach((notice) => toast.info(notice));
    clearActiveField({ notices: [] });
  }, [notices]);

  return <Toaster />;
}
