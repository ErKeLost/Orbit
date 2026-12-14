import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChartBreakoutSquare, Copy, Eye, File, Loader, Plus, RefreshCw, Trash } from "../../../shared/ui/icons";
import { copyText, openContextMenu } from "../../../shared/ui/contextMenu";
import { toast } from "../../../shared/ui/toast";
import { report } from "../../../lib/rpc";
import { ARTIFACTS_CHANGED_EVENT, artifactLabel, deleteArtifact, listArtifacts, type Artifact } from "../artifacts";
import { ArtifactReader } from "./ArtifactReader";
import { subscribeArtifactOpen } from "./openArtifact";

/**
 * 所有产物的一页。
 *
 * monocode 里它们从对话里的卡片进；我们也支持那条路（`/gui-artifact`），但
 * 还需要一个「我有哪些东西」的地方——否则 create 之后就找不回来了。
 */
export function ArtifactsPage() {
  const [openId, setOpenId] = useState<string | null>(null);
  // 对话里的卡片跳过来：挂载时先取走那一次点击，之后再跟着事件走。
  useEffect(() => subscribeArtifactOpen(setOpenId), []);
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: ["artifacts"], queryFn: listArtifacts, staleTime: 5_000 });

  useEffect(() => {
    const refresh = () => void queryClient.invalidateQueries({ queryKey: ["artifacts"] });
    window.addEventListener(ARTIFACTS_CHANGED_EVENT, refresh);
    return () => window.removeEventListener(ARTIFACTS_CHANGED_EVENT, refresh);
  }, [queryClient]);

  if (openId) return <ArtifactReader id={openId} onClose={() => setOpenId(null)} />;

  const artifacts = query.data ?? [];
  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex h-10 shrink-0 items-center gap-2 border-b border-stroke px-3">
        <span className="min-w-0 flex-1 truncate text-ui font-medium text-ink-1">产物</span>
        <span className="shrink-0 text-2xs tabular-nums text-ink-3">{artifacts.length}</span>
        <button
          type="button"
          onClick={() => void query.refetch()}
          disabled={query.isFetching}
          aria-label="重新读取"
          title="重新读取"
          className="grid size-6.5 shrink-0 place-items-center rounded-md text-ink-3 hover:bg-fill-strong hover:text-ink-1 disabled:opacity-40"
        >
          {query.isFetching ? <Loader className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" strokeWidth={1.75} />}
        </button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-none p-2">
        {query.isPending ? (
          <p className="px-2 py-3 text-xs text-ink-3">读取中…</p>
        ) : artifacts.length === 0 ? (
          <EmptyArtifacts />
        ) : (
          <ul className="flex flex-col gap-px">
            {artifacts.map((artifact) => (
              <li key={artifact.id}>
                <ArtifactRow
                  artifact={artifact}
                  onOpen={() => setOpenId(artifact.id)}
                  onDelete={() => {
                    void deleteArtifact(artifact.id)
                      .then(() => {
                        window.dispatchEvent(new Event(ARTIFACTS_CHANGED_EVENT));
                        toast.success("产物已删除");
                      })
                      .catch(report);
                  }}
                />
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function ArtifactRow({ artifact, onOpen, onDelete }: { artifact: Artifact; onOpen: () => void; onDelete: () => void }) {
  const Icon = artifact.kind === "html" ? ChartBreakoutSquare : File;
  return (
    <button
      type="button"
      onClick={onOpen}
      onContextMenu={(event) => {
        openContextMenu(event, {
          label: "产物操作",
          width: 212,
          items: [
            { label: "打开产物", icon: <Eye strokeWidth={1.75} />, onSelect: onOpen },
            { type: "separator" },
            { label: "复制标题", icon: <Copy strokeWidth={1.75} />, onSelect: () => copyText(artifact.title, "已复制标题") },
            { label: "复制产物 ID", icon: <Copy strokeWidth={1.75} />, onSelect: () => copyText(artifact.id, "已复制 ID") },
            { type: "separator" },
            { label: "删除产物", icon: <Trash strokeWidth={1.75} />, danger: true, onSelect: onDelete },
          ],
        });
      }}
      title={`${artifact.title}\n${artifactLabel(artifact.kind)} · ${new Date(artifact.updatedAt).toLocaleString()}`}
      className="flex w-full items-center gap-2.5 rounded-md px-2 py-2 text-left hover:bg-fill"
    >
      <Icon className="size-4 shrink-0 text-ink-2" strokeWidth={1.75} />
      <span className="min-w-0 flex-1 truncate text-ui text-ink-1">{artifact.title}</span>
      <span className="shrink-0 text-2xs uppercase tracking-wide text-ink-3">{artifactLabel(artifact.kind)}</span>
    </button>
  );
}

function EmptyArtifacts() {
  return (
    <div className="flex flex-col items-center gap-2 px-4 py-10 text-center">
      <Plus className="size-6 text-ink-3" strokeWidth={1.5} />
      <p className="text-ui text-ink-2">还没有产物</p>
      <p className="max-w-xs text-xs leading-5 text-ink-3">
        agent 用 <code className="font-mono text-ink-2">/gui-artifact</code> 写一份文档或一页 HTML，就会出现在这里。
      </p>
    </div>
  );
}
