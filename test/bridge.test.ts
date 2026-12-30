// Slack bridge engine — parsed commands, crash-safe cursors, and the core
// relay: per-user identity inbound, no echo-back, banner + ordered outbound,
// `/quorum` dispatch (incl. the key refusal), and graceful shutdown. All with
// fakes — no live workspace. test/bridge-live.test.ts covers the same engine on a
// real relay. Run: npm run test:bridge

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Entry } from "../src/core/crdt.js";
import { parseQuorumCommand } from "../src/bridge/slack/commands.js";
import { CursorStore } from "../src/bridge/slack/cursors.js";
import { SlackBridge, UndeliverableError, defaultHandleFor, type BridgeOptions, type RoomSeat, type SlackGateway } from "../src/bridge/slack/core.js";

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
function ok(cond: boolean, msg: string): void {
  if (!cond) throw new Error(msg);
}
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

// --- Fakes ------------------------------------------------------------------

let _eid = 0;
/** A shared converged room: every seat reads the same log and is notified on
 *  every append — the CRDT convergence property, modeled minimally. */
class FakeRoom {
  entries: Entry[] = [];
  seats: FakeSeat[] = [];
  /** Handles held by someone else, which the relay refuses to seat. */
  taken = new Set<string>();
  push(author: string, value: string, site = `native-${author}`): void {
    this.entries.push({ id: `${site}:${++_eid}`, value, author, ts: Date.now() });
    for (const s of this.seats) s.fireUpdate();
  }
  setPresence(p: string[]): void {
    for (const s of this.seats) {
      s.participants = p;
      s.firePresence(p);
    }
  }
}
class FakeSeat implements RoomSeat {
  readonly clientId = `seat-${++_eid}`;
  private denials: Array<(reason: string) => void> = [];
  participants: string[] = [];
  agents: string[] = [];
  closed = false;
  forks: string[][] = [];
  sets: Array<[string, string, string]> = [];
  merges: Array<[string, string]> = [];
  private ups: Array<(e: Entry[]) => void> = [];
  private pres: Array<(p: string[]) => void> = [];
  constructor(
    private readonly room: FakeRoom,
    readonly handle: string,
    readonly kind: "human" | "agent",
  ) {
    room.seats.push(this);
  }
  connect(): void {
    if (this.room.taken.has(this.handle)) return this.deny();
    this.fireUpdate(); // stand-in for the relay's welcome → first update
  }
  deny(): void {
    for (const f of this.denials) f(`handle "${this.handle}" is already in use in this room`);
  }
  close(): void {
    this.closed = true;
  }
  send(text: string): void {
    this.room.push(this.handle, text, this.clientId);
  }
  fork(branches: string[]): void {
    this.forks.push(branches);
  }
  setDecision(branch: string, key: string, value: string): void {
    this.sets.push([branch, key, value]);
  }
  async merge(a: string, b: string): Promise<{ conflicts: number; arbitrated: boolean }> {
    this.merges.push([a, b]);
    return { conflicts: 0, arbitrated: false };
  }
  entries(): Entry[] {
    return this.room.entries;
  }
  on(event: "update" | "presence" | "denied", fn: any): unknown {
    if (event === "update") this.ups.push(fn);
    else if (event === "denied") this.denials.push(fn);
    else this.pres.push(fn);
    return this;
  }
  fireUpdate(): void {
    for (const f of this.ups) f(this.room.entries);
  }
  firePresence(p: string[]): void {
    for (const f of this.pres) f(p);
  }
}

interface Posted {
  text: string;
  username?: string;
  quorumOp?: string;
}
class FakeGateway implements SlackGateway {
  posts: Posted[] = [];
  failWith: Error | null = null;
  async post(msg: Posted): Promise<string> {
    if (this.failWith) throw this.failWith;
    this.posts.push(msg);
    return `${Date.now()}.${this.posts.length}`;
  }
  texts(): string[] {
    return this.posts.map((p) => p.text);
  }
}

