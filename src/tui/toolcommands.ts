// The room window's commands for what your own AIs may use. They run here and are
// never sent to the room, so nobody else can grant anything.

import { homedir } from "node:os";
import { resolve } from "node:path";
import { connectionsPath, forgetConnection, openInBrowser, openService, resolveService, SERVICES } from "../mcp/connect.js";
import { printable, ToolHost, type Permission, type ToolRequest } from "../mcp/tools.js";

const APPROVAL_TIMEOUT_MS = 120_000;
/** Faster than anyone can read the question means it was typed before it. */
const TOO_FAST_MS = 400;
const MAX_SHOWN = 1200;

/** Names and errors can come from a remote server; keep them from drawing on the screen. */
const plain = (s: string): string => s.replace(/[\p{C}\u2028\u2029]/gu, " ");

/** Questions for the person at this window, one at a time. */
export class Approvals {
  private readonly waiting: { req: ToolRequest; done: (yes: boolean) => void }[] = [];
  private shownAt = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;

  constructor(private readonly changed: () => void) {}

  readonly ask = (req: ToolRequest): Promise<boolean> =>
    new Promise((done) => {
      if (this.closed) return done(false);
      this.waiting.push({ req, done });
      if (this.waiting.length === 1) this.show();
    });

  /** The question on screen, or null. */
  get text(): string[] | null {
    const now = this.waiting[0];
    if (!now) return null;
    const input = printable(now.req.input);
    return [
      `Your AI wants to use ${printable(`${now.req.server}.${now.req.tool}`)} with:`,
      input.length > MAX_SHOWN ? `${input.slice(0, MAX_SHOWN)} … and ${input.length - MAX_SHOWN} more characters you can't see here` : input,
      'Type "yes" to allow it once, or "no". Two minutes without an answer means no.',
    ];
  }

  /** Returns false if that wasn't an answer, and the question stays up. */
  answer(typed: string): boolean {
    const a = typed.trim().toLowerCase();
    if (!this.waiting.length || Date.now() - this.shownAt < TOO_FAST_MS) return false;
    if (a !== "yes" && a !== "no" && a !== "n") return false;
    this.settle(a === "yes");
    return true;
  }

  close(): void {
    this.closed = true;
    while (this.waiting.length) this.settle(false);
  }

  private show(): void {
    this.shownAt = Date.now();
    this.timer = setTimeout(() => this.settle(false), APPROVAL_TIMEOUT_MS);
    this.changed();
  }

  private settle(yes: boolean): void {
    clearTimeout(this.timer);
    this.waiting.shift()?.done(yes);
    if (this.waiting.length) this.show();
    else this.changed();
  }
}

export const TOOL_COMMANDS = ["connect", "disconnect", "share", "unshare", "tools", "allow", "ask", "never"];

export interface ToolCommandOptions {
  approve: (req: ToolRequest) => Promise<boolean>;
  /** Something to show while a command is still working. */
  progress: (lines: string[]) => void;
  openBrowser?: (url: URL) => void;
}

export class ToolCommands {
  readonly host: ToolHost;
  private readonly folders: string[] = [];
  private readonly urls = new Map<string, string>();
  private readonly quit = new AbortController();
  private readonly connecting = new Set<string>();

  constructor(private readonly opts: ToolCommandOptions) {
    this.host = new ToolHost({ approve: opts.approve });
  }

  async close(): Promise<void> {
    this.quit.abort();
    await this.host.close();
  }

  /** Run one command and return what to show. Throws with a plain message. */
  async run(cmd: string, args: string[]): Promise<string[]> {
    try {
      return (await this.dispatch(cmd, args)).map(plain);
    } catch (e) {
      throw new Error(plain(e instanceof Error ? e.message : String(e)).slice(0, 400));
    }
  }

