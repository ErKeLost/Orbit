import { configuredExtraRoots, normalizeProjectPath } from "../../../lib/projects";
import { dingtalkSkills, dingtalkTaskContext, dingtalkTaskGitlab, type DingtalkBinding, type DingtalkConfig, type DingtalkImage, type DingtalkRecord, type DingtalkTaskContext, type DingtalkTaskWorkspace } from "../../../lib/dingtalk";
import { connectionSnapshot, markIsolatedRootConnection, setSessionRoots } from "../../../lib/rpc";
import { buildDevelopmentMessage, buildDevelopmentSystemPrompt, effectiveSkills, resolveSkills } from "./draft";
import { withEvolvedSkills } from "./skillEvolution";
import { attachmentSection, loadInboundAttachments } from "./inboundAttachments";

/** 项目配置里的附加 root（原路径）。准备任务前交给宿主，宿主为每个 Git root 各开一份独立工作树。 */
export const taskRoots = (record: DingtalkRecord) => configuredExtraRoots(record.cwd);

/** 开发会话里每个附加 root 实际使用的目录：独立工作树，或非 Git 目录本身。 */
export const workspaceRoots = (workspaces: readonly DingtalkTaskWorkspace[]) => workspaces.slice(1).map((workspace) => workspace.worktree?.cwd ?? workspace.root);

/** 某个工作目录对应的原项目目录：宿主放进来的 root 路径，第一项就是群绑定的 cwd。 */
const workspaceOwner = (workspace: DingtalkTaskWorkspace) => workspace.root;

function sameRoots(first: readonly string[], second: readonly string[]): boolean {
  return first.length === second.length && first.every((root, index) => normalizeProjectPath(root) === normalizeProjectPath(second[index]));
}

export function rootsAttached(connection: string, roots: string[]): boolean {
  const status = connectionSnapshot(connection)?.statuses?.["gui-workspace"];
  if (!status) return false;
  try {
    const actual: unknown = JSON.parse(status)?.roots;
    return Array.isArray(actual) && sameRoots(actual, roots);
  } catch {
    return false;
  }
}

export async function attachTaskRoots(connection: string, roots: string[]): Promise<void> {
  // Guard this connection BEFORE setting isolated roots so concurrent or future
  // `syncConfiguredProjectRoots` calls never overwrite isolated extra-root worktrees.
  markIsolatedRootConnection(connection);
  await setSessionRoots(roots, connection);
  if (!rootsAttached(connection, roots)) throw new Error("开发会话未加载群绑定项目的目录");
}

/** 只将宿主已关联的任务上下文交给开发会话。 */
export async function taskParts(record: DingtalkRecord, binding: DingtalkBinding, config: Pick<DingtalkConfig, "defaultSkills">, roots: string[], savedContext?: DingtalkTaskContext, workspaces?: readonly DingtalkTaskWorkspace[]): Promise<{ systemPrompt: string; message: string; images?: DingtalkImage[]; skillPaths: string[]; readRoots?: string[] }> {
  const [context, attachments] = await Promise.all([
    savedContext ?? dingtalkTaskContext(record.id),
    loadInboundAttachments(record),
  ]);
  const readRoots = [...new Set((attachments?.files ?? []).map((f) => f.path.replace(/[\\/][^\\/]+$/, "")).filter(Boolean))];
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
    systemPrompt: withEvolvedSkills(buildDevelopmentSystemPrompt(skills, workspaces, Boolean(record.taskOriginId)), context.evolvedSkills),
    message: [
      buildDevelopmentMessage({ ...record, quoted: context.quoted, taskBrief: context.taskBrief || record.taskBrief }, binding.taskInstructions, projects, context.thread, context.recentTask, workspaces),
      ...(attachments?.lines ?? []),
      attachmentSection(attachments?.files),
      attachments?.notice,
    ].filter(Boolean).join("\n\n"),
    images: attachments?.images,
    skillPaths: skills.map((skill) => skill.path),
    ...(readRoots.length > 0 && { readRoots }),
  };
}

/** 任务工作目录必须属于群绑定项目的主仓或已配置的附加 root（支持多仓库子任务懒检出 `target_roots`）。 */
export function workspaceBelongsTo(workspace: DingtalkTaskWorkspace | undefined, project: string, extraRoots: readonly string[] = []): boolean {
  if (!workspace) return false;
  const owner = normalizeProjectPath(workspaceOwner(workspace));
  return [project, ...extraRoots].some((candidate) => normalizeProjectPath(candidate) === owner);
}
