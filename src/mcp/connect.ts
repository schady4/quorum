// Signing in to an MCP service from a computer: opens the default browser, and
// keeps sign-ins in a file only this user can read, next to the provider keys.
// They are only ever sent to the service they came from.

import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { configDir } from "../config/store.js";
import { nameService, secure, signIn, type BrowserTrip, type SavedSignIn } from "./signin.js";

export { SERVICES } from "./signin.js";

const SIGN_IN_TIMEOUT_MS = 5 * 60_000;

export const connectionsPath = (): string => join(configDir(), "connections.json");

function load(): Record<string, SavedSignIn> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(connectionsPath(), "utf8"));
    return Object.assign(Object.create(null), parsed) as Record<string, SavedSignIn>;
  } catch {
    return Object.create(null) as Record<string, SavedSignIn>;
  }
}

function save(name: string, value: SavedSignIn | undefined): void {
  const all = load();
  if (value) all[name] = value;
  else delete all[name];
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  const tmp = `${connectionsPath()}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(all, null, 2) + "\n", { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, connectionsPath());
}

/** Delete a saved sign-in. Returns whether there was one. */
export function forgetConnection(name: string): boolean {
  if (!load()[name]) return false;
  save(name, undefined);
  return true;
}

/** Turn "notion", a saved name, or an address into a name and a URL. */
export const resolveService = (target: string, as?: string): { name: string; url: string } => nameService(target, load()[target]?.url, as);

/** Open the sign-in page. The address comes from a remote server, so only web
 *  addresses are opened, and never through a shell. */
export function openInBrowser(url: URL): void {
  if (!secure(url)) return;
  const [cmd, args] =
    process.platform === "darwin" ? ["open", [url.href]] : process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url.href]] : ["xdg-open", [url.href]];
  const child = spawn(cmd as string, args as string[], { stdio: "ignore", detached: true });
  child.on("error", () => {}); // no browser here; the address is shown too
  child.unref();
}

export interface ConnectOptions {
  /** Show or open the service's sign-in page. */
  onSignIn: (url: URL) => void;
  signal?: AbortSignal;
}

/** The browser comes back to this computer only, on a port picked for this
 *  sign-in, and only a reply carrying our random state is accepted. */
async function browserTrip(opts: ConnectOptions): Promise<BrowserTrip> {
  let expected: string | undefined;
  let settle!: { resolve: (q: URLSearchParams) => void; reject: (e: Error) => void };
  const back = new Promise<URLSearchParams>((resolve, reject) => (settle = { resolve, reject }));
  back.catch(() => {});
  const http = createServer((req, res) => {
    const q = new URL(req.url ?? "/", "http://127.0.0.1");
    const ok = q.pathname === "/callback" && expected !== undefined && q.searchParams.get("state") === expected;
    res.writeHead(ok ? 200 : 404, { "content-type": "text/plain; charset=utf-8", connection: "close" });
    res.end(!ok ? "Not found" : q.searchParams.get("code") ? "You're signed in. Go back to Quorum." : "Sign-in was cancelled. Go back to Quorum.");
    if (ok) settle.resolve(q.searchParams);
  });
  await new Promise<void>((resolve, reject) => http.once("error", reject).listen(0, "127.0.0.1", resolve));
  const timer = setTimeout(() => settle.reject(new Error("nobody signed in within 5 minutes")), SIGN_IN_TIMEOUT_MS);
  const abort = (): void => settle.reject(new Error("cancelled"));
  opts.signal?.addEventListener("abort", abort);
  if (opts.signal?.aborted) abort();
  return {
    redirect: `http://127.0.0.1:${(http.address() as AddressInfo).port}/callback`,
    open: opts.onSignIn,
    back: (state) => {
      expected = state;
      return back;
    },
    close: () => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", abort);
      http.close();
    },
  };
}

/** Get a ready-to-use connection, signing in through the browser if needed. */
export const openService = (name: string, url: string, opts: ConnectOptions): Promise<Transport> =>
  signIn(name, url, { store: { get: (n) => load()[n], set: save }, browser: () => browserTrip(opts) });
