// Signing in to a remote MCP service in the browser (OAuth with PKCE), without
// saying how a browser is opened or where sign-ins are kept. Computers do that in
// connect.ts and phones in the app, so nothing here may touch Node.

import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, randomBytes } from "@noble/hashes/utils.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { FetchLike, Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { noValidator } from "./host.js";

/** Services you can connect by name. Any other works by its address. */
export const SERVICES: Record<string, string> = {
  linear: "https://mcp.linear.app/mcp",
  notion: "https://mcp.notion.com/mcp",
  sentry: "https://mcp.sentry.dev/mcp",
};

const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);

export interface SavedSignIn {
  url: string;
  redirect: string;
  client?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
}

/** Where sign-ins are kept. It holds secrets. */
export interface SignInStore {
  get(name: string): SavedSignIn | undefined | Promise<SavedSignIn | undefined>;
  set(name: string, value: SavedSignIn): void | Promise<void>;
}

/** One trip to the browser and back. */
export interface BrowserTrip {
  /** Where the service sends the person afterwards. */
  redirect: string;
  open(page: URL): void;
  /** The query the browser came back with, for this state. Rejects if cancelled. */
  back(state: string): Promise<URLSearchParams>;
  close(): void;
}

export const secure = (u: URL): boolean => u.protocol === "https:" || (u.protocol === "http:" && LOCAL.has(u.hostname));

/** Turn "notion", a saved name, or an address into a name and a URL. */
export function nameService(target: string, savedUrl?: string, as?: string): { name: string; url: string } {
  const known = Object.hasOwn(SERVICES, target) ? SERVICES[target] : savedUrl;
  let url: URL;
  try {
    url = new URL(known ?? target);
  } catch {
    throw new Error(`I don't know "${target}". Use ${Object.keys(SERVICES).join(", ")}, or the service's MCP address (https://…).`);
  }
  if (!secure(url)) throw new Error("the address must start with https://");
  if (url.username || url.password) throw new Error("leave the username and password out of the address");
  const labels = url.hostname.split(".");
  const numeric = /^[\d.]+$|^\[/.test(url.hostname);
  const name = as ?? (known ? target : numeric ? "service" : (labels.at(-2) ?? labels[0]!));
  if (!/^[a-z0-9][\w-]{0,23}$/i.test(name) || name === "shared") throw new Error(`"${name}" can't be used as a name. Give it another name.`);
  return { name, url: url.href };
}

class SignIn implements OAuthClientProvider {
  private verifier = "";
  readonly stateValue = bytesToHex(randomBytes(24));
  needsBrowser = false;

  /** With `show`, this is a sign-in in progress and nothing is saved yet.
   *  Without it, saved tokens are used and refreshed, but no browser opens. */
  constructor(private readonly name: string, private readonly store: SignInStore, private data: SavedSignIn, private show?: (url: URL) => void) {}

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
  private async current(): Promise<SavedSignIn> {
    const saved = this.show ? undefined : await this.store.get(this.name);
    if (saved?.url === this.data.url) this.data = saved;
    return this.data;
  }
  private async keep(change: Partial<SavedSignIn>): Promise<void> {
    this.data = { ...this.data, ...change };
    // Signed out meanwhile? Then don't bring the sign-in back.
    if (!this.show && (await this.store.get(this.name))?.url === this.data.url) await this.store.set(this.name, this.data);
  }
  async clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
    return (await this.current()).client;
  }
  saveClientInformation(client: OAuthClientInformationMixed): Promise<void> {
    return this.keep({ client });
  }
  async tokens(): Promise<OAuthTokens | undefined> {
    return (await this.current()).tokens;
  }
  saveTokens(tokens: OAuthTokens): Promise<void> {
    return this.keep({ tokens });
  }
  saveCodeVerifier(v: string): void {
    this.verifier = v;
  }
  codeVerifier(): string {
    return this.verifier;
  }
  async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): Promise<void> {
    if (scope === "all" || scope === "client") await this.keep({ client: undefined, tokens: undefined });
    if (scope === "tokens") await this.keep({ tokens: undefined });
  }
  redirectToAuthorization(url: URL): void {
    this.needsBrowser = true;
    if (!this.show) throw new Error(`the sign-in has ended. Connect ${this.name} again`);
    if (!secure(url)) throw new Error("the service asked to open an unsafe sign-in address");
    this.show(url);
  }
  async finish(): Promise<void> {
    this.show = undefined;
    await this.store.set(this.name, this.data);
  }
}

