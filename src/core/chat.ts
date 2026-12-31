// The room's log as a person sees it: edits applied, deleted messages gone, and
// reactions, profiles and attachments left out. Anything shown to an AI goes
// through here, so it never gets a message its author took back. No Node.
//
// The phone app writes these envelopes: a marker, then one line of JSON.

import type { Entry } from "./crdt.js";

export interface ChatLine {
  id: string;
  author: string;
  text: string;
  ts?: number;
  /** Who really sent it, when it wasn't `author`. */
  via?: string;
  /** What this message was a reply to. */
  replyTo?: { author: string; text: string };
}

function envelope(value: string, kind: string): Record<string, unknown> | undefined {
  const marker = `quorum/${kind}`;
  if (!value.startsWith(marker + "{")) return undefined;
  try {
    return JSON.parse(value.slice(marker.length)) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

const HIDDEN = ["react", "edit", "del", "profile", "attach"].map((k) => `quorum/${k}{`);

export function readChat(entries: Entry[]): ChatLine[] {
  const byId = new Map(entries.map((e) => [e.id, e]));
  // Only the person who sent a message can change it. A change that came under
  // someone else's name counts only if the message did too, the same way.
  const mayChange = (change: Entry, target: string): boolean => {
    const m = byId.get(target);
    return m !== undefined && m.author === change.author && (!change.via || change.via === m.via);
  };
  const edits = new Map<string, string>();
  const deleted = new Set<string>();
  for (const e of entries) {
    const edit = envelope(e.value, "edit");
    if (edit && typeof edit.text === "string" && mayChange(e, String(edit.target))) edits.set(String(edit.target), edit.text);
    const del = envelope(e.value, "del");
    if (del && mayChange(e, String(del.target))) deleted.add(String(del.target));
  }

  const lines = new Map<string, ChatLine>();
  for (const e of entries) {
    if (deleted.has(e.id) || HIDDEN.some((h) => e.value.startsWith(h))) continue;
    const reply = envelope(e.value, "reply");
    const isReply = reply && typeof reply.text === "string";
    const quoted = isReply ? lines.get(String(reply.to)) : undefined;
    lines.set(e.id, {
      id: e.id,
      author: e.author,
      text: edits.get(e.id) ?? (isReply ? (reply.text as string) : e.value),
      ...(e.ts === undefined ? {} : { ts: e.ts }),
      ...(e.via ? { via: e.via } : {}),
      ...(quoted ? { replyTo: { author: quoted.author, text: quoted.text.length > 160 ? `${quoted.text.slice(0, 160)}…` : quoted.text } } : {}),
    });
  }
  return [...lines.values()];
}

/** The text of a message, with what it answers, for a model to read. */
export function withQuote(m: ChatLine): string {
  return m.replyTo ? `(replying to ${m.replyTo.author}: ${JSON.stringify(m.replyTo.text)}) ${m.text}` : m.text;
}
