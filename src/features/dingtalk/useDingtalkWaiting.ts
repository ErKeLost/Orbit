import { useQuery } from "@tanstack/react-query";
import { useWorkspace } from "../../lib/store";
import { DINGTALK_STATUS_KEY, dingtalkStatus } from "../../lib/dingtalk";

/** 等你处理的钉钉条数：侧栏徽标用。和钉钉页共用同一份查询缓存，不额外打后端。 */
export function useDingtalkWaiting(): number {
  const target = useWorkspace((state) => state.runtimeTarget);
  const status = useQuery({ queryKey: DINGTALK_STATUS_KEY, queryFn: () => dingtalkStatus(), refetchInterval: 60_000, enabled: target !== "browser" });
  return status.data?.counts.waiting ?? 0;
}
