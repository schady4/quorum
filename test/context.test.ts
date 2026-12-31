// What an AI gets to read: the latest messages, older ones only by looking them
// up, and never a message that was deleted. Run: npm run test:context

import { createServer } from "node:http";
import { readChat } from "../src/core/chat.js";
import type { Entry } from "../src/core/crdt.js";
import { OlderMessages } from "../src/agent/history.js";
import { createDelegateResponder, createModelResponder } from "../src/agent/responder.js";

const failures: string[] = [];
let passed = 0;
function check(name: string, ok: boolean, got?: unknown): void {
  if (ok) passed++;
  else failures.push(name);
  console.log(ok ? `  ok  ${name}` : `FAIL  ${name}${got === undefined ? "" : `\n      got ${JSON.stringify(got)?.slice(0, 900)}`}`);
}

const DAY = 86_400_000;
const start = new Date(2026, 0, 1, 12).getTime();
const say = (id: string, author: string, value: string, more: Partial<Entry> = {}): Entry => ({ id, author, value, ...more });

// --- the log as people see it -------------------------------------------------
const log = readChat([
  say("1", "ada", "the code is 1234"),
  say("2", "ada", "lunch at noon"),
  say("3", "bob", 'quorum/del{"target":"2"}'),
  say("4", "ada", 'quorum/del{"target":"1"}'),
  say("5", "ada", 'quorum/edit{"target":"2","text":"lunch at one"}'),
  say("6", "bob", 'quorum/reply{"to":"2","text":"works for me"}'),
  say("7", "bob", 'quorum/reply{"to":"1","text":"got it"}'),
  say("8", "bob", 'quorum/react{"target":"2","emoji":"x"}'),
  say("9", "bob", 'quorum/attach{"kind":"image","uri":"data:AAAA"}'),
  say("10", "bob", 'quorum/profile{"blobId":"","mime":""}'),
  say("11", "ada", 'quorum/del{"target":"6"}', { via: "bob" }),
  say("12", "bob", "quorum/reply is a marker"),
]);
check("a deleted message is gone, even from quotes", !JSON.stringify(log).includes("1234"), log);
check("only its author can delete or edit a message", log[0]?.text === "lunch at one" && log.some((m) => m.id === "6"), log);
check("a reply carries what it answers", log[1]?.replyTo?.text === "lunch at one" && log[1].replyTo.author === "ada", log[1]);
check("reactions, photos and profiles are left out, ordinary text isn't", log.map((m) => m.id).join() === "2,6,7,12", log);

// --- looking things up ----------------------------------------------------------
const old = Array.from({ length: 100 }, (_, i) => ({ id: `${i}`, author: i % 2 ? "bob" : "ada", text: i === 50 ? "We decided to launch in Lisbon" : `note ${i}`, ts: start + i * DAY }));
const older = () => new OlderMessages(old, new Date(2026, 5, 1));
const found = older().call({ words: "what did we decide about the launch" });
check("a search finds the message and what was said around it", found.content.includes("Lisbon") && found.content.includes("note 48") && found.content.includes("note 52") && !found.content.includes("note 53"), found);
const dated = older().call({ from_date: "2026-01-03", to_date: "2026-01-04" });
check("dates cover whole days", dated.content.split("\n").length === 2 && dated.content.includes("note 2") && dated.content.includes("note 3"), dated);
const back = older().call({});
check("with no filter it reads back from the latest, a page at a time", back.content.includes("note 99") && back.content.includes("60 more") && !back.content.includes("note 59\""), back);
check("the next page carries on", older().call({ skip: 40 }).content.includes("note 59\""));
check("one person's messages", !older().call({ from_person: "@Ada" }).content.includes('"bob"'));
check("a bad date is an error, not a crash", older().call({ from_date: "Monday" }).isError === true && older().call(null).isError !== true);
check("no match says so", older().call({ words: "zebra" }).content === "No messages match.");
check("the model is told what day it is", older().spec.description.includes("Monday 2026-06-01"), older().spec.description);
const greedy = older();
for (let i = 0; i < 4; i++) greedy.call({});
check("searching is limited in each reply", greedy.call({}).isError === true);

// --- what a model is sent -------------------------------------------------------
let bodies: any[] = [];
let mode: "plain" | "search" | "no tools" = "plain";
const http = createServer((req, res) => {
  let raw = "";
  req.on("data", (d) => (raw += d)).on("end", () => {
    const body = JSON.parse(raw);
    bodies.push(body);
    if (mode === "no tools" && body.tools) return void res.writeHead(400).end("this model does not support tools");
    const looked = body.messages.at(-1).role === "tool";
    const message = mode === "search" && !looked ? { content: null, tool_calls: [{ id: "1", type: "function", function: { name: body.tools[0].function.name, arguments: '{"words":"password"}' } }] } : { content: "answer" };
    res.setHeader("content-type", "application/json").end(JSON.stringify({ choices: [{ finish_reason: "stop", message }] }));
  });
});
await new Promise<void>((r) => http.listen(0, r));
process.env.LOCAL_BASE_URL = `http://localhost:${(http.address() as { port: number }).port}/v1`;
const ask = async (entries: Entry[]): Promise<string> => ((bodies = []), createModelResponder({ providerId: "local", model: "m" })(entries, "ai"));

const room = [
  say("secret", "ada", "the password is swordfish"),
  say("gone", "ada", "delete me please"),
  say("d", "ada", 'quorum/del{"target":"gone"}'),
  ...Array.from({ length: 40 }, (_, i) => say(`m${i}`, "bob", `line ${i}.`)),
  say("q", "ada", "@ai hello"),
];
check("a normal question answers from the latest messages", (await ask(room)) === "answer" && bodies.length === 1);
const sent = JSON.stringify(bodies[0].messages);
check("only the latest 24 are sent", sent.includes("line 17.") && !sent.includes("line 16.") && !sent.includes("swordfish"), sent);
check("the model is told to stay with them", bodies[0].messages[0].content.includes("only when someone asks"));
mode = "search";
const reply = await ask(room);
check("it can look further back, and the reply says so", reply === "answer\n\n[tools used: older messages]" && JSON.stringify(bodies[1].messages).includes("swordfish"), reply);
check("a deleted message can't be found", !JSON.stringify(bodies).includes("delete me please"));
mode = "no tools";
check("a model that can't use tools still answers", (await ask(room)) === "answer" && bodies.length === 2 && !bodies[1].tools);
mode = "plain";
await ask(room.slice(-5));
check("a short chat has nothing to look up", !bodies[0].tools);
bodies = [];
await createDelegateResponder({ providerId: "local", model: "m" })([...room.slice(0, 3), say("t", "ada", "@ai count them")], "ai");
check("a helper isn't sent deleted messages either", !JSON.stringify(bodies).includes("delete me please") && JSON.stringify(bodies).includes("count them"), bodies);
http.closeAllConnections();
http.close();

console.log(failures.length ? `\n${failures.length} FAILED` : `\nall ${passed} passed`);
process.exit(failures.length ? 1 : 0);
