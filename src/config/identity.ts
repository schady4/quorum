// This computer's identity in each room, kept beside the saved keys.

import { join } from "node:path";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { configDir } from "./store.js";
import { identityFrom, newIdentitySecret } from "../net/identity.js";

export function roomIdentity(relayUrl: string, room: string): string | undefined {
  const path = join(configDir(), "identities.json");
  let saved: Record<string, string> = {};
  try {
    saved = JSON.parse(readFileSync(path, "utf8")) as Record<string, string>;
  } catch (e) {
    // A file that's there but unreadable may still hold someone's identities.
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
  }
  const key = `${relayUrl.replace(/\/+$/, "")}|${room}`;
  if (Object.hasOwn(saved, key)) {
    try {
      identityFrom(saved[key]);
      return saved[key];
    } catch {
      return undefined;
    }
  }
  const secret = newIdentitySecret();
  try {
    mkdirSync(configDir(), { recursive: true, mode: 0o700 });
    writeFileSync(path, JSON.stringify({ ...saved, [key]: secret }, null, 2) + "\n", { mode: 0o600 });
    chmodSync(path, 0o600);
  } catch {
    /* can't save: it lasts until the window closes */
  }
  return secret;
}
