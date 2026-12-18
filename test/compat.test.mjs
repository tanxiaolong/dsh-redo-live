import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { apply } from "../lib/index.js";

// ---- host: rewind deferred from agent/pre-step to agent/request ----
function makeHost() {
  const listeners = new Map();
  const commands = [];
  const ctx = {
    effect(fn) { fn(); },
    on(name, fn) { listeners.set(name, fn); },
    commands: { register(c) { commands.push(c); return () => {}; } },
  };
  apply(ctx);
  return { listeners, commands };
}
const session = {
  appended: [],
  surface: { nodes: [1, 2, 3] },
  events: new Map([
    [1, { type: "system/message", data: { message: { content: [] } } }],
    [2, { type: "user/message", data: { source: { kind: "user", rpcId: "u1" } } }],
    [3, { type: "assistant/message", data: {} }],
  ]),
  eventAt(seq) { return this.events.get(seq); },
  append(type, data, meta) { this.appended.push({ type, data, meta }); },
};
const agent = { session };

{
  const { listeners } = makeHost();
  const pre = listeners.get("agent/pre-step");
  const request = listeners.get("agent/request");
  assert.ok(pre, "agent/pre-step listener registered");
  assert.ok(request, "agent/request listener registered");
  const decision = { kind: "enter", messages: [] };
  const messages = [{ source: { kind: "user", rpcId: "redo-live:2:abc" } }];
  session.appended.length = 0;
  const got = await pre({ agent, messages, turn: 4, step: 1 }, async () => decision);
  assert.equal(got, decision);
  assert.equal(session.appended.length, 0, "pre-step runs before step/start and must not append a system/message");
  const config = { model: "test-model" };
  const gotConfig = await request({ agent, turn: 4, step: 1 }, async () => config);
  assert.equal(gotConfig, config);
  assert.equal(session.appended.length, 1);
  const call = session.appended[0];
  assert.equal(call.type, "system/message");
  assert.deepEqual(call.data.message.source, { kind: "system-prompt", sections: [] });
  assert.deepEqual(call.data.message.content, []);
  assert.deepEqual(call.meta.surfaceOp, { op: "replace", startSeq: 2, endSeq: 3 });
  assert.deepEqual(call.meta.sourceEventSeqs, [2, 3]);
}
{
  const { listeners } = makeHost();
  const pre = listeners.get("agent/pre-step");
  const request = listeners.get("agent/request");
  const decision = { kind: "reject" };
  session.appended.length = 0;
  const got = await pre({ agent, messages: [{ source: { kind: "user", rpcId: "redo-live:2:abc" } }], turn: 5, step: 1 }, async () => decision);
  assert.equal(got, decision);
  await request({ agent, turn: 5, step: 1 }, async () => ({ kind: "enter" }));
  assert.equal(session.appended.length, 0, "rejected pre-step must not rewrite");
}
{
  const { listeners, commands } = makeHost();
  const pre = listeners.get("agent/pre-step");
  const request = listeners.get("agent/request");
  const res = commands[0].handler({ agent, rawInput: "2" });
  assert.deepEqual(res, { kind: "success" });
  session.appended.length = 0;
  await pre({ agent, messages: [{ source: { kind: "user", rpcId: "u2" } }], turn: 6, step: 1 }, async () => ({ kind: "enter", messages: [] }));
  assert.equal(session.appended.length, 0, "pre-step only records the plan");
  await request({ agent, turn: 6, step: 1 }, async () => ({}));
  assert.equal(session.appended.length, 1, "armed relive rewrites on next human prompt");
}
{
  const { listeners } = makeHost();
  const pre = listeners.get("agent/pre-step");
  const request = listeners.get("agent/request");
  const decision = { kind: "enter", messages: [] };
  session.appended.length = 0;
  await pre({ agent, messages: [{ source: { kind: "user", rpcId: "redo-live:2:abc" } }], turn: 7, step: 1 }, async () => decision);
  await request({ agent, turn: 8, step: 1 }, async () => ({}));
  assert.equal(session.appended.length, 0, "plan only fires for its own turn and step");
  await request({ agent, turn: 7, step: 1 }, async () => ({}));
  assert.equal(session.appended.length, 1);
}

