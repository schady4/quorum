// An AI participant. It joins a room exactly like a human — as a RoomClient —
// but its "input" is the converged message stream and its output is a model
// reply. This is the piece that makes the thing multiplayer *AI*: the AI holds
// a seat, it isn't a feature bolted onto one human's client.
//
// Two disciplines keep it well-behaved:
//   - loop guard: it never reacts to its own messages, and it responds to each
//     triggering message at most once.
//   - trigger policy: by default it speaks only when @mentioned, so AI seats
//     don't talk over the room or spiral into AI-to-AI loops. Swap the policy
//     for anything (always-on, addressed-questions-only) without touching the
//     model call.

import { RoomClient } from "../net/client.js";
import type { Entry } from "../core/crdt.js";
import type { Responder } from "./responder.js";

export type TriggerPolicy = (latest: Entry, entries: Entry[], self: string) => boolean;

/** Default: respond only when the message text @mentions this seat's handle. */
export const mentionTrigger: TriggerPolicy = (latest, _entries, self) =>
  latest.value.toLowerCase().includes(`@${self.toLowerCase()}`);

/** A request to spin up another AI seat on a chosen model to own a subtask. */
export interface DelegateSpec {
  handle: string;
  providerId?: string;
  model?: string;
  task: string;
}

// "@self delegate <handle> [using <provider>[/<model>]] to <task>"
const DELEGATE_RE =
  /delegate\s+(\S+?)(?:\s+using\s+([a-z0-9-]+)(?:\/([\w.:-]+))?)?\s+to\s+([\s\S]+)/i;

/** Parse a delegation directive addressed to `self`, or null if it isn't one. */
export function parseDelegate(text: string, self: string): DelegateSpec | null {
  if (!text.toLowerCase().includes(`@${self.toLowerCase()}`)) return null;
  const m = DELEGATE_RE.exec(text);
  if (!m) return null;
  return { handle: m[1].replace(/^@/, ""), providerId: m[2], model: m[3], task: m[4].trim() };
}

export interface AgentSeatOptions {
  relayUrl: string;
  room: string;
  handle: string;
  /** Shared room secret, if the relay requires one. */
  key?: string;
  respond: Responder;
  shouldRespond?: TriggerPolicy;
  /** Handle a delegation directive by spinning up another seat. When set, a
   *  "@self delegate ..." message delegates instead of being answered. */
  onDelegate?: (spec: DelegateSpec) => void;
  onReply?: (text: string) => void;
  onError?: (err: Error) => void;
  /** Fired right before a reply generation call starts, so a caller can show a
   *  "thinking" indicator instead of leaving the terminal silent mid-request —
   *  a slow model shouldn't look indistinguishable from a stuck one. */
  onThinking?: () => void;
}

export class AgentSeat {
  private client: RoomClient;
  private busy = false;
  private handled = new Set<string>();
  private trigger: TriggerPolicy;
  private closed = false;
  /** Seats this one started. They run on the same person's machine and key, so
   *  they leave when it does. */
  private readonly children = new Set<{ close(): void }>();

  constructor(private readonly opts: AgentSeatOptions) {
    this.client = new RoomClient(opts.relayUrl, opts.room, opts.handle, opts.key, "agent");
    this.trigger = opts.shouldRespond ?? mentionTrigger;
    this.client.on("update", (entries: Entry[]) => {
      void this.onUpdate(entries);
    });
    // A refused join (wrong room key) is terminal — surface it to the caller.
    this.client.on("denied", (reason: string) => {
      this.opts.onError?.(new Error(`join denied: ${reason}`));
    });
  }

  get roomClient(): RoomClient {
    return this.client;
  }

  start(): void {
    this.client.connect();
  }

  /** Leave the room, along with every seat this one started. If someone is
   *  waiting on an answer, say it isn't coming. That message isn't checkpointed
   *  as handled, so the seat still answers it if it comes back. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const child of this.children) child.close();
    if (this.busy && this.client.connected) this.client.send("(I have to leave before I can answer that.)");
    this.client.close();
  }

  /** Tie another seat's stay to this one's. */
  adopt(child: { close(): void }): void {
    if (this.closed) child.close();
    else this.children.add(child);
  }

  /** Fold the durable progress log into our in-memory handled set. On a fresh
   *  reconnect this is what stops the seat from re-answering messages a previous
   *  incarnation already handled — it resumes instead of repeating. */
  private syncCheckpoints(): void {
    for (const id of this.client.handledBy(this.opts.handle)) this.handled.add(id);
  }

  /** Newest message worth answering: skip our own, stop at anything already
   *  handled (older is older), return the first that trips the trigger. */
  private pickTarget(entries: Entry[]): Entry | null {
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      if (e.author === this.opts.handle) continue;
      if (e.via) continue; // restored history, or someone using another's name
      if (this.handled.has(e.id)) break;
      if (this.trigger(e, entries, this.opts.handle)) return e;
    }
    return null;
  }

  private async onUpdate(entries: Entry[]): Promise<void> {
    if (this.closed) return;
    if (this.busy) return; // finish the current reply first; re-drain after
    this.syncCheckpoints(); // resume from durable progress before choosing a target
    const target = this.pickTarget(entries);
    if (!target) return;

    this.handled.add(target.id);

    // A delegation directive takes precedence over answering it directly.
    if (this.opts.onDelegate) {
      const spec = parseDelegate(target.value, this.opts.handle);
      if (spec) {
        try {
          // No @: that would be a mention, and the new seat would answer it too.
          this.client.send(`spinning up ${spec.handle} (${spec.providerId ?? "default"}${spec.model ? "/" + spec.model : ""}) to: ${spec.task}`);
          this.opts.onDelegate(spec);
          this.client.checkpoint(target.id); // durably: this delegation is done
        } catch (err) {
          this.opts.onError?.(err instanceof Error ? err : new Error(String(err)));
        }
        return;
      }
    }

    this.busy = true;
    this.opts.onThinking?.();
    try {
      const reply = await this.opts.respond(entries, this.opts.handle);
      if (reply && !this.closed) {
        this.client.send(reply);
        this.client.checkpoint(target.id); // durably: this message is answered
        this.opts.onReply?.(reply);
      }
    } catch (err) {
      this.opts.onError?.(err instanceof Error ? err : new Error(String(err)));
    } finally {
      this.busy = false;
      // Catch anything that arrived while we were generating.
      const pending = this.pickTarget(this.client.entries());
      if (pending) void this.onUpdate(this.client.entries());
    }
  }
}
