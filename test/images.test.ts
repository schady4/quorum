// Pictures, GIFs and files in a room: what the terminal shows for what the phone
// app sends, sending from the terminal, previews, and files that try something.
// Offline. Run with `npm run test:images`.

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import jpeg from "jpeg-js";
import { GifWriter } from "omggif";
import { PNG } from "pngjs";
import { attachmentLabel, encodeAttachment, parseAttachment, STICKERS } from "../src/core/attachment.js";
import { plainMessage, readChat } from "../src/core/chat.js";
import type { Entry } from "../src/core/crdt.js";
import { RoomClient } from "../src/net/client.js";
import { getBlob, putBlob } from "../src/net/blob.js";
import { startRelay } from "../src/relay/server.js";
import { colorDepth, fileBytes, openFile, previewFile, sendFile, sendSticker, typedPath } from "../src/tui/media.js";
import { pictureType, preview, withoutDetails } from "../src/tui/preview.js";
import { windowFor, windowForHeights, wrappedRows } from "../src/tui/viewport.js";

let passed = 0;
const failures: string[] = [];
function check(name: string, cond: boolean, detail: unknown = ""): void {
  if (cond) { passed++; console.log(`  ok  ${name}`); }
  else { failures.push(name); console.log(`FAIL  ${name}  ${String(detail).slice(0, 300)}`); }
}
const throws = async (f: () => unknown, re: RegExp): Promise<boolean> => { try { await f(); return false; } catch (e) { return re.test(String(e)); } };
const until = async (f: () => boolean): Promise<boolean> => { for (let i = 0; i < 100; i++) { if (f()) return true; await new Promise((r) => setTimeout(r, 30)); } return false; };
const dir = mkdtempSync(join(tmpdir(), "quorum-images-"));

// --- pictures to work with -----------------------------------------------------
function png(w: number, h: number, at: (x: number, y: number) => number[]): Uint8Array {
  const p = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) p.data.set(at(x, y), (y * w + x) * 4);
  return new Uint8Array(PNG.sync.write(p));
}
function gif(w: number, h: number, frames: number[], disposal = 0): Uint8Array {
  const buf = Buffer.alloc(w * h * frames.length + 4096);
  const g = new GifWriter(buf, w, h, { palette: [0xff0000, 0x00ff00, 0x0000ff, 0xffffff], loop: 0 });
  for (const c of frames) g.addFrame(0, 0, w, h, new Array(w * h).fill(c) as number[], { delay: 20, disposal });
  return new Uint8Array(buf.subarray(0, g.end()));
}
const red = [255, 0, 0, 255], blue = [0, 0, 255, 255];
const RED = "2;255;0;0", GREEN = "2;0;255;0", BLUE = "2;0;0;255";

// --- the message ---------------------------------------------------------------
const phone = 'quorum/attach{"kind":"image","name":"cat.gif","mime":"image/gif","size":2048,"uri":"data:image/gif;base64,AAAA","durationMs":null}';
check("reads what the phone app sends", parseAttachment(phone)?.name === "cat.gif");
check("round-trips", JSON.stringify(parseAttachment(encodeAttachment(parseAttachment(phone)!))) === JSON.stringify(parseAttachment(phone)));
check("names a GIF as one", attachmentLabel(parseAttachment(phone)!) === "🎞 GIF · cat.gif · 2 KB");
check("refuses a web address", parseAttachment('quorum/attach{"kind":"image","name":"x","mime":"image/png","size":1,"uri":"https://tracker.example/x.png"}') === undefined);
check("refuses an odd blob id", parseAttachment('quorum/attach{"kind":"image","name":"x","mime":"image/png","size":1,"blobId":"../../etc/passwd"}') === undefined);
check("strips control codes from a name", !/\p{C}/u.test(parseAttachment('quorum/attach{"kind":"file","name":"a\\u001b[2Jb\\u202e","mime":"x","size":1,"uri":"data:;base64,AA"}')!.name));

