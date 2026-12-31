// The room's log as a person sees it: edits applied, deleted messages gone, and
// reactions, profiles and attachments left out. Anything shown to an AI goes
// through here, so it never gets a message its author took back. No Node.
//
// The phone app writes these envelopes: a marker, then one line of JSON.

import type { Entry } from "./crdt.js";
import { attachmentLabel, parseAttachment, type Attachment } from "./attachment.js";

export interface ChatLine {
  id: string;
  author: string;
  text: string;
  ts?: number;
  /** Who really sent it, when it wasn't `author`. */
  via?: string;
  /** Their proven person id: the same person under any name. */
  who?: string;
  /** What this message was a reply to. */
  replyTo?: { author: string; text: string };
  /** Only for people's windows (see `forPeople`): a file, and what others reacted with. */
  attachment?: Attachment;
  edited?: boolean;
  reactions?: { emoji: string; by: string[] }[];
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

/** What one message says, for somewhere that can't show files or reactions.
 *  Undefined when it isn't something to read. */
export function plainMessage(value: string): string | undefined {
  const att = parseAttachment(value);
  if (att) return `[${attachmentLabel(att)}]`;
  if (HIDDEN.some((h) => value.startsWith(h))) return undefined;
  const reply = envelope(value, "reply");
  return reply && typeof reply.text === "string" ? reply.text : value;
}

/** `forPeople` adds files and reactions. An AI is never given those. */
export function readChat(entries: Entry[], opts: { forPeople?: boolean } = {}): ChatLine[] {
  const byId = new Map(entries.map((e) => [e.id, e]));
  // Only the person who sent a message can change it. A change that came under
  // someone else's name counts only if the message did too, the same way.
  const mayChange = (change: Entry, target: string): boolean => {
    const m = byId.get(target);
    if (m?.who) return m.who === change.who;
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
    if (deleted.has(e.id)) continue;
    const attachment = opts.forPeople ? parseAttachment(e.value) : undefined;
    if (!attachment && HIDDEN.some((h) => e.value.startsWith(h))) continue;
    const reply = envelope(e.value, "reply");
    const isReply = reply && typeof reply.text === "string";
    const quoted = isReply ? lines.get(String(reply.to)) : undefined;
    lines.set(e.id, {
      id: e.id,
      author: e.author,
      text: attachment ? attachmentLabel(attachment) : edits.get(e.id) ?? (isReply ? (reply.text as string) : e.value),
      ...(e.ts === undefined ? {} : { ts: e.ts }),
      ...(e.via ? { via: e.via } : {}),
      ...(e.who ? { who: e.who } : {}),
      ...(attachment ? { attachment } : {}),
      ...(opts.forPeople && edits.has(e.id) ? { edited: true } : {}),
      ...(quoted ? { replyTo: { author: quoted.author, text: quoted.text.length > 160 ? `${quoted.text.slice(0, 160)}…` : quoted.text } } : {}),
    });
  }
  if (opts.forPeople) {
    const byTarget = new Map<string, Map<string, Map<string, string>>>();
    for (const e of entries) {
      const r = envelope(e.value, "react");
      if (!r || typeof r.target !== "string" || typeof r.emoji !== "string" || r.emoji.length > 16) continue;
      const emojis = byTarget.get(r.target) ?? new Map<string, Map<string, string>>();
      const by = emojis.get(r.emoji) ?? new Map<string, string>(); // person -> the name they used
      if (r.remove) by.delete(e.who ?? e.author);
      else by.set(e.who ?? e.author, e.author);
      byTarget.set(r.target, emojis.set(r.emoji, by));
    }
    for (const [id, emojis] of byTarget) {
      const line = lines.get(id);
      const reactions = [...emojis].filter(([, by]) => by.size).map(([emoji, by]) => ({ emoji, by: [...by.values()] }));
      if (line && reactions.length) line.reactions = reactions;
    }
  }
  return [...lines.values()];
}

/** The text of a message, with what it answers, for a model to read. */
export function withQuote(m: ChatLine): string {
  return m.replyTo ? `(replying to ${m.replyTo.author}: ${JSON.stringify(m.replyTo.text)}) ${m.text}` : m.text;
}
