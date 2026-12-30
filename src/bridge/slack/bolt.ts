// The real Slack wiring — the ONLY file that touches @slack/bolt, and it does so
// through a dynamic import so the dependency stays out of the core bundle (the
// RFC's "ship as a separate package" intent, honored in-tree: nothing else in
// Quorum imports Bolt, and the SDK's published surface never pulls it in).
//
// Everything with real logic lives in core.ts / commands.ts / cursors.ts and is
// unit-tested with fakes. This file just:
//   • builds a SlackGateway backed by chat.postMessage (stamping quorumOp into
//     message metadata for outbound idempotency),
//   • mints real RoomClient seats (one per Slack user — Model B identity),
//   • seats AIs on THIS host with THIS host's credentials (never a Slack key),
//   • routes the `/quorum` slash command and channel messages into the engine,
//   • and installs graceful SIGINT/SIGTERM shutdown.
//
// Socket Mode (no public URL) is used deliberately: it's the lowest-surface,
// self-hosted path from docs/wiki/Slack-Bridge.md → "Slack policy & compliance".

import { join as pathJoin } from "node:path";
import { homedir } from "node:os";
import { RoomClient } from "../../net/client.js";
import { FileRoomStore, type RoomStore, type StoredFrame } from "../../session/store.js";
import { spawnAgent } from "../../agent/spawn.js";
import { getProvider } from "../../providers/index.js";
import { loadCredentials, missingRequired } from "../../config/credentials.js";
import { SlackBridge, UndeliverableError, type InboundMessage, type Recovered, type RoomSeat, type SlackGateway } from "./core.js";
import { CursorStore } from "./cursors.js";

export interface BoltBridgeConfig {
  /** Slack Socket-Mode credentials. */
  botToken: string; // xoxb-…
  appToken: string; // xapp-… (Socket Mode)
  /** The single channel this bridge relays. */
  channelId: string;
  channelName?: string;
  /** The Quorum room binding (the room key lives HERE, never in Slack). */
  relayUrl: string;
  room: string;
  key?: string;
  /** Where cursors + the durable room log are kept. */
  stateDir?: string;
  /** Default provider/model for `/quorum agent` when the command omits them. */
  defaultProvider?: string;
  defaultModel?: string;
}

/** Build the whole config from the environment — the shape the CLI passes in. */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): BoltBridgeConfig {
  const need = (k: string): string => {
    const v = env[k];
    if (!v) throw new Error(`Missing ${k}. The Slack bridge needs SLACK_BOT_TOKEN, SLACK_APP_TOKEN, SLACK_CHANNEL, and QUORUM_ROOM.`);
    return v;
  };
  return {
    botToken: need("SLACK_BOT_TOKEN"),
    appToken: need("SLACK_APP_TOKEN"),
    channelId: need("SLACK_CHANNEL"),
    channelName: env.SLACK_CHANNEL_NAME,
    relayUrl: env.QUORUM_RELAY ?? "ws://localhost:8787",
    room: need("QUORUM_ROOM"),
    key: env.QUORUM_KEY,
    stateDir: env.QUORUM_BRIDGE_STATE,
    defaultProvider: env.QUORUM_AGENT_PROVIDER ?? "anthropic",
    defaultModel: env.QUORUM_AGENT_MODEL,
  };
}

interface BoltHandle {
  stop(): Promise<void>;
}

/** Slack will never accept these, however often they are retried. */
const UNDELIVERABLE = new Set(["msg_too_long", "no_text", "msg_blocks_too_long"]);

/** Plain user text. Everything else (edits, joins, bot posts) is not relayed. */
const TEXT_SUBTYPES = new Set([undefined, "file_share", "me_message", "thread_broadcast"]);
const isUserText = (m: any): boolean => Boolean(m.user) && !m.bot_id && TEXT_SUBTYPES.has(m.subtype);

/** Every seat shares one room log. Without this each would append its own copy
 *  of every message. */
class SharedRoomStore implements RoomStore {
  private readonly ids = new Set<string>();
  constructor(private readonly inner: RoomStore) {}
  load(room: string): StoredFrame[] {
    const frames = this.inner.load(room);
    for (const f of frames) this.ids.add((f.op as { id: string }).id);
    return frames;
  }
  append(room: string, frame: StoredFrame): void {
    const { id } = frame.op as { id: string };
    if (this.ids.has(id)) return;
    this.inner.append(room, frame);
    this.ids.add(id);
  }
}

