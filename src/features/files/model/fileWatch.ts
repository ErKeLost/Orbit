import { pathMeta, type PathMeta } from "../../../lib/path-meta";
import { useWorkspace } from "../../../lib/store";

/**
 * 打开中文件与展开中目录的磁盘变更感知。
 *
 * 编辑器把正在显示的路径注册进来，文件树把根目录和每个展开中的目录注册进来；
 * 这里每 2.5 秒轮询一次 mtime/size，变化（或被删除）就广播失效信号，订阅方
 * （编辑器、文件树、目录标签页）各自决定要不要重读。目录的直接子项增删或改名
 * 会改变目录自身的 mtime，所以一次 stat 同时回答「文件变没变」和「目录列表
 * 变没变」。轮询而不是 fs watcher：一条 RPC 生态复用（桌面与手机同一条命令），
 * 且天然覆盖所有改动来源——Agent 工具、bash 重定向、git 操作。
 */

const listeners = new Set<(paths?: string[]) => void>();
const watched = new Map<string, PathMeta>();
/** 同一路径可以有几个订阅者（编辑器 + 文件树 + 目录标签页），注销按引用计数。 */
const refs = new Map<string, number>();
const POLL_MS = 2_500;
const PENDING: PathMeta = { mtimeMs: -1, size: -1, isDir: false };
/** 基线占位：磁盘上找不到时的哨兵，下一次轮询的 null 会据此发出删除信号。 */
const GONE: PathMeta = { mtimeMs: 0, size: 0, isDir: false };

let timer: ReturnType<typeof setInterval> | null = null;

function emit(paths?: string[]) {
  for (const listener of listeners) listener(paths);
}

function statFile(path: string): Promise<PathMeta | null> {
  return pathMeta(path).catch(() => null);
}

/** 只有桌面与配对手机有工作区后端；浏览器预览没有可询问的磁盘。 */
export function workspaceHasBackend() {
  const target = useWorkspace.getState().runtimeTarget;
  return target === "desktop" || target === "mobile";
}

/** 订阅失效信号。`paths` 缺省表示"全部文件"。返回取消订阅函数。 */
export function onFilesInvalidated(listener: (paths?: string[]) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** git 操作等已知变更的立即失效（无轮询延迟）。 */
export function invalidateWatchedFiles(paths?: string[]) {
  emit(paths);
}

/**
 * 注册一条路径（文件或目录）。返回注销函数；最后一个引用注销后轮询停止。
 * 首次注册会先取一次基线 mtime，之后的轮询只对真正的变化发信号。
 */
export function watchFilePath(path: string): () => void {
  if (!workspaceHasBackend()) return () => undefined;
  refs.set(path, (refs.get(path) ?? 0) + 1);
  if (!watched.has(path)) {
    watched.set(path, PENDING);
    void statFile(path).then((meta) => {
      // 基线取回前若已注销（标签被关了）就不写回，避免常驻一个幽灵路径。
      if (watched.get(path) === PENDING) watched.set(path, meta ?? GONE);
    });
  }
  if (!timer) timer = setInterval(() => void poll(), POLL_MS);
  return () => {
    const remaining = (refs.get(path) ?? 1) - 1;
    if (remaining > 0) {
      // 还有别的订阅者（比如文件树也盯着这个目录），基线不能丢。
      refs.set(path, remaining);
      return;
    }
    refs.delete(path);
    watched.delete(path);
    if (refs.size === 0 && timer) {
      clearInterval(timer);
      timer = null;
    }
  };
}

/**
 * 目录注册：与文件同一条轮询。子项增删或改名会改变目录自身的 mtime，
 * 文件树和目录标签页据此重读列表；目录内文件的纯内容编辑不会触发它。
 */
export const watchDirPath = watchFilePath;

async function poll() {
  for (const [path, prev] of [...watched]) {
    const meta = await statFile(path);
    if (!meta) {
      // 文件从磁盘上消失（被删/被 git 操作移走）也是一种要反映的变更。
      // 还有订阅者就重置基线：git 分支切换会删了再建回来，回来后继续盯。
      if (prev !== PENDING) {
        if (refs.has(path)) watched.set(path, PENDING);
        else watched.delete(path);
        emit([path]);
      }
      continue;
    }
    const changed =
      prev !== PENDING && (prev.mtimeMs !== meta.mtimeMs || prev.size !== meta.size);
    watched.set(path, meta);
    if (changed) emit([path]);
  }
}