function harness(opts: { seatAgent?: BridgeOptions["seatAgent"]; announcePresence?: boolean; room?: FakeRoom; dir?: string } = {}) {
  const room = opts.room ?? new FakeRoom();
  const gateway = new FakeGateway();
  const dir = opts.dir ?? mkdtempSync(join(tmpdir(), "qbridge-"));
  const cursors = new CursorStore(join(dir, "cursors.json"));
  const seats: FakeSeat[] = [];
  const bridge = new SlackBridge({
    gateway,
    cursors,
    room: "lobby",
    channel: "general",
    announcePresence: opts.announcePresence,
    retryMs: 5,
    seatAgent: opts.seatAgent as any,
    makeSeat: (handle, kind) => {
      const s = new FakeSeat(room, handle, kind);
      seats.push(s);
      return s;
    },
  });
  return { room, gateway, cursors, bridge, seats, dir };
}

// --- 1. Command grammar -----------------------------------------------------

await test("parse: /quorum key … is REFUSED (secrets never traverse Slack)", () => {
  const c = parseQuorumCommand("key set hunter2");
  ok(c.kind === "refused", `expected refused, got ${c.kind}`);
});
await test("parse: fork / set / merge / status / agent", () => {
  ok(parseQuorumCommand("fork A B").kind === "fork", "fork");
  const set = parseQuorumCommand("set A owner alice");
  ok(set.kind === "set" && set.value === "alice", "set value");
  ok(parseQuorumCommand("merge A B").kind === "merge", "merge");
  ok(parseQuorumCommand("status").kind === "status", "status");
  const a = parseQuorumCommand("agent claude --provider anthropic --model x");
  ok(a.kind === "agent" && a.provider === "anthropic" && a.model === "x", "agent flags");
});
await test("parse: empty shows help; garbage is a friendly error", () => {
  ok(parseQuorumCommand("").kind === "help", "empty→help");
  ok(parseQuorumCommand("wat").kind === "error", "unknown→error");
  ok(parseQuorumCommand("fork A").kind === "error", "missing arg→error");
});

// --- 2. Cursors (crash-safe idempotency) ------------------------------------

function cursorFile(): string {
  return join(mkdtempSync(join(tmpdir(), "qcur-")), "c.json");
}
await test("cursors: an older ts is not mistaken for a relayed one", () => {
  const c = new CursorStore(cursorFile());
  c.markInbound("100.000200");
  ok(c.hasSeen("100.000200"), "seen after mark");
  ok(!c.hasSeen("100.000100"), "an older message that was never relayed is still new");
});
await test("cursors: state survives a reload", () => {
  const path = cursorFile();
  const c = new CursorStore(path);
  c.link(["a:3", "weird"]);
  c.markLinkedAt("100.000000");
  c.markInbound("1000.000200");
  c.ownSite("mine");
  const c2 = new CursorStore(path);
  ok(c2.linked && c2.hasSeen("1000.000200"), "inbound state");
  ok(c2.hasPosted("a:2") && c2.hasPosted("weird") && !c2.hasPosted("a:4"), "outbound state");
  ok(c2.hasPosted("mine:999999"), "own sites stay own");
  ok(c2.resumeFrom === "700.000200", `overlaps the last message, got ${c2.resumeFrom}`);
});
await test("cursors: history is never read from before the link", () => {
  const c = new CursorStore(cursorFile());
  ok(c.resumeFrom === null, "nothing to resume on a first run");
  c.markLinkedAt("100.000000");
  c.markInbound("150.000000");
  ok(c.resumeFrom === "100.000000", "clamped to the link time");
});
await test("cursors: when the list overflows, only the oldest collapse (numerically)", () => {
  const c = new CursorStore(cursorFile());
  for (let i = 0; i < 514; i++) c.markInbound(`${998 + i}.000000`);
  ok(c.hasSeen("999.000000") && c.hasSeen("998.500000"), "at or below the floor");
  ok(!c.hasSeen("1000.500000"), "above the floor stays exact");
});
await test("cursors: a corrupt file starts fresh", () => {
  const path = cursorFile();
  writeFileSync(path, "{oops");
  ok(!new CursorStore(path).linked, "treated as a fresh link");
});

