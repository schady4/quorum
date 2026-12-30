// The Slack bridge end to end on the Quorum side: a real relay, real encrypted
// seats and the real adapter, with a stand-in for @slack/bolt and the Slack API.
// Run: npm run test:bridge-live

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSlackBridge } from "../src/bridge/slack/bolt.js";
import { RoomClient } from "../src/net/client.js";
import { deriveAuthToken } from "../src/net/crypto.js";
import { startRelay } from "../src/relay/server.js";

let passed = 0;
const failures: string[] = [];
async function test(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    failures.push(name);
    console.log(`FAIL  ${name}\n      ${err instanceof Error ? err.message : String(err)}`);
  }
}
async function until(what: string, cond: () => boolean): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for: ${what}`);
}
function eq(actual: unknown, expected: unknown): void {
  const [a, e] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (a !== e) throw new Error(`expected ${e}\n      got      ${a}`);
}

/** One Slack channel that outlives any bridge process connected to it. */
class FakeSlack {
  history: any[] = [];
  names: Record<string, string> = { U1: "Ada", U2: "Bob" };
  slowNames = new Set<string>();
  private online = true;
  private reconnected: () => void = () => {};
  private clock = 1_700_000_000;
  private handler: ((a: any) => Promise<void>) | null = null;

  private add(m: any): any {
    const full = { ts: `${++this.clock}.000100`, channel: "C1", ...m };
    this.history.push(full);
    return full;
  }
  say(user: string, text: string): void {
    const message = this.add({ user, text });
    if (this.online) void this.handler?.({ message });
  }
  drop(): void {
    this.online = false;
  }
  reconnect(): void {
    this.online = true;
    this.reconnected();
  }
  relayed(): string[] {
    return this.history.filter((m) => m.metadata).map((m) => `${m.username}: ${m.text}`);
  }
  bolt = async (): Promise<any> => {
    const slack = this;
    return {
      App: class {
        receiver = { client: { on: (_event: string, fn: () => void) => (slack.reconnected = fn) } };
        client = {
          chat: { postMessage: async (m: any) => ({ ts: slack.add({ ...m, bot_id: "B1", user: "UBOT" }).ts }) },
          users: {
            info: async ({ user }: any) => {
              if (slack.slowNames.has(user)) await new Promise((r) => setTimeout(r, 60));
              return { user: { profile: { display_name: slack.names[user] } } };
            },
          },
          conversations: {
            // Newest first and in small pages, like Slack.
            history: async ({ oldest, cursor }: any) => {
              const all = slack.history.filter((m) => Number(m.ts) >= Number(oldest)).reverse();
              const at = Number(cursor ?? 0);
              const next = at + 2 < all.length ? String(at + 2) : "";
              return { messages: all.slice(at, at + 2), response_metadata: { next_cursor: next } };
            },
          },
        };
        message(fn: any): void {
          this.fn = fn;
        }
        command(): void {}
        async start(): Promise<void> {
          slack.handler = this.fn;
        }
        async stop(): Promise<void> {
          slack.handler = null;
        }
        private fn: any;
      },
    };
  };
}

const KEY = "room-secret";
const dir = mkdtempSync(join(tmpdir(), "qbridge-live-"));
const relay = await startRelay({ port: 0, authToken: deriveAuthToken(KEY) });
const relayUrl = `ws://localhost:${relay.port}`;
const slack = new FakeSlack();
const config = (over = {}) => ({ botToken: "b", appToken: "a", channelId: "C1", relayUrl, room: "lobby", key: KEY, stateDir: join(dir, "state"), ...over });
const start = () => runSlackBridge(config(), slack.bolt);
const log = console.error;
console.error = () => {};

const ada = new RoomClient(relayUrl, "lobby", "ada", KEY);
ada.connect();
await until("ada to join", () => ada.participants.includes("ada"));
const inRoom = (): string[] => ada.entries().map((e) => `${e.author}: ${e.value}`);

ada.send("before the link");
let bridge = await start();

await test("both ways, with a Slack user who shares a room member's name", async () => {
  slack.say("U1", "hi from slack");
  await until("Slack message in the room", () => inRoom().includes("ada-slack: hi from slack"));
  ada.send("hi from the room");
  await until("room message in Slack", () => slack.relayed().length === 1);
  eq(slack.relayed(), ["ada: hi from the room"]);
});

await test("a slow name lookup neither drops nor reorders messages", async () => {
  slack.slowNames.add("U2");
  slack.say("U2", "first");
  slack.say("U1", "second");
  await until("both in the room", () => inRoom().length === 5);
  eq(inRoom().slice(-2), ["bob: first", "ada-slack: second"]);
});

await test("Slack escaping is undone inbound and applied outbound", async () => {
  slack.say("U1", "a &lt; b &amp;&amp; c");
  await until("decoded", () => inRoom().includes("ada-slack: a < b && c"));
  ada.send("<!channel> x & y");
  await until("escaped", () => slack.relayed().includes("ada: &lt;!channel&gt; x &amp; y"));
});

await test("a restart relays what both sides said meanwhile, once each", async () => {
  await bridge.stop();
  const [roomBefore, slackBefore] = [inRoom().length, slack.relayed().length];
  for (const n of [1, 2, 3]) slack.say("U2", `slack while down ${n}`);
  ada.send("room while down 1");
  ada.send("room while down 2");
  bridge = await start();
  await until("room caught up", () => inRoom().length >= roomBefore + 5);
  await until("Slack caught up", () => slack.relayed().length >= slackBefore + 2);
  await new Promise((r) => setTimeout(r, 100));
  eq(inRoom().slice(roomBefore), ["ada: room while down 1", "ada: room while down 2", "bob: slack while down 1", "bob: slack while down 2", "bob: slack while down 3"]);
  eq(slack.relayed().slice(slackBefore), ["ada: room while down 1", "ada: room while down 2"]);
});

await test("messages sent while only the Slack connection is down are recovered", async () => {
  const before = inRoom().length;
  slack.drop();
  slack.say("U2", "during the drop");
  slack.reconnect();
  slack.say("U2", "after the drop");
  await until("both", () => inRoom().length >= before + 2);
  eq(inRoom().slice(before), ["bob: during the drop", "bob: after the drop"]);
});

await test("the shared room log holds each message once", async () => {
  const ids = readFileSync(join(dir, "state", "room", "lobby.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).op.id);
  eq(ids.length, new Set(ids).size);
});

await test("a second bridge in the same room gets its own seat", async () => {
  const other = new FakeSlack();
  const second = await runSlackBridge(config({ stateDir: join(dir, "second") }), other.bolt);
  ada.send("to both channels");
  await until("both channels", () => [slack, other].every((s) => s.relayed().includes("ada: to both channels")));
  await second.stop();
});

await test("a wrong room key fails with the reason instead of hanging", async () => {
  let message = "";
  await runSlackBridge(config({ key: "wrong", stateDir: join(dir, "wrong") }), new FakeSlack().bolt).catch((e) => (message = e.message));
  eq(/wrong or missing room key/.test(message), true);
});

await bridge.stop();
ada.close();
await relay.close();
rmSync(dir, { recursive: true, force: true });
console.error = log;
console.log(`\n${passed} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);