// ---- client: redo recognition narrowed ----
const src = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
const start = src.indexOf("// src/client/intervals.ts");
const end = src.indexOf("// src/client/locales.ts");
assert.ok(start > 0 && end > start);
const ctx = {};
vm.runInNewContext(src.slice(start, end) + "\nthis.deriveIntervals = deriveIntervals; this.deriveRetractionTurns = deriveRetractionTurns;", ctx);
const u = { type: "user/message", seq: 2, data: { source: { kind: "user", rpcId: "u1" } } };
const a = { type: "assistant/message", seq: 3, data: {} };
const sys = { type: "system/message", seq: 1, data: { message: { content: [] } } };
// legacy redo marker (no sections) replacing from a user message -> recognized
const legacy = { type: "system/message", seq: 4, data: { message: { content: [], source: { kind: "system-prompt" } } }, surfaceOp: { op: "replace", startSeq: 2, endSeq: 3 }, sourceEventSeqs: [2, 3] };
// new redo marker from patched host (sections: []) -> recognized
const patched = { type: "system/message", seq: 5, data: { message: { content: [], source: { kind: "system-prompt", sections: [] } } }, surfaceOp: { op: "replace", startSeq: 2, endSeq: 3 }, sourceEventSeqs: [2, 3] };
// system-prompt cleanup marker (content [] with sections, replacing an old system node) -> NOT redo
const cleanup = { type: "system/message", seq: 6, data: { message: { content: [], source: { kind: "system-prompt", sections: [] } } }, surfaceOp: { op: "replace", startSeq: 1, endSeq: 1 }, sourceEventSeqs: [1] };
const plain = (x) => JSON.parse(JSON.stringify(x));
const events = [sys, u, a, legacy];
assert.deepEqual(plain(ctx.deriveIntervals(events)), [{ from: 2, to: 3 }]);
assert.deepEqual(plain(ctx.deriveIntervals([sys, u, a, patched])), [{ from: 2, to: 3 }]);
assert.deepEqual(plain(ctx.deriveIntervals([sys, u, a, cleanup])), [], "prompt cleanup marker is not a redo");
// cleanup whose replaced start seq is unknown but source has sections -> not redo (conservative)
assert.deepEqual(plain(ctx.deriveIntervals([{ ...cleanup, surfaceOp: { op: "replace", startSeq: 99, endSeq: 99 } }])), []);
// orphan legacy marker without sections (start event unknown) -> still recognized
assert.deepEqual(plain(ctx.deriveIntervals([{ ...legacy, surfaceOp: { op: "replace", startSeq: 99, endSeq: 100 } }])), [{ from: 99, to: 100 }]);
const mk = (seq, type, data) => ({ seq, type, data });
const turnEvents = [
  mk(10, "turn/start", { turn: 1 }), { ...mk(11, "user/message", { source: { kind: "user", rpcId: "u1" } }), data: { source: { kind: "user", rpcId: "u1" } } }, mk(12, "turn/end", {}),
  mk(13, "turn/start", { turn: 2 }), { ...patched, seq: 14, surfaceOp: { op: "replace", startSeq: 11, endSeq: 11 } }, mk(15, "turn/end", {}),
];
assert.deepEqual(plain(ctx.deriveRetractionTurns(turnEvents)), [2]);
turnEvents.push(mk(16, "turn/start", { turn: 3 }), { ...patched, seq: 17, surfaceOp: { op: "replace", startSeq: 11, endSeq: 11 } }, { ...mk(18, "user/message", {}), data: { source: { kind: "user" } } }, mk(19, "turn/end", {}));
assert.deepEqual(plain(ctx.deriveRetractionTurns(turnEvents)), [2]);
console.log("redo-live compat tests passed");
