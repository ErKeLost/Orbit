import { describe, expect, test } from "bun:test";
import { dayStart, groupSessionsByDay } from "../src/features/shell/sessions/session-day";
import { removeSessionViews } from "../src/features/shell/sessions/session-views";
import { newHomeWorkspace, newWorkspaceTab } from "../src/features/shell/shellModel";
import { placeNewPane } from "../src/features/shell/paneLayout";
import { findProjectSession, mergeProjectSessions } from "../src/hooks/use-project-sessions";

const today = new Date(2026, 10, 28, 15).getTime();
const row = (day: number, path: string) => ({ session: { path, modified: new Date(dayStart(today, day)).toISOString() } });

describe("sidebar session dates", () => {
  test("removing the last row in a group removes its heading and keeps the other section keys", () => {
    const recent = row(-4, "recent");
    const yesterday = row(-1, "yesterday");
    const groups = groupSessionsByDay([row(0, "today"), yesterday, recent], dayStart(today));
    const remaining = groupSessionsByDay([yesterday, recent], dayStart(today));
    expect(remaining).toEqual(groups.slice(1));
  });

  test("switches date groups at the local calendar boundary and keeps unknown dates last", () => {
    const entries = [row(0, "today"), row(-1, "yesterday"), row(-6, "week"), { session: { path: "unknown", modified: "" } }];
    const groups = groupSessionsByDay(entries, dayStart(today, 1));
    expect(groups.map(group => [group.id, group.items.map(item => item.session.path)])).toEqual([
      ["yesterday", ["today"]], ["week", ["yesterday"]], ["older", ["week", "unknown"]],
    ]);
  });

  test("headers use the saved row first and scope unsaved sessions to the displayed project", () => {
    const live = { path: "pending", cwd: "/project/", title: "New", running: true };
    const saved = { path: live.path, cwd: "/project", name: "Renamed", id: "saved", firstMessage: "Old", modified: "", messageCount: 1 };
    expect(findProjectSession("/project", live.path, [saved], [live])).toBe(saved);
    expect(findProjectSession("/project", live.path, [], [live])).toEqual(mergeProjectSessions("/project", [], [live]).sessions[0]);
    expect(findProjectSession("/other", live.path, [], [live])).toBeUndefined();
    expect(findProjectSession("/project", undefined, undefined, [live])).toBeUndefined();
  });

  test("live status updates preserve the activity timestamp and never add a second row", () => {
    const modified = row(-1, "live").session.modified;
    const live = { cwd: "/project/", path: "live", title: "Session", running: true, modified };
    const existing = { ...live, cwd: "/project", id: "session", firstMessage: "Saved", messageCount: 1 };
    expect(mergeProjectSessions("/project", [], [live]).sessions[0]?.modified).toBe(modified);
    expect(mergeProjectSessions("/project", [], [{ ...live, running: false }]).sessions[0]?.modified).toBe(modified);
    expect(mergeProjectSessions("/project", [existing], [live]).sessions).toEqual([existing]);
  });
});

const tab = (id: string, cwd = "/project") => ({ ...newWorkspaceTab(cwd, `connection-${id}`), id, sessionPath: `/sessions/${id}` });

