// The gate every tool call passes through, wherever the AI runs: a terminal, a
// server or a phone. Nothing here may touch Node, since phones load it too.
//
// The rules belong to the host, not the room. Nothing anyone types in the room
// can change them, so it doesn't matter whether a name in chat is genuine:
//   allow  runs
//   ask    runs only if the host says yes on their own screen
//   never  is never offered to the model; every tool not listed is "never"

import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { jsonSchemaValidator, JsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/types.js";
import type { ToolResult, ToolSpec } from "../providers/types.js";

export type Permission = "allow" | "ask" | "never";

export interface ToolRequest {
  server: string;
  tool: string;
  input: Record<string, unknown>;
}

/** Puts a request to the host. Must resolve false unless they clearly agreed. */
export type Approver = (req: ToolRequest) => Promise<boolean>;

/** One line of the record of what was asked for and what happened. */
export interface ToolRecord {
  at: string;
  tool: string;
  input: unknown;
  outcome: string;
}

const MAX_RESULT = 60_000;
const CALL_TIMEOUT_MS = 60_000;
export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The default validator generates code, which phones don't allow. It only checks
 *  a server's own output against its own schema, which we don't rely on. */
export const noValidator: jsonSchemaValidator = {
  getValidator<T>(): JsonSchemaValidator<T> {
    return (input: unknown) => ({ valid: true, data: input as T, errorMessage: undefined });
  },
};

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

export interface ToolGateOptions {
  /** Without one, every "ask" is a no. */
  approve?: Approver;
  /** Keep a record. Called before a tool runs; if it throws, the tool doesn't. */
  record?: (entry: ToolRecord) => void;
}

export class ToolGate {
  private readonly tools = new Map<string, Tool>();
  private readonly clients = new Map<string, Client>();

  constructor(protected readonly opts: ToolGateOptions = {}) {}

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
    await this.attach(server, transport, "ask");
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

  /** Start a server and add the tools the rules name. */
  async attach(server: string, transport: Transport, rules: Record<string, Permission> | "ask"): Promise<void> {
    if (this.clients.has(server)) throw new Error(`"${server}" is already connected`);
    const client = new Client({ name: "quorum", version: "1.0.0" }, { jsonSchemaValidator: noValidator });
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
      if (name.length > 64) name = `${name.slice(0, 55)}_${bytesToHex(sha256(utf8ToBytes(name))).slice(0, 8)}`;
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
      this.opts.record?.({ at: new Date().toISOString(), tool: label, input, outcome: asked ? "approved" : "allowed" });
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
      this.opts.record?.({ at: new Date().toISOString(), tool: label, input, outcome });
    } catch {
      /* nothing ran, so there is nothing that has to be recorded */
    }
    return { label: `${label} (${outcome})`, content, isError: true };
  }

  async close(): Promise<void> {
    await Promise.allSettled([...this.clients.keys()].map((s) => this.remove(s)));
  }
}
