// The Slack bridge engine — a third kind of seat on the bus.
//
// This is the whole bridge MINUS Slack's SDK and minus the network: it takes an
// injected `SlackGateway` (post to a channel / reply to a command) and a factory
// that mints room seats, so every rule below — per-user identity, inbound dedup,
// ordered outbound relay, `/quorum` dispatch, graceful shutdown — is exercised
// by test/bridge.test.ts with fakes, no live workspace required. The real Slack
// wiring is the thin adapter in bolt.ts.
//
// Design of record: docs/wiki/Slack-Bridge.md. The non-negotiables it enforces:
//   • Multiplayer AI + provenance — one RoomClient PER Slack user (Model B), so
//     native seats and AIs receive real {author, content} and address people by
//     name. That's what `makeSeat(handle, "human")` per user gives us.
//   • Keys never touch Slack — `/quorum key` is refused in commands.ts; seats are
//     summoned on the bridge host with ITS credentials, never a key from Slack.
//   • No silent loss — both directions record exactly what was relayed
//     (CursorStore), so a restart resumes where the last run stopped, `kill -9`
//     included. What came from Slack is recognized by op id, never by handle, so
//     people who share a name can't mask each other.

import { plainMessage } from "../../core/chat.js";
import type { Entry } from "../../core/crdt.js";
import { parseQuorumCommand, QUORUM_HELP } from "./commands.js";
import type { CursorStore } from "./cursors.js";

/** The minimal room-seat surface the bridge uses — structurally satisfied by the
 *  SDK's `RoomClient`, and by the fake in tests. */
export interface RoomSeat {
  /** Prefix of every op id this seat writes ("clientId:counter"). */
  readonly clientId: string;
  readonly handle: string;
  participants: string[];
  agents: string[];
  connect(): void;
  close(): void;
  send(text: string): void;
  fork(branches: string[]): void;
  setDecision(branch: string, key: string, value: string): void;
  merge(a: string, b: string): Promise<{ conflicts: number; arbitrated: boolean }>;
  entries(): Entry[];
  on(event: "update", fn: (entries: Entry[]) => void): unknown;
  on(event: "presence", fn: (participants: string[]) => void): unknown;
  on(event: "denied", fn: (reason: string) => void): unknown;
}

/** Thrown by a gateway when Slack will never accept this message, so the bridge
 *  skips it instead of holding up everything behind it. */
export class UndeliverableError extends Error {}

/** What Slack history says about the time the bridge was down. */
export interface Recovered {
  /** Room op ids already visible in the channel. */
  postedOps: string[];
  /** Slack messages to relay, oldest first. Ones already relayed are skipped. */
  missed: InboundMessage[];
}

/** What the engine needs from Slack in the channel direction: `post` puts a
 *  message in the bridged channel (Quorum→Slack) and returns its `ts`. Replying
 *  to a `/quorum` command is a separate, per-invocation responder (each Slack
 *  command carries its own short-lived `response_url`), passed into
 *  `onSlackCommand` rather than held here. */
export interface SlackGateway {
  post(msg: { text: string; username?: string; quorumOp?: string }): Promise<string>;
}

/** Reply to a single `/quorum` invocation — ephemeral to the caller, or posted
 *  in-channel. One of these is handed to `onSlackCommand` per command. */
export type CommandResponder = (msg: { text: string; inChannel: boolean }) => Promise<void>;

/** One inbound Slack chat message (already resolved by the adapter). */
export interface InboundMessage {
  userId: string;
  userName: string;
  text: string;
  ts: string;
}

export interface BridgeOptions {
  gateway: SlackGateway;
  cursors: CursorStore;
  /** Mint a room seat bound to a handle. The bridge's own control seat is made
   *  with kind "agent"; each Slack user gets one with kind "human". */
  makeSeat: (handle: string, kind: "human" | "agent") => RoomSeat;
  /** Human-readable room/channel labels, for banners and status. */
  room: string;
  channel?: string;
  /** The bridge's own control-seat handle (issues fork/set/merge). */
  bridgeHandle?: string;
  /** Map a Slack user to a stable Quorum handle. Default: a slug of the name. */
  handleFor?: (user: { id: string; name: string }) => string;
  /** Seat an AI on the bridge host using ITS OWN credentials (never a Slack key).
   *  Returns a disposer. Absent ⇒ `/quorum agent` reports it's unavailable. */
  seatAgent?: (spec: { handle: string; provider?: string; model?: string }) => Promise<() => void>;
  /** Announce native joins/leaves into Slack. Default true. */
  announcePresence?: boolean;
  /** How long to wait before retrying a failed Slack post. Default 5s. */
  retryMs?: number;
  /** The relay refused the bridge for good, e.g. the room key changed. */
  onFatal?: (err: Error) => void;
  log?: (line: string) => void;
}