// --- the room, as people and as AIs see it ---------------------------------------
const e = (id: string, author: string, value: string): Entry => ({ id, author, value });
const log = [
  e("1", "ada", "helo"), e("2", "ada", 'quorum/edit{"target":"1","text":"hello"}'), e("3", "bob", phone),
  e("4", "ada", 'quorum/react{"target":"3","emoji":"🔥"}'), e("5", "cy", 'quorum/react{"target":"3","emoji":"🔥"}'),
  e("6", "cy", 'quorum/react{"target":"3","emoji":"🔥","remove":true}'), e("7", "bob", 'quorum/profile{"blobId":"","mime":""}'),
  e("8", "cy", 'quorum/reply{"to":"3","text":"nice"}'), e("9", "bob", "oops"), e("10", "bob", 'quorum/del{"target":"9"}'),
];
const seen = readChat(log, { forPeople: true });
check("people see three messages, not ten", seen.map((m) => m.id).join() === "1,3,8", seen.map((m) => m.text));
check("an edit is applied and marked", seen[0].text === "hello" && seen[0].edited === true);
check("a reaction is shown once taken back by one", JSON.stringify(seen[1].reactions) === '[{"emoji":"🔥","by":["ada"]}]');
check("a reply quotes the picture", seen[2].replyTo?.text === "🎞 GIF · cat.gif · 2 KB");
check("an AI still isn't given files", readChat(log).map((m) => m.id).join() === "1,8");
check("Slack gets a label, not the file", plainMessage(phone) === "[🎞 GIF · cat.gif · 2 KB]");
check("Slack isn't sent reactions", plainMessage(log[3].value) === undefined && plainMessage(log[7].value) === "nice" && plainMessage("hi") === "hi");

// --- previews ------------------------------------------------------------------
const halves = preview(png(80, 40, (_x, y) => (y < 20 ? red : blue)), 20, 12, 24)[0];
check("fits the box and keeps its shape", halves.lines.length === 5, halves.lines.length);
check("draws the right colors", halves.lines[0].includes(RED) && halves.lines[4].includes(BLUE) && !halves.lines[0].includes(BLUE));
check("256-color terminals work", preview(png(8, 8, () => red), 8, 4, 8)[0].lines[0].includes("38;5;196"));
check("256 colors: dark stays dark, gray stays gray", preview(png(8, 8, () => [24, 28, 40, 255]), 8, 4, 8)[0].lines[0].includes("38;5;234") && preview(png(8, 8, () => [128, 128, 128, 255]), 8, 4, 8)[0].lines[0].includes("38;5;244"));
const tty = (n: number) => ({ isTTY: true, getColorDepth: () => n });
check("believes a terminal that says it has full color", colorDepth(tty(8), { COLORTERM: "truecolor" }) === 24 && colorDepth(tty(8), {}) === 8 && colorDepth(tty(1), { COLORTERM: "truecolor" }) === 1 && colorDepth({}, { COLORTERM: "truecolor" }) === 1);
check("see-through parts stay empty", !preview(png(8, 8, () => [255, 0, 0, 0]), 8, 4, 24)[0].lines[0].includes("▀"));
const g = preview(gif(16, 16, [0, 1, 2]), 8, 4, 24);
check("a GIF keeps every frame and its timing", g.length === 3 && g[0].ms === 200 && g[0].lines[0].includes(RED) && g[1].lines[0].includes(GREEN) && g[2].lines[0].includes(BLUE));
const w = 32, h = 16, px = Buffer.alloc(w * h * 4);
for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) px.set(x < 16 ? red : blue, (y * w + x) * 4);
const jpg = new Uint8Array(jpeg.encode({ width: w, height: h, data: px }, 95).data);
check("a JPEG draws", preview(jpg, 16, 8, 24)[0].lines.length === 4);
const exif = Buffer.from("ffe1001e45786966000049492a00080000000100120103000100000006000000", "hex");
const turned = preview(new Uint8Array(Buffer.concat([jpg.subarray(0, 2), exif, jpg.subarray(2)])), 16, 16, 24)[0].lines;
check("a sideways phone photo is turned upright", turned.length === 16 && /2;2[45]\d;/.test(turned[0]) && /;2[45]\d(m|;)/.test(turned[15]) && turned[0] !== turned[15], turned.length);
const photo = new Uint8Array(Buffer.concat([jpg.subarray(0, 2), exif, Buffer.from("ffed000647505321", "hex"), Buffer.from("fffe0006484f4d45", "hex"), jpg.subarray(2)]));
const clean = withoutDetails(photo);
check("a sent photo loses its hidden details, not its picture or direction", !Buffer.from(clean).includes("GPS!") && !Buffer.from(clean).includes("HOME") && JSON.stringify(preview(clean, 16, 16, 24)) === JSON.stringify(preview(photo, 16, 16, 24)));
const bomb = png(4, 4, () => red); new DataView(bomb.buffer, bomb.byteOffset).setUint32(16, 100_000); new DataView(bomb.buffer, bomb.byteOffset).setUint32(20, 100_000);
check("a picture claiming to be huge is refused first", await throws(() => preview(bomb, 8, 4, 24), /too large/));
const wide = gif(16, 16, [0]); wide[6] = wide[7] = wide[8] = wide[9] = 0xff;
check("so is a huge GIF", await throws(() => preview(wide, 8, 4, 24), /too large/));
for (const bytes of [jpg, gif(16, 16, [0, 1]), png(16, 16, () => red)]) {
  let bad = 0;
  for (let cut = 1; cut < bytes.length; cut += Math.ceil(bytes.length / 60)) { try { preview(bytes.subarray(0, cut), 8, 4, 24); } catch (err) { if (!(err instanceof Error)) bad++; } }
  check(`a cut-off ${pictureType(bytes)} never hangs`, bad === 0);
}