// --- 3. Inbound: Slack → Quorum, per-user identity, dedup -------------------

await test("inbound: a Slack user is seated as a handle; message lands authored as them", async () => {
  const h = harness();
  h.bridge.start();
  await tick();
  h.bridge.onSlackMessage({ userId: "U1", userName: "Ada Lovelace", text: "hello room", ts: "10.0001" });
  await tick();
  const mine = h.room.entries.filter((e) => e.value === "hello room");
  ok(mine.length === 1, "message reached the room exactly once");
  ok(mine[0].author === "ada-lovelace", `authored as slug handle, got ${mine[0].author}`);
});
await test("inbound: a redelivered ts is dropped (exactly-once)", async () => {
  const h = harness();
  h.bridge.start();
  await tick();
  h.bridge.onSlackMessage({ userId: "U1", userName: "Ada", text: "twice?", ts: "11.0001" });
  h.bridge.onSlackMessage({ userId: "U1", userName: "Ada", text: "twice?", ts: "11.0001" });
  await tick();
  ok(h.room.entries.filter((e) => e.value === "twice?").length === 1, "duplicate ts relayed only once");
});

// --- 4. Outbound: Quorum → Slack, banner, no echo-back ----------------------

await test("outbound: a native message is posted to Slack with author + quorumOp", async () => {
  const h = harness();
  h.bridge.start();
  await tick(); // seed + banner
  h.room.push("ada", "from the terminal");
  await tick();
  const relayed = h.gateway.posts.find((p) => p.text === "from the terminal");
  ok(!!relayed, "native message was relayed to Slack");
  ok(relayed!.username === "ada", "carried the author as username");
  ok(!!relayed!.quorumOp, "stamped a quorumOp for outbound idempotency");
});
await test("outbound: the first view is a banner, not a backlog dump", async () => {
  const h = harness();
  h.room.push("ada", "old history 1");
  h.room.push("ada", "old history 2");
  h.bridge.start();
  await tick();
  ok(h.gateway.posts.length === 1 && /bridged to Quorum room/.test(h.gateway.posts[0].text), "only a banner, history seeded as posted");
});
await test("outbound: a Slack-origin message is NOT echoed back to Slack", async () => {
  const h = harness();
  h.bridge.start();
  await tick();
  const before = h.gateway.posts.length;
  h.bridge.onSlackMessage({ userId: "U9", userName: "Grace", text: "no loop please", ts: "20.0001" });
  await tick();
  ok(!h.gateway.texts().includes("no loop please"), "must not post a Slack-authored message back into Slack");
  ok(h.gateway.posts.length === before, "no new Slack posts from a Slack-origin message");
});

// --- Nothing lost, nothing repeated -----------------------------------------

