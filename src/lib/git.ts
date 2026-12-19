import { invoke } from "./native";
import { useQuery } from "@tanstack/react-query";
import { useWorkspace } from "./store";
import { usePageVisible } from "./page-visibility";
import { mobileRuntime } from "./runtime";
import { remoteCanInvoke } from "./remote-workspace";

type GitDiffStats = { files: number; additions: number; deletions: number };
export type GitChangedFile = { path: string; status: "M" | "A" | "D" | "U"; additions: number; deletions: number };
export type GitBranchEntry = { name: string; current: boolean; remote: string | null; checkedOutAt?: string; managedWorktree?: boolean };
type GitBranches = { current: string | null; detached: boolean; branches: GitBranchEntry[] };
/** One listing row. `size` is 0 for folders; `mtimeMs` is 0 when unknown. */
export type DirEntry = { name: string; path: string; isDir: boolean; ignored: boolean; size: number; mtimeMs: number };

/**
 * Whether a workspace backend exists at all.
 *
 * Git data comes from the machine that owns the workspace: the local backend on
 * the desktop, or the desktop over the paired socket on a phone (`native.ts`
 * routes it). Only the browser preview has no backend, and asking it for a
 * diff would be a request to nothing.
 */
function hasWorkspaceBackend() {
  const target = useWorkspace.getState().runtimeTarget;
  return target === "desktop" || target === "mobile";
}

const gitDiffStats = (cwd: string) => invoke<GitDiffStats>("git_diff_stats", { cwd });
const gitChangedFiles = (cwd: string) => invoke<GitChangedFile[]>("git_changed_files", { cwd });

const gitBranches = (cwd: string) => invoke<GitBranches>("git_branches", { cwd });
export const gitCurrentBranchKey = (cwd: string | undefined) => ["git", "current-branch", cwd] as const;

async function gitCurrentBranch(cwd: string, mobile: boolean) {
  // A paired desktop running an older Orbit only offers the branch catalog.
  if (mobile && !remoteCanInvoke("git_current_branch")) return (await gitBranches(cwd)).current;
  return invoke<string | null>("git_current_branch", { cwd });
}
export const gitCheckout = (cwd: string, name: string, remote?: string | null) =>
  invoke<string>("git_checkout", { cwd, name, remote: remote ?? null });
export const gitCreateBranch = (cwd: string, name: string) => invoke<string>("git_create_branch", { cwd, name });
export const listDir = (path: string) => invoke<DirEntry[]>("list_dir", { path });
export const readTextFile = (path: string) => invoke<string>("read_text_file", { path });
/** Write a text file, creating missing parent directories. */
export const writeTextFile = (path: string, contents: string) => invoke<void>("write_text_file", { path, contents });
export const createDir = (path: string) => invoke<void>("create_dir", { path });
/** Move or rename; a destination that already exists is refused. */
export const renamePath = (from: string, to: string) => invoke<void>("rename_path", { from, to });
export const deletePath = (path: string) => invoke<void>("delete_path", { path });

const GIT_FAST_MS = 5_000;
const GIT_QUIET_MS = 10_000;
const quietPolls = new Map<string, { fingerprint: string; hits: number }>();

/** Unchanged polls stretch the interval. A new fingerprint starts the fast cadence again. */
export function noteGitPoll(key: string, fingerprint: string) {
  const previous = quietPolls.get(key);
  const hits = previous?.fingerprint === fingerprint ? previous.hits + 1 : 0;
  quietPolls.set(key, { fingerprint, hits });
  if (quietPolls.size > 24) {
    const oldest = quietPolls.keys().next().value;
    if (oldest) quietPolls.delete(oldest);
  }
  return hits;
}

function gitPollHits(key: string) {
  return quietPolls.get(key)?.hits ?? 0;
}

export function gitPollInterval(visible: boolean, hits: number, remote = false) {
  if (!visible) return false as const;
  // Each mobile poll is a round trip to the desktop. Stretch sooner.
  if (remote) return hits >= 1 ? 30_000 : 15_000;
  return hits >= 2 ? GIT_QUIET_MS : GIT_FAST_MS;
}

/** Uncommitted +/- for a folder, refreshed like Orbit's project cards. */
export function useGitDiffStats(cwd: string | undefined, enabled = true) {
  const visible = usePageVisible();
  const key = `stats:${cwd ?? ""}`;
  return useQuery({
    queryKey: ["git", "diff-stats", cwd],
    queryFn: async () => {
      const value = await gitDiffStats(cwd!);
      noteGitPoll(key, `${value.files}:${value.additions}:${value.deletions}`);
      return value;
    },
    enabled: Boolean(cwd) && enabled && hasWorkspaceBackend(),
    refetchInterval: () => gitPollInterval(visible, gitPollHits(key), mobileRuntime()),
    staleTime: 2000,
  });
}

export function useGitChangedFiles(cwd: string | undefined, enabled = true) {
  const visible = usePageVisible();
  const key = `files:${cwd ?? ""}`;
  return useQuery({
    queryKey: ["git", "changed-files", cwd],
    queryFn: async () => {
      const value = await gitChangedFiles(cwd!);
      noteGitPoll(key, value.map(file => `${file.path}:${file.status}:${file.additions}:${file.deletions}`).join("\n"));
      return value;
    },
    enabled: Boolean(cwd) && enabled && hasWorkspaceBackend(),
    refetchInterval: () => gitPollInterval(visible, gitPollHits(key), mobileRuntime()),
    staleTime: 2000,
  });
}

export function useGitCurrentBranch(cwd: string | undefined, live = true) {
  const visible = usePageVisible();
  const target = useWorkspace((state) => state.runtimeTarget);
  const mobile = target === "mobile";
  return useQuery({
    queryKey: gitCurrentBranchKey(cwd),
    queryFn: () => gitCurrentBranch(cwd!, mobile),
    enabled: Boolean(cwd) && (target === "desktop" || mobile),
    // HEAD lookup is cheap and independent of the full branch list. A hidden
    // window doesn't poll, and rechecks immediately when it becomes visible.
    refetchInterval: (query) => {
      if (!live || !visible) return false;
      return mobile || query.state.data === null ? 5_000 : 1_000;
    },
    refetchOnWindowFocus: "always",
    staleTime: 1_000,
  });
}

export function useGitBranches(cwd: string | undefined, enabled = true) {
  return useQuery({
    queryKey: ["git", "branches", cwd],
    queryFn: () => gitBranches(cwd!),
    enabled: Boolean(cwd) && enabled && hasWorkspaceBackend(),
    staleTime: 0,
  });
}