// --- layout --------------------------------------------------------------------
check("same as before when every message is one row", [0, 3].every((o) => JSON.stringify(windowForHeights(Array(10).fill(1), 5, o)) === JSON.stringify(windowFor(10, 5, o))));
check("a picture takes its own space", JSON.stringify(windowForHeights([1, 1, 7, 1, 1], 9, 0)) === JSON.stringify({ start: 2, end: 5, hiddenAbove: 2, hiddenBelow: 0 }));
check("one too tall to fit is still shown", windowForHeights([1, 40], 9, 0).start === 1);
check("scrolled to the top, it fills the page", windowForHeights([1, 1, 1, 1], 3, 99).end === 3);
check("counts wrapped rows", wrappedRows("aaa bbb ccc", 7) === 2 && wrappedRows("a\nb", 10) === 2 && wrappedRows("x".repeat(25), 10) === 3 && wrappedRows("", 10) === 1);

// --- through a relay, encrypted ---------------------------------------------------
const relay = await startRelay({ port: 0, maxBlobBytes: 2_000_000, maxRoomBlobBytes: 2_500_000 });
const url = `ws://localhost:${relay.port}`;
const ada = new RoomClient(url, "pics", "ada", "k"), bob = new RoomClient(url, "pics", "bob", "k");
ada.connect(); bob.connect();
await until(() => bob.participants.length === 2 && ada.participants.length === 2);
const small = join(dir, "my cat.gif"), large = join(dir, "big.png");
writeFileSync(small, gif(16, 16, [0, 1]));
let n = 1; writeFileSync(large, png(600, 400, () => [(n = (n * 48271) % 2147483647) & 255, (n >> 8) & 255, (n >> 16) & 255, 255]));
await sendFile(ada, small.replace(" ", "\\ "));
const sentLarge = await sendFile(ada, `"${large}"`);
await until(() => bob.entries().length === 2);
const got = readChat(bob.entries(), { forPeople: true }).map((m) => m.attachment!);
check("a small GIF rides in the message, a large picture doesn't", !!got[0].uri && !got[1].uri && !!got[1].blobId);
check("both arrive exactly", Buffer.compare(await fileBytes(bob, got[0]), readFileSync(small)) === 0 && Buffer.compare(await fileBytes(bob, got[1]), readFileSync(large)) === 0);
const raw = await getBlob(url.replace("ws", "http"), "pics", sentLarge.blobId!);
check("the relay only holds it sealed", pictureType(raw) === undefined);
check("previews what arrived", (await previewFile(bob, got[1], 30, 10, 24))[0].lines.length === 10 && (await previewFile(bob, got[0], 8, 4, 24)).length === 2);

