// Turns a picture into colored half-blocks a terminal can print: each character
// is two pixels, one above the other. The files come from other people, so the
// size is read from the header and checked before anything is decoded.

import jpeg from "jpeg-js";
import { GifReader } from "omggif";
import { PNG } from "pngjs";

export interface Frame {
  /** One printable line per row, colors included. */
  lines: string[];
  ms: number;
}
export type Picture = "png" | "jpeg" | "gif" | "webp" | "heic";

const MAX_PIXELS = 50_000_000; // a 48-megapixel phone photo
const MAX_GIF_WORK = 80_000_000; // pixels over all frames
const MAX_FRAMES = 50;

/** What a file really is, whatever its name says. */
export function pictureType(b: Uint8Array): Picture | undefined {
  const at = (i: number, s: string): boolean => [...s].every((c, n) => b[i + n] === c.charCodeAt(0));
  if (b[0] === 0x89 && at(1, "PNG")) return "png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  if (at(0, "GIF87a") || at(0, "GIF89a")) return "gif";
  if (at(0, "RIFF") && at(8, "WEBP")) return "webp";
  if (at(4, "ftyp") && ["heic", "heix", "mif1", "msf1", "hevc"].some((t) => at(8, t))) return "heic";
  return undefined;
}

interface Pixels { w: number; h: number; data: Uint8Array }

function check(w: number, h: number): void {
  if (!(w > 0 && h > 0 && w * h <= MAX_PIXELS)) throw new Error("too large to preview");
}

/** Width, height and which way up, from a JPEG's headers. */
function jpegInfo(b: Uint8Array): { w: number; h: number; turn: number } {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let turn = 1;
  for (let i = 2; i + 9 < b.length; ) {
    if (b[i] !== 0xff) { i++; continue; }
    const m = b[i + 1];
    if (m === 0xff || m === 0x01 || (m >= 0xd0 && m <= 0xd8)) { i += m === 0xff ? 1 : 2; continue; }
    const len = v.getUint16(i + 2);
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { h: v.getUint16(i + 5), w: v.getUint16(i + 7), turn };
    if (m === 0xe1 && v.getUint32(i + 4) === 0x45786966) {
      try {
        const t = i + 10;
        const le = v.getUint16(t) === 0x4949;
        const dir = t + v.getUint32(t + 4, le);
        for (let n = 0; n < v.getUint16(dir, le); n++) if (v.getUint16(dir + 2 + n * 12, le) === 0x0112) turn = v.getUint16(dir + 10 + n * 12, le);
      } catch { /* damaged tags: show it as stored */ }
    }
    i += 2 + len;
  }
  throw new Error("not a JPEG this can read");
}

/** The same JPEG without its hidden details, which on a phone photo include where
 *  it was taken. Keeps which way up it goes, and the picture itself untouched. */
export function withoutDetails(b: Uint8Array): Uint8Array {
  const { turn } = jpegInfo(b);
  const parts: Uint8Array[] = [b.subarray(0, 2)];
  if (turn > 1 && turn < 9) parts.push(new Uint8Array([0xff, 0xe1, 0, 34, 0x45, 0x78, 0x69, 0x66, 0, 0, 0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, turn, 0, 0, 0, 0, 0, 0]));
  let i = 2;
  while (i + 3 < b.length && b[i] === 0xff && b[i + 1] !== 0xda) {
    const end = i + 2 + ((b[i + 2] << 8) | b[i + 3]);
    // APP1 and APP13 hold camera, place and caption details; COM is a comment.
    if (![0xe1, 0xed, 0xfe].includes(b[i + 1])) parts.push(b.subarray(i, end));
    i = end;
  }
  if (b[i] !== 0xff || b[i + 1] !== 0xda) throw new Error("not a JPEG this can read");
  parts.push(b.subarray(i));
  return new Uint8Array(Buffer.concat(parts));
}

const LEVELS = [0, 95, 135, 175, 215, 255];
/** The closest of the 256 standard colors: a 6x6x6 cube with uneven steps, and 24 grays. */
function rgb256(r: number, g: number, b: number): number {
  const near = (v: number): number => LEVELS.reduce((best, l, i) => (Math.abs(l - v) < Math.abs(LEVELS[best] - v) ? i : best), 0);
  const [i, j, k] = [near(r), near(g), near(b)];
  const gray = Math.max(0, Math.min(23, Math.round(((r + g + b) / 3 - 8) / 10)));
  const v = 8 + gray * 10;
  const off = (x: number, y: number, z: number): number => (x - r) ** 2 + (y - g) ** 2 + (z - b) ** 2;
  return off(v, v, v) < off(LEVELS[i], LEVELS[j], LEVELS[k]) ? 232 + gray : 16 + 36 * i + 6 * j + k;
}

