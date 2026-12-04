import { useQuery } from "@tanstack/react-query";
import { useWorkspace } from "../../lib/store";
import type { ChannelStatusLike } from "./ChannelInbox";

/** 等你处理的条数：侧栏徽标用。和频道面板共用同一份查询缓存。 */
export function useChannelWaiting(statusKey: readonly string[], fetchStatus: () => Promise<ChannelStatusLike>): number {
  const target = useWorkspace((state) => state.runtimeTarget);
  const status = useQuery({ queryKey: statusKey, queryFn: fetchStatus, refetchInterval: 60_000, enabled: target !== "browser" });
  return status.data?.counts.waiting ?? 0;
}
