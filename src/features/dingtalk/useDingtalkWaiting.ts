import { useChannelWaiting } from "../channels/useChannelWaiting";
import { DINGTALK_STATUS_KEY, dingtalkStatus } from "../../lib/dingtalk";

/** 等你处理的钉钉条数：侧栏徽标用。和钉钉页共用同一份查询缓存，不额外打后端。 */
export function useDingtalkWaiting(): number {
  return useChannelWaiting(DINGTALK_STATUS_KEY, () => dingtalkStatus());
}