const MAX_HANDLE_TRIES = 20;

/** Default handle mapping: a filesystem-safe slug of the Slack display name. */
export function defaultHandleFor(user: { id: string; name: string }): string {
  const slug = (user.name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || `slack-${user.id}`;
}

export class SlackBridge {
  private readonly gateway: SlackGateway;
  private readonly cursors: CursorStore;
  private readonly makeSeat: (handle: string, kind: "human" | "agent") => RoomSeat;
  private readonly handleFor: (user: { id: string; name: string }) => string;
  private readonly bridgeHandle: string;
  private readonly announcePresence: boolean;
  private readonly log: (line: string) => void;

  private outbound: RoomSeat | null = null;
  /** One seat per active Slack user — real presence + provenance (Model B). */
  private readonly userSeats = new Map<string, RoomSeat>();
  private readonly agentDisposers = new Map<string, () => void>();
  private lastPresence: string[] = [];
  private bannerDue = true;
  private pumping = false;
  private closing = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Inbound messages relay strictly one after another, starting once start()
   *  has joined the room and caught up. */
  private inbound: Promise<void>;
  private openInbound!: () => void;
  /** Rejects any join still waiting when the bridge shuts down. */
  private readonly aborts = new Set<(err: Error) => void>();

  constructor(private readonly opts: BridgeOptions) {
    this.gateway = opts.gateway;
    this.cursors = opts.cursors;
    this.makeSeat = opts.makeSeat;
    this.handleFor = opts.handleFor ?? defaultHandleFor;
    this.bridgeHandle = opts.bridgeHandle ?? "slack-bridge";
    this.announcePresence = opts.announcePresence ?? true;
    this.log = opts.log ?? (() => {});
    this.inbound = new Promise((r) => (this.openInbound = r));
  }

  /** Join the room, catch up on anything missed while the bridge was down, then
   *  relay live. The control seat is the bridge's ears: it holds a full room
   *  replica and drives the Quorum→Slack direction. Rejects if the relay refuses
   *  the bridge. */
  async start(recovered?: Recovered): Promise<void> {
    this.log(`bridge starting: #${this.opts.channel ?? "?"} ⟷ ${this.opts.room}`);
    if (recovered) this.cursors.markPosted(...recovered.postedOps);
    await this.joinControl();
    for (const msg of recovered?.missed ?? []) {
      await this.relayIn(msg).catch((err) => this.log(`inbound failed: ${errMsg(err)}`));
    }
    this.openInbound();
  }

  // --- Seats ------------------------------------------------------------------

  /** Seat someone, trying further handles while the wanted one is taken. The
   *  relay allows one live client per handle and refuses the rest for good, so
   *  without this a Slack user who shares a name with a room member would be
   *  typing into a seat that never joined. Resolves once the seat is in. */
  private async join(base: string, kind: "human" | "agent", onLost: (err: Error) => void): Promise<RoomSeat> {
    for (let i = 0; i < MAX_HANDLE_TRIES; i++) {
      if (this.closing) throw new Error("bridge is shutting down");
      const handle = i === 0 ? base : i === 1 ? `${base}-slack` : `${base}-slack-${i}`;
      const seat = this.makeSeat(handle, kind);
      let joined = false;
      const refusal = await new Promise<string | null>((resolve, reject) => {
        const abort = (err: Error): void => {
          seat.close();
          reject(err);
        };
        this.aborts.add(abort);
        const settle = (reason: string | null): void => {
          this.aborts.delete(abort);
          joined = reason === null;
          resolve(reason);
        };
        // The first update is the relay's welcome.
        seat.on("update", () => {
          if (!joined) settle(null);
        });
        seat.on("denied", (reason) => {
          if (joined) onLost(new Error(reason)); // refused on a later reconnect
          else settle(reason);
        });
        this.cursors.ownSite(seat.clientId);
        seat.connect();
      });
      if (refusal === null) return seat;
      seat.close();
      if (!/already in use/.test(refusal)) throw new Error(`relay refused @${handle}: ${refusal}`);
      this.log(`@${handle} is taken, trying another handle`);
    }
    throw new Error(`no free handle for @${base}`);
  }

  private async joinControl(): Promise<void> {
    const seat = await this.join(this.bridgeHandle, "agent", (err) => {
      this.log(`control seat lost (${err.message}), rejoining`);
      this.joinControl().catch((e) => {
        if (!this.closing) this.opts.onFatal?.(asError(e));
      });
    });
    this.outbound = seat;
    // First link only: existing history is not dumped into Slack. After a
    // restart, whatever isn't recorded as posted is what Slack missed.
    if (!this.cursors.linked) this.cursors.link(seat.entries().map((e) => e.id));
    seat.on("update", () => void this.pump());
    seat.on("presence", (p) => this.onPresence(p));
    this.lastPresence = seat.participants;
    void this.pump();
  }

  private async seatForUser(userId: string, userName: string): Promise<RoomSeat> {
    const existing = this.userSeats.get(userId);
    if (existing) return existing;
    const seat = await this.join(this.handleFor({ id: userId, name: userName }), "human", (err) => {
      // Rejoin right away: the new seat also delivers anything this one wrote
      // to the shared room store while it was disconnected.
      this.log(`seat for ${userName} lost (${err.message}), rejoining`);
      this.userSeats.delete(userId);
      this.enqueue(async () => void (await this.seatForUser(userId, userName)));
    });
    this.userSeats.set(userId, seat);
    this.log(`seated Slack user ${userName} as @${seat.handle}`);
    return seat;
  }

  /** Handles held by the bridge itself. */
  private ownHandles(): Set<string> {
    const own = new Set([...this.userSeats.values()].map((s) => s.handle));
    if (this.outbound) own.add(this.outbound.handle);
    return own;
  }

  // --- Quorum → Slack ---------------------------------------------------------

  /** Post everything Slack hasn't had yet, one at a time, in order. A message is
   *  recorded only after Slack confirms it. A failed post stops the run and is
   *  retried on a timer, so nothing is skipped or reordered. */
  private async pump(): Promise<void> {
    if (this.pumping || this.closing || !this.outbound) return;
    this.pumping = true;
    try {
      if (this.bannerDue) {
        const ts = await this.gateway.post({
          text: `🔗 bridged to Quorum room *${this.opts.room}* — messages here are shared outside Slack (other room members + any AI seats).`,
        });
        this.bannerDue = false;
        this.cursors.markLinkedAt(ts);
      }
      for (let next = this.nextUnposted(); next && !this.closing; next = this.nextUnposted()) {
        try {
          const text = plainMessage(next.value); // reactions, edits and files aren't text
          if (text?.trim()) await this.gateway.post({ text, username: next.via ? `${next.author} (sent by ${next.via})` : next.author, quorumOp: next.id });
        } catch (err) {
          if (!(err instanceof UndeliverableError)) throw err;
          this.log(`Slack rejected a message from ${next.author}, skipping it: ${err.message}`);
        }
        this.cursors.markPosted(next.id);
      }
    } catch (err) {
      this.log(`post failed (will retry): ${errMsg(err)}`);
      this.retryLater();
    } finally {
      this.pumping = false;
    }
  }

  private retryLater(): void {
    if (this.retryTimer || this.closing) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.pump();
    }, this.opts.retryMs ?? 5_000);
  }

  /** The earliest room entry we haven't accounted for yet, in sequence order. */
  private nextUnposted(): Entry | undefined {
    return this.outbound?.entries().find((e) => !this.cursors.hasPosted(e.id));
  }

  private onPresence(participants: string[]): void {
    if (!this.announcePresence) {
      this.lastPresence = participants;
      return;
    }
    const own = this.ownHandles();
    const before = new Set(this.lastPresence);
    const after = new Set(participants);
    const joined = participants.filter((p) => !before.has(p) && !own.has(p));
    const left = this.lastPresence.filter((p) => !after.has(p) && !own.has(p));
    this.lastPresence = participants;
    for (const p of joined) void this.gateway.post({ text: `➕ *${p}* joined the room` }).catch(() => {});
    for (const p of left) void this.gateway.post({ text: `➖ *${p}* left the room` }).catch(() => {});
  }

  // --- Slack → Quorum ---------------------------------------------------------

  /** Relay one Slack chat message into the room, authored as that user's handle.
   *  Messages go in the order they are handed over. Idempotent: a `ts` that was
   *  already relayed is dropped. Resolves when the message has been handled. */
  onSlackMessage(msg: InboundMessage): Promise<void> {
    return this.enqueue(() => this.relayIn(msg));
  }

  private enqueue(job: () => Promise<void>): Promise<void> {
    this.inbound = this.inbound.then(async () => {
      if (this.closing) return;
      await job().catch((err) => this.log(`inbound failed: ${errMsg(err)}`));
    });
    return this.inbound;
  }

  private async relayIn(msg: InboundMessage): Promise<void> {
    const text = msg.text.trim();
    if (!text || this.cursors.hasSeen(msg.ts)) return;
    const seat = await this.seatForUser(msg.userId, msg.userName);
    seat.send(text);
    // send() writes the durable room log before it broadcasts. Recording the ts
    // only afterwards means a crash in between repeats a message, never loses it.
    this.cursors.markInbound(msg.ts);
  }

  // --- /quorum commands -------------------------------------------------------

  async onSlackCommand(cmd: { userId: string; text: string }, respond: CommandResponder): Promise<void> {
    const parsed = parseQuorumCommand(cmd.text);
    const room = this.outbound;
    if (!room && !["help", "refused", "error"].includes(parsed.kind)) {
      return respond({ text: "⏳ The bridge is still connecting to the room. Try again shortly.", inChannel: false });
    }
    switch (parsed.kind) {
      case "help":
        return respond({ text: QUORUM_HELP, inChannel: false });
      case "refused":
        return respond({ text: `⛔ ${parsed.reason}`, inChannel: false });
      case "error":
        return respond({ text: `⚠️ ${parsed.message}`, inChannel: false });

      case "status":
        return respond({ text: this.statusText(), inChannel: true });

      case "fork":
        room!.fork([parsed.a, parsed.b]);
        return respond({ text: `🔱 forked into *${parsed.a}* and *${parsed.b}*`, inChannel: true });

      case "set":
        room!.setDecision(parsed.branch, parsed.key, parsed.value);
        return respond({ text: `✏️ set *${parsed.key}* = \`${parsed.value}\` on *${parsed.branch}*`, inChannel: true });

      case "merge": {
        let r;
        try {
          r = await room!.merge(parsed.a, parsed.b);
        } catch (err) {
          return respond({ text: `⚠️ couldn't merge: ${errMsg(err)}`, inChannel: false });
        }
        const how = r.arbitrated ? "AI-arbitrated" : "original values kept";
        const note = r.conflicts ? ` (${r.conflicts} conflict${r.conflicts === 1 ? "" : "s"}, ${how})` : "";
        return respond({ text: `🔀 merged *${parsed.a}* + *${parsed.b}*${note}`, inChannel: true });
      }

      case "agent": {
        if (!this.opts.seatAgent) {
          return respond({
            text: "⛔ This bridge host has no AI seating configured. Run `quorum setup` on the host to add provider credentials.",
            inChannel: false,
          });
        }
        if (this.agentDisposers.has(parsed.handle)) {
          return respond({ text: `⚠️ @${parsed.handle} is already seated.`, inChannel: false });
        }
        try {
          const dispose = await this.opts.seatAgent({ handle: parsed.handle, provider: parsed.provider, model: parsed.model });
          this.agentDisposers.set(parsed.handle, dispose);
          const via = parsed.provider ? ` (${parsed.provider}${parsed.model ? `/${parsed.model}` : ""})` : "";
          return respond({ text: `🤖 seated *@${parsed.handle}*${via} — mention it in the channel to talk.`, inChannel: true });
        } catch (err) {
          return respond({ text: `⚠️ couldn't seat @${parsed.handle}: ${errMsg(err)}`, inChannel: false });
        }
      }
    }
  }

  private statusText(): string {
    const own = this.ownHandles();
    const live = this.lastPresence.filter((p) => !own.has(p));
    const ai = (this.outbound?.agents ?? []).filter((a) => !own.has(a));
    const slackUsers = [...this.userSeats.values()].map((s) => s.handle);
    return [
      `*Quorum bridge* — #${this.opts.channel ?? "?"} ⟷ *${this.opts.room}*`,
      `• live in room: ${live.length ? live.join(", ") : "(none)"}`,
      `• AI seats: ${ai.length ? ai.join(", ") : "(none)"}`,
      `• Slack users bridged: ${slackUsers.length ? slackUsers.join(", ") : "(none)"}`,
      `• last Slack message relayed: ${this.cursors.slackTs}`,
    ].join("\n");
  }

  // --- Lifecycle --------------------------------------------------------------

  /** Graceful shutdown — a nicety, not a crutch: progress is persisted after
   *  every message, so a `kill -9` recovers the same way. This just tidies up: announce offline, dispose AI seats, close sockets. */
  async shutdown(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    for (const abort of this.aborts) abort(new Error("bridge is shutting down"));
    this.aborts.clear();
    try {
      await this.gateway.post({ text: "🔌 Quorum bridge going offline." });
    } catch {
      /* best-effort */
    }
    for (const [handle, dispose] of this.agentDisposers) {
      try {
        dispose();
      } catch (err) {
        this.log(`dispose ${handle} failed: ${errMsg(err)}`);
      }
    }
    this.agentDisposers.clear();
    for (const seat of this.userSeats.values()) {
      try {
        seat.close();
      } catch {
        /* ignore */
      }
    }
    this.userSeats.clear();
    try {
      this.outbound?.close();
    } catch {
      /* ignore */
    }
    this.log("bridge offline");
  }
}

function asError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}
function errMsg(err: unknown): string {
  return asError(err).message;
}
