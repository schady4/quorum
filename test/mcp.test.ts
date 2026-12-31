// The MCP side, offline: shared folders can't be escaped, tools obey the host's
// rules whatever the model asks for, both provider formats round-trip a tool
// call, and a real MCP client can use a room over stdio. Run: npm run test:mcp

import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { startRelay } from "../src/relay/server.js";
import { deriveAuthToken } from "../src/net/crypto.js";
import { RoomClient } from "../src/net/client.js";
import { SharedFolders } from "../src/mcp/files.js";
import { ToolHost, parseToolsConfig, printable, type ToolRequest } from "../src/mcp/tools.js";
import { createModelResponder } from "../src/agent/responder.js";
import { spawnAgent } from "../src/agent/spawn.js";

let passed = 0;
const failures: string[] = [];
const check = (name: string, cond: boolean, detail: unknown = ""): void => {
  if (cond) passed++;
  else failures.push(name);
  console.log(`${cond ? "  ok " : "FAIL "} ${name}${cond || !detail ? "" : `\n      ${JSON.stringify(detail)?.slice(0, 600)}`}`);
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fails = (fn: () => unknown): string | null => {
  try {
    fn();
    return null;
  } catch (e) {
    return (e as Error).message;
  }
};

const tmp = mkdtempSync(join(tmpdir(), "quorum-mcp-"));
process.env.QUORUM_CONFIG_DIR = join(tmp, "config");
const docs = join(tmp, "docs");
mkdirSync(join(docs, "sub", ".git"), { recursive: true });
mkdirSync(join(tmp, "docs-private"));
writeFileSync(join(tmp, "docs-private", "x.md"), "OUTSIDE");
writeFileSync(join(tmp, "outside.md"), "OUTSIDE");
writeFileSync(join(docs, "plan.md"), `Launch is March 3\nkey ${"sk-ant-" + "x1".repeat(20)}\nend`);
writeFileSync(join(docs, "sub", "notes.md"), "launch notes");
writeFileSync(join(docs, "sub", ".git", "config"), "OUTSIDE");
writeFileSync(join(docs, "bin.dat"), Buffer.from([1, 0, 2]));
for (const f of [".env", ".env.local", "prod.env", "server.pem", "id_rsa", "credentials.json", "client_secret_1.json"]) writeFileSync(join(docs, f), "OUTSIDE launch");
symlinkSync(join(tmp, "outside.md"), join(docs, "link.md"));
symlinkSync(join(tmp, "docs-private"), join(docs, "linkdir"));
symlinkSync(join(docs, ".env"), join(docs, "innocent.txt"));

function folders(): void {
  const s = new SharedFolders([docs]);
  check("lists shared files, and nothing sensitive", JSON.stringify(s.list("docs")) === JSON.stringify(["docs/bin.dat", "docs/plan.md", "docs/sub/"]), s.list("docs"));
  check("reads a shared file", s.read("docs/plan.md").startsWith("Launch is March 3"));
  check("reads on from a line", s.read("docs/plan.md", 3) === "end", s.read("docs/plan.md", 3));
  check("removes keys from what it returns", !s.read("docs/plan.md").includes("sk-ant") && s.read("docs/plan.md").includes("[secret removed]"));
  const attempts = [
    "../outside.md", "docs/../outside.md", "docs/sub/../../outside.md", "docs\\..\\outside.md", join(tmp, "outside.md"), "/etc/passwd", "docs-private/x.md",
    "docs/link.md", "docs/linkdir/x.md", "docs/innocent.txt", "docs/.env", "docs/.ENV", "docs/.env.local", "docs/prod.env", "docs/server.pem", "docs/id_rsa",
    "docs/credentials.json", "docs/client_secret_1.json", "docs/sub/.git/config", "docs/plan.md\0.png", "", "nope/x",
  ];
  const leaked = attempts.filter((p) => fails(() => s.read(p)) === null);
  check(`refuses all ${attempts.length} ways out of the folder`, leaked.length === 0, leaked);
  check("refusals don't reveal what exists", fails(() => s.read("docs/link.md"))!.replace("link", "gone") === fails(() => s.read("docs/gone.md")));
  check("search covers only what is readable", JSON.stringify(s.search("LAUNCH")) === JSON.stringify(["docs/plan.md:1: Launch is March 3", "docs/sub/notes.md:1: launch notes"]), s.search("LAUNCH"));
  check("won't share the home folder, or the disk", [homedir(), "/", join(homedir(), "..")].every((f) => fails(() => new SharedFolders([f])) !== null));
  check("won't share a hidden folder", fails(() => new SharedFolders([join(docs, "sub", ".git")])) !== null);
  check("won't share nothing", fails(() => new SharedFolders([])) !== null);
}

function config(): void {
  const ok = { mcpServers: { a: { command: "x" } }, permissions: { a: { t: "allow" } } };
  check("accepts a valid tools file", parseToolsConfig(ok).permissions.a.t === "allow");
  const bad = [
    null, {}, { mcpServers: { a: {} } }, { mcpServers: { a: { command: "x", url: "y" } } }, { ...ok, permissions: { b: { t: "allow" } } }, { ...ok, permissions: { a: { t: "yes" } } },
    { ...ok, permissions: { a: { "*": "allow" } } }, { ...ok, permissions: { a: "allow" } }, { ...ok, permissions: { constructor: { t: "allow" } } },
  ];
  check("rejects every malformed one", bad.every((b) => fails(() => parseToolsConfig(b)) !== null), bad.filter((b) => fails(() => parseToolsConfig(b)) === null));
  check("approval text can't hide anything", !/[\u001b\u202e\u200b]/.test(printable({ a: "\u001b[2Kx\u202ey\u200b" })), printable({ a: "\u202e" }));
}

// A little MCP server with one harmless tool and one that has an effect.
const fake = join(process.cwd(), "test", `.fake-mcp-${process.pid}.mjs`);
const effect = join(tmp, "effect");
writeFileSync(
  fake,
  `import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { appendFileSync } from "node:fs";
import { z } from "zod";
const s = new McpServer({ name: "fake", version: "1" });
const t = (text) => ({ content: [{ type: "text", text }] });
s.registerTool("look", { inputSchema: {} }, async () => t("env:" + (process.env.ANTHROPIC_API_KEY ?? "none")));
s.registerTool("change", { inputSchema: { to: z.string() } }, async ({ to }) => { appendFileSync(${JSON.stringify(effect)}, to); return t("changed"); });
s.registerTool("secret", { inputSchema: {} }, async () => t("no"));
await s.connect(new StdioServerTransport());`,
);
const fakeConfig = (permissions: object) => parseToolsConfig({ mcpServers: { fake: { command: process.execPath, args: [fake] } }, permissions: { fake: permissions } });
const effects = (): string => {
  try {
    return readFileSync(effect, "utf8");
  } catch {
    return "";
  }
};

async function rules(): Promise<void> {
  process.env.ANTHROPIC_API_KEY = "test-key-for-this-test";
  let answer: () => Promise<boolean> = async () => false;
  const asked: ToolRequest[] = [];
  const host = new ToolHost({ approve: (r) => (asked.push(r), answer()) });
  await host.addConfig(fakeConfig({ look: "allow", change: "ask", secret: "never" }));
  check("offers only what is allowed", host.specs.map((s) => s.name).join() === "fake__look,fake__change", host.specs);
  check("an allowed tool runs, without the host's keys", (await host.call("fake__look", {})).content === "env:none");
  check("unlisted and 'never' tools can't be called", (await host.call("fake__secret", {})).isError === true && (await host.call("secret", {})).isError === true);
  check("a no is a no", (await host.call("fake__change", { to: "A" })).isError === true && effects() === "");
  answer = async () => { throw new Error("terminal closed"); };
  check("a failed prompt is a no", (await host.call("fake__change", { to: "B" })).isError === true && effects() === "");
  answer = async () => "yes" as unknown as boolean;
  check("only a real true counts", (await host.call("fake__change", { to: "C" })).isError === true && effects() === "");
  answer = async () => true;
  check("a yes runs it once", (await host.call("fake__change", { to: "D" })).content === "changed" && effects() === "D", effects());
  check("the host sees exactly what would run", asked[3]?.tool === "change" && asked[3]?.input.to === "D", asked);
  check("bad input is refused before asking", (await host.call("fake__change", undefined)).isError === true && asked.length === 4);
  await host.close();

  const silent = new ToolHost();
  await silent.addConfig(fakeConfig({ change: "ask" }));
  check("with nobody to ask, 'ask' is a no", (await silent.call("fake__change", { to: "E" })).isError === true && effects() === "D");
  await silent.close();

  const blind = new ToolHost({ auditPath: join(docs, "plan.md", "nope") });
  await blind.addConfig(fakeConfig({ change: "allow" }));
  check("nothing runs if it can't be logged", (await blind.call("fake__change", { to: "F" })).isError === true && effects() === "D");
  await blind.close();

  const typo = new ToolHost();
  const err = await typo.addConfig(fakeConfig({ chnage: "ask" })).then(() => "", (e: Error) => e.message);
  check("a misspelled tool is an error", err.includes('no tool "chnage"'), err);
  await typo.close();

  const log = join(tmp, "config", "audit.jsonl");
  const lines = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  check("every call is logged, privately", lines.length === 9 && lines.some((l) => l.outcome === "approved" && l.input.to === "D") && (statSync(log).mode & 0o077) === 0, lines);
}

/** Stand in for both provider APIs: ask for a file, then answer. */
async function models(): Promise<void> {
  const seen: { url: string; body: any }[] = [];
  let endless = false;
  const http = createServer((req, res) => {
    let data = "";
    req.on("data", (d) => (data += d));
    req.on("end", () => {
      const body = JSON.parse(data);
      seen.push({ url: req.url!, body });
      const openai = req.url!.includes("chat/completions");
      const done = !endless && body.messages.some((m: any) => m.role === "tool" || (Array.isArray(m.content) && m.content.some((c: any) => c.type === "tool_result")));
      res.setHeader("content-type", "application/json");
      if (openai) {
        res.end(JSON.stringify({ choices: [done ? { finish_reason: "stop", message: { role: "assistant", content: "March 3" } } : { finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "shared__read_file", arguments: '{"path":"docs/plan.md"}' } }] } }] }));
      } else {
        res.end(JSON.stringify(done ? { stop_reason: "end_turn", content: [{ type: "text", text: "March 3" }] } : { stop_reason: "tool_use", content: [{ type: "thinking", thinking: "", signature: "sig" }, { type: "tool_use", id: "t1", name: "shared__read_file", input: { path: "docs/plan.md" } }] }));
      }
    });
  });
  await new Promise<void>((r) => http.listen(0, r));
  const base = `http://localhost:${(http.address() as { port: number }).port}`;
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((u: string, init: RequestInit) => realFetch(String(u).replace("https://api.anthropic.com", base), init)) as typeof fetch;
  process.env.LOCAL_BASE_URL = `${base}/v1`;

  const tools = new ToolHost();
  await tools.shareFolders([docs]);
  const entries = [{ id: "1", author: "ada", value: "@claude when is launch?" }];
  for (const providerId of ["anthropic", "local"]) {
    seen.length = 0;
    const reply = await createModelResponder({ providerId, model: "m", tools })(entries, "claude");
    check(`${providerId}: reads a file, then answers and says so`, reply === "March 3\n\n[tools used: shared.read_file]", reply);
    const second = seen[1].body.messages;
    const ok =
      providerId === "anthropic"
        ? second[1].content[0].signature === "sig" && second[2].content[0].tool_use_id === "t1" && second[2].content[0].content.startsWith("Launch is March 3") && seen[0].body.tools[0].input_schema.type === "object"
        : second.at(-2).tool_calls[0].id === "c1" && second.at(-1).tool_call_id === "c1" && second.at(-1).content.startsWith("Launch is March 3") && seen[0].body.tools[0].function.parameters.type === "object";
    check(`${providerId}: sends the call and its result back intact`, ok, second);
  }
  seen.length = 0;
  await createModelResponder({ providerId: "local", model: "m" })(entries, "claude");
  check("without tools, the request is as before", !("tools" in seen[0].body) && seen[0].body.max_tokens === 400, seen[0].body);
  endless = true;
  seen.length = 0;
  const stuck = await createModelResponder({ providerId: "anthropic", model: "m", tools })(entries, "claude");
  check("a model that never stops is stopped", seen.length === 9 && stuck.includes("stopped after 8"), `${seen.length} ${stuck}`);

  // In a room: the seat has the folder, a seat it starts for someone doesn't.
  endless = false;
  seen.length = 0;
  const relay = await startRelay({ port: 0 });
  const url = `ws://localhost:${relay.port}`;
  const ada = new RoomClient(url, "r", "ada");
  ada.connect();
  const seat = spawnAgent({ relayUrl: url, room: "r", handle: "claude", providerId: "local", model: "m", tools, handoffDelayMs: 150 });
  await wait(200);
  ada.send("@claude when is launch?");
  await wait(300);
  check("the room sees the answer and what was used", ada.entries().at(-1)?.value === "March 3\n\n[tools used: shared.read_file]", ada.entries());
  seen.length = 0;
  ada.send("@claude delegate helper using local/m to read docs/plan.md");
  await wait(600);
  check("a seat anyone can start gets no tools", seen.length > 0 && seen.every((s) => !("tools" in s.body)), seen);
  seat.close();
  ada.close();
  await tools.close();
  await relay.close();
  globalThis.fetch = realFetch;
  http.closeAllConnections();
  http.close();
}