/** Start the bridge against a live Slack workspace. Resolves once both sides are
 *  connected and caught up; rejects if the relay refuses the bridge. Call `stop()` (or send SIGINT/SIGTERM) to shut down gracefully. */
export async function runSlackBridge(
  config: BoltBridgeConfig,
  // @ts-ignore optional dependency, see below
  loadBolt: () => Promise<any> = () => import("@slack/bolt"),
): Promise<BoltHandle> {
  // Optional peer dependency, resolved only when the bridge actually runs. Kept
  // as a dynamic import (above) so neither `tsc` nor the core bundle require
  // @slack/bolt to be installed.
  let Bolt: any;
  try {
    Bolt = await loadBolt();
    if (!Bolt.App) Bolt = Bolt.default;
  } catch {
    throw new Error("@slack/bolt is not installed. Run `npm i @slack/bolt` on the bridge host to use `quorum bridge slack`.");
  }

  const app = new Bolt.App({
    token: config.botToken,
    appToken: config.appToken,
    socketMode: true,
    logLevel: Bolt.LogLevel?.WARN,
  });
  const web = app.client;

  const stateDir = config.stateDir ?? pathJoin(homedir(), ".quorum", "bridge", slug(`${config.room}-${config.channelId}`));
  const cursors = new CursorStore(pathJoin(stateDir, "cursors.json"));
  // One shared durable room log — every seat reseeds the relay from it, so the
  // Quorum side self-heals after a relay restart (the "no data loss" guarantee).
  const store = new SharedRoomStore(new FileRoomStore(pathJoin(stateDir, "room")));

  const gateway: SlackGateway = {
    async post({ text, username, quorumOp }): Promise<string> {
      const res = await web.chat.postMessage({
        channel: config.channelId,
        // Room text is untrusted here: unescaped, "<!channel>" would ping everyone.
        text: quorumOp ? escapeSlack(text) : text,
        ...(username ? { username } : {}),
        ...(quorumOp
          ? { metadata: { event_type: "quorum_relay", event_payload: { quorumOp } } }
          : {}),
      }).catch((err: any) => {
        throw UNDELIVERABLE.has(err?.data?.error) ? new UndeliverableError(err.data.error) : err;
      });
      return String(res.ts ?? "");
    },
  };

  const makeSeat = (handle: string, kind: "human" | "agent"): RoomSeat => {
    const seat = new RoomClient(config.relayUrl, config.room, handle, config.key, kind);
    seat.store = store;
    return seat as unknown as RoomSeat;
  };

  const seatAgent = async (spec: { handle: string; provider?: string; model?: string }): Promise<() => void> => {
    const providerId = spec.provider ?? config.defaultProvider ?? "anthropic";
    const provider = getProvider(providerId);
    if (!provider) throw new Error(`unknown provider "${providerId}"`);
    const missing = missingRequired(provider, loadCredentials(provider));
    if (missing.length) throw new Error(`${providerId} is missing ${missing.join(", ")} on the bridge host — run \`quorum setup\``);
    const seat = spawnAgent({
      relayUrl: config.relayUrl,
      room: config.room,
      handle: spec.handle,
      key: config.key,
      providerId,
      model: spec.model ?? config.defaultModel,
    });
    return () => seat.close();
  };

  let fail: (err: Error) => void = () => {};
  const bridge = new SlackBridge({
    onFatal: (err) => fail(err),
    gateway,
    cursors,
    makeSeat,
    seatAgent,
    room: config.room,
    channel: config.channelName ?? config.channelId,
    log: (line) => console.error(`[bridge] ${line}`),
  });

  const toInbound = async (message: any): Promise<InboundMessage> => ({
    userId: message.user,
    userName: await displayName(web, message.user),
    text: unescapeSlack(await resolveMentions(web, String(message.text ?? ""))),
    ts: message.ts,
  });

  // Channel chat → the room. Name lookups take varying time, so messages are
  // resolved one after another to keep the order people wrote them in.
  let lookups: Promise<void> = Promise.resolve();
  app.message(async ({ message }: any) => {
    if (message.channel !== config.channelId || !isUserText(message)) return;
    lookups = lookups
      .then(async () => void bridge.onSlackMessage(await toInbound(message)))
      .catch((err) => console.error(`[bridge] inbound failed: ${err}`));
  });

  /** Read what happened in the channel since the last run. */
  const recover = async (): Promise<Recovered | undefined> => {
    const oldest = cursors.resumeFrom;
    if (oldest === null) return undefined;
    const messages: any[] = [];
    let cursor: string | undefined;
    do {
      const res = await web.conversations.history({
        channel: config.channelId,
        oldest,
        inclusive: true,
        include_all_metadata: true,
        limit: 200,
        ...(cursor ? { cursor } : {}),
      });
      messages.push(...(res.messages ?? []));
      cursor = res.response_metadata?.next_cursor || undefined;
    } while (cursor);
    messages.sort((a, b) => Number(a.ts) - Number(b.ts));

    const postedOps = messages
      .filter((m) => m.bot_id && m.metadata?.event_type === "quorum_relay")
      .map((m) => String(m.metadata.event_payload?.quorumOp ?? ""))
      .filter(Boolean);
    const missed: InboundMessage[] = [];
    for (const m of messages) if (isUserText(m) && !cursors.hasSeen(m.ts)) missed.push(await toInbound(m));
    return { postedOps, missed };
  };

  // The single registered slash command — everything structured lives under it,
  // so it can never collide with Slack's `/` built-ins or another app's command.
  app.command("/quorum", async ({ command, ack, respond }: any) => {
    await ack();
    await bridge.onSlackCommand(
      { userId: command.user_id, text: command.text ?? "" },
      async ({ text, inChannel }) => {
        await respond({ text, response_type: inChannel ? "in_channel" : "ephemeral" });
      },
    );
  });

  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await bridge.shutdown();
    try {
      await app.stop();
    } catch {
      /* ignore */
    }
  };
  const onSignal = (): void => void stop().then(() => process.exit(0));
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  fail = (err) => {
    console.error(`[bridge] stopped: ${err.message}`);
    void stop().then(() => process.exit(1));
  };

  try {
    // Listen first, then read history: live messages wait inside the bridge until
    // start() is done, so nothing falls between the two.
    await app.start();
    const recovered = await recover().catch((err) => {
      console.error(`[bridge] couldn't read Slack history, so messages sent there while the bridge was down are not relayed: ${err}`);
      return undefined;
    });
    await bridge.start(recovered);
    // Slack doesn't reliably resend what it couldn't deliver while the socket was
    // down, so every later reconnect reads history again. Repeats are dropped.
    app.receiver?.client?.on?.("connected", () => {
      lookups = lookups
        .then(async () => {
          for (const msg of (await recover())?.missed ?? []) void bridge.onSlackMessage(msg);
        })
        .catch((err) => console.error(`[bridge] couldn't read Slack history after a reconnect: ${err}`));
    });
  } catch (err) {
    await stop();
    throw err;
  }
  return { stop };
}

