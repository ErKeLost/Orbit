import { dingtalkSkillReview, type DingtalkEvolvedSkill } from "../../../lib/dingtalk";

/** Single flight across the timer and settings. Rust also reserves each review before running Pi. */
let reviewing: Promise<boolean> | undefined;

export function reviewDingtalkSkill(taskId?: string, owner?: string): Promise<boolean> {
  if (reviewing) return taskId ? Promise.reject(new Error("已有任务正在复盘")) : reviewing;
  reviewing = dingtalkSkillReview(taskId, owner).finally(() => { reviewing = undefined; });
  return reviewing;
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
      content.instructions,
    ].join("\n")),
  ].join("\n\n");
}
