import { configuredExtraRoots } from "../../../lib/projects";
import { dingtalkSkills, dingtalkTaskGitlab, type DingtalkBinding, type DingtalkConfig, type DingtalkRecord } from "../../../lib/dingtalk";
import { connectionSnapshot, setSessionRoots } from "../../../lib/rpc";
import { buildDevelopmentMessage, buildDevelopmentSystemPrompt, effectiveSkills, resolveSkills } from "./draft";

export const taskRoots = (record: DingtalkRecord) => configuredExtraRoots(record.cwd);

export function sameRoots(first: readonly string[], second: readonly string[]): boolean {
  return first.length === second.length && first.every((root, index) => root === second[index]);
}

export function rootsAttached(connection: string, roots: string[]): boolean {
  const status = connectionSnapshot(connection)?.statuses?.["gui-workspace"];
  if (!status) return false;
  const actual: unknown = JSON.parse(status)?.roots;
  return Array.isArray(actual) && sameRoots(actual, roots);
}

export async function attachTaskRoots(connection: string, roots: string[]): Promise<void> {
  await setSessionRoots(roots, connection);
  if (!rootsAttached(connection, roots)) throw new Error("开发会话未加载群绑定项目的目录");
}

/** 群启用的技能：全局默认或群自己勾的，按这台电脑上的技能目录解析成路径；目录里没有的跳过。 */
export async function bindingSkills(binding: DingtalkBinding, config: Pick<DingtalkConfig, "defaultSkills">, roots: string[], cwd = binding.cwd) {
  const names = effectiveSkills(config, binding);
  if (!names.length) return { names, skills: [] as ReturnType<typeof resolveSkills> };
  const catalog = await dingtalkSkills(cwd, roots).catch(() => []);
  return { names, skills: resolveSkills(names, catalog) };
}

/** 开发回合的两层：规范（技能清单、开工顺序、输出格式）进系统提示；用户消息只有需求和补充说明。 */
export async function taskParts(record: DingtalkRecord, binding: DingtalkBinding, config: Pick<DingtalkConfig, "defaultSkills">, roots: string[]): Promise<{ systemPrompt: string; message: string; skillPaths: string[] }> {
  const projects: string[] = [];
  if (binding.includeGitlab) {
    // Supplementary metadata only. A non-Git root or an offline instance still has its local files.
    const directories = [record.cwd, ...roots];
    const repos = await Promise.all(directories.map(cwd => dingtalkTaskGitlab(cwd).catch(() => undefined)));
    repos.forEach((repo, index) => { if (repo) projects.push(`${directories[index]} → ${repo}`); });
  }
  const { skills } = await bindingSkills(binding, config, roots);
  return { systemPrompt: buildDevelopmentSystemPrompt(skills), message: buildDevelopmentMessage(record, binding.taskInstructions, projects), skillPaths: skills.map((skill) => skill.path) };
}