// --- stickers ---------------------------------------------------------------------
await sendSticker(ada, "fire"); await sendSticker(ada, "fire");
await until(() => bob.entries().length === 4);
const stuck = readChat(bob.entries(), { forPeople: true }).slice(-2).map((m) => m.attachment!);
check("a sticker is uploaded once and named in the message", stuck[0].sticker === "fire" && !!stuck[0].blobId && stuck[0].blobId === stuck[1].blobId, stuck);
check("apps without stickers get the same picture", Buffer.compare(await bob.getFile(stuck[0].blobId!), await fileBytes(bob, stuck[0])) === 0);
check("every sticker is here and moves", (await Promise.all(STICKERS.map(async (n) => preview(await fileBytes(bob, { ...stuck[0], sticker: n }), 12, 12, 24).length > 5))).every(Boolean));
check("a sticker nobody has isn't sent, or believed", (await throws(() => sendSticker(ada, "../../x"), /no sticker/)) && parseAttachment(encodeAttachment({ ...stuck[0], sticker: "../../x" as never }))?.sticker === undefined);

const shown: string[] = [];
const o = await openFile(bob, got[0], (p) => void shown.push(p));
check("opens a picture from a private copy", o.shown && shown[0] === o.path && Buffer.compare(readFileSync(o.path), readFileSync(small)) === 0);
const script = { kind: "image" as const, name: "../../cute.gif", mime: "image/gif", size: 9, uri: `data:image/gif;base64,${Buffer.from("#!/bin/sh\necho hi").toString("base64")}` };
const s = await openFile(bob, script, (p) => void shown.push(p));
check("a program dressed as a GIF isn't opened", !s.shown && shown.length === 1 && !s.path.includes("/../"), s.path);
const app = await openFile(bob, { ...script, name: "run.command", uri: `data:;base64,${Buffer.from(gif(4, 4, [0])).toString("base64")}` }, (p) => void shown.push(p));
check("a picture named like a program gets a picture's name", app.path.endsWith("run.gif"), app.path);

check("won't send a folder, a missing file or an empty one", (await throws(() => sendFile(ada, dir), /isn't a file|can't open/)) && (await throws(() => sendFile(ada, "/nope/x.png"), /can't open/)) && (writeFileSync(join(dir, "none"), ""), await throws(() => sendFile(ada, join(dir, "none")), /empty/)));
writeFileSync(join(dir, "huge"), Buffer.alloc(26 * 1024 * 1024));
check("won't send more than the limit, and says what it is", await throws(() => sendFile(ada, join(dir, "huge")), /25\.0 MB/));
check("understands ~ and quotes", typedPath("~/a.png").endsWith("/a.png") && !typedPath("~/a.png").includes("~") && typedPath("'/a b.png'") === "/a b.png");

for (let i = 0; i < 3; i++) await putBlob(url.replace("ws", "http"), "pics", new Uint8Array(900_000).fill(i + 1));
check("a full room drops its oldest file, not the newest", (await throws(() => fileBytes(bob, got[1]), /no longer has/)) && (await getBlob(url.replace("ws", "http"), "pics", await putBlob(url.replace("ws", "http"), "pics", new Uint8Array(900_000).fill(3)))).length === 900_000);

ada.close(); bob.close(); await relay.close();
console.log(`\n${passed} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);
