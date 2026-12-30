// Crash-safe bridge state. Recovery must not depend on a graceful shutdown, so
// everything needed to resume is written atomically (temp file + rename) after
// each message:
//
//   seenTs / floorTs — which Slack messages have been relayed INTO the room. The
//               exact timestamps, not just the highest one: messages can be
//               handled out of order, and a high-water mark would silently drop
//               the older of two. Only when the list overflows do its oldest
//               entries collapse into `floorTs`.
//   posted    — which room messages have been accounted for on the way OUT, as
//               the highest op counter per site. Op ids are "site:counter" and a
//               site's messages always appear in counter order, so this stays
//               small however long the room gets.
//   linked    — whether this room was ever linked. The first link treats history
//               as already posted; a restart must not, or it would skip
//               everything said while the bridge was down.
//   linkedTs  — when (in Slack time) the channel was linked. Nothing older is
//               ever pulled into the room.

import { readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

/** How many recent inbound timestamps to remember exactly. */
const SEEN_CAP = 512;
/** Re-read this much Slack history before the newest relayed message, to catch
 *  any that were still in flight when the bridge stopped. */
const OVERLAP_SECONDS = 300;

export class CursorStore {
  private seen: string[] = []; // ascending
  private floorTs = "0";
  private linkedTs = "";
  private isLinked = false;
  private readonly posted = new Map<string, number>();

  constructor(readonly path: string) {
    this.load();
  }

  /** The newest Slack `ts` relayed into the room ("0" if none). */
  get slackTs(): string {
    return this.seen.at(-1) ?? this.floorTs;
  }
  get linked(): boolean {
    return this.isLinked;
  }

  /** Where to start reading Slack history after a restart, or null if there is
   *  nothing to resume from. */
  get resumeFrom(): string | null {
    if (!this.linkedTs) return this.slackTs === "0" ? null : this.slackTs;
    const from = asNum(this.slackTs) - OVERLAP_SECONDS;
    return from > asNum(this.linkedTs) ? from.toFixed(6) : this.linkedTs;
  }

  hasSeen(ts: string): boolean {
    return asNum(ts) <= asNum(this.floorTs) || this.seen.includes(ts);
  }

  /** Record a Slack message as relayed. Call only once the room has it. */
  markInbound(ts: string): void {
    if (this.hasSeen(ts)) return;
    this.seen.push(ts);
    this.seen.sort((a, b) => asNum(a) - asNum(b));
    if (this.seen.length > SEEN_CAP) this.floorTs = this.seen.shift()!;
    this.save();
  }

  hasPosted(opId: string): boolean {
    const [site, n] = splitId(opId);
    return (this.posted.get(site) ?? -1) >= n;
  }

  /** Record room messages as accounted for on the Slack side. */
  markPosted(...opIds: string[]): void {
    for (const id of opIds) {
      const [site, n] = splitId(id);
      if ((this.posted.get(site) ?? -1) < n) this.posted.set(site, n);
    }
    this.save();
  }

  /** Mark a site as the bridge's own: everything it writes came from Slack, so
   *  none of it is ever posted back, even after a restart. */
  ownSite(site: string): void {
    this.posted.set(site, Number.MAX_SAFE_INTEGER);
    this.save();
  }

  /** First link: everything already in the room counts as posted. */
  link(history: string[]): void {
    this.isLinked = true;
    this.markPosted(...history);
  }

  markLinkedAt(ts: string): void {
    if (this.linkedTs || !ts) return;
    this.linkedTs = ts;
    this.save();
  }

  private load(): void {
    let s: Record<string, unknown>;
    try {
      s = JSON.parse(readFileSync(this.path, "utf8")) ?? {};
    } catch {
      return; // absent or corrupt: start as a fresh link rather than wedge
    }
    if (typeof s.floorTs === "string") this.floorTs = s.floorTs;
    if (typeof s.linkedTs === "string") this.linkedTs = s.linkedTs;
    if (Array.isArray(s.seenTs)) this.seen = s.seenTs.filter((t) => typeof t === "string");
    if (Array.isArray(s.posted)) {
      for (const [site, n] of s.posted as Array<[string, number]>) this.posted.set(site, n);
      this.isLinked = s.linked === true;
    }
  }

  /** rename() is atomic, so a crash never leaves a half-written file. */
  private save(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.${process.pid}.tmp`;
    const state = { linked: this.isLinked, linkedTs: this.linkedTs, floorTs: this.floorTs, seenTs: this.seen, posted: [...this.posted] };
    writeFileSync(tmp, JSON.stringify(state), "utf8");
    renameSync(tmp, this.path);
  }
}

/** Slack ts strings ("1503435956.000247") compare as numbers, not text. */
function asNum(ts: string): number {
  const n = Number.parseFloat(ts);
  return Number.isFinite(n) ? n : 0;
}

function splitId(opId: string): [string, number] {
  const m = /^(.+):(\d+)$/.exec(opId);
  return m ? [m[1], Number(m[2])] : [opId, 0];
}
