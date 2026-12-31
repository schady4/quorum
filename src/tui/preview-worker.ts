// Decoding a phone photo takes a second or two, so it happens off the thread
// that draws the window and reads the keyboard.
import { parentPort, workerData } from "node:worker_threads";
import { preview } from "./preview.js";

const { bytes, cols, rows, depth } = workerData as { bytes: Uint8Array; cols: number; rows: number; depth: number };
parentPort!.postMessage(preview(bytes, cols, rows, depth));
