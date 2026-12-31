// The read-only file tools, and what they refuse, without saying where the files
// are. Computers use SharedFolders (files.ts); phones use TreeFiles, below. No Node.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { noValidator } from "./host.js";

export const MAX_FILE = 2 * 1024 * 1024;
export const MAX_TEXT = 60_000;
export const MAX_WALK = 5_000;
export const MAX_HITS = 50;

/** Names that hold secrets, or are only noise. Every dotfile is refused too. */
export const BLOCKED =
  /^(\..*|node_modules|id_(rsa|dsa|ecdsa|ed25519).*|.*\.(pem|key|p8|p12|pfx|jks|keystore|kdbx|tfstate|tfvars)|.*(credential|secret|password)s?.*\.(json|ya?ml|toml|ini|txt|env|csv|xml|properties)|(credential|secret|password)s?|.*\.env)$/i;

const SECRETS =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)|\b(sk-[\w-]{16,}|[sr]k_live_\w{16,}|(AKIA|ASIA)[0-9A-Z]{16}|gh[opsur]_\w{20,}|github_pat_\w{20,}|npm_\w{30,}|xox[a-z]-[\w-]{10,}|AIza[\w-]{30,})/g;

export const redact = (text: string): string => text.replace(SECRETS, "[secret removed]");

type Maybe<T> = T | Promise<T>;

export interface FileSource {
  list(path?: string): Maybe<string[]>;
  read(path: string, startLine?: number): Maybe<string>;
  search(query: string): Maybe<string[]>;
}

/** A long text, from a line onward, cut to what fits in one result. */
export function cutLines(text: string, startLine = 1): string {
  const lines = text.split("\n");
  let out = "";
  for (let i = startLine - 1; i < lines.length; i++) {
    if (out && out.length + lines[i].length > MAX_TEXT) return `${out}\n[cut here: continue with start_line ${i + 1} of ${lines.length}]`;
    out += (out ? "\n" : "") + lines[i].slice(0, MAX_TEXT);
  }
  return out;
}

/** A file or folder the person picked. */
export interface FileNode {
  name: string;
  size?: number;
  /** Present on folders. */
  children?: () => Maybe<FileNode[]>;
  bytes?: () => Promise<Uint8Array>;
}

/** Files picked on a phone. A path is only ever looked up by name among what was
 *  picked, so there is no way to write one that leads anywhere else. */
export class TreeFiles implements FileSource {
  constructor(private readonly roots: FileNode[]) {
    const names = new Set<string>();
    for (const r of roots) {
      if (BLOCKED.test(r.name)) throw new Error(`"${r.name}" looks like it holds secrets, so it can't be shared`);
      if (names.has(r.name)) throw new Error(`you already share something named "${r.name}"`);
      names.add(r.name);
    }
  }

  private async kids(node: FileNode): Promise<FileNode[]> {
    return (await node.children!()).filter((n) => !BLOCKED.test(n.name) && !n.name.includes("/"));
  }

  private async find(path: string): Promise<FileNode> {
    const [first, ...rest] = path.split("/").filter(Boolean);
    let node = this.roots.find((r) => r.name === first);
    for (const part of rest) node = node?.children ? (await this.kids(node)).find((n) => n.name === part) : undefined;
    if (!node) throw new Error(`"${path}" is not available. Use list_files to see what is shared.`);
    return node;
  }

  async list(path?: string): Promise<string[]> {
    const top = !path || path === "." || path === "/";
    const node = top ? undefined : await this.find(path);
    if (node && !node.children) throw new Error(`"${path}" is a file. Use read_file.`);
    const base = top ? "" : `${path!.split("/").filter(Boolean).join("/")}/`;
    return (node ? await this.kids(node) : this.roots).map((n) => `${base}${n.name}${n.children ? "/" : ""}`).sort();
  }

  private async text(node: FileNode): Promise<string> {
    if (!node.bytes) throw new Error("that is not a file");
    if ((node.size ?? 0) > MAX_FILE) throw new Error("that file is too large to read (over 2 MB)");
    const data = await node.bytes();
    if (data.length > MAX_FILE) throw new Error("that file is too large to read (over 2 MB)");
    if (data.includes(0)) throw new Error("that is not a text file");
    return redact(new TextDecoder().decode(data));
  }

  async read(path: string, startLine = 1): Promise<string> {
    return cutLines(await this.text(await this.find(path)), startLine);
  }

  async search(query: string): Promise<string[]> {
    const q = query.toLowerCase();
    const hits: string[] = [];
    let seen = 0;
    const queue: [string, FileNode][] = this.roots.map((r) => [r.name, r]);
    while (queue.length) {
      const [path, node] = queue.shift()!;
      if (++seen > MAX_WALK) return [...hits, `[stopped after ${MAX_WALK} files]`];
      if (node.children) {
        for (const kid of await this.kids(node)) queue.push([`${path}/${kid.name}`, kid]);
        continue;
      }
      const text = await this.text(node).catch(() => ""); // not text, too large, or gone
      for (const [i, line] of text.split("\n").entries()) {
        if (!line.toLowerCase().includes(q)) continue;
        hits.push(`${path}:${i + 1}: ${line.trim().slice(0, 200)}`);
        if (hits.length >= MAX_HITS) return [...hits, `[first ${MAX_HITS} matches]`];
      }
    }
    return hits;
  }
}

/** The three read-only tools, over whatever holds the files. */
export function createFileTools(shared: FileSource): McpServer {
  const server = new McpServer({ name: "quorum-files", version: "1.0.0" }, { jsonSchemaValidator: noValidator });
  const readOnly = { readOnlyHint: true, openWorldHint: false };
  const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });

  server.registerTool(
    "list_files",
    { description: "List a shared folder. Leave path out to see which folders are shared.", inputSchema: { path: z.string().optional() }, annotations: readOnly },
    async ({ path }) => text((await shared.list(path)).join("\n") || "(empty)"),
  );
  server.registerTool(
    "read_file",
    {
      description: "Read a shared text file, by the path list_files or search_files gave.",
      inputSchema: { path: z.string(), start_line: z.number().int().min(1).optional() },
      annotations: readOnly,
    },
    async ({ path, start_line }) => text(await shared.read(path, start_line)),
  );
  server.registerTool(
    "search_files",
    { description: "Find lines containing some text (any case) in the shared folders.", inputSchema: { query: z.string().min(2) }, annotations: readOnly },
    async ({ query }) => text((await shared.search(query)).join("\n") || "No matches."),
  );
  return server;
}
