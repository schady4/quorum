// Sending, opening and previewing pictures and files from the room window.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, open, readFile, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { encodeAttachment, INLINE_LIMIT, isSticker, MAX_FILE_BYTES, prettyBytes, STICKERS, type Attachment, type Sticker } from "../core/attachment.js";
import type { RoomClient } from "../net/client.js";
import { pictureType, withoutDetails, type Frame, type Picture } from "./preview.js";

const MIME: Record<Picture, string> = { png: "image/png", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", heic: "image/heic" };
const EXT: Record<Picture, string> = { png: ".png", jpeg: ".jpg", gif: ".gif", webp: ".webp", heic: ".heic" };
const DECODE_MS = 20_000;

/** How many bits of color this terminal shows: 24, 8, or less for no pictures.
 *  COLORTERM comes first, because Node takes every Mac Terminal for an old one. */
export function colorDepth(out: { isTTY?: boolean; getColorDepth?: () => number }, env = process.env): number {
  const depth = out.isTTY && out.getColorDepth ? out.getColorDepth() : 1;
  return depth > 1 && /^(truecolor|24bit)$/i.test(env.COLORTERM ?? "") ? 24 : depth;
}

/** A path as typed, quoted, or dropped onto the terminal (which escapes spaces). */
export function typedPath(raw: string): string {
  const s = raw.trim();
  const quoted = /^(['"])(.*)\1$/.exec(s);
  const path = quoted ? quoted[2] : process.platform === "win32" ? s : s.replace(/\\(.)/g, "$1");
  return resolve(path.replace(/^~(?=$|\/)/, homedir()));
}

export async function sendFile(client: RoomClient, raw: string): Promise<Attachment> {
  const path = typedPath(raw);
  const f = await open(path, "r").catch(() => {
    throw new Error(`can't open ${path}`);
  });
  let bytes: Uint8Array;
  try {
    const info = await f.stat();
    if (!info.isFile()) throw new Error("that isn't a file");
    if (info.size > MAX_FILE_BYTES) throw new Error(`that's ${prettyBytes(info.size)}. The most you can send is ${prettyBytes(MAX_FILE_BYTES)}`);
    bytes = new Uint8Array(await f.readFile());
  } finally {
    await f.close();
  }
  if (!bytes.length) throw new Error("that file is empty");
  const type = pictureType(bytes);
  if (type === "jpeg") bytes = withoutDetails(bytes);
  const mime = type ? MIME[type] : "application/octet-stream";
  const about = { kind: type ? "image" : "file", name: basename(path), mime, size: bytes.length } as const;
  const att: Attachment =
    bytes.length <= INLINE_LIMIT
      ? { ...about, uri: `data:${mime};base64,${Buffer.from(bytes).toString("base64")}` }
      : { ...about, blobId: await client.putFile(bytes) };
  client.send(encodeAttachment(att));
  return att;
}

const stickerBytes = async (name: Sticker): Promise<Uint8Array> => new Uint8Array(await readFile(new URL(`../../stickers/${name}.gif`, import.meta.url)));
/** Where each sticker already is on the relay, so it's uploaded once per window. */
const uploaded = new WeakMap<RoomClient, Map<Sticker, string>>();

export async function sendSticker(client: RoomClient, name: string): Promise<void> {
  if (!isSticker(name)) throw new Error(`there's no sticker called ${name}. Type /sticker to see them all`);
  const bytes = await stickerBytes(name);
  const ids = uploaded.get(client) ?? new Map<Sticker, string>();
  uploaded.set(client, ids);
  const blobId = ids.get(name) ?? (await client.putFile(bytes));
  ids.set(name, blobId);
  client.send(encodeAttachment({ kind: "image", name: `${name}.gif`, mime: "image/gif", size: bytes.length, blobId, sticker: name }));
}

export async function fileBytes(client: RoomClient, att: Attachment): Promise<Uint8Array> {
  if (att.sticker) return stickerBytes(att.sticker);
  if (att.uri) return new Uint8Array(Buffer.from(att.uri.slice(att.uri.indexOf(",") + 1), "base64"));
  try {
    return await client.getFile(att.blobId!);
  } catch (e) {
    throw new Error(/\(404\)/.test(String(e)) ? "the relay no longer has this file" : `couldn't fetch it: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export interface Opened { path: string; shown: boolean }

/** Save it in a private folder. Only a real picture is opened: anything else is
 *  someone else's file, which could be a program, so its place is just reported. */
export async function openFile(client: RoomClient, att: Attachment, show = showPicture): Promise<Opened> {
  const bytes = await fileBytes(client, att);
  const type = pictureType(bytes);
  const clean = basename(att.name.replace(/[^\p{L}\p{N}._ -]+/gu, "_")).replace(/^\.+/, "") || "file";
  const name = type ? (clean.slice(0, clean.length - extname(clean).length) || "picture") + EXT[type] : clean;
  const path = join(await mkdtemp(join(tmpdir(), "quorum-")), name);
  await writeFile(path, bytes, { mode: 0o600 });
  if (type) show(path, type);
  return { path, shown: type !== undefined };
}

function showPicture(path: string, type: Picture): void {
  // Preview on a Mac shows a GIF's frames in a list. A browser plays it.
  const mac = type === "gif" && existsSync("/Applications/Safari.app") ? ["-a", "Safari", path] : [path];
  const [cmd, args] = process.platform === "darwin" ? ["open", mac] : process.platform === "win32" ? ["explorer.exe", [path]] : ["xdg-open", [path]];
  const child = spawn(cmd as string, args as string[], { stdio: "ignore", detached: true });
  child.on("error", () => {}); // no viewer here; the path is shown too
  child.unref();
}

export async function previewFile(client: RoomClient, att: Attachment, cols: number, rows: number, depth: number): Promise<Frame[]> {
  const bytes = await fileBytes(client, att);
  const type = pictureType(bytes);
  if (!type || type === "webp" || type === "heic") throw new Error("no preview");
  const file = fileURLToPath(new URL("./preview-worker.js", import.meta.url));
  if (!existsSync(file)) return (await import("./preview.js")).preview(bytes, cols, rows, depth); // running from source
  return new Promise((done, fail) => {
    const w = new Worker(file, { workerData: { bytes, cols, rows, depth }, resourceLimits: { maxOldGenerationSizeMb: 512 } });
    const t = setTimeout(() => void w.terminate(), DECODE_MS);
    w.once("message", (frames: Frame[]) => { done(frames); void w.terminate(); });
    w.once("error", fail);
    w.once("exit", () => { clearTimeout(t); fail(new Error("no preview")); });
    w.unref();
  });
}
