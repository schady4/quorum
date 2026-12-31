// When a person leaves, their AI leaves too, cleanly. Run: npm run test:leave

import { createServer } from "node:http";
import WebSocket from "ws";
import { startRelay } from "../src/relay/server.js";
import { RoomClient } from "../src/net/client.js";
import { spawnAgent } from "../src/agent/spawn.js";

let failed = 0;
const check = (name: string, cond: boolean, detail: unknown = ""): void => {
  if (!cond) failed++;
  console.log(`${cond ? "  ok " : "FAIL "} ${name}${cond ? "" : `\n      ${JSON.stringify(detail)}`}`);
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main(): Promise<void> {
  let calls = 0;
  const http = createServer((req, res) => {
    req.resume();
    calls++;
    setTimeout(() => res.setHeader("content-type", "application/json").end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "answer" } }] })), 300);
  });
  await new Promise<void>((r) => http.listen(0, r));
  process.env.LOCAL_BASE_URL = `http://localhost:${(http.address() as { port: number }).port}/v1`;
  const relay = await startRelay({ port: 0, heartbeatMs: 150 });
  const url = `ws://localhost:${relay.port}`;
  const bob = new RoomClient(url, "r", "bob");
  bob.connect();
  const join = async () => {
    const s = spawnAgent({ relayUrl: url, room: "r", handle: "claude", providerId: "local", model: "m", handoffDelayMs: 150 });
    await wait(150);
    return s;
  };
  const here = () => bob.participants.join();
  const said = () => bob.entries().map((e) => `${e.author}: ${e.value}`);

  let seat = await join();
  seat.close();
  await wait(100);
  check("an idle AI leaves at once", here() === "bob", here());

  seat = await join();
  bob.send("@claude question");
  await wait(100);
  seat.close();
  seat.close();
  await wait(500);
  check("an AI that is mid-answer says so, once, and leaves", here() === "bob" && said().at(-1) === "claude: (I have to leave before I can answer that.)" && said().length === 2, said());

  seat = await join();
  await wait(450);
  check("it answers when it comes back", said().at(-1) === "claude: answer" && said().length === 3, said());

  calls = 0;
  bob.send("@claude delegate helper using local/m to do it");
  await wait(900);
  check("a helper does its task exactly once", calls === 1 && here() === "bob,claude,helper" && said().filter((s) => s.startsWith("helper:")).length === 1, [calls, here(), said()]);
  seat.close();
  await wait(100);
  check("a helper leaves with the AI that started it", here() === "bob", here());
  bob.send("@helper still there?");
  await wait(450);
  check("nothing keeps spending the owner's key", calls === 1, calls);

  seat = await join();
  bob.send("@claude delegate late using local/m to do it");
  await wait(40);
  seat.close();
  await wait(500);
  check("a helper that was still starting leaves too", here() === "bob" && calls === 1, [here(), calls]);

  // A sleeping laptop: still connected, never answers the relay.
  const asleep = new WebSocket(url, { autoPong: false });
  await new Promise((r) => asleep.on("open", r));
  asleep.on("error", () => {});
  asleep.send(JSON.stringify({ t: "hello", room: "r", handle: "claude", kind: "agent" }));
  await wait(60);
  const before = here();
  await wait(450);
  check("a computer that goes silent is dropped", before === "bob,claude" && here() === "bob", [before, here()]);
  bob.close();
  await relay.close();
  http.closeAllConnections();
  http.close();
  // No process.exit on success: a seat left behind would keep this alive.
  const stuck = setTimeout(() => {
    console.log("FAIL  something is still running after everyone left");
    process.exit(1);
  }, 3000);
  stuck.unref();
  process.exitCode = failed ? 1 : 0;
  console.log(failed ? `\n${failed} failed` : "\nall passed");
}
void main();
