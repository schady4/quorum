// The tools an AI seat may use, and the rules on them. Every tool is an MCP tool
// from a server the host configured, and every call passes through call() below.
//
// The rules belong to the host, not the room. Nothing anyone types in the room
// can change them, so it doesn't matter whether a name in chat is genuine:
//   allow  runs
//   ask    runs only if the host says yes at their own terminal
//   never  is never offered to the model; every tool not listed is "never"

import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { createFilesServer } from "./files.js";
import type { ToolResult, ToolSpec } from "../providers/types.js";

export type Permission = "allow" | "ask" | "never";

export type ServerConfig =
  | { command: string; args?: string[]; env?: Record<string, string>; cwd?: string }
  | { url: string; headers?: Record<string, string> };

export interface ToolsConfig {
  /** Same shape other MCP clients use. */
  mcpServers: Record<string, ServerConfig>;
  /** server -> tool -> permission. A tool that isn't here can't be used. */
  permissions: Record<string, Record<string, Permission>>;
}

export interface ToolRequest {
  server: string;
  tool: string;
  input: Record<string, unknown>;
}

/** Puts a request to the host. Must resolve false unless they clearly agreed. */
export type Approver = (req: ToolRequest) => Promise<boolean>;

const MAX_RESULT = 60_000;
const CALL_TIMEOUT_MS = 60_000;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Check a config completely, so a typo is an error and never a silent grant. */
export function parseToolsConfig(raw: unknown): ToolsConfig {
  if (!isObject(raw) || !isObject(raw.mcpServers)) throw new Error('the tools file needs an "mcpServers" object');
  const permissions = raw.permissions ?? {};
  if (!isObject(permissions)) throw new Error('"permissions" must be an object');
  for (const [name, s] of Object.entries(raw.mcpServers)) {
    if (!isObject(s) || (typeof s.command === "string") === (typeof s.url === "string")) throw new Error(`server "${name}" needs either "command" or "url"`);
  }
  for (const [server, tools] of Object.entries(permissions)) {
    if (!Object.hasOwn(raw.mcpServers, server)) throw new Error(`permissions name an unknown server "${server}"`);
    if (!isObject(tools)) throw new Error(`permissions for "${server}" must list tools by name`);
    for (const [tool, p] of Object.entries(tools)) {
      if (tool.includes("*")) throw new Error(`"${server}.${tool}": wildcards are not supported, list each tool by name`);
      if (p !== "allow" && p !== "ask" && p !== "never") throw new Error(`"${server}.${tool}" must be "allow", "ask" or "never"`);
    }
  }
  return { mcpServers: raw.mcpServers as ToolsConfig["mcpServers"], permissions: permissions as ToolsConfig["permissions"] };
}

