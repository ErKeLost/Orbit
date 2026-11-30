/**
 * Why a GitLab item is in your inbox, in the reader's language.
 *
 * GitLab's `action_name` is machine vocabulary (`review_requested`,
 * `directly_addressed`); showing it raw makes the list row look like a dump.
 * Ported from monocode's `gitlabAttentionLabel`, translated.
 */
export function gitlabAttentionLabel(reason: string): string {
  const action = reason.trim().toLowerCase();
  switch (action) {
    case "assigned":
      return "指派给你";
    case "mentioned":
    case "directly_addressed":
      return "提到了你";
    case "review_requested":
      return "等待你评审";
    case "review_submitted":
      return "评审已提交";
    case "approval_required":
      return "等待审批";
    case "build_failed":
      return "流水线失败";
    case "unmergeable":
      return "无法合并";
    case "merge_train_removed":
      return "已移出合并队列";
    case "member_access_requested":
      return "申请访问权限";
    case "marked":
      return "已加入待办";
    default:
      return action
        .split("_")
        .filter(Boolean)
        .join(" ");
  }
}
