import { Dices } from "lucide-react";
import { memo, useEffect, useState } from "react";
import { pathFolderName } from "../../../lib/projects";
import { connectionSnapshot, report } from "../../../lib/rpc";
import { useWorkspace } from "../../../lib/store";
import {
  Button,
  Input,
  PrimaryButton,
  SecondaryButton,
  Select,
  TextArea,
} from "../../../shared/ui/controls";
import { Check, Plus, Trash } from "../../../shared/ui/icons";
import { Modal } from "../../../shared/ui/Modal";
import { useShell } from "../../shell/shellStore";
import {
  AGENT_AVATAR_STYLES,
  avatarStyleOf,
  randomAvatarSeed,
  withAvatarStyle,
} from "../model/agent-avatar";
import type { AgentAvatarStyle } from "../model/agent-avatar";
import type { TeamMember } from "../model/types";
import { apiTeamRoomUpdate } from "../model/types";
import {
  createAndOpenTeamRoom,
  deleteTeamMember,
  ensureTeamBootstrapped,
  loadTeamRoomDetail,
  saveTeamMember,
  upgradeWorkspaceSessionToTeam,
} from "../teamRuntime";
import { useTeamStore } from "../teamStore";
import { AgentFace } from "./AgentFace";

const THINKING_OPTIONS = [
  { value: "", label: "默认" },
  { value: "low", label: "low" },
  { value: "medium", label: "medium" },
  { value: "high", label: "high" },
];

export const TeamModals = memo(function TeamModals() {
  const inviteModal = useTeamStore((s) => s.inviteModal);
  const editingMember = useTeamStore((s) => s.editingMember);

  return (
    <>
      {inviteModal?.open && !editingMember ? (
        <InviteOrUpgradeModal
          roomId={inviteModal.roomId}
          upgradeWorkspaceId={inviteModal.upgradeWorkspaceId}
        />
      ) : null}
      {editingMember ? <MemberEditorModal target={editingMember} /> : null}
    </>
  );
});