/** Resolve a Slack user id to a display name (cached per process). */
const nameCache = new Map<string, string>();
async function displayName(web: any, userId: string): Promise<string> {
  if (!userId) return "someone";
  const hit = nameCache.get(userId);
  if (hit) return hit;
  try {
    const res = await withTimeout<any>(web.users.info({ user: userId }), 10_000);
    const p = res.user?.profile ?? {};
    const name = p.display_name || p.real_name || res.user?.name || userId;
    nameCache.set(userId, name);
    return name;
  } catch {
    return userId;
  }
}

/** Rewrite Slack's `<@U…>` mention encoding into `@name` so the room (and AIs)
 *  see readable handles instead of opaque ids. */
async function resolveMentions(web: any, text: string): Promise<string> {
  const ids = [...text.matchAll(/<@([A-Z0-9]+)>/g)].map((m) => m[1]);
  let out = text;
  for (const id of ids) {
    const name = await displayName(web, id);
    out = out.replaceAll(`<@${id}>`, `@${name}`);
  }
  return out;
}

/** Slack escapes exactly these three characters in message text. */
function escapeSlack(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function unescapeSlack(text: string): string {
  return text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

/** One stuck lookup must not hold up every message behind it. */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timed out")), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

function slug(s: string): string {
  return s.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "room";
}
