// Who someone is in a room, apart from the name they show.
//
// A device makes one key per room and keeps it. The relay checks the key once,
// when its holder joins, and puts the matching person id on everything they
// send. The id is public and stays the same across names, reconnects and
// restarts; copying it is useless without the key. There are no accounts, and a
// different room gets a different key, so ids can't be matched between rooms.
//
// Readers take the relay's word for ids, as they already do for `via`.

import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { utf8ToBytes } from "@noble/hashes/utils.js";
import { base64urlnopad } from "@scure/base";
import { backend } from "./crypto-impl.js";

export interface Identity {
  /** The person id others see: a UUID. */
  id: string;
  publicKey: string;
  sign(message: string): string;
}

/** A new secret for one room. Save it somewhere private: it is the person. */
export function newIdentitySecret(): string {
  return base64urlnopad.encode(backend.randomBytes(32));
}

function bytes(text: unknown, length: number): Uint8Array | undefined {
  if (typeof text !== "string" || text.length > 100) return undefined;
  try {
    const b = base64urlnopad.decode(text);
    return b.length === length ? b : undefined;
  } catch {
    return undefined;
  }
}

/** The id that belongs to a public key. Undefined if it isn't one. */
export function personId(publicKey: unknown): string | undefined {
  const key = bytes(publicKey, 32);
  if (!key) return undefined;
  const h = sha256(new Uint8Array([...utf8ToBytes("quorum/person/v1"), ...key])).slice(0, 16);
  h[6] = (h[6] & 0x0f) | 0x80; // version 8: an id made from a hash
  h[8] = (h[8] & 0x3f) | 0x80;
  const hex = Array.from(h, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function identityFrom(secret: string): Identity {
  const seed = bytes(secret, 32);
  if (!seed) throw new Error("that isn't an identity secret");
  const publicKey = base64urlnopad.encode(ed25519.getPublicKey(seed));
  return { id: personId(publicKey)!, publicKey, sign: (m) => base64urlnopad.encode(ed25519.sign(utf8ToBytes(m), seed)) };
}

/** What a joiner signs. The nonce is the relay's, so an old answer is no use. */
export function joinProof(room: string, handle: string, nonce: string): string {
  return JSON.stringify(["quorum/join/v1", room, handle, nonce]);
}

export function checkProof(publicKey: string, message: string, signature: unknown): boolean {
  const key = bytes(publicKey, 32);
  const sig = bytes(signature, 64);
  if (!key || !sig) return false;
  try {
    return ed25519.verify(sig, utf8ToBytes(message), key, { zip215: false });
  } catch {
    return false;
  }
}