await test("inbound: messages handled out of order all arrive", async () => {
  const h = harness();
  void h.bridge.start();
  await tick();
  await h.bridge.onSlackMessage({ userId: "U2", userName: "Bob", text: "later", ts: "200.2" });
  await h.bridge.onSlackMessage({ userId: "U1", userName: "Al", text: "earlier", ts: "200.1" });
  ok(h.room.entries.some((e) => e.value === "earlier"), "the older message was relayed too");
});
await test("inbound: messages sent before the room is joined wait, in order", async () => {
  const h = harness();
  void h.bridge.onSlackMessage({ userId: "U1", userName: "Al", text: "live", ts: "2.0" });
  await h.bridge.start({ postedOps: [], missed: [{ userId: "U1", userName: "Al", text: "missed", ts: "1.0" }] });
  await tick();
  ok(h.room.entries.map((e) => e.value).join() === "missed,live", h.room.entries.map((e) => e.value).join());
});
await test("restart: posts what the room said meanwhile, and nothing twice", async () => {
  const a = harness();
  a.room.push("ada", "before the link");
  void a.bridge.start();
  await tick();
  a.room.push("ada", "seen live");
  await a.bridge.onSlackMessage({ userId: "U1", userName: "Bob", text: "from slack", ts: "1.0" });
  await tick();
  a.room.seats = []; // killed: no shutdown
  a.room.push("ada", "while down 1");
  a.room.push("ada", "while down 2");

  const b = harness({ room: a.room, dir: a.dir });
  void b.bridge.start({ postedOps: [], missed: [{ userId: "U1", userName: "Bob", text: "from slack", ts: "1.0" }] });
  await tick();
  ok(b.gateway.texts().slice(1).join() === "while down 1,while down 2", b.gateway.texts().join());
  ok(b.room.entries.filter((e) => e.value === "from slack").length === 1, "Slack message not relayed twice");
});
await test("restart: a post Slack got just before a crash is not repeated", async () => {
  const a = harness();
  void a.bridge.start();
  await tick();
  a.room.seats = [];
  a.room.push("ada", "posted, then crashed");
  const b = harness({ room: a.room, dir: a.dir });
  void b.bridge.start({ postedOps: [a.room.entries[0].id], missed: [] });
  await tick();
  ok(b.gateway.posts.length === 1, "only the banner");
});
await test("names: a room member is still relayed when a Slack user shares their name", async () => {
  const h = harness();
  h.room.taken.add("ada");
  void h.bridge.start();
  await tick();
  await h.bridge.onSlackMessage({ userId: "U1", userName: "Ada", text: "from slack", ts: "1.0" });
  h.room.push("ada", "from the room");
  await tick();
  const mine = h.room.entries.find((e) => e.value === "from slack");
  ok(mine?.author === "ada-slack", `seated under a free handle, got ${mine?.author}`);
  ok(h.gateway.texts().includes("from the room"), "the room member reached Slack");
  ok(!h.gateway.texts().includes("from slack"), "no echo");
});
await test("names: two Slack users with one name get their own handles", async () => {
  const h = harness();
  void h.bridge.start();
  await tick();
  await h.bridge.onSlackMessage({ userId: "U1", userName: "Ada", text: "one", ts: "1.0" });
  h.room.taken.add("ada");
  await h.bridge.onSlackMessage({ userId: "U2", userName: "Ada", text: "two", ts: "2.0" });
  ok(h.room.entries.map((e) => e.author).join() === "ada,ada-slack", h.room.entries.map((e) => e.author).join());
});
await test("names: seats refused on a later reconnect are replaced", async () => {
  const h = harness();
  void h.bridge.start();
  await tick();
  await h.bridge.onSlackMessage({ userId: "U1", userName: "Ada", text: "one", ts: "1.0" });
  h.room.taken = new Set(["ada", "slack-bridge"]);
  for (const s of [...h.seats]) s.deny();
  await tick();
  await h.bridge.onSlackMessage({ userId: "U1", userName: "Ada", text: "two", ts: "2.0" });
  h.room.push("bob", "still heard");
  await tick();
  ok(h.room.entries.find((e) => e.value === "two")?.author === "ada-slack", "user reseated");
  ok(h.gateway.texts().filter((t) => t === "still heard").length === 1, "control seat rejoined and relays once");
});
await test("outbound: a failed post is retried without a new message", async () => {
  const h = harness();
  void h.bridge.start();
  await tick();
  h.gateway.failWith = new Error("slack is down");
  h.room.push("ada", "one");
  h.room.push("ada", "two");
  await tick();
  h.gateway.failWith = null;
  await new Promise((r) => setTimeout(r, 40));
  ok(h.gateway.texts().slice(1).join() === "one,two", h.gateway.texts().join());
});
await test("outbound: a message Slack can never accept doesn't block the rest", async () => {
  const h = harness();
  void h.bridge.start();
  await tick();
  h.gateway.failWith = new UndeliverableError("msg_too_long");
  h.room.push("ada", "huge");
  await tick();
  h.gateway.failWith = null;
  h.room.push("ada", "   ");
  h.room.push("ada", "next");
  await tick();
  ok(h.gateway.texts().slice(1).join() === "next", h.gateway.texts().join());
});

