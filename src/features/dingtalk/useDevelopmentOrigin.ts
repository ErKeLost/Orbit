import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { DINGTALK_INBOX_KEY, DINGTALK_STATUS_KEY, dingtalkInbox, dingtalkStatus } from "../../lib/dingtalk";
import { useWorkspace } from "../../lib/store";
import { linkDevelopmentSession, taskInScope } from "./model/development";

/** Reconstruct the Inbox link from the native receipt after a restart or a cleared renderer store. */
export function useDevelopmentOrigin(value: string | null, by: "mr" | "session" = "mr") {
  const target = useWorkspace(state => state.runtimeTarget);
  const enabled = Boolean(value) && (target === "desktop" || target === "mobile");
  const status = useQuery({ queryKey: DINGTALK_STATUS_KEY, queryFn: () => dingtalkStatus(), enabled });
  const inbox = useQuery({ queryKey: DINGTALK_INBOX_KEY, queryFn: dingtalkInbox, enabled: enabled && Boolean(status.data?.auth.ownerProfile) });
  const origin = enabled ? inbox.data?.find(record => {
    if (!taskInScope(record, status.data)) return false;
    return by === "mr" ? record.devTask?.mr?.url === value : (record.taskSession?.sessionPath === value || record.devTask?.sessionPath === value);
  }) : undefined;
  useEffect(() => {
    if (origin?.devTask && target === "desktop") linkDevelopmentSession(origin.devTask);
  }, [origin, target]);
  return origin;
}
