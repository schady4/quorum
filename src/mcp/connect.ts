// Connect a seat to a remote MCP service the way people expect: name it, sign in
// in the browser, done. Sign-ins are saved on this computer (owner-only, next to
// the provider keys) and are only ever sent to the service they came from.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { configDir } from "../config/store.js";

/** Services you can connect by name. Any other works by its address. */
export const SERVICES: Record<string, string> = {
  linear: "https://mcp.linear.app/mcp",
  notion: "https://mcp.notion.com/mcp",
  sentry: "https://mcp.sentry.dev/mcp",
};

const SIGN_IN_TIMEOUT_MS = 5 * 60_000;
const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);

interface Saved {
  url: string;
  redirect: string;
  client?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
}

export const connectionsPath = (): string => join(configDir(), "connections.json");

function load(): Record<string, Saved> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(connectionsPath(), "utf8"));
    return Object.assign(Object.create(null), parsed) as Record<string, Saved>;
  } catch {
    return Object.create(null) as Record<string, Saved>;
  }
}

function save(name: string, value: Saved | undefined): void {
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

const secure = (u: URL): boolean => u.protocol === "https:" || (u.protocol === "http:" && LOCAL.has(u.hostname));

/** Turn "notion", a saved name, or an address into a name and a URL. */
export function resolveService(target: string, as?: string): { name: string; url: string } {
  const known = Object.hasOwn(SERVICES, target) ? SERVICES[target] : load()[target]?.url;
  let url: URL;
  try {
    url = new URL(known ?? target);
  } catch {
    throw new Error(`I don't know "${target}". Use ${Object.keys(SERVICES).join(", ")}, or the service's MCP address (https://…).`);
  }
  if (!secure(url)) throw new Error("the address must start with https://");
  if (url.username || url.password) throw new Error("leave the username and password out of the address");
  const labels = url.hostname.split(".");
  const name = as ?? (known ? target : (labels.at(-2) ?? labels[0]!));
  if (!/^[a-z0-9][\w-]{0,23}$/i.test(name) || name === "shared") throw new Error(`"${name}" can't be used as a name. Add one: /connect <address> <name>`);
  return { name, url: url.href };
}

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

class SignIn implements OAuthClientProvider {
  private verifier = "";
  readonly stateValue = randomBytes(24).toString("base64url");
  needsBrowser = false;

  /** With `show`, this is a sign-in in progress and nothing is saved yet.
   *  Without it, saved tokens are used and refreshed, but no browser opens. */
  constructor(private readonly name: string, private data: Saved, private show?: (url: URL) => void) {}

  get redirectUrl(): string {
    return this.data.redirect;
  }
  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "Quorum",
      redirect_uris: [this.data.redirect],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }
  state(): string {
    return this.stateValue;
  }
  /** Another Quorum window may have refreshed the tokens, so read them fresh. */
  private current(): Saved {
    const saved = this.show ? undefined : load()[this.name];
    if (saved?.url === this.data.url) this.data = saved;
    return this.data;
  }
  private keep(change: Partial<Saved>): void {
    this.data = { ...this.data, ...change };
    // Signed out meanwhile? Then don't bring the sign-in back.
    if (!this.show && load()[this.name]?.url === this.data.url) save(this.name, this.data);
  }
  clientInformation(): OAuthClientInformationMixed | undefined {
    return this.current().client;
  }
  saveClientInformation(client: OAuthClientInformationMixed): void {
    this.keep({ client });
  }
  tokens(): OAuthTokens | undefined {
    return this.current().tokens;
  }
  saveTokens(tokens: OAuthTokens): void {
    this.keep({ tokens });
  }
  saveCodeVerifier(v: string): void {
    this.verifier = v;
  }
  codeVerifier(): string {
    return this.verifier;
  }
  invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): void {
    if (scope === "all" || scope === "client") this.keep({ client: undefined, tokens: undefined });
    if (scope === "tokens") this.keep({ tokens: undefined });
  }
  redirectToAuthorization(url: URL): void {
    this.needsBrowser = true;
    if (!this.show) throw new Error(`the sign-in has ended. Connect ${this.name} again`);
    if (!secure(url)) throw new Error("the service asked to open an unsafe sign-in address");
    this.show(url);
  }
  finish(): void {
    this.show = undefined;
    save(this.name, this.data);
  }
}

const transportFor = (url: string, authProvider?: OAuthClientProvider): StreamableHTTPClientTransport => new StreamableHTTPClientTransport(new URL(url), { authProvider });

/** Can we get in? Throws if not. */
async function probe(url: string, auth: SignIn): Promise<void> {
  const client = new Client({ name: "quorum", version: "1.0.0" });
  try {
    await client.connect(transportFor(url, auth) as Transport);
  } finally {
    await client.close().catch(() => {});
  }
}

export interface ConnectOptions {
  /** Show or open the service's sign-in page. */
  onSignIn: (url: URL) => void;
  signal?: AbortSignal;
}

/** Get a ready-to-use connection, signing in through the browser if needed. */
export async function openService(name: string, url: string, opts: ConnectOptions): Promise<Transport> {
  const saved = load()[name];
  if (saved?.url === url && saved.tokens) {
    const auth = new SignIn(name, saved);
    try {
      await probe(url, auth);
      return transportFor(url, auth) as Transport;
    } catch (e) {
      if (!auth.needsBrowser) throw e; // offline or broken, signing in again won't help
    }
  }

  // The browser comes back to this computer only, on a port picked for this
  // sign-in, and only a reply carrying our random state is accepted.
  let auth: SignIn;
  let settle!: { resolve: (code: string) => void; reject: (e: Error) => void };
  const code = new Promise<string>((resolve, reject) => (settle = { resolve, reject }));
  code.catch(() => {});
  const http = createServer((req, res) => {
    const q = new URL(req.url ?? "/", "http://127.0.0.1");
    const ok = q.pathname === "/callback" && q.searchParams.get("state") === auth.stateValue;
    const got = q.searchParams.get("code");
    res.writeHead(ok ? 200 : 404, { "content-type": "text/plain; charset=utf-8", connection: "close" });
    res.end(!ok ? "Not found" : got ? "You're signed in. Go back to Quorum." : "Sign-in was cancelled. Go back to Quorum.");
    if (!ok) return;
    if (got) settle.resolve(got);
    else settle.reject(new Error("sign-in was cancelled in the browser"));
  });
  await new Promise<void>((resolve, reject) => http.once("error", reject).listen(0, "127.0.0.1", resolve));
  const timer = setTimeout(() => settle.reject(new Error("nobody signed in within 5 minutes")), SIGN_IN_TIMEOUT_MS);
  const abort = (): void => settle.reject(new Error("cancelled"));
  opts.signal?.addEventListener("abort", abort);
  if (opts.signal?.aborted) abort();
  try {
    auth = new SignIn(name, { url, redirect: `http://127.0.0.1:${(http.address() as AddressInfo).port}/callback` }, opts.onSignIn);
    try {
      await probe(url, auth);
    } catch (e) {
      if (!auth.needsBrowser) throw e;
      const got = await code;
      await transportFor(url, auth).finishAuth(got);
      await probe(url, auth);
    }
    auth.finish();
    return transportFor(url, auth) as Transport;
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", abort);
    http.close();
  }
}
