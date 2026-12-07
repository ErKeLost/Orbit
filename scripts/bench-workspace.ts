// Run with `bun scripts/bench-workspace.ts`. Fixtures are synthetic and never touch disk or RPC.
import assert from "node:assert/strict";
import { findProjectSession, mergeProjectSessions } from "../src/hooks/use-project-sessions";
import { collectChanges } from "../src/lib/changes";
import { emptyTranscript, reduceEventBatch, type DisplayMessage, type Event } from "../src/lib/protocol";
import { buildChangeTree } from "../src/features/source-control/model/gitChanges";

// Warm the JIT and calibrate enough iterations to measure sub-millisecond operations.
// Report distributions of per-operation sample means. Timing is not a CI assertion.
function measure(label: string, run: () => void) {
  let iterations = 1;
  function sample() {
    const start = performance.now();
    for (let i = 0; i < iterations; i++) run();
    return performance.now() - start;
  }
  while (sample() < 30) iterations *= 2;
  const samples = Array.from({ length: 11 }, () => sample() / iterations).sort((a, b) => a - b);
  console.log(`${label}\tp50 ${samples[5].toFixed(4)} ms\tp95 ${samples[10].toFixed(4)} ms\t(${iterations} ops/sample)`);
}

const writes = Array.from({ length: 128 }, (_, i) => ({
  id: `message-${i}`,
  message: { role: "assistant", content: [{ type: "toolCall", name: "write", id: `call-${i}`,
    arguments: { path: `src/module-${i}.ts`, content: `// module ${i}\n` + "export const value = 1;\n".repeat(680) } }] },
}));
let frame = 0;
measure("Changes panel / 128 historical writes, new text frame", () => {
  const tail = { id: "stream", message: { role: "assistant", content: [{ type: "text", text: String(++frame) }] } };
  const changes = collectChanges([...writes, tail], {});
  assert.equal(changes.length, writes.length);
  assert.equal(changes.at(-1)?.change.name, "src/module-127.ts");
});

const transcript = emptyTranscript();
transcript.messages = Array.from({ length: 1500 }, (_, i): DisplayMessage => ({ id: String(i), message: { role: "assistant", content: [] } }));
transcript.active = transcript.messages.length - 1;
for (let i = 0; i < 1500; i++) transcript.tools[`call-${i}`] = { name: "read", running: false };
const events: Event[] = Array.from({ length: 32 }, (_, i) => [
  { type: "tool_execution_update", toolCallId: "live", toolName: "bash", partialResult: `output ${i}` },
  { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "." } },
]).flat();
measure("Streaming / 32 tool updates + 32 text deltas, 1500 historical calls", () => {
  const state = reduceEventBatch(transcript, events);
  assert.equal(state.tools.live.result, "output 31");
  assert.equal((state.messages[state.active].message.content as { text: string }[])[0].text.length, 32);
});

const files = Array.from({ length: 3000 }, (_, i) => {
  const relative = `packages/package-${i}/src/index.ts`;
  return { relative, path: `/repo/${relative}`, status: "modified", staged: false, unstaged: true, additions: 1, deletions: 0 };
});
measure("Git changes tree / 3000 sibling packages", () => {
  const tree = buildChangeTree(files);
  assert.equal(tree.dirs[0].dirs.length, files.length);
  assert.equal(tree.status, "modified");
});

// File-backed session lists arrive newest first. Cycle through the list so
// the benchmark includes both recent and old opened tabs.
const sessionRows = Array.from({ length: 10_000 }, (_, i) => ({
  path: `/sessions/${i}`, id: String(i), cwd: "/app", firstMessage: `task ${i}`,
  messageCount: i, modified: new Date(1760000000000 - 1000 * i).toISOString(),
}));
const liveRows = sessionRows.slice(0, 8).map(row => ({
  path: row.path, cwd: row.cwd, title: row.firstMessage, running: true,
}));
const tabPaths = Array.from({ length: 17 }, (_, i) => sessionRows[Math.floor((i + 0.5) * sessionRows.length / 17)].path);
let lookup = 0;
measure("Session header / 10,000 saved rows, merge + sort then lookup", () => {
  const path = tabPaths[lookup++ % tabPaths.length];
  assert.equal(mergeProjectSessions("/app", sessionRows, liveRows).sessions.find(row => row.path === path)?.path, path);
});
lookup = 0;
measure("Session header / 10,000 saved rows, direct lookup", () => {
  const path = tabPaths[lookup++ % tabPaths.length];
  assert.equal(findProjectSession("/app", path, sessionRows, liveRows)?.path, path);
});
