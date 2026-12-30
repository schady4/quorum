// Long and partial histories: a trimmed log still reads, a progressive client
// shows the newest messages first without the relay, and a saved key works.
// Run: npm run test:history

import { createSurface, ROOT, type Entry, type InsertOp, type Op } from "../src/core/crdt.js";
import { RoomClient } from "../src/net/client.js";
import { deriveAuthToken, exportRoomKey, importRoomKey, roomCrypto } from "../src/net/crypto.js";
import { startRelay } from "../src/relay/server.js";
import { MemoryRoomStore } from "../src/session/store.js";

let passed = 0;
const failures: string[] = [];
async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    failures.push(name);
    console.log(`FAIL  ${name}\n      ${err instanceof Error ? err.message : String(err)}`);
  }
}
function eq(actual: unknown, expected: unknown, msg = ""): void {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${msg} ${a?.slice(0, 200)} !== ${b?.slice(0, 200)}`);
}
async function until(what: string, ok: () => boolean): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (ok()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out: ${what}`);
}

const op = (id: string, after: string, ts?: number): InsertOp => ({ type: "insert", id, after, value: id, author: "a", ts });
const read = (ops: Op[]): string => {
  const s = createSurface();
  for (const o of ops) s.apply(o);
  return s.entries().map((e) => e.id).join(" ");
};

const KEY = "history-key";
const crypto = roomCrypto(KEY, "r");
const chat = (from: number, to: number): InsertOp[] => {
  const ops: InsertOp[] = [];
  for (let i = from; i <= to; i++) ops.push({ ...op(`s:${i}`, i > 1 ? `s:${i - 1}` : ROOT, i), value: crypto.enc(`m${i}`) });
  return ops;
};
/** A client with a stored history, by default pointed at a relay that isn't there. */
let readers = 0;
function reader(ops: InsertOp[], url = "ws://127.0.0.1:9") {
  const c = new RoomClient(url, "r", `me${++readers}`, KEY); // the relay refuses a taken handle
  const store = new MemoryRoomStore();
  for (const o of ops) store.append("r", { t: "op", op: o });
  c.store = store;
  c.progressive = true;
  const updates: Entry[][] = [];
  const pending: boolean[] = [];
  c.on("update", (e) => { updates.push(e); pending.push(c.historyPending); });
  c.on("error", () => {});
  return { c, updates, pending };
}

await test("a history missing its oldest messages still reads in order", () => {
  eq(read([op("b", "a", 2), op("c", "b", 3), op("d", "c", 4)]), "b c d");
});

await test("messages cut loose in several places are ordered by time, whatever order they arrive in", () => {
  const ops = [op("new", ROOT, 9), op("m5", "gone4", 5), op("m6", "m5", 6), op("m2", "gone1", 2)];
  eq(read(ops), "m2 m5 m6 new");
  eq(read([...ops].reverse()), "m2 m5 m6 new");
});

await test("a parent that arrives late takes its place", () => {
  eq(read([op("c", "b"), op("b", "a"), op("a", ROOT)]), "a b c");
});

await test("a 200,000-message chain doesn't overflow the stack", () => {
  const s = createSurface();
  for (let i = 1; i <= 200_000; i++) s.apply(op(`s:${i}`, i > 1 ? `s:${i - 1}` : ROOT));
  eq(s.entries().length, 200_000);
});

await test("stored history shows on connect, newest first, with no relay", async () => {
  const { c, updates, pending } = reader(chat(1, 1500));
  c.connect();
  eq(updates.length, 1, "one update before connect() returned:");
  eq(updates[0].map((e) => e.value), Array.from({ length: 60 }, (_, i) => `m${1441 + i}`));
  eq(pending[0], true);
  await until("the rest", () => !c.historyPending);
  const last = updates[updates.length - 1];
  eq([last.length, last[0].value, last[1499].value], [1500, "m1", "m1500"]);
  eq(pending[pending.length - 1], false, "last update isn't pending:");
  if (updates.length > 8) throw new Error(`too many redraws: ${updates.length}`);
  for (const u of updates) eq(u.map((e) => e.value), last.slice(1500 - u.length).map((e) => e.value), "unbroken run:");
  c.close();
});

await test("sending during the backfill keeps order and loses nothing", async () => {
  const { c, updates } = reader(chat(1, 1500));
  c.connect();
  c.send("hello");
  eq(updates[1][updates[1].length - 1].value, "hello");
  await until("the rest", () => !c.historyPending);
  const last = updates[updates.length - 1];
  eq([last.length, last[0].value, last[1500].value], [1501, "m1", "hello"]);
  c.close();
});

await test("leaving stops the background work", async () => {
  const { c, updates } = reader(chat(1, 1500));
  c.connect();
  c.close();
  const n = updates.length;
  await new Promise((r) => setTimeout(r, 100));
  eq(updates.length, n);
});

await test("a forged message is blanked, not fatal", () => {
  const ops = chat(1, 3);
  ops[1] = { ...ops[1], value: roomCrypto("other", "r").enc("evil") };
  const { c, updates } = reader(ops);
  c.connect();
  eq(updates[0].map((e) => e.value), ["m1", "", "m3"]);
  c.close();
});

await test("the relay fills in what a trimmed archive lacks", async () => {
  const relay = await startRelay({ port: 0, authToken: deriveAuthToken(KEY) });
  const url = `ws://localhost:${relay.port}`;
  const full = reader(chat(1, 300), url);
  full.c.connect();
  const probe = reader([], url);
  await until("relay seeded", () => full.c.participants.length === 1);
  probe.c.connect();
  await until("probe caught up", () => probe.c.entries().length === 300);
  const trimmed = reader(chat(250, 300), url);
  trimmed.c.connect();
  eq(trimmed.updates[0].length, 51, "shown from the archive:");
  await until("caught up", () => trimmed.updates[trimmed.updates.length - 1].length === 300);
  eq(trimmed.c.entries().map((e) => e.id), full.c.entries().map((e) => e.id), "same order everywhere:");
  for (const r of [full, probe, trimmed]) r.c.close();
  await relay.close();
});

await test("without progressive, an update still carries the whole room", () => {
  const { c, updates } = reader(chat(1, 200));
  c.progressive = false;
  c.connect();
  eq(updates.length, 0, "no update before the relay answers:");
  c.send("x");
  eq(updates[0].length, 201);
  c.close();
});

await test("a saved key opens the room without deriving it again", () => {
  const saved = exportRoomKey("s1");
  const sealed = roomCrypto("s1", "r").enc("hi");
  eq(importRoomKey("s1-restored", saved), true);
  eq(roomCrypto("s1-restored", "r").dec(sealed), "hi", "the imported value is what's used:");
  eq([importRoomKey("bad", "not base64!"), importRoomKey("bad", "AAAA")], [false, false]);
});

console.log(`\n${passed} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);
