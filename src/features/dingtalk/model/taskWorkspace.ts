import { configuredExtraRoots } from "../../../lib/projects";
import { dingtalkSkills, dingtalkTaskContext, dingtalkTaskGitlab, type DingtalkBinding, type DingtalkConfig, type DingtalkImage, type DingtalkRecord, type DingtalkTaskContext } from "../../../lib/dingtalk";
import { connectionSnapshot, setSessionRoots } from "../../../lib/rpc";
import { buildDevelopmentMessage, buildDevelopmentSystemPrompt, effectiveSkills, resolveSkills } from "./draft";
import { withEvolvedSkills } from "./skillEvolution";
import { loadMessageImages } from "./messageImages";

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

/** 只将宿主已关联的任务上下文交给开发会话。 */
export async function taskParts(record: DingtalkRecord, binding: DingtalkBinding, config: Pick<DingtalkConfig, "defaultSkills">, roots: string[], savedContext?: DingtalkTaskContext): Promise<{ systemPrompt: string; message: string; images?: DingtalkImage[]; skillPaths: string[] }> {
  const [context, attachments] = await Promise.all([
    savedContext ?? dingtalkTaskContext(record.id),
    loadMessageImages(record),
  ]);
  const projects: string[] = [];
  if (binding.includeGitlab) {
    // Supplementary metadata only. A non-Git root or an offline instance still has its local files.
    const directories = [record.cwd, ...roots];
    const repos = await Promise.all(directories.map(cwd => dingtalkTaskGitlab(cwd).catch(() => undefined)));
    repos.forEach((repo, index) => { if (repo) projects.push(`${directories[index]} → ${repo}`); });
  }
  const names = effectiveSkills(config, binding);
  const catalog = names.length ? await dingtalkSkills(binding.cwd, roots).catch(() => []) : [];
  const skills = resolveSkills(names, catalog);
  return {
    systemPrompt: withEvolvedSkills(buildDevelopmentSystemPrompt(skills), context.evolvedSkills),
    message: [buildDevelopmentMessage({ ...record, quoted: context.quoted }, binding.taskInstructions, projects, context.thread, context.recentTask), attachments?.notice].filter(Boolean).join("\n\n"),
    images: attachments?.images,
    skillPaths: skills.map((skill) => skill.path),
  };
}
