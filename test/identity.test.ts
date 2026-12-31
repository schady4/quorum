// Who someone is, apart from their name: proven once on joining, the same under
// any name, and no use to anyone who copies it. Run: npm run test:identity

import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { startRelay } from "../src/relay/server.js";
import { MemoryRelayStore } from "../src/relay/store.js";
import { RoomClient } from "../src/net/client.js";
import { checkProof, identityFrom, joinProof, newIdentitySecret, personId } from "../src/net/identity.js";
import { roomIdentity } from "../src/config/identity.js";
import { readChat } from "../src/core/chat.js";

let passed = 0;
const failures: string[] = [];
const check = (name: string, cond: boolean, detail: unknown = ""): void => {
  if (cond) passed++;
  else failures.push(name);
  console.log(`${cond ? "  ok " : "FAIL "} ${name}${cond || !detail ? "" : `\n      ${JSON.stringify(detail)}`}`);
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const op = (id: string, author: string, value: string, extra = {}) => ({ t: "op", op: { type: "insert", id, after: "ROOT", value, author, ...extra } });

async function raw(url: string, hello: object, then?: (got: any, send: (m: object) => void) => void) {
  const ws = new WebSocket(url);
  const got: any[] = [];
  const send = (m: object) => ws.send(JSON.stringify(m));
  ws.on("message", (d) => { const m = JSON.parse(d.toString()); got.push(m); then?.(m, send); });
  await new Promise((r) => ws.on("open", r));
  send({ t: "hello", room: "r", ...hello });
  await wait(80);
  return { ws, got, send };
}

async function main(): Promise<void> {
  const store = new MemoryRelayStore();
  const relay = await startRelay({ port: 0, store, maxOpsPerRoom: 50 });
  const url = `ws://localhost:${relay.port}`;
  const secret = newIdentitySecret();
  const me = identityFrom(secret);
  check("an id is a UUID, and the same key always gives the same one", /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(me.id) && identityFrom(secret).id === me.id && personId(me.publicKey) === me.id);

  const join1 = async (handle: string, id?: string): Promise<RoomClient> => {
    const c = new RoomClient(url, "r", handle);
    c.identity = id;
    c.connect();
    c.send(`hi from ${handle}`); // before the relay has let us in
    await wait(150);
    return c;
  };
  const watcher = new RoomClient(url, "r", "watcher");
  watcher.connect();
  await wait(100);
  const ada = await join1("ada", secret);
  ada.send("first");
  await wait(80);
  const seen = () => watcher.entries();
  const find = (v: string) => seen().find((e) => e.value === v)!;
  check("the room sees who sent it", find("first").who === me.id && watcher.ids.ada === me.id && ada.personId === me.id, find("first"));
  check("someone without an id still joins and talks", ada.participants.includes("watcher") && watcher.ids.watcher === undefined);
  const firstId = find("first").id;
  ada.close();
  await wait(80);

  // A new name, the same person.
  const renamed = await join1("captain", secret);
  renamed.send(`quorum/edit${JSON.stringify({ target: firstId, text: "first, fixed" })}`);
  await wait(80);
  check("a new name keeps the same id", watcher.ids.captain === me.id);
  check("you can still edit what you sent under your old name", readChat(seen()).find((m) => m.id === firstId)?.text === "first, fixed");

  // A different person takes the old name.
  const other = await join1("ada", newIdentitySecret());
  check("whoever takes the old name has another id", watcher.ids.ada !== undefined && watcher.ids.ada !== me.id);
  other.send(`quorum/edit${JSON.stringify({ target: firstId, text: "hacked" })}`);
  other.send(`quorum/del${JSON.stringify({ target: firstId })}`);
  await wait(80);
  check("and can't edit or delete what the first one sent", readChat(seen()).find((m) => m.id === firstId)?.text === "first, fixed");
  const target = firstId;
  renamed.send(`quorum/react${JSON.stringify({ target, emoji: "👍" })}`);
  other.send(`quorum/react${JSON.stringify({ target, emoji: "👍", remove: true })}`);
  await wait(80);
  check("nor take back their reaction", readChat(seen(), { forPeople: true }).find((m) => m.id === target)?.reactions?.[0]?.by.join() === "captain");

  // Copying an id, a public key, or an old answer.
  const noProof = await raw(url, { handle: "copycat", person: me.publicKey });
  check("knowing someone's public key isn't enough to join as them", noProof.got.length === 1 && noProof.got[0].t === "challenge", noProof.got);
  noProof.send({ t: "prove", sig: identityFrom(newIdentitySecret()).sign(joinProof("r", "copycat", noProof.got[0].nonce)) });
  await wait(60);
  check("a wrong signature is refused", noProof.got[1]?.t === "denied");
  const replay = await raw(url, { handle: "replayer", person: me.publicKey }, (m, send) => { if (m.t === "challenge") send({ t: "prove", sig: me.sign(joinProof("r", "replayer", "an-old-nonce")) }); });
  check("an old signature is refused", replay.got.some((m) => m.t === "denied"));
  const elsewhere = me.sign(joinProof("other-room", "x", "n"));
  check("a signature for one room doesn't work in another", !checkProof(me.publicKey, joinProof("r", "x", "n"), elsewhere));

  const guest = await raw(url, { handle: "guest" });
  guest.send(op("g:1", "guest", "claimed", { who: me.id }));
  guest.send(op("g:2", "captain", "in their name", { who: me.id }));
  await wait(80);
  check("claiming someone's id on a message drops it and shows the sender", find("claimed").who === undefined && find("claimed").via === "guest" && find("in their name").who === undefined && find("in their name").via === "guest", [find("claimed"), find("in their name")]);
  for (const person of ["", "nonsense", "A".repeat(43) + "!", "x".repeat(5000), 7, null]) {
    const g = await raw(url, { handle: `odd${String(person).slice(0, 3)}`, person });
    check(`a broken key (${String(person).slice(0, 8)}) joins without an id`, g.got[0]?.t === "welcome" && Object.keys(g.got[0].ids).every((h) => !h.startsWith("odd")));
    g.ws.close();
  }

  // The id outlives the relay restarting and its history being trimmed.
  for (const c of [watcher, renamed, other]) c.close();
  guest.ws.close();
  await wait(120);
  await relay.close();
  const again = await startRelay({ port: 0, store, maxOpsPerRoom: 50 });
  const back = new RoomClient(`ws://localhost:${again.port}`, "r", "captain");
  back.identity = secret;
  back.connect();
  await wait(150);
  check("history keeps its ids after a restart and a trim", back.entries().find((e) => e.id === firstId)?.who === me.id && back.personId === me.id);
  back.close();
  await again.close();

  // Anything sent before the relay's first answer is still yours on your own copy.
  const early = await startRelay({ port: 0 });
  const quick = new RoomClient(`ws://localhost:${early.port}`, "r", "quick");
  quick.identity = newIdentitySecret();
  quick.connect();
  quick.once("open", () => quick.send("straight away"));
  const reader = new RoomClient(`ws://localhost:${early.port}`, "r", "reader");
  reader.connect();
  await wait(150);
  check("a message sent as you connect carries your id everywhere", quick.entries()[0]?.who === quick.personId && reader.entries()[0]?.who === quick.personId, [quick.entries(), reader.entries()]);
  quick.close(); reader.close(); await early.close();

  // An older relay passes on whatever it's given.
  const { WebSocketServer } = await import("ws");
  const old = new WebSocketServer({ port: 0 });
  old.on("connection", (ws) => ws.on("message", (d) => {
    if (JSON.parse(d.toString()).t === "hello") ws.send(JSON.stringify({ t: "welcome", room: "r", participants: ["x"], agents: [], ops: [op("z:1", "eve", "trust me", { who: me.id }).op], ledgerOps: [], checkpointOps: [] }));
  }));
  await wait(30);
  const onOld = new RoomClient(`ws://localhost:${(old.address() as { port: number }).port}`, "r", "x");
  onOld.identity = secret;
  onOld.connect();
  await wait(120);
  onOld.send("plain");
  check("with an older relay, joining works and ids are ignored", onOld.entries().length === 2 && onOld.entries().every((e) => e.who === undefined), onOld.entries());
  onOld.close();
  old.close();

  const dir = mkdtempSync(join(tmpdir(), "quorum-id-"));
  process.env.QUORUM_CONFIG_DIR = dir;
  const a = roomIdentity("ws://h", "a");
  check("a computer keeps one identity per room", !!a && roomIdentity("ws://h/", "a") === a && roomIdentity("ws://h", "b") !== a && roomIdentity("ws://other", "a") !== a);
  const file = join(dir, "identities.json");
  check("saved so only you can read it", (statSync(file).mode & 0o777) === 0o600);
  writeFileSync(file, "{broken");
  check("a damaged file isn't overwritten", roomIdentity("ws://h", "a") === undefined && readFileSync(file, "utf8") === "{broken");

  console.log(`\n${passed} passed, ${failures.length} failed`);
  process.exit(failures.length ? 1 : 0);
}
void main();
