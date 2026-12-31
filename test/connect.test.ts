// Connecting a service from a room window: browser sign-in, saved sign-ins, and
// the rules on what your AI may use. Offline. Run: npm run test:connect

import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "quorum-connect-"));
process.env.QUORUM_CONFIG_DIR = join(tmp, "config");

const { startFakeService } = await import("./fake-service.js");
const { connectionsPath, resolveService } = await import("../src/mcp/connect.js");
const { Approvals, ToolCommands } = await import("../src/tui/toolcommands.js");

let failed = 0;
const check = (name: string, cond: boolean, detail: unknown = ""): void => {
  if (!cond) failed++;
  console.log(`${cond ? "  ok " : "FAIL "} ${name}${cond ? "" : `\n      ${JSON.stringify(detail)?.slice(0, 600)}`}`);
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const errorOf = async (fn: () => unknown): Promise<string> => {
  try {
    await fn();
    return "";
  } catch (e) {
    return (e as Error).message;
  }
};

const service = await startFakeService();
const questions = new Approvals(() => {});
let opened: URL[] = [];
let shown: string[] = [];
let browser: (u: URL) => void = (u) => void fetch(u);
const window_ = (approve = questions.ask) => new ToolCommands({ approve, progress: (l) => (shown = l), openBrowser: (u) => (opened.push(u), browser(u)) });

// --- signing in
const mine = window_();
const said = await mine.run("connect", [service.url, "notes"]);
check("connecting signs in through the browser", said[0]!.startsWith("Connected notes: 3 tools") && opened.length === 1 && service.seen.signIns === 1, said);
check("the address is shown too, in case no browser opens", shown[1] === opened[0]!.href, shown);
check("sign-ins are saved for this user only", (statSync(connectionsPath()).mode & 0o777) === 0o600, statSync(connectionsPath()).mode);
check("every tool starts on ask", mine.host.all.length === 3 && mine.host.all.every((t) => t.permission === "ask"), mine.host.all);
check("tool names fit what providers accept", mine.host.specs.every((s) => /^[\w-]{1,64}$/.test(s.name)), mine.host.specs.map((s) => s.name));
check("a name can't be connected twice", (await errorOf(() => mine.run("connect", [service.url, "notes"]))).includes("already connected"));

// --- approving
const search = mine.host.specs.find((s) => s.name === "notes__search")!.name;
let call = mine.host.call(search, { query: "plan" });
await wait(20);
check("a call waits for me and shows its input", service.ran.length === 0 && questions.text!.join().includes('{"query":"plan"}'), questions.text);
check('a "yes" typed before the question appeared doesn\'t count', !questions.answer("yes") && questions.text !== null);
await wait(450);
check("other typing isn't an answer", !questions.answer("yes please delete it all") && service.ran.length === 0);
questions.answer("yes");
check("yes runs it once", (await call).content === "found plan" && service.ran.length === 1);
call = mine.host.call(search, { query: "again" });
const second = mine.host.call(search, { query: "third" });
await wait(450);
questions.answer("no");
check("no refuses it, and the next question comes up", (await call).isError === true && questions.text!.join().includes("third"));
await mine.run("never", ["notes.search"]);
await wait(450);
questions.answer("yes");
check("turning a tool off beats a yes that was still pending", (await second).isError === true && service.ran.length === 1);
check("a tool that is off isn't offered to the AI", !mine.host.specs.some((s) => s.name === search));

await mine.run("allow", ["notes.search"]);
check("allow runs without asking", (await mine.host.call(search, { query: "x" })).content === "found x" && questions.text === null);
check("allowing a whole service is refused", (await errorOf(() => mine.run("allow", ["notes"]))).includes("name one tool"));
await mine.run("ask", ["notes"]);
check("a whole service can go back to ask", mine.host.all.every((t) => t.permission === "ask"));

// --- coming back
service.expire();
const later = window_(async () => true);
opened = [];
await later.run("connect", ["notes"]);
check("a saved sign-in is renewed without the browser", opened.length === 0 && service.seen.refreshes === 1, [opened.length, service.seen]);
check("the rules start over at ask", later.host.all.every((t) => t.permission === "ask"));
check("another window picks up the renewed sign-in", (await mine.run("allow", ["notes.search"]), (await mine.host.call(search, { query: "y" })).content === "found y"));
service.signOut();
check("a sign-in that ended fails quietly, without opening a browser", (await mine.host.call(search, { query: "z" })).isError === true && opened.length === 0);
const again = window_();
await again.run("connect", ["notes"]);
check("connecting again signs in again", opened.length === 1 && service.seen.signIns === 2, service.seen);

const other = await startFakeService();
browser = () => {};
void window_().run("connect", [other.url, "notes"]).catch(() => {});
await wait(150);
check("a sign-in is never sent to another service with the same name", other.seen.auth.length > 0 && other.seen.auth.every((t) => t === ""), other.seen.auth);

check("an unreachable service says so plainly", (await errorOf(() => window_().run("connect", ["http://127.0.0.1:9/mcp", "gone"]))).startsWith("couldn't reach 127.0.0.1:9"));

check("so does an address that isn't an MCP service", (await errorOf(() => window_().run("connect", [service.url.replace("/mcp", "/nope"), "gone"]))).includes("not as an MCP service"));
check("a number address gets a sensible name", resolveService("http://127.0.0.1:9/mcp").name === "service");

// --- hostile or cancelled sign-ins
const waiting = window_();
let result = errorOf(() => waiting.run("connect", [other.url, "other"]));
await wait(150);
const back = new URL(opened.at(-1)!.searchParams.get("redirect_uri")!);
check("the browser returns to this computer only", back.hostname === "127.0.0.1");
check("a reply without our state is ignored", (await fetch(`${back.href}?code=stolen&state=wrong`)).status === 404);
await fetch(`${back.href}?error=access_denied&state=${opened.at(-1)!.searchParams.get("state")}`);
check("cancelling in the browser says so", (await result).includes("cancelled in the browser"), await result);
check("nothing is left connected or saved after that", !waiting.host.has("other") && !readFileSync(connectionsPath(), "utf8").includes('"other"'));
result = errorOf(() => waiting.run("connect", [other.url, "other"]));
await wait(150);
await waiting.close();
check("leaving the room cancels a sign-in", (await result).includes("cancelled"), await result);

for (const bad of ["http://example.com/mcp", "file:///etc/passwd", "nonsense", "https://u:p@example.com", "__proto__", "constructor"]) check(`refuses to connect to ${bad}`, (await errorOf(() => resolveService(bad))) !== "");
check("known services go by name", resolveService("notion").url === "https://mcp.notion.com/mcp" && resolveService("https://mcp.acme.com/mcp").name === "acme");

// --- folders
const docs = join(tmp, "my docs");
mkdirSync(docs);
writeFileSync(join(docs, "plan.md"), "launch friday");
await again.run("share", ["my", "docs"].map((p, i) => (i ? p : join(tmp, p))));
const read = again.host.specs.find((s) => s.name === "shared__read_file")!.name;
check("a folder can be shared mid-chat", (await again.host.call(read, { path: "my docs/plan.md" })).content.includes("launch friday"));
check("a bad folder changes nothing", (await errorOf(() => again.run("share", ["/"]))) !== "" && again.host.has("shared"));
await again.run("unshare", []);
check("unsharing takes it away at once", (await again.host.call(read, { path: "my docs/plan.md" })).isError === true);

// --- files picked on a phone
const { createFileTools, InMemoryTransport, ToolGate, TreeFiles } = await import("../src/tools.js");
const file = (name: string, body: string | Uint8Array) => ({ name, bytes: async () => (typeof body === "string" ? new TextEncoder().encode(body) : body) });
const picked = new TreeFiles([
  { name: "Notes", children: () => [file("plan.md", "Launch Friday\nkey sk-ant-abcdefghijklmnopqrst"), file(".env", "X=1"), file("secrets.json", "{}"), { name: "sub", children: () => [file("deep.txt", "budget friday")] }] },
  file("photo.jpg", new Uint8Array([1, 0, 2])),
]);
const gate = new ToolGate();
const [ours, theirs] = InMemoryTransport.createLinkedPair();
await createFileTools(picked).connect(theirs);
await gate.attach("files", ours, { list_files: "allow", read_file: "allow", search_files: "allow" });
const use = async (tool: string, input: unknown) => (await gate.call(`files__${tool}`, input)).content;
check("phone files list without the secret ones", (await use("list_files", { path: "Notes" })) === "Notes/plan.md\nNotes/sub/", await use("list_files", { path: "Notes" }));
check("phone files read, with keys removed", (await use("read_file", { path: "Notes/plan.md" })) === "Launch Friday\nkey [secret removed]");
check("phone files search every level", (await use("search_files", { query: "friday" })) === "Notes/plan.md:1: Launch Friday\nNotes/sub/deep.txt:1: budget friday");
for (const path of ["Notes/.env", "Notes/secrets.json", "Notes/../Notes/.env", "../etc/passwd", "/etc/passwd", "photo.jpg"]) check(`phone files refuse ${path}`, (await gate.call("files__read_file", { path })).isError === true);
await gate.close();

check("/tools lists what is on", (await again.run("tools", [])).join().includes("asks you first: search, delete_page"), await again.run("tools", []));
await again.run("disconnect", ["notes"]);
check("disconnecting deletes the sign-in", !readFileSync(connectionsPath(), "utf8").includes('"notes"') && again.host.all.length === 0);

questions.close();
check("after leaving, every question is a no", (await questions.ask({ server: "a", tool: "b", input: {} })) === false);
await Promise.all([mine.close(), later.close(), again.close()]);
service.close();
other.close();
rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
