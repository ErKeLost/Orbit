import { dingtalkSkillEval, dingtalkSkillReview, type DingtalkEvalReport, type DingtalkEvolvedSkill } from "../../../lib/dingtalk";

/** Single flight across the timer and settings. Rust also reserves each review before running Pi. */
let reviewing: Promise<boolean> | undefined;

export function reviewDingtalkSkill(taskId?: string, owner?: string): Promise<boolean> {
  if (reviewing) return taskId ? Promise.reject(new Error("已有任务正在复盘")) : reviewing;
  reviewing = dingtalkSkillReview(taskId, owner).finally(() => { reviewing = undefined; });
  return reviewing;
}

export function evalDingtalkSkill(taskId: string, owner?: string): Promise<DingtalkEvalReport> {
  return dingtalkSkillEval(taskId, owner);
}

export function withEvolvedSkills(systemPrompt: string, skills?: DingtalkEvolvedSkill[]): string {
  if (!skills?.length) return systemPrompt;
  return [
    systemPrompt,
    "## 本群已采用的自进化 Skill",
    "按当前任务和各 Skill 的适用说明选择方法。原任务记录提供本次仓库、分支和操作对象。所有执行仍遵守本轮授权和确认要求。",
    ...skills.map(({ version, content }) => [
      `### ${content.name}（版本 ${version}）`,
      content.description,
      ...(content.routingHint ? [`路由提示：${content.routingHint}`] : []),
      content.instructions,
    ].join("\n")),
  ].join("\n\n");
}

/** 面向起草规划层的精简自进化路由提示：既让第一道大脑同步进化，又不拖慢首轮提示词体积。 */
export function withEvolvedRoutingHints(systemPrompt: string, skills?: DingtalkEvolvedSkill[]): string {
  if (!skills?.length) return systemPrompt;
  const lines = skills.map(({ version, content }) =>
    `- ${content.name}（v${version}）：${content.routingHint || content.description}`
  );
  return [
    systemPrompt,
    "## 本群自进化路由与判断经验",
    "遇到对应场景时优先参考以下已验证的群内经验（完整步骤由开发会话加载）：",
    ...lines,
  ].join("\n\n");
}