// --- 5. Command dispatch ----------------------------------------------------

async function runCmd(bridge: SlackBridge, text: string): Promise<{ text: string; inChannel: boolean }[]> {
  const replies: { text: string; inChannel: boolean }[] = [];
  await bridge.onSlackCommand({ userId: "U1", text }, async (m) => {
    replies.push(m);
  });
  return replies;
}
await test("command: fork/set/merge drive the control seat and reply in-channel", async () => {
  const h = harness();
  h.bridge.start();
  await tick();
  const control = h.seats[0]; // the bridge's own control seat is made first
  const fr = await runCmd(h.bridge, "fork A B");
  ok(control.forks.length === 1 && fr[0].inChannel, "fork issued + in-channel reply");
  await runCmd(h.bridge, "set A owner alice");
  ok(control.sets.length === 1 && control.sets[0][2] === "alice", "set issued");
  const mr = await runCmd(h.bridge, "merge A B");
  ok(control.merges.length === 1 && /merged/.test(mr[0].text), "merge issued");
});
await test("command: /quorum key is refused ephemerally", async () => {
  const h = harness();
  h.bridge.start();
  await tick();
  const r = await runCmd(h.bridge, "key hunter2");
  ok(r.length === 1 && !r[0].inChannel && /never go through Slack|Keys/i.test(r[0].text), "refused, ephemeral");
});
await test("command: agent seats via host creds when configured; refused otherwise", async () => {
  const disposed: string[] = [];
  const withAgent = harness({
    seatAgent: async ({ handle }) => {
      return () => disposed.push(handle);
    },
  });
  withAgent.bridge.start();
  await tick();
  const r = await runCmd(withAgent.bridge, "agent claude --provider anthropic");
  ok(/seated/.test(r[0].text) && r[0].inChannel, "seated + announced in-channel");
  await withAgent.bridge.shutdown();
  ok(disposed.includes("claude"), "shutdown disposed the seated agent");

  const noAgent = harness();
  noAgent.bridge.start();
  await tick();
  const r2 = await runCmd(noAgent.bridge, "agent claude");
  ok(!r2[0].inChannel && /no AI seating configured/i.test(r2[0].text), "refused when host has no seating");
});

await test("command: works or explains itself before the room is joined and on a bad merge", async () => {
  const h = harness();
  ok(/still connecting/.test((await runCmd(h.bridge, "status"))[0].text), "not connected yet");
  void h.bridge.start();
  await tick();
  h.seats[0].merge = async () => {
    throw new Error("both branches must exist");
  };
  ok(/couldn't merge/.test((await runCmd(h.bridge, "merge A B"))[0].text), "merge failure is reported");
});
await test("command: seating the same agent twice is refused", async () => {
  let seated = 0;
  const h = harness({ seatAgent: async () => (seated++, () => {}) });
  void h.bridge.start();
  await tick();
  await runCmd(h.bridge, "agent claude");
  const r = await runCmd(h.bridge, "agent claude");
  ok(seated === 1 && /already seated/.test(r[0].text), "second one refused");
});

// --- 6. Shutdown ------------------------------------------------------------

await test("shutdown: announces offline and closes seats", async () => {
  const h = harness();
  h.bridge.start();
  await tick();
  h.bridge.onSlackMessage({ userId: "U1", userName: "Ada", text: "hi", ts: "30.0001" });
  await tick();
  await h.bridge.shutdown();
  ok(/offline/i.test(h.gateway.texts().join("\n")), "posted an offline notice");
  ok(h.seats.every((s) => s.closed), "every seat was closed");
});

// --- misc -------------------------------------------------------------------

await test("defaultHandleFor: slugs names, falls back to an id", () => {
  ok(defaultHandleFor({ id: "U1", name: "Ada Lovelace" }) === "ada-lovelace", "slug");
  ok(defaultHandleFor({ id: "U2", name: "" }) === "slack-U2", "fallback to id");
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