  private async dispatch(cmd: string, args: string[]): Promise<string[]> {
    switch (cmd) {
      case "connect":
        return this.connect(args);
      case "disconnect": {
        const name = args[0];
        if (!name) return ["usage: /disconnect <name>"];
        if (name === "shared") return this.dispatch("unshare", []);
        const was = await this.host.remove(name);
        this.urls.delete(name);
        const forgot = forgetConnection(name);
        return [was || forgot ? `Disconnected ${name} and deleted its sign-in from this computer.` : `${name} isn't connected.`];
      }
      case "share": {
        if (!args.length) return ["usage: /share <folder>"];
        const folder = resolve(args.join(" ").replace(/^~(?=$|\/)/, homedir()));
        if (!this.folders.includes(folder)) {
          await this.host.shareFolders([...this.folders, folder]);
          this.folders.push(folder);
        }
        return [`Your AI can read ${folder}, and can't change it.`, "Anyone in this room can ask what's in there, and what it reads goes to your AI provider."];
      }
      case "unshare":
        await this.host.remove("shared");
        return [this.folders.splice(0).length ? "Your AI can't read any folders now. What it already said stays in the room." : "No folders are shared."];
      case "tools":
        return this.list();
      case "allow":
      case "ask":
      case "never":
        return this.permit(cmd, args[0]);
      default:
        throw new Error(`unknown command: /${cmd}`);
    }
  }

  private async connect([target, as]: string[]): Promise<string[]> {
    if (!target) return ["usage: /connect <service or https address> [name]", `services: ${Object.keys(SERVICES).join(", ")}`];
    const { name, url } = resolveService(target, as);
    if (this.host.has(name) || this.connecting.has(name)) throw new Error(`${name} is already connected or connecting. /tools shows what your AI can use.`);
    this.connecting.add(name);
    try {
      this.opts.progress([`Connecting to ${new URL(url).host}…`]);
      const transport = await openService(name, url, {
        signal: this.quit.signal,
        onSignIn: (page) => {
          this.opts.progress([`Sign in to ${name} in your browser. If it didn't open, go to:`, page.href].map(plain));
          (this.opts.openBrowser ?? openInBrowser)(page);
        },
      });
      const count = await this.host.connect(name, transport);
      if (this.quit.signal.aborted) {
        await this.host.close();
        throw new Error("cancelled");
      }
      this.urls.set(name, new URL(url).host);
      return [
        `Connected ${name}: ${count} tools. Your AI has to ask you, here, before it uses any of them.`,
        "What you approve can be repeated in this room, and goes to your AI provider.",
        `/tools lists them · /allow ${name}.<tool> stops asking for one · sign-in saved in ${connectionsPath()}`,
      ];
    } catch (e) {
      if (e instanceof TypeError && e.message === "fetch failed") throw new Error(`couldn't reach ${new URL(url).host}. Check the address and your connection.`);
      throw e;
    } finally {
      this.connecting.delete(name);
    }
  }

  private permit(permission: Permission, target?: string): string[] {
    if (!target) return [`usage: /${permission} <name>.<tool>`];
    const dot = target.indexOf(".");
    const server = dot < 0 ? target : target.slice(0, dot);
    const tool = dot < 0 ? undefined : target.slice(dot + 1);
    if (permission === "allow" && !tool) throw new Error(`name one tool, like /allow ${server}.<tool>. Allowing everything at once isn't supported.`);
    const n = this.host.setPermission(server, tool, permission);
    const what = tool ? `${server}.${tool}` : `${server} (${n} tools)`;
    return [
      permission === "allow"
        ? `${what} now runs without asking you, whoever in the room prompts your AI.`
        : permission === "ask"
          ? `Your AI has to ask you before using ${what}.`
          : `Your AI can't use ${what}.`,
    ];
  }

  private list(): string[] {
    const servers = new Map<string, Record<Permission, string[]>>();
    for (const t of this.host.all) {
      if (!servers.has(t.server)) servers.set(t.server, { allow: [], ask: [], never: [] });
      servers.get(t.server)![t.permission].push(t.tool);
    }
    if (!servers.size) return ["Your AI has no tools. /share <folder> lets it read files, /connect <service> adds one."];
    const words: Record<Permission, string> = { allow: "runs without asking", ask: "asks you first", never: "off" };
    return [...servers].flatMap(([server, by]) => [
      `${server} (${server === "shared" ? this.folders.join(", ") : this.urls.get(server)})`,
      ...(["allow", "ask", "never"] as const).filter((p) => by[p].length).map((p) => `  ${words[p]}: ${by[p].join(", ")}`),
    ]);
  }
}