/** Shrink to fit `cols` x `rows` characters, and print it. */
function draw(p: Pixels, cols: number, rows: number, depth: number, turn = 1): string[] {
  const sideways = turn >= 5;
  const [W, H] = sideways ? [p.h, p.w] : [p.w, p.h];
  const scale = Math.min(cols / W, (rows * 2) / H, 1);
  const w = Math.max(1, Math.round(W * scale));
  const h = Math.max(1, Math.round(H * scale));
  // Where a point of the upright picture sits in the stored one.
  const from = (x: number, y: number): [number, number] => {
    switch (turn) {
      case 2: return [W - 1 - x, y];
      case 3: return [W - 1 - x, H - 1 - y];
      case 4: return [x, H - 1 - y];
      case 5: return [y, x];
      case 6: return [y, W - 1 - x];
      case 7: return [H - 1 - y, W - 1 - x];
      case 8: return [H - 1 - y, x];
      default: return [x, y];
    }
  };
  const N = 4; // samples each way
  const pixel = (cx: number, cy: number): [number, number, number] | undefined => {
    let r = 0, g = 0, b = 0, n = 0;
    for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) {
      const [sx, sy] = from(Math.min(W - 1, Math.floor(((cx + (i + 0.5) / N) * W) / w)), Math.min(H - 1, Math.floor(((cy + (j + 0.5) / N) * H) / h)));
      const o = (sy * p.w + sx) * 4;
      if (p.data[o + 3] < 128) continue;
      r += p.data[o]; g += p.data[o + 1]; b += p.data[o + 2]; n++;
    }
    return n * 2 >= N * N ? [Math.round(r / n), Math.round(g / n), Math.round(b / n)] : undefined;
  };
  const color = (c: [number, number, number], bg = false): string => `${bg ? 48 : 38};${depth >= 24 ? `2;${c.join(";")}` : `5;${rgb256(...c)}`}`;
  const lines: string[] = [];
  for (let y = 0; y < h; y += 2) {
    let s = "";
    let last = "";
    for (let x = 0; x < w; x++) {
      const top = pixel(x, y);
      const low = y + 1 < h ? pixel(x, y + 1) : undefined;
      const style = top && low ? `\x1b[${color(top)};${color(low, true)}m` : top || low ? `\x1b[0;${color((top ?? low)!)}m` : "\x1b[0m";
      s += (style === last ? "" : style) + (top ? "▀" : low ? "▄" : " ");
      last = style;
    }
    lines.push(`${s}\x1b[0m`);
  }
  return lines;
}

function drawGif(b: Uint8Array, cols: number, rows: number, depth: number): Frame[] {
  const g = new GifReader(b as Buffer);
  const { width: w, height: h } = g;
  check(w, h);
  const count = Math.min(g.numFrames(), MAX_FRAMES, Math.max(1, Math.floor(MAX_GIF_WORK / (w * h))));
  const data = new Uint8Array(w * h * 4);
  const frames: Frame[] = [];
  for (let i = 0; i < count; i++) {
    const f = g.frameInfo(i);
    if (f.x + f.width > w || f.y + f.height > h) throw new Error("damaged GIF");
    const before = f.disposal === 3 ? data.slice() : undefined;
    g.decodeAndBlitFrameRGBA(i, data);
    frames.push({ lines: draw({ w, h, data }, cols, rows, depth), ms: f.delay > 1 ? f.delay * 10 : 100 });
    if (before) data.set(before);
    else if (f.disposal === 2) for (let y = f.y; y < f.y + f.height; y++) data.fill(0, (y * w + f.x) * 4, (y * w + f.x + f.width) * 4);
  }
  return frames;
}

/** `depth` is the terminal's color depth in bits: 24, or 8 for 256 colors. */
export function preview(b: Uint8Array, cols: number, rows: number, depth: number): Frame[] {
  switch (pictureType(b)) {
    case "gif":
      return drawGif(b, cols, rows, depth);
    case "png": {
      const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
      check(v.getUint32(16), v.getUint32(20));
      const p = PNG.sync.read(Buffer.from(b));
      return [{ lines: draw({ w: p.width, h: p.height, data: p.data }, cols, rows, depth), ms: 0 }];
    }
    case "jpeg": {
      const { w, h, turn } = jpegInfo(b);
      check(w, h);
      const p = jpeg.decode(b, { useTArray: true, maxResolutionInMP: MAX_PIXELS / 1e6, maxMemoryUsageInMB: 1024 });
      return [{ lines: draw({ w: p.width, h: p.height, data: p.data }, cols, rows, depth, turn), ms: 0 }];
    }
    default:
      throw new Error("no preview for this kind of picture");
  }
}
