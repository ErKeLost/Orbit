import { configuredExtraRoots } from "../../../lib/projects";
import { dingtalkTaskGitlab, type DingtalkBinding, type DingtalkRecord } from "../../../lib/dingtalk";
import { connectionSnapshot, setSessionRoots } from "../../../lib/rpc";
import { buildDevelopmentPrompt } from "./draft";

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

export async function taskMessage(record: DingtalkRecord, binding: DingtalkBinding, roots: string[]): Promise<string> {
  const projects: string[] = [];
  if (binding.includeGitlab) {
    // Supplementary metadata only. A non-Git root or an offline instance still has its local files.
    const directories = [record.cwd, ...roots];
    const repos = await Promise.all(directories.map(cwd => dingtalkTaskGitlab(cwd).catch(() => undefined)));
    repos.forEach((repo, index) => { if (repo) projects.push(`${directories[index]} → ${repo}`); });
  }
  return buildDevelopmentPrompt(record, binding.taskInstructions, projects);
}