function InviteOrUpgradeModal({
  roomId,
  upgradeWorkspaceId,
}: {
  roomId?: string;
  upgradeWorkspaceId?: string;
}) {
  const members = useTeamStore((s) => s.members);
  const rooms = useTeamStore((s) => s.rooms);
  const room = roomId ? rooms.find((r) => r.id === roomId) : undefined;
  const globalCwd = useWorkspace((s) => s.cwd);
  const homeDir = useWorkspace((s) => s.homeDir);

  const ordinaryMembers = members.filter((m) => m.systemRole !== "captain");

  const [customSelection, setCustomSelection] = useState<string[] | null>(() =>
    room ? room.participants.map((p) => p.memberId) : null,
  );
  const selectedIds = customSelection ?? ordinaryMembers.map((m) => m.id);
  const [customStewardId, setCustomStewardId] = useState<string | null>(
    () => room?.stewardMemberId ?? null,
  );
  const stewardId =
    (customStewardId && selectedIds.includes(customStewardId)
      ? customStewardId
      : null) ??
    selectedIds[0] ??
    "neon";
  const [roomName, setRoomName] = useState(() => {
    if (room) return room.name;
    const ws = upgradeWorkspaceId
      ? useShell.getState().workspaces.find((w) => w.id === upgradeWorkspaceId)
      : undefined;
    const cwd = ws?.cwd || globalCwd;
    return (
      ws?.title?.trim() ||
      (cwd && cwd !== homeDir ? pathFolderName(cwd) : "团队协作")
    );
  });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    void ensureTeamBootstrapped();
  }, []);

  const close = () => useTeamStore.getState().setInviteModal(null);

  const toggleMember = (id: string) => {
    if (selectedIds.includes(id)) {
      if (selectedIds.length <= 1) return;
      const next = selectedIds.filter((item) => item !== id);
      setCustomSelection(next);
      if (stewardId === id) setCustomStewardId(next[0] ?? null);
    } else {
      setCustomSelection([...selectedIds, id]);
    }
  };

  const handleConfirm = async () => {
    if (saving || selectedIds.length === 0) return;
    setSaving(true);
    try {
      // Case 1: Inviting / managing members in an existing Team Room
      if (room) {
        const existing = new Set(room.participants.map((p) => p.memberId));
        const addMemberIds = selectedIds.filter((id) => !existing.has(id));
        const removeMemberIds = [...existing].filter(
          (id) => !selectedIds.includes(id),
        );
        const updated = await apiTeamRoomUpdate({
          roomId: room.id,
          name: roomName.trim() || room.name,
          addMemberIds,
          removeMemberIds,
          stewardMemberId: selectedIds.includes(stewardId)
            ? stewardId
            : (selectedIds[0] ?? null),
        });
        useTeamStore.getState().upsertRoomLocal(updated);
        await loadTeamRoomDetail(room.id);
        close();
        return;
      }

      // Case 2: Upgrading an existing single-session WorkspaceTab in-place!
      if (upgradeWorkspaceId) {
        const ws = useShell
          .getState()
          .workspaces.find((w) => w.id === upgradeWorkspaceId);
        const snap = ws?.connectionId
          ? connectionSnapshot(ws.connectionId)
          : null;
        const globalState = useWorkspace.getState();
        const sessionPath =
          snap?.state?.sessionFile ??
          ws?.sessionPath ??
          (ws?.connectionId === globalState.connectionId
            ? globalState.state?.sessionFile
            : undefined);
        const messages =
          snap?.transcript.messages ??
          (ws?.connectionId === globalState.connectionId
            ? globalState.transcript.messages
            : []);
        const projectCwd = ws?.cwd || globalCwd || homeDir;

        await upgradeWorkspaceSessionToTeam({
          workspaceId: upgradeWorkspaceId,
          projectCwd,
          sessionPath,
          name: roomName.trim() || "团队协作",
          stewardMemberId: selectedIds.includes(stewardId)
            ? stewardId
            : selectedIds[0]!,
          memberIds: selectedIds,
          transcriptMessages: messages,
        });
        close();
        return;
      }

      // Case 3: Brand-new standalone Team Room
      await createAndOpenTeamRoom({
        projectCwd: globalCwd || homeDir,
        name: roomName.trim() || "团队协作",
        kind: "group",
        stewardMemberId: selectedIds.includes(stewardId)
          ? stewardId
          : selectedIds[0],
        memberIds: selectedIds,
      });
      close();
    } catch (err) {
      report(err);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      onClose={close}
      size="sm"
      fitViewport
      title={
        room
          ? "管理群聊成员"
          : upgradeWorkspaceId
            ? "开启当前会话团队模式"
            : "新建团队协同群聊"
      }
      description={
        upgradeWorkspaceId
          ? "当前 Pi 会话将原地接任群主理人，已有上下文完整保留"
          : "选择驻留本项目的 Pi 专职角色成员与默认群主理人"
      }
    >
      <div className="flex flex-col gap-3.5 px-4 pb-4 pt-3">
        <div>
          <label className="mb-1.5 block text-2xs font-medium text-ink-2">
            团队群名称
          </label>
          <Input
            value={roomName}
            onChange={(e) => setRoomName(e.target.value)}
            placeholder="例如：orbit / 前端重构组"
            className="h-8 bg-fill-weak px-2.5 text-ui"
          />
        </div>

        <div>
          <div className="mb-1.5 flex items-center justify-between">
            <span className="text-2xs font-medium text-ink-2">
              勾选入群成员（点击右侧可指定群主理人）
            </span>
            <button
              type="button"
              onClick={() => useTeamStore.getState().setEditingMember("new")}
              className="inline-flex items-center gap-0.5 text-2xs font-medium text-accent-ink hover:underline"
            >
              <Plus className="size-3" strokeWidth={2} />
              <span>新建角色</span>
            </button>
          </div>

          <div className="flex max-h-64 flex-col gap-1.5 overflow-y-auto">
            {ordinaryMembers.map((m) => {
              const checked = selectedIds.includes(m.id);
              const isSteward = checked && stewardId === m.id;
              return (
                <div
                  key={m.id}
                  onClick={() => toggleMember(m.id)}
                  className={`flex cursor-pointer items-center justify-between gap-2.5 rounded-control border px-3 py-2 transition-colors ${
                    checked
                      ? "border-line-strong bg-fill-weak"
                      : "border-line bg-surface-card opacity-70 hover:border-line-strong hover:opacity-100"
                  }`}
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span
                      className={`grid size-4 shrink-0 place-items-center rounded-xs border ${
                        checked
                          ? "border-ink-1 bg-ink-1 text-surface-canvas"
                          : "border-line-strong"
                      }`}
                    >
                      {checked ? (
                        <Check className="size-3" strokeWidth={2.5} />
                      ) : null}
                    </span>
                    <AgentFace seed={m.avatarSeed} size={26} />
                    <div className="min-w-0">
                      <div className="truncate text-ui font-semibold text-ink-1">
                        {m.name}
                      </div>
                      <div className="truncate text-2xs text-ink-3">
                        {m.roleTitle || "Pi 成员"}
                      </div>
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {checked ? (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setCustomStewardId(m.id);
                        }}
                        className={`rounded-keycap px-2 py-0.5 text-2xs font-medium transition-colors ${
                          isSteward
                            ? "primary-action"
                            : "bg-fill text-ink-2 hover:bg-fill-strong hover:text-ink-1"
                        }`}
                      >
                        {isSteward ? "群主理人" : "设为主理人"}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        useTeamStore.getState().setEditingMember(m);
                      }}
                      className="rounded-keycap px-1.5 py-0.5 text-2xs text-ink-3 transition-colors hover:bg-fill-strong hover:text-ink-1"
                    >
                      编辑
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      <div className="flex items-center justify-end gap-2 border-t border-stroke px-4 py-3">
        <Button variant="ghost" onClick={close}>
          取消
        </Button>
        <PrimaryButton
          disabled={saving || selectedIds.length === 0}
          onClick={() => void handleConfirm()}
        >
          {saving
            ? "保存中…"
            : room
              ? "保存成员配置"
              : upgradeWorkspaceId
                ? "立即开启团队模式"
                : "创建团队群聊"}
        </PrimaryButton>
      </div>
    </Modal>
  );
}

function MemberEditorModal({ target }: { target: TeamMember | "new" }) {
  const isNew = target === "new";
  const initial = isNew ? null : target;

  const [name, setName] = useState(initial?.name ?? "");
  const [roleTitle, setRoleTitle] = useState(initial?.roleTitle ?? "");
  const [avatarSeed, setAvatarSeed] = useState(
    initial?.avatarSeed ?? randomAvatarSeed(),
  );
  const [history, setHistory] = useState<string[]>(
    initial?.avatarHistory?.length ? initial.avatarHistory : [avatarSeed],
  );
  const [provider, setProvider] = useState(initial?.provider ?? "");
  const [modelId, setModelId] = useState(initial?.modelId ?? "");
  const [thinkingLevel, setThinkingLevel] = useState(
    initial?.thinkingLevel ?? "medium",
  );
  const [instructions, setInstructions] = useState(
    initial?.instructions ??
      "你是团队中的专职研发成员。回答准确精炼，涉及多文件修改时通过 Worktree 任务独立验证并给出清晰证据。",
  );
  const [saving, setSaving] = useState(false);

  const close = () => useTeamStore.getState().setEditingMember(null);
  const avatarStyle = avatarStyleOf(avatarSeed);

  const applyAvatar = (next: string) => {
    setAvatarSeed(next);
    setHistory((prev) => [next, ...prev.filter((s) => s !== next)].slice(0, 8));
  };

  const rollAvatar = () => applyAvatar(randomAvatarSeed(avatarStyle));

  const pickStyle = (style: AgentAvatarStyle) => {
    if (style === avatarStyle) return;
    applyAvatar(withAvatarStyle(avatarSeed, style));
  };

  const handleSave = async () => {
    if (!name.trim() || saving) return;
    setSaving(true);
    try {
      await saveTeamMember({
        id: initial?.id,
        name: name.trim(),
        roleTitle: roleTitle.trim(),
        avatarSeed,
        provider: provider.trim() || undefined,
        modelId: modelId.trim() || undefined,
        thinkingLevel: thinkingLevel || undefined,
        instructions,
      });
      close();
    } catch (err) {
      report(err);
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!initial || initial.systemRole === "captain" || saving) return;
    setSaving(true);
    try {
      await deleteTeamMember(initial.id);
      close();
    } catch (err) {
      report(err);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      onClose={close}
      size="sm"
      fitViewport
      title={isNew ? "新建 Pi 团队角色" : `编辑角色 · ${initial?.name}`}
    >
      <div className="flex flex-col gap-3.5 px-4 pb-4 pt-3">
        {/* Avatar Roller */}
        <div className="flex items-center gap-3.5 rounded-card border border-line bg-fill-weak p-3">
          <AgentFace seed={avatarSeed} size={44} />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <SecondaryButton onClick={rollAvatar}>
                <Dices className="size-3.5" />
                <span>随机换脸</span>
              </SecondaryButton>
              <span className="h-3 w-px bg-line" />
              {AGENT_AVATAR_STYLES.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  onClick={() => pickStyle(option.id)}
                  title={`换成${option.label}头像`}
                  className={`rounded-md px-1.5 py-1 text-2xs font-medium transition-colors ${
                    option.id === avatarStyle
                      ? "bg-fill-strong text-ink-1"
                      : "text-ink-3 hover:bg-fill-strong hover:text-ink-1"
                  }`}
                >
                  {option.label}
                </button>
              ))}
            </div>
            {history.length > 1 ? (
              <div className="mt-2 flex items-center gap-1.5">
                {history.map((seed) => (
                  <button
                    key={seed}
                    type="button"
                    onClick={() => setAvatarSeed(seed)}
                    className={`rounded-full p-0.5 transition-opacity ${
                      seed === avatarSeed
                        ? "ring-2 ring-accent"
                        : "opacity-65 hover:opacity-100"
                    }`}
                  >
                    <AgentFace seed={seed} size={18} />
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          <div>
            <label className="mb-1 block text-2xs text-ink-2">
              成员名称（用于 @ 点名）
            </label>
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="如：Carbon / 审查员"
              className="h-8 px-2.5"
            />
          </div>
          <div>
            <label className="mb-1 block text-2xs text-ink-2">职能短标签</label>
            <Input
              value={roleTitle}
              onChange={(e) => setRoleTitle(e.target.value)}
              placeholder="如：前端与交互专家"
              className="h-8 px-2.5"
            />
          </div>
        </div>

        <div className="grid grid-cols-3 gap-2">
          <div>
            <label className="mb-1 block text-2xs text-ink-2">
              Provider（选填）
            </label>
            <Input
              value={provider}
              onChange={(e) => setProvider(e.target.value)}
              placeholder="默认跟随全局"
              className="h-8 px-2.5"
            />
          </div>
          <div>
            <label className="mb-1 block text-2xs text-ink-2">
              Model ID（选填）
            </label>
            <Input
              value={modelId}
              onChange={(e) => setModelId(e.target.value)}
              placeholder="默认跟随全局"
              className="h-8 px-2.5"
            />
          </div>
          <div>
            <label className="mb-1 block text-2xs text-ink-2">思考强度</label>
            <Select
              label="思考强度"
              value={thinkingLevel}
              options={THINKING_OPTIONS}
              onChange={setThinkingLevel}
              width={140}
              className="w-full"
            />
          </div>
        </div>

        <div>
          <label className="mb-1 block text-2xs text-ink-2">
            专属岗位人设与系统提示词
          </label>
          <TextArea
            rows={4}
            value={instructions}
            onChange={(e) => setInstructions(e.target.value)}
            className="resize-none leading-relaxed"
          />
        </div>
      </div>

      <div className="flex items-center justify-between border-t border-stroke px-4 py-3">
        {!isNew && initial?.systemRole !== "captain" ? (
          <Button variant="destructive" onClick={() => void handleDelete()}>
            <Trash className="size-3.5" strokeWidth={1.75} />
            <span>删除角色</span>
          </Button>
        ) : (
          <div />
        )}

        <div className="flex items-center gap-2">
          <Button variant="ghost" onClick={close}>
            取消
          </Button>
          <PrimaryButton
            disabled={!name.trim() || saving}
            onClick={() => void handleSave()}
          >
            保存角色
          </PrimaryButton>
        </div>
      </div>
    </Modal>
  );
}