describe("deleting a session view", () => {
  test("closes both live and dormant tabs and selects the nearest surviving tab in the same project", () => {
    const a = tab("a"), b = tab("b"), c = tab("c"), foreign = tab("foreign", "/other");
    const duplicate = { ...tab("duplicate"), connectionId: "", sessionPath: b.sessionPath };
    const home = newHomeWorkspace("/project");
    const state = { workspaces: [a, duplicate, b, foreign, c, home], activeWorkspaceId: b.id, activeByProject: { "/project": b.id, "/other": foreign.id } };
    const next = removeSessionViews(state, b.sessionPath, new Set([b.connectionId]));
    expect(next.workspaces).toEqual([a, foreign, c, home]);
    expect(next.activeWorkspaceId).toBe(a.id);
    expect(next.activeByProject).toEqual({ "/other": foreign.id });
  });

  test("deleting a background session keeps the active tab, even across projects", () => {
    const a = tab("a"), b = tab("b", "/other");
    const state = { workspaces: [a, b], activeWorkspaceId: a.id, activeByProject: {} };
    const next = removeSessionViews(state, b.sessionPath, new Set([b.connectionId]));
    expect(next.activeWorkspaceId).toBe(a.id);
    expect(next.workspaces).toEqual([a]);
  });

  test("deleting a split session keeps its sibling and avoids reviving the deleted path", () => {
    const a = tab("a");
    a.layout = placeNewPane(a.layout, "chat", "session:1", "right");
    a.sessions["session:1"] = { connectionId: "connection-b" };
    const next = removeSessionViews({ workspaces: [a], activeWorkspaceId: a.id, activeByProject: {} }, a.sessionPath, new Set([a.connectionId]));
    expect(next.workspaces[0]).toMatchObject({ connectionId: "connection-b", sessions: { "session:1": { connectionId: "connection-b" } }, activePane: "session:1" });
    expect(next.workspaces[0]?.sessionPath).toBeUndefined();
  });
});

describe("windows session scope", () => {
  test("cwd 分隔符不同的同一条会话只列一行（列表 + live 不重复）", () => {
    // 侧栏当前项目（目录选择器给的）是正斜杠；pi 会话 header 里的 cwd 是反斜杠。
    const saved = { path: "s1", cwd: "D:\\adny\\orbit", id: "s1", firstMessage: "整理目录", modified: "", messageCount: 1 };
    const live = { path: "s1", cwd: "D:\\adny\\orbit", title: "整理目录", running: true };
    const { sessions } = mergeProjectSessions("D:/adny/orbit", [saved], [live]);
    expect(sessions.map(session => session.path)).toEqual(["s1"]);
    // 尚未落盘的 live 会话也归到当前项目，而不是被当成别处的。
    expect(mergeProjectSessions("D:/adny/orbit", [], [live]).sessions.map(session => session.path)).toEqual(["s1"]);
    // 别的项目仍然不混进来。
    expect(mergeProjectSessions("D:/adny/other", [], [live]).sessions).toEqual([]);
    expect(mergeProjectSessions("D:\\adny\\other", [], [live]).sessions).toEqual([]);
  });

  test("会话文件路径只差一个分隔符的同一条会话只列一行，标题也按同一条找", () => {
    // 列表里的 path 由 Rust `read_dir` 拼出（agent 目录曾经是 `join(".pi/agent")`，Windows 上留下正斜杠），
    // live 的 path 是 Pi `path.resolve` 的结果（全反斜杠）。按字符串精确比较就差这一个字符，
    // 开在标签页里的主目录会话于是在「会话」区块里成对出现。
    const listedPath = "C:\\Users\\Administrator\\.pi/agent\\sessions\\--C--Users-Administrator--\\s1.jsonl";
    const livePath = "C:\\Users\\Administrator\\.pi\\agent\\sessions\\--C--Users-Administrator--\\s1.jsonl";
    const home = "C:\\Users\\Administrator";
    const saved = { path: listedPath, cwd: home, id: "s1", name: "问候与功能介绍", firstMessage: "hi", modified: "", messageCount: 1 };
    const live = { path: livePath, cwd: home, title: "问候与功能介绍", running: false };
    expect(mergeProjectSessions(home, [saved], [live]).sessions).toEqual([saved]);
    expect(mergeProjectSessions(home, [saved, { ...saved, path: livePath }], [live]).sessions).toEqual([saved]);
    expect(mergeProjectSessions(home, [saved], [live]).listedPaths).toEqual(new Set([listedPath]));
    expect(findProjectSession(home, livePath, [saved], [live])).toBe(saved);
    expect(findProjectSession(home, listedPath, [saved], [live])).toBe(saved);
    // 列表里还没有它时，live 仍然补一行（尚未落盘 / 列表未刷新）。
    expect(mergeProjectSessions(home, [], [live]).sessions.map(session => session.path)).toEqual([livePath]);
  });
});