/** PKCE hashes with WebCrypto, which React Native doesn't have. */
function ensureDigest(): void {
  const crypto = globalThis.crypto as { subtle?: unknown } | undefined;
  if (!crypto || crypto.subtle) return;
  const digest = async (alg: string, data: ArrayBuffer | Uint8Array): Promise<ArrayBuffer> => {
    if (alg !== "SHA-256") throw new Error(`${alg} is not available here`);
    return new Uint8Array(sha256(new Uint8Array(data as ArrayBuffer))).buffer;
  };
  Object.defineProperty(crypto, "subtle", { value: { digest }, configurable: true });
}

export interface SignInOptions {
  store: SignInStore;
  browser: () => BrowserTrip | Promise<BrowserTrip>;
  fetch?: FetchLike;
}

/** Say what went wrong in words a person can act on. */
function explain(e: unknown, url: string): unknown {
  const text = e instanceof Error ? e.message : String(e);
  const { host } = new URL(url);
  if (/fetch failed|network request failed|could not connect|offline|timed out/i.test(text)) return new Error(`couldn't reach ${host}. Check the address and your connection.`);
  if (/^Streamable HTTP error|Unexpected content type|is not valid JSON/i.test(text)) return new Error(`${host} answered, but not as an MCP service. Check the address, including anything after the slash.`);
  if (/dynamic client registration/i.test(text)) return new Error(`${host} doesn't let new apps sign in this way yet, so Quorum can't connect to it.`);
  return e;
}

/** Get a ready-to-use connection, signing in through the browser if needed. */
export async function signIn(name: string, url: string, opts: SignInOptions): Promise<Transport> {
  try {
    return await signInOnce(name, url, opts);
  } catch (e) {
    throw explain(e, url);
  }
}

async function signInOnce(name: string, url: string, { store, browser, fetch }: SignInOptions): Promise<Transport> {
  const transport = (authProvider: SignIn) => new StreamableHTTPClientTransport(new URL(url), { authProvider, fetch });
  /** Can we get in? Throws if not. */
  const probe = async (auth: SignIn): Promise<void> => {
    const client = new Client({ name: "quorum", version: "1.0.0" }, { jsonSchemaValidator: noValidator });
    try {
      await client.connect(transport(auth) as Transport);
    } finally {
      await client.close().catch(() => {});
    }
  };

  const saved = await store.get(name);
  if (saved?.url === url && saved.tokens) {
    const auth = new SignIn(name, store, saved);
    try {
      await probe(auth);
      return transport(auth) as Transport;
    } catch (e) {
      if (!auth.needsBrowser) throw e; // offline or broken, signing in again won't help
    }
  }

  ensureDigest();
  const trip = await browser();
  try {
    let back: Promise<URLSearchParams> | undefined;
    const auth: SignIn = new SignIn(name, store, { url, redirect: trip.redirect }, (page) => {
      back = trip.back(auth.stateValue);
      back.catch(() => {});
      trip.open(page);
    });
    try {
      await probe(auth);
    } catch (e) {
      if (!back) throw e;
      const q = await back;
      const code = q.get("code");
      // Only an answer to our own question counts.
      if (q.get("state") !== auth.stateValue) throw new Error("the browser came back with someone else's sign-in, so it was ignored");
      if (!code) throw new Error("sign-in was cancelled in the browser");
      await transport(auth).finishAuth(code);
      await probe(auth);
    }
    await auth.finish();
    return transport(auth) as Transport;
  } finally {
    trip.close();
  }
}
