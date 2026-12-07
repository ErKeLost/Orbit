// Run with Bun in each checkout. Measures the same public selector and reducer in both.
import { emptyTranscript, reduceEvent, type Event, type Transcript } from "../src/lib/protocol";
import { sessionPlanKey } from "../src/features/chat/todos";

const delta: Event = { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "x" } };
const iterations = 300;
const samples = 9;

function session(turns: number): Transcript {
  const state = emptyTranscript();
  for (let i = 0; i < turns; i++) {
    state.messages.push(
      { id: `user-${i}`, message: { role: "user", content: `Read file ${i}` } },
      { id: `reply-${i}`, startedAt: i, message: { role: "assistant", content: [
        { type: "toolCall", name: "read", id: `read-${i}`, arguments: { path: `file-${i}.ts` } },
        { type: "text", text: "Read the file." },
      ] } },
    );
  }
  state.messages.push(
    { id: "prompt", message: { role: "user", content: "Implement the change" } },
    { id: "plan", startedAt: turns, message: { role: "assistant", content: [
      { type: "toolCall", id: "plan", name: "todowrite", arguments: { todos: [{ content: "Edit file", status: "in_progress" }] } },
    ] } },
    { id: "answer", startedAt: turns, message: { role: "assistant", content: [{ type: "text", text: "" }] } },
  );
  return { ...state, running: true, turnStartedAt: turns, active: state.messages.length - 1 };
}

for (const turns of [20, 500, 5000]) {
  const initial = session(turns);
  for (const includeReducer of [false, true]) {
    const times = [];
    for (let sample = 0; sample <= samples; sample++) {
      let state = initial;
      let observed = 0;
      const start = performance.now();
      for (let i = 0; i < iterations; i++) {
        if (includeReducer) state = reduceEvent(state, delta);
        observed += sessionPlanKey(state).length;
      }
      const elapsed = (performance.now() - start) * 1000 / iterations;
      if (observed !== iterations * '[0,[["in_progress","Edit file"]]]'.length) throw new Error("Unexpected composer plan");
      if (sample > 0) times.push(elapsed);
    }
    times.sort((a, b) => a - b);
    console.log(`${turns} history turns | ${includeReducer ? "reducer + selector" : "selector"} | ${times[Math.floor(samples / 2)].toFixed(2)} µs/call`);
  }
}
