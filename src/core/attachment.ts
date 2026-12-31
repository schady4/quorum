// Attachments as they travel in a room: a marker, then one line of JSON. Small
// files ride inside the message as a data: URI; larger ones are sealed and kept
// in the relay's blob store, and the message carries the id. The phone app reads
// and writes the same envelope. No Node.

const MARKER = "quorum/attach";

export type AttachmentKind = "image" | "file" | "audio";

export interface Attachment {
  kind: AttachmentKind;
  name: string;
  mime: string;
  size: number;
  /** The whole file, as a data: URI. */
  uri?: string;
  /** Where to fetch the sealed file from the relay. */
  blobId?: string;
  durationMs?: number;
  /** One of the built-in stickers. Apps that have it draw their own copy; others
   *  show the file, which is the same picture. */
  sticker?: Sticker;
}

/** The built-in stickers: one for each quick reaction, in the same order, then the odd ones. */
export const STICKERS = [
  "thumbsup", "heart", "laugh", "party", "thanks", "fire", "eyes", "done",
  "gnome", "bigfoot", "nessie", "mothman", "jackalope", "chupacabra", "ufo", "raccoon", "slug",
  "sandwich", "grilledcheese", "coffee", "computer", "floppy", "modem", "vhs", "boombox", "car",
  "terrier", "mopdog", "alleycat", "hisscat", "fishcat",
] as const;
export type Sticker = (typeof STICKERS)[number];
export const isSticker = (v: unknown): v is Sticker => (STICKERS as readonly unknown[]).includes(v);

/** Files up to this size ride inside the message. */
export const INLINE_LIMIT = 256 * 1024;
/** The relay's default limit for one file. */
export const MAX_FILE_BYTES = 25 * 1024 * 1024;

export function encodeAttachment(att: Attachment): string {
  return MARKER + JSON.stringify(att);
}

/** Written by someone else, so nothing in it is trusted: an address on the web is
 *  refused (opening the room would contact it) and names lose control characters. */
export function parseAttachment(value: string): Attachment | undefined {
  if (!value.startsWith(MARKER + "{")) return undefined;
  let a: Record<string, unknown>;
  try {
    a = JSON.parse(value.slice(MARKER.length)) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const uri = typeof a.uri === "string" && /^data:[^,]*;base64,/.test(a.uri) ? a.uri : undefined;
  const blobId = typeof a.blobId === "string" && /^[0-9a-f]{64}$/.test(a.blobId) ? a.blobId : undefined;
  if (!uri && !blobId) return undefined;
  const text = (v: unknown, or: string): string => (typeof v === "string" && v.replace(/\p{C}/gu, "").trim().slice(0, 120)) || or;
  return {
    kind: a.kind === "image" || a.kind === "audio" ? a.kind : "file",
    name: text(a.name, "file"),
    mime: text(a.mime, "application/octet-stream"),
    size: typeof a.size === "number" && Number.isFinite(a.size) && a.size >= 0 ? a.size : 0,
    ...(uri ? { uri } : { blobId }),
    ...(typeof a.durationMs === "number" && Number.isFinite(a.durationMs) ? { durationMs: a.durationMs } : {}),
    ...(isSticker(a.sticker) ? { sticker: a.sticker } : {}),
  };
}

export function prettyBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function attachmentLabel(a: Attachment): string {
  if (a.sticker) return `sticker · ${a.sticker}`;
  const what = a.kind === "audio" ? "🎤 voice note" : a.kind === "image" ? (a.mime === "image/gif" ? "🎞 GIF" : "📷 photo") : "📎 file";
  return `${what} · ${a.name}${a.size ? ` · ${prettyBytes(a.size)}` : ""}`;
}
