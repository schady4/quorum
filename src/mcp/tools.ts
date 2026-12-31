// The gate (host.ts) for an AI on a computer: adds local MCP servers from a
// config file, shared folders, and a log on disk.

import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { createFilesServer } from "./files.js";
import { isObject, ToolGate, type Approver, type Permission } from "./host.js";

export { printable } from "./host.js";
export type { Approver, Permission, ToolRequest } from "./host.js";

export type ServerConfig =
  | { command: string; args?: string[]; env?: Record<string, string>; cwd?: string }
  | { url: string; headers?: Record<string, string> };

export interface ToolsConfig {
  /** Same shape other MCP clients use. */
  mcpServers: Record<string, ServerConfig>;
  /** server -> tool -> permission. A tool that isn't here can't be used. */
  permissions: Record<string, Record<string, Permission>>;
}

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

export interface ToolHostOptions {
  /** Without one, every "ask" is a no. */
  approve?: Approver;
  /** Where the record of every call goes. */
  auditPath?: string;
}

export class ToolHost extends ToolGate {
  constructor(opts: ToolHostOptions = {}) {
    super({
      approve: opts.approve,
      record: (entry) => {
        const path = opts.auditPath ?? defaultAuditPath();
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        appendFileSync(path, JSON.stringify(entry) + "\n", { mode: 0o600 });
      },
    });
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
      await this.attach(name, transport as Transport, rules);
    }
  }

  /** Share folders read-only, in place of any shared before. */
  async shareFolders(folders: string[]): Promise<void> {
    const server = createFilesServer(folders); // throws before anything changes
    await this.remove("shared");
    const [ours, theirs] = InMemoryTransport.createLinkedPair();
    await server.connect(theirs);
    await this.attach("shared", ours, { list_files: "allow", read_file: "allow", search_files: "allow" });
  }
}
