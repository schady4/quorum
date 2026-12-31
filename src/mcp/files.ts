// A read-only MCP server over folders the host chose to share. It's the safe
// default for giving a room something to talk about: there is no write and no
// command to run, and the limits live here in code, not in a prompt.
//
// Anything read through this can be repeated to the whole room and is sent to
// the seat's model provider, so sharing a folder means sharing it with both.

import { constants, closeSync, fstatSync, openSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

const MAX_FILE = 2 * 1024 * 1024;
const MAX_TEXT = 60_000;
const MAX_WALK = 5_000;
const MAX_HITS = 50;

/** Names that hold secrets, or are only noise. Every dotfile is refused too. */
const BLOCKED =
  /^(\..*|node_modules|id_(rsa|dsa|ecdsa|ed25519).*|.*\.(pem|key|p8|p12|pfx|jks|keystore|kdbx|tfstate|tfvars)|.*(credential|secret|password)s?.*\.(json|ya?ml|toml|ini|txt|env|csv|xml|properties)|(credential|secret|password)s?|.*\.env)$/i;

const SECRETS =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)|\b(sk-[\w-]{16,}|[sr]k_live_\w{16,}|(AKIA|ASIA)[0-9A-Z]{16}|gh[opsur]_\w{20,}|github_pat_\w{20,}|npm_\w{30,}|xox[a-z]-[\w-]{10,}|AIza[\w-]{30,})/g;

export const redact = (text: string): string => text.replace(SECRETS, "[secret removed]");

/** Is `path` the folder `root`, or inside it? */
const inside = (root: string, path: string): boolean => {
  const r = relative(root, path);
  return r === "" || (r !== ".." && !r.startsWith(".." + sep) && !isAbsolute(r));
};

const blocked = (rel: string): boolean => rel.split(sep).some((part) => part !== "" && BLOCKED.test(part));

export class SharedFolders {
  /** The name a folder goes by in the room -> its real location. */
  private readonly roots = new Map<string, string>();

  constructor(folders: string[]) {
    if (!folders.length) throw new Error("name at least one folder to share");
    const home = realpathSync(homedir());
    for (const folder of folders) {
      const real = realpathSync(resolve(folder));
      if (!statSync(real).isDirectory()) throw new Error(`${folder} is not a folder`);
      if (inside(real, home)) throw new Error(`refusing to share ${real}: it contains your whole home folder. Pick a project folder.`);
      if (blocked(inside(home, real) ? relative(home, real) : real)) throw new Error(`refusing to share ${real}: it is a hidden or sensitive folder`);
      let name = basename(real);
      for (let n = 2; this.roots.has(name); n++) name = `${basename(real)}-${n}`;
      this.roots.set(name, real);
    }
  }

  get names(): string[] {
    return [...this.roots.keys()];
  }

  /** Turn "docs/plan.md" into a real path, or throw. Links are followed before
   *  the check, so a link can't lead out of the folder. One message for every
   *  refusal: it must not reveal what exists outside. */
  private locate(path: string): { real: string; root: string; name: string } {
    const refuse = new Error(`"${path}" is not available. Use list_files to see what is shared.`);
    const [name, ...rest] = path.split(/[\\/]+/).filter((p) => p && p !== ".");
    const root = this.roots.get(name ?? "");
    if (!root || path.includes("\0") || rest.includes("..") || blocked(rest.join(sep))) throw refuse;
    let real: string;
    try {
      real = realpathSync(join(root, ...rest));
    } catch {
      throw refuse;
    }
    if (!inside(root, real) || blocked(relative(root, real))) throw refuse;
    return { real, root, name: name! };
  }

  list(path?: string): string[] {
    if (!path || path === "." || path === "/") return this.names.map((n) => `${n}/`);
    const { real, root, name } = this.locate(path);
    if (!statSync(real).isDirectory()) throw new Error(`"${path}" is a file. Use read_file.`);
    const out: string[] = [];
    for (const e of readdirSync(real, { withFileTypes: true })) {
      if (BLOCKED.test(e.name) || !(e.isFile() || e.isDirectory())) continue;
      out.push([name, relative(root, join(real, e.name)).split(sep).join("/")].join("/") + (e.isDirectory() ? "/" : ""));
    }
    return out.sort();
  }

  private text(real: string): string {
    const fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) throw new Error("that is not a file");
      if (st.size > MAX_FILE) throw new Error("that file is too large to read (over 2 MB)");
      const data = readFileSync(fd);
      if (data.includes(0)) throw new Error("that is not a text file");
      return redact(data.toString("utf8"));
    } finally {
      closeSync(fd);
    }
  }

  read(path: string, startLine = 1): string {
    const lines = this.text(this.locate(path).real).split("\n");
    let out = "";
    for (let i = startLine - 1; i < lines.length; i++) {
      if (out && out.length + lines[i].length > MAX_TEXT) return `${out}\n[cut here: continue with start_line ${i + 1} of ${lines.length}]`;
      out += (out ? "\n" : "") + lines[i].slice(0, MAX_TEXT);
    }
    return out;
  }

  search(query: string): string[] {
    const q = query.toLowerCase();
    const hits: string[] = [];
    let seen = 0;
    const queue = this.names.map((n) => `${n}/`);
    while (queue.length) {
      for (const path of this.list(queue.shift()!)) {
        if (++seen > MAX_WALK) return [...hits, `[stopped after ${MAX_WALK} files]`];
        if (path.endsWith("/")) {
          queue.push(path);
          continue;
        }
        let lines: string[];
        try {
          lines = this.text(this.locate(path).real).split("\n");
        } catch {
          continue; // binary, too large, or gone
        }
        for (let i = 0; i < lines.length; i++) {
          if (!lines[i].toLowerCase().includes(q)) continue;
          hits.push(`${path}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
          if (hits.length >= MAX_HITS) return [...hits, `[first ${MAX_HITS} matches]`];
        }
      }
    }
    return hits;
  }
}

export function createFilesServer(folders: string[]): McpServer {
  const shared = new SharedFolders(folders);
  const server = new McpServer({ name: "quorum-files", version: "1.0.0" });
  const readOnly = { readOnlyHint: true, openWorldHint: false };
  const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });

  server.registerTool(
    "list_files",
    { description: "List a shared folder. Leave path out to see which folders are shared.", inputSchema: { path: z.string().optional() }, annotations: readOnly },
    async ({ path }) => text(shared.list(path).join("\n") || "(empty)"),
  );
  server.registerTool(
    "read_file",
    {
      description: "Read a shared text file, by the path list_files or search_files gave.",
      inputSchema: { path: z.string(), start_line: z.number().int().min(1).optional() },
      annotations: readOnly,
    },
    async ({ path, start_line }) => text(shared.read(path, start_line)),
  );
  server.registerTool(
    "search_files",
    { description: "Find lines containing some text (any case) in the shared folders.", inputSchema: { query: z.string().min(2) }, annotations: readOnly },
    async ({ query }) => text(shared.search(query).join("\n") || "No matches."),
  );
  return server;
}