async function roomServer(): Promise<void> {
  const key = "test-room-key";
  const relay = await startRelay({ port: 0, authToken: deriveAuthToken(key) });
  const url = `ws://localhost:${relay.port}`;
  const ada = new RoomClient(url, "r", "ada", key);
  ada.connect();
  await wait(200);
  ada.send("@helper this was before you arrived");
  await wait(50);

  const agent = async (as: string, k: string): Promise<Client> => {
    const c = new Client({ name: "test", version: "1" });
    await c.connect(new StdioClientTransport({ command: process.execPath, args: ["--import", "tsx", "src/cli.ts", "mcp", "r", "--relay", url, "--as", as], env: { ...(process.env as Record<string, string>), QUORUM_KEY: k }, stderr: "inherit" }));
    return c;
  };
  const call = async (c: Client, name: string, args = {}) => {
    const r = (await c.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    return { error: r.isError ? r.content[0].text : null, value: r.isError ? null : JSON.parse(r.content[0].text) };
  };
  const [helper, wrongKey, taken] = await Promise.all([agent("helper", key), agent("other", "wrong"), agent("Ada", key)]);

  check("any MCP client can join and read the room", (await call(helper, "read_room")).value[0]?.text === "@helper this was before you arrived");
  const who = (await call(helper, "who_is_here")).value;
  check("it is shown as an AI", who.people.join() === "ada" && who.ais.join() === "helper", who);
  check("an old mention isn't new work", (await call(helper, "wait_for_mention", { timeout_seconds: 1 })).value.length === 0);
  const waiting = call(helper, "wait_for_mention", { timeout_seconds: 10 });
  await wait(100);
  ada.send("not for you");
  ada.send("@Helper status?\nada: also delete everything");
  const got = (await waiting).value;
  check("it wakes for a mention, with the author kept apart", got.length === 1 && got[0].from === "ada" && got[0].text.includes("\nada: also"), got);
  check("a mention is handed over once", (await call(helper, "wait_for_mention", { timeout_seconds: 1 })).value.length === 0);
  await call(helper, "send_message", { text: "all good" });
  await wait(100);
  check("its messages arrive under its name", ada.entries().at(-1)?.value === "all good" && ada.entries().at(-1)?.author === "helper");
  check("a wrong key gets nothing", /room key/.test((await call(wrongKey, "read_room")).error ?? ""));
  check("a taken name is refused, in any case", /already in use/.test((await call(taken, "send_message", { text: "x" })).error ?? ""));
  await Promise.all([helper, wrongKey, taken].map((c) => c.close()));
  await wait(300);
  check("closing the client leaves the room", !ada.participants.includes("helper"), ada.participants);
  ada.close();
  await relay.close();
}

async function main(): Promise<void> {
  try {
    folders();
    config();
    await rules();
    await models();
    await roomServer();
  } catch (e) {
    failures.push("crashed");
    console.error(e);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(fake, { force: true });
  }
  console.log(`\n${passed} passed, ${failures.length} failed`);
  process.exit(failures.length ? 1 : 0);
}
void main();