export function loadToolsConfig(path: string): ToolsConfig {
  try {
    return parseToolsConfig(JSON.parse(readFileSync(path, "utf8")));
  } catch (e) {
    throw new Error(`${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export function defaultAuditPath(): string {
  return join(process.env.QUORUM_CONFIG_DIR || join(homedir(), ".quorum"), "audit.jsonl");
}

/** Escape what a terminal would act on or hide, so an approval prompt always
 *  shows what is really being approved. */
export function printable(value: unknown): string {
  return JSON.stringify(value).replace(/[\p{C}\u2028\u2029]/gu, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`);
}

interface Tool {
  server: string;
  tool: string;
  permission: Permission;
  client: Client;
  spec: ToolSpec;
}

export interface ToolHostOptions {
  /** Without one, every "ask" is a no. */
  approve?: Approver;
  /** Where the record of every call goes. */
  auditPath?: string;
}

export class ToolHost {
  private readonly tools = new Map<string, Tool>();
  private readonly clients = new Map<string, Client>();

  constructor(private readonly opts: ToolHostOptions = {}) {}

  /** What the model is told about. Tools that are off don't appear at all. */
  get specs(): ToolSpec[] {
    return [...this.tools.values()].filter((t) => t.permission !== "never").map((t) => t.spec);
  }

  /** For showing the host what they just granted. */
  get granted(): { server: string; tool: string; permission: Permission }[] {
    return this.all.filter((t) => t.permission !== "never");
  }

  /** Every known tool, including the ones that are off. */
  get all(): { server: string; tool: string; permission: Permission }[] {
    return [...this.tools.values()].map(({ server, tool, permission }) => ({ server, tool, permission }));
  }

  has(server: string): boolean {
    return this.clients.has(server);
  }

  /** Add a service with every tool on "ask". Returns how many it has. */
  async connect(server: string, transport: Transport): Promise<number> {
    await this.add(server, transport, "ask");
    return this.all.filter((t) => t.server === server).length;
  }

  /** Stop a server and take its tools away. Returns whether it was there. */
  async remove(server: string): Promise<boolean> {
    const client = this.clients.get(server);
    for (const [name, t] of this.tools) if (t.server === server) this.tools.delete(name);
    this.clients.delete(server);
    await client?.close().catch(() => {});
    return client !== undefined;
  }

  /** Change the rule for one tool, or for all of a server's. Returns how many. */
  setPermission(server: string, tool: string | undefined, permission: Permission): number {
    const found = [...this.tools.values()].filter((t) => t.server === server && (tool === undefined || t.tool === tool));
    if (!found.length) throw new Error(`there is no "${tool === undefined ? server : `${server}.${tool}`}" connected`);
    for (const t of found) t.permission = permission;
    return found.length;
  }

  async addConfig(config: ToolsConfig): Promise<void> {
    for (const [name, s] of Object.entries(config.mcpServers)) {
      const rules = config.permissions[name] ?? {};
      if (!Object.values(rules).some((p) => p !== "never")) continue; // nothing usable, so don't even start it
      // A command gets only a minimal environment plus what the config sets, so
      // the host's provider keys don't leak into it.
      const transport =
        "url" in s
          ? new StreamableHTTPClientTransport(new URL(s.url), { requestInit: { headers: s.headers } })
          : new StdioClientTransport({ command: s.command, args: s.args, env: s.env, cwd: s.cwd, stderr: "ignore" });
      await this.add(name, transport as Transport, rules);
    }
  }

  /** Share folders read-only, in place of any shared before. */
  async shareFolders(folders: string[]): Promise<void> {
    const server = createFilesServer(folders); // throws before anything changes
    await this.remove("shared");
    const [ours, theirs] = InMemoryTransport.createLinkedPair();
    await server.connect(theirs);
    await this.add("shared", ours, { list_files: "allow", read_file: "allow", search_files: "allow" });
  }

  private async add(server: string, transport: Transport, rules: Record<string, Permission> | "ask"): Promise<void> {
    if (this.clients.has(server)) throw new Error(`"${server}" is already connected`);
    const client = new Client({ name: "quorum", version: "1.0.0" });
    this.clients.set(server, client);
    try {
      await this.offer(server, client, transport, rules);
    } catch (e) {
      await this.remove(server); // all of it or none of it
      throw e;
    }
  }

  private async offer(server: string, client: Client, transport: Transport, rules: Record<string, Permission> | "ask"): Promise<void> {
    try {
      await client.connect(transport);
    } catch (e) {
      throw new Error(`could not start MCP server "${server}": ${e instanceof Error ? e.message : String(e)}`);
    }
    const offered = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools({ cursor });
      offered.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor);

    for (const [tool, permission] of rules === "ask" ? offered.map((t) => [t.name, "ask"] as const) : Object.entries(rules)) {
      const def = offered.find((t) => t.name === tool);
      if (!def) throw new Error(`MCP server "${server}" has no tool "${tool}". It has: ${offered.map((t) => t.name).join(", ")}`);
      if (permission === "never") continue;
      // Providers accept only these characters, and at most 64 of them.
      let name = `${server}__${tool}`.replace(/[^\w-]/g, "_");
      if (name.length > 64) name = `${name.slice(0, 55)}_${createHash("sha256").update(name).digest("hex").slice(0, 8)}`;
      if (this.tools.has(name)) throw new Error(`two tools share the name "${name}", rename one of the servers`);
      // Providers reject these at the top level, and one bad tool would fail every
      // reply. The server still checks the input itself.
      const { anyOf: _any, oneOf: _one, allOf: _all, ...inputSchema } = def.inputSchema as Record<string, unknown>;
      this.tools.set(name, { server, tool, permission, client, spec: { name, description: def.description ?? "", inputSchema } });
    }
  }

  /** Run one call the model asked for, if the rules allow it. Never throws: the
   *  model gets a refusal or a failure as an ordinary result. */
  async call(name: string, input: unknown): Promise<ToolResult & { label: string }> {
    const t = this.tools.get(name);
    if (!t || t.permission === "never") return this.finish(name, input, "refused", "That tool is not available.");
    const label = `${t.server}.${t.tool}`;
    if (!isObject(input)) return this.finish(label, input, "failed", "The tool input was not a valid object.");

    const asked = t.permission === "ask";
    if (asked) {
      const yes = await (this.opts.approve?.({ server: t.server, tool: t.tool, input }) ?? Promise.resolve(false)).catch(() => false);
      if (yes !== true) return this.finish(label, input, "refused", "The host did not approve this. Do not try again unless they ask you to.");
    }
    // It may have been turned off or disconnected while the question was up.
    const now = this.tools.get(name);
    if (now !== t || (now.permission as Permission) === "never") return this.finish(label, input, "refused", "That tool is no longer available.");
    // Written before it runs: if it can't be recorded, it doesn't happen.
    try {
      this.record(label, input, asked ? "approved" : "allowed");
    } catch {
      return { label: `${label} (refused)`, content: "The host's audit log can't be written, so tools are off.", isError: true };
    }
    try {
      const res = await t.client.callTool({ name: t.tool, arguments: input }, undefined, { timeout: CALL_TIMEOUT_MS });
      const parts = (res.content ?? []) as { type: string; text?: string }[];
      let content = parts.map((p) => (p.type === "text" ? p.text ?? "" : `[${p.type} left out]`)).join("\n");
      if (!content && res.structuredContent) content = JSON.stringify(res.structuredContent);
      if (content.length > MAX_RESULT) content = content.slice(0, MAX_RESULT) + "\n[cut: the result was too long]";
      return { label: res.isError ? `${label} (failed)` : label, content: content || "(no output)", isError: Boolean(res.isError) };
    } catch (e) {
      return this.finish(label, input, "failed", `The tool failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private finish(label: string, input: unknown, outcome: string, content: string): ToolResult & { label: string } {
    try {
      this.record(label, input, outcome);
    } catch {
      /* nothing ran, so there is nothing that has to be recorded */
    }
    return { label: `${label} (${outcome})`, content, isError: true };
  }

  private record(tool: string, input: unknown, outcome: string): void {
    const path = this.opts.auditPath ?? defaultAuditPath();
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    appendFileSync(path, JSON.stringify({ at: new Date().toISOString(), tool, input, outcome }) + "\n", { mode: 0o600 });
  }

  async close(): Promise<void> {
    await Promise.allSettled([...this.clients.keys()].map((s) => this.remove(s)));
  }
}
