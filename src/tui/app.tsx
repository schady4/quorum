// The terminal chat window — the "friends window". Renders the converged
// message stream, the participant roster, the DAG decision-ledger (trunk +
// branches + recent history), and a submit line. Humans and AI participants
// appear the same way; a seat is a seat.
//
// The input line doubles as a command line: lines starting with "/" drive the
// ledger (fork / set / merge) and AI seats (agent / key) — everything else is
// a chat message. The view is a pure function of the RoomClient's converged
// CRDT + ledger state.
//
// `/agent` and `/key` exist so seating your own AI never requires a second
// terminal: without them, a room creator who wants their own model has to
// leave the chat, open another shell, and run `quorum agent` there — a drop-off
// right at the moment they're most engaged. Both commands stay local (never
// broadcast to the room, same as /fork /set /merge) and write through the same
// credential store `quorum setup` uses, so either path stays in sync.

import { roomIdentity } from "../config/identity.js";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { render, Box, Text, useInput, useApp, useStdout } from "ink";
import type { Entry } from "../core/crdt.js";
import { readChat, type ChatLine } from "../core/chat.js";
import { attachmentLabel, STICKERS } from "../core/attachment.js";
import type { Ledger, MergeResolver } from "../core/ledger.js";
import { RoomClient } from "../net/client.js";
import { type Line, EMPTY, fromValue, insert, backspace, del, left, right, home, end, pushHistory, historyValue } from "./lineedit.js";
import { windowForHeights, wrappedRows } from "./viewport.js";
import { colorDepth, openFile, previewFile, sendFile, sendSticker } from "./media.js";
import type { Frame } from "./preview.js";
import { hueIndex, INK_HANDLE_PALETTE } from "../ui/style.js";
import { spawnAgent } from "../agent/spawn.js";
import type { AgentSeat } from "../agent/seat.js";
import { providers, getProvider } from "../providers/index.js";
import { loadCredentials, missingRequired, testProvider } from "../config/credentials.js";
import { loadStore, saveStore } from "../config/store.js";
import { sessionFromClient } from "../session/qdag.js";
import { isLastHuman, savePrompt, saveSessionToDir, reviveHint } from "../session/torchbearer.js";
import type { RoomStore } from "../session/store.js";
import type { Approvals, ToolCommands } from "./toolcommands.js";

function colorFor(author: string): (typeof INK_HANDLE_PALETTE)[number] {
  return INK_HANDLE_PALETTE[hueIndex(author, INK_HANDLE_PALETTE.length)];
}

/** A denied join is always one of two things — a stale/missing room key, or a
 *  handle collision — and each has one concrete fix. Turn the relay's bare
 *  reason string into that fix instead of leaving someone to guess whether the
 *  problem is their key, their handle, or the relay address. */
export function deniedHelp(reason: string, relayUrl: string): string {
  if (reason.includes("already in use")) {
    return `join denied — ${reason}. Pick a different --as handle (someone already holds this one — maybe you, in another window).`;
  }
  return (
    `join denied — ${reason}. Ask whoever ran \`quorum host\` for their invite line ` +
    `(it looks like: quorum join <room> --relay ${relayUrl} --key <key>), or if that's ` +
    `you, check that terminal for the key it printed.`
  );
}

const PREVIEW_COLS = 44;
const PREVIEW_ROWS = 12;
/** How long a GIF moves for once it's on screen. `/open` plays it for longer. */
const PLAY_MS = 12_000;

/** Other people's text, without the control codes that could draw on the screen. */
const safe = (s: string): string => s.replace(/\t/g, "  ").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, "");

function frameAt(frames: Frame[], ms: number): Frame {
  if (frames.length === 1 || ms > PLAY_MS) return frames[0];
  let t = ms % frames.reduce((n, f) => n + f.ms, 0);
  return frames.find((f) => (t -= f.ms) < 0) ?? frames[0];
}

/** Display-only masking for `/key <provider> <secret>` while it's being typed
 *  — the underlying Line keeps the real value (needed to submit it correctly),
 *  only the on-screen render swaps the secret portion for bullets. */
export function maskForDisplay(value: string): string {
  const m = /^(\/key\s+\S+\s+)([\s\S]*)$/.exec(value);
  return m ? m[1] + "•".repeat(m[2].length) : value;
}

function kv(state: Record<string, string>): string {
  const keys = Object.keys(state);
  return keys.length ? keys.map((k) => `${k}=${state[k]}`).join("  ") : "(empty)";
}

/** Rendered height (in rows) of the ledger panel, so the message viewport can
 *  size itself to whatever is left. Mirrors LedgerView's layout. */
function ledgerHeight(l: Ledger): number {
  let h = 2 + 2; // round border + trunk label + trunk kv
  if (l.forked) h += l.branchNames().length;
  const hist = Math.min(3, l.history.length);
  if (hist > 0) h += 1 + hist; // marginTop + up to three history lines
  return h;
}

function LedgerView({ ledger }: { ledger: Ledger }) {
  const history = ledger.history.slice(-3);
  return (
    <Box flexDirection="column" borderStyle="round" borderColor="gray" paddingX={1}>
      <Text color="blueBright">trunk</Text>
      <Text color="gray">  {kv(ledger.trunk)}</Text>
      {ledger.forked &&
        ledger.branchNames().map((name) => (
          <Text key={name}>
            <Text color={colorFor(name)}>  ⑂ {name} </Text>
            <Text color="gray">{kv(ledger.branches.get(name) ?? {})}</Text>
          </Text>
        ))}
      {history.length > 0 && (
        <Box flexDirection="column" marginTop={1}>
          {history.map((h, i) => (
            <Text key={i} color="gray">
              {h.kind === "merge" ? "⑃" : h.kind === "fork" ? "⑂" : "○"} {h.summary} <Text color="gray">{h.hash}</Text>
            </Text>
          ))}
        </Box>
      )}
    </Box>
  );
}

function App({ client, resolver }: { client: RoomClient; resolver?: MergeResolver }) {
  const app = useApp();
  const [entries, setEntries] = useState<Entry[]>(client.entries());
  const [participants, setParticipants] = useState<string[]>(client.participants);
  const [agents, setAgents] = useState<string[]>(client.agents);
  // The torchbearer prompt: when the last human quits a non-empty room, we ask
  // before letting the session evaporate.
  const [confirming, setConfirming] = useState(false);
  const [, forceLedger] = useState(0);
  const [line, setLine] = useState<Line>(EMPTY);
  const [notice, setNotice] = useState("");
  const [status, setStatus] = useState<"connecting" | "online" | "reconnecting" | "denied">("connecting");
  // A separate, dedicated line for "is this even set up right?" — kept apart
  // from `notice` so a stuck connection's hint can't be clobbered by (or
  // clobber) command feedback, and vice versa.
  const [connHint, setConnHint] = useState("");

  // ↑/↓ command history, with the live draft stashed while recalling.
  const [history, setHistory] = useState<string[]>([]);
  const [histIndex, setHistIndex] = useState(0);
  const draftStash = useRef("");

  // AI seats spawned in-process via /agent — closed alongside our own
  // connection on quit, and tracked here (not the room roster) purely to
  // animate a "thinking…" indicator while one is generating a reply.
  const spawnedSeats = useRef<AgentSeat[]>([]);
  // What my own AIs may use. Loaded on first need, since it pulls in all of MCP.
  const tools = useRef<Promise<ToolCommands> | null>(null);
  const approvals = useRef<Approvals | null>(null);
  const closing = useRef(false);
  const [, redraw] = useState(0);
  const [reply, setReply] = useState<Line>(EMPTY); // the answer to an approval, apart from any draft
  const [panel, setPanel] = useState<string[]>([]);
  function getTools(): Promise<ToolCommands> {
    return (tools.current ??= import("./toolcommands.js").then((m) => {
      const questions = new m.Approvals(() => {
        setReply(EMPTY);
        redraw((n) => n + 1);
      });
      if (closing.current) questions.close();
      approvals.current = questions;
      return new m.ToolCommands({ approve: questions.ask, progress: setPanel });
    }));
  }
  const [thinking, setThinking] = useState<Set<string>>(new Set());
  const [spinTick, setSpinTick] = useState(0);
  useEffect(() => {
    if (thinking.size === 0) return;
    const t = setInterval(() => setSpinTick((n) => n + 1), 90);
    return () => clearInterval(t);
  }, [thinking.size]);
  const SPIN_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

  // Message viewport: terminal rows, and how far scrolled up from the newest.
  const { stdout } = useStdout();
  const [rows, setRows] = useState(stdout.rows || 24);
  const [offset, setOffset] = useState(0);
  // The room as people see it: edits applied, reactions gathered, files named.
  const chat = useMemo(() => readChat(entries, { forPeople: true }), [entries]);
  const files = useMemo(() => chat.filter((m) => m.attachment), [chat]);
  const prevLen = useRef(chat.length);
  // Pictures drawn in the window, by message. An empty list means "no preview".
  const depth = colorDepth(stdout);
  const [images, setImages] = useState(depth >= 8);
  const previews = useRef(new Map<string, { frames: Frame[]; since: number }>());
  const [, setTick] = useState(0);

  useEffect(() => {
    const onUpdate = (e: Entry[]) => setEntries([...e]);
    const onPresence = (p: string[]) => {
      setParticipants([...p]);
      setAgents([...client.agents]);
    };
    const onLedger = () => forceLedger((n) => n + 1);
    const onOpen = () => {
      setStatus("online");
      setConnHint(""); // whatever was wrong (if anything) no longer is
    };
    const onReconnecting = (info: { attempt: number; delayMs: number }) => {
      setStatus("reconnecting");
      // One failed attempt is a normal blip (relay restart, laptop woke up) —
      // stay quiet. A run of them, still on the very first connection, is the
      // "I don't think this is set up right" case: nothing is listening at
      // this address, or it's the wrong one entirely.
      if (info.attempt >= 3) {
        setConnHint(`still can't reach ${client.url} after ${info.attempt} tries — is \`quorum host\` running there? check --relay if this address looks wrong.`);
      }
    };
    const onDenied = (reason: string) => {
      setStatus("denied");
      setConnHint("");
      setNotice(deniedHelp(reason, client.url));
    };
    client.on("update", onUpdate);
    client.on("presence", onPresence);
    client.on("ledger", onLedger);
    client.on("open", onOpen);
    client.on("reconnecting", onReconnecting);
    client.on("denied", onDenied);
    return () => {
      client.off("update", onUpdate);
      client.off("presence", onPresence);
      client.off("ledger", onLedger);
      client.off("open", onOpen);
      client.off("reconnecting", onReconnecting);
      client.off("denied", onDenied);
    };
  }, [client]);

  // Track the terminal size so the viewport reflows on resize.
  useEffect(() => {
    const onResize = () => setRows(stdout.rows || 24);
    stdout.on("resize", onResize);
    return () => {
      stdout.off("resize", onResize);
    };
  }, [stdout]);

  // Auto-scroll: pinned to the newest when at the bottom; hold position (shift
  // by the number of new messages) when the reader has scrolled up.
  useEffect(() => {
    const delta = chat.length - prevLen.current;
    prevLen.current = chat.length;
    if (delta > 0) setOffset((o) => (o > 0 ? Math.min(chat.length - 1, o + delta) : 0));
  }, [chat.length]);

  function runCommand(line: string): void {
    const [cmd, ...args] = line.slice(1).trim().split(/\s+/);
    try {
      if (cmd === "fork") {
        client.fork(args.length ? args : ["A", "B"]);
        setNotice(`forked → ${(args.length ? args : ["A", "B"]).join(", ")}`);
      } else if (cmd === "set") {
        const [branch, key, ...rest] = args;
        if (!branch || !key || !rest.length) setNotice("usage: /set <branch> <key> <value>");
        else {
          client.setDecision(branch, key, rest.join(" "));
          setNotice(`${branch}: ${key} = ${rest.join(" ")}`);
        }
      } else if (cmd === "merge") {
        const [a, b] = args;
        if (!a || !b) setNotice("usage: /merge <branchA> <branchB>");
        else {
          setNotice(`merging ${a} + ${b}…`);
          client
            .merge(a, b, resolver)
            .then((r) =>
              setNotice(
                r.conflicts === 0
                  ? `merged ${a}+${b} mechanically · 0 inference`
                  : r.arbitrated
                    ? `merged ${a}+${b} · ${r.conflicts} collision(s) · 1 AI call`
                    : `merged ${a}+${b} · ${r.conflicts} unresolved (no arbiter — pass --provider)`,
              ),
            )
            .catch((e) => setNotice(e instanceof Error ? e.message : String(e)));
        }
      } else if (cmd === "agent") {
        const [handle, ...flagArgs] = args;
        if (!handle) {
          setNotice("usage: /agent <handle> [--provider <id>] [--model <id>]  ·  providers: " + providers.map((p) => p.id).join(", "));
        } else {
          const flags: Record<string, string> = {};
          for (let i = 0; i < flagArgs.length; i++) if (flagArgs[i].startsWith("--")) flags[flagArgs[i].slice(2)] = flagArgs[++i] ?? "";
          const providerId = flags.provider ?? "anthropic";
          const model = flags.model;
          const provider = getProvider(providerId);
          if (!provider) {
            setNotice(`unknown provider "${providerId}" — providers: ${providers.map((p) => p.id).join(", ")}`);
          } else {
            const creds = loadCredentials(provider);
            const missing = missingRequired(provider, creds);
            if (missing.length) {
              setNotice(`${provider.id} needs ${missing.join(", ")} — set it with /key ${provider.id} <value>, then /agent again`);
            } else {
              setNotice(`checking ${provider.label} credentials…`);
              testProvider(provider, creds).then(async (check) => {
                if (!check.ok) {
                  setNotice(`✗ ${provider.label}: ${check.message} — fix with /key ${provider.id} <value>`);
                  return;
                }
                const mine = await getTools();
                if (closing.current) return;
                const seat = spawnAgent({
                  relayUrl: client.url,
                  room: client.room,
                  handle,
                  key: client.key,
                  providerId,
                  model,
                  tools: mine.host,
                  onThinking: (h) => setThinking((s) => new Set(s).add(h)),
                  onReply: (h) =>
                    setThinking((s) => {
                      if (!s.has(h)) return s;
                      const next = new Set(s);
                      next.delete(h);
                      return next;
                    }),
                  onError: (h, e) => {
                    setThinking((s) => {
                      if (!s.has(h)) return s;
                      const next = new Set(s);
                      next.delete(h);
                      return next;
                    });
                    setNotice(`[${h}] ${e.message}`);
                  },
                });
                spawnedSeats.current.push(seat);
                setNotice(`✓ ${handle} joined via ${providerId}${model ? "/" + model : ""} — mention @${handle} to talk to it · /share <folder> or /connect <service> gives it tools`);
              }).catch((e) => setNotice(e instanceof Error ? e.message : String(e)));
            }
          }
        }
      } else if (cmd === "key") {
        const [providerId, ...rest] = args;
        const provider = providerId ? getProvider(providerId) : undefined;
        if (!provider) {
          setNotice(`usage: /key <provider> <value>  ·  providers: ${providers.map((p) => p.id).join(", ")}`);
        } else {
          const named = provider.credentials.find((c) => c.key === rest[0]);
          const credKey = named?.key ?? provider.credentials.find((c) => c.required && c.secret)?.key ?? provider.credentials.find((c) => c.required)?.key;
          const value = (named ? rest.slice(1) : rest).join(" ");
          if (!credKey) {
            setNotice(`${provider.id} has no configurable credential`);
          } else if (!value) {
            setNotice(`usage: /key ${provider.id} <value>`);
          } else {
            const store = loadStore();
            store[credKey] = value;
            saveStore(store);
            setNotice(`saved ${credKey} for ${provider.label} — try /agent <handle> --provider ${provider.id}`);
          }
        }
      } else if (["connect", "disconnect", "share", "unshare", "tools", "allow", "ask", "never"].includes(cmd)) {
        getTools()
          .then((t) => t.run(cmd, args))
          .then(setPanel, (e) => setPanel([`✗ ${e instanceof Error ? e.message : String(e)}`]));
      } else if (cmd === "send") {
        const path = line.trim().slice("/send".length).trim();
        if (!path) setNotice("usage: /send <picture, GIF or file>  ·  you can drag one onto this window after typing /send");
        else {
          setNotice("sending…");
          sendFile(client, path).then(
            (a) => setNotice(`sent ${safe(attachmentLabel(a))} to everyone in the room`),
            (e) => setNotice(`✗ not sent: ${e instanceof Error ? e.message : String(e)}`),
          );
        }
      } else if (cmd === "sticker") {
        if (!args[0]) {
          // Short rows, so a name isn't split at the edge of the window.
          const rows = Array.from({ length: Math.ceil(STICKERS.length / 6) }, (_, i) => STICKERS.slice(i * 6, i * 6 + 6).join(" · "));
          setPanel(["Send one with /sticker <name>:", ...rows]);
        }
        else sendSticker(client, args[0].toLowerCase()).then(() => setNotice(""), (e) => setNotice(`✗ ${e instanceof Error ? e.message : String(e)}`));
      } else if (cmd === "who") {
        // The id stays the same when a name changes, so it shows who's who.
        setPanel(
          client.participants.map((p) => {
            const what = client.agents.includes(p) ? "AI" : client.ids[p] ? `id ${client.ids[p]}` : "no id (older version)";
            return `${safe(p)}${p === client.handle ? " (you)" : ""} · ${safe(what)}`;
          }),
        );
      } else if (cmd === "open") {
        const m = args[0] ? files[Number(args[0]) - 1] : files[files.length - 1];
        if (!m?.attachment) setNotice(files.length ? `usage: /open [1-${files.length}]` : "nobody has sent a picture or file yet");
        else {
          setNotice("opening…");
          openFile(client, m.attachment).then(
            (o) => setNotice(o.shown ? `opened ${o.path}` : `saved to ${o.path} · not opened, because it isn't a picture. Only open it if you trust who sent it`),
            (e) => setNotice(`✗ ${e instanceof Error ? e.message : String(e)}`),
          );
        }
      } else if (cmd === "images") {
        if (depth < 8) setNotice("this terminal can't show pictures · /open still works");
        else if (args[0] !== "on" && args[0] !== "off") setNotice("usage: /images on | off");
        else {
          setImages(args[0] === "on");
          setNotice(args[0] === "on" ? "showing pictures" : "hiding pictures · /open still works");
        }
      } else if (cmd === "help") {
        setNotice(
          "/send <picture, GIF or file> · /sticker <name> · /who · /open [n] · /images on|off · /fork [names] · /set <branch> <key> <value> · /merge <a> <b> · /agent <handle> [--provider <id>] [--model <id>] · /key <provider> <value> · your AI's tools: /connect <service> · /share <folder> · /tools · /allow /ask /never <name>.<tool> · /disconnect <name> · /unshare",
        );
      } else {
        setNotice(`unknown command: /${cmd}`);
      }
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e));
    }
  }

  // Size the message viewport to whatever rows are left after the fixed chrome
  // (header 3 · conn hint 1 · ledger · scroll hint 1 · message padding 2 ·
  // notice 1 · input 3 · footer 1), then take the visible slice.
  const question = approvals.current?.text ?? null;
  const box = question ?? panel;
  const boxRows = box.reduce((n, l) => n + Math.max(1, Math.ceil(l.length / Math.max(20, (stdout.columns || 80) - 4))), 0);
  const viewportRows = Math.max(3, rows - (12 + ledgerHeight(client.ledger) + boxRows));
  const cols = stdout.columns || 80;
  // A picture never takes more than about half the messages' space.
  const picRows = Math.min(PREVIEW_ROWS, Math.floor(viewportRows / 2));
  const canDraw = images && picRows >= 3;
  const extra = (m: ChatLine): string => {
    const r = m.reactions?.map((x) => `${safe(x.emoji)}${x.by.length > 1 ? ` ${x.by.length}` : ""}`).join("  ");
    return `${m.edited ? " (edited)" : ""}${m.attachment ? `  [${files.indexOf(m) + 1}]` : ""}${r ? `  ${r}` : ""}`;
  };
  const quote = (m: ChatLine): string => (m.replyTo ? `↪ ${safe(m.replyTo.author)}: ${safe(m.replyTo.text).replace(/\n/g, " ").slice(0, 50)} · ` : "");
  const heights = chat.map((m) => {
    const text = `${m.author}${m.via ? ` (sent by ${m.via})` : ""} │ ${quote(m)}${safe(m.text)}${extra(m)}`;
    const pic = canDraw ? previews.current.get(m.id)?.frames[0]?.lines.length ?? 0 : 0;
    return pic + wrappedRows(text, cols);
  });
  const win = windowForHeights(heights, viewportRows, offset);
  const visible = chat.slice(win.start, win.end);

  // Fetch and draw the pictures on screen, one at a time.
  const wanted = canDraw ? visible.find((m) => m.attachment?.kind === "image" && !previews.current.has(m.id)) : undefined;
  const loading = useRef(false);
  useEffect(() => {
    if (!wanted?.attachment || loading.current) return;
    loading.current = true;
    previewFile(client, wanted.attachment, Math.min(PREVIEW_COLS, cols - 2), picRows, depth)
      .catch((): Frame[] => [])
      .then((frames) => {
        loading.current = false;
        previews.current.set(wanted.id, { frames, since: Date.now() });
        for (const id of previews.current.keys()) if (previews.current.size > 30) previews.current.delete(id);
        setTick((n) => n + 1);
      });
  });
  const moving = canDraw && visible.some((m) => {
    const p = previews.current.get(m.id);
    return p && p.frames.length > 1 && Date.now() - p.since < PLAY_MS;
  });
  useEffect(() => {
    if (!moving) return;
    const t = setInterval(() => setTick((n) => n + 1), 120);
    return () => clearInterval(t);
  }, [moving]);

  function quit(): void {
    closing.current = true;
    approvals.current?.close();
    void tools.current?.then((t) => t.close());
    for (const seat of spawnedSeats.current) seat.close();
    client.close();
    app.exit();
  }

  // Torchbearer save: materialize the session, write a (sealed) .qdag, and print
  // where it landed after the app unmounts, so the hint survives in scrollback.
  function saveAndQuit(): void {
    try {
      const path = saveSessionToDir(sessionFromClient(client), client.key);
      const hint = reviveHint(path, client.key != null && client.key !== "");
      process.once("exit", () => process.stderr.write("\n" + hint + "\n"));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      process.once("exit", () => process.stderr.write("\nsave failed: " + msg + "\n"));
    }
    quit();
  }

  useInput((input, key) => {
    // A denied join is terminal — client.ts never retries it, so nothing typed
    // from here on can ever reach anyone. RoomClient.send() still applies an
    // optimistic local echo even when the socket isn't live (that's what makes
    // reconnect-and-catch-up work), which on a *denied* room instead produces a
    // phantom message that looks sent but never left the machine. Refuse all
    // input but quit once denied, rather than let that illusion happen.
    if (status === "denied") {
      if (key.escape) {
        client.close();
        app.exit();
      }
      return;
    }

    // The torchbearer prompt owns all input while it's up: y saves, anything
    // else (n / Enter / Esc) leaves without saving.
    if (confirming) {
      if (input === "y" || input === "Y") saveAndQuit();
      else quit();
      return;
    }

    // An AI is waiting for permission. Typing goes to the question, and the
    // draft message is kept for afterwards.
    if (question) {
      if (key.escape) approvals.current?.answer("no");
      else if (key.return) {
        if (!approvals.current?.answer(reply.value)) setReply(EMPTY);
      } else if (key.backspace || key.delete) setReply(backspace);
      else if (input && !key.ctrl && !key.meta) setReply((l) => insert(l, input));
      return;
    }

    // Scroll the message history.
    const page = Math.max(1, visible.length - 1);
    if (key.pageUp) return setOffset(chat.length - windowForHeights(heights, viewportRows, win.hiddenBelow + page).end);
    if (key.pageDown) return setOffset(Math.max(0, win.hiddenBelow - page));

    if (key.return) {
      const text = line.value.trim();
      if (text) {
        setPanel([]);
        const willAdd = history[history.length - 1] !== text;
        if (text.startsWith("/")) runCommand(text);
        else client.send(text);
        setHistory((h) => pushHistory(h, text));
        setHistIndex(history.length + (willAdd ? 1 : 0));
      }
      setLine(EMPTY);
      setOffset(0); // sending jumps back to the newest
      draftStash.current = "";
      return;
    }
    if (key.escape) {
      // Last human out of a non-empty room? Offer to save before it's gone.
      if (isLastHuman(participants, agents, client.handle) && entries.length > 0) {
        setConfirming(true);
        return;
      }
      quit();
      return;
    }

    // ↑/↓ recall previous inputs; the in-progress draft is stashed and restored.
    if (key.upArrow) {
      if (history.length === 0) return;
      if (histIndex >= history.length) draftStash.current = line.value;
      const idx = Math.max(0, histIndex - 1);
      setHistIndex(idx);
      setLine(fromValue(historyValue(history, idx, draftStash.current)));
      return;
    }
    if (key.downArrow) {
      if (histIndex >= history.length) return;
      const idx = histIndex + 1;
      setHistIndex(idx);
      setLine(fromValue(historyValue(history, idx, draftStash.current)));
      return;
    }

    // Cursor movement and editing.
    if (key.leftArrow) return setLine(left);
    if (key.rightArrow) return setLine(right);
    if (key.backspace) return setLine(backspace);
    if (key.delete) return setLine(del);
    if (key.ctrl && input === "a") return setLine(home);
    if (key.ctrl && input === "e") return setLine(end);
    if (input && !key.ctrl && !key.meta) return setLine((l) => insert(l, input));
  });

  return (
    <Box flexDirection="column" paddingX={1}>
      <Box justifyContent="space-between" borderStyle="round" borderColor="gray" paddingX={1}>
        <Text color="blueBright">◇ quorum · #{client.room}</Text>
        <Text>
          <Text color={status === "online" ? "green" : status === "denied" ? "red" : status === "reconnecting" ? "yellow" : "gray"}>
            {status === "online" ? "●" : "○"}{" "}
          </Text>
          <Text color="gray">
            {status === "denied" ? (
              "denied"
            ) : status === "reconnecting" ? (
              "reconnecting…"
            ) : status === "connecting" ? (
              "connecting…"
            ) : participants.length ? (
              participants.map((p, i) => (
                <Text key={p}>
                  {i > 0 && ", "}
                  {p}
                  {thinking.has(p) && <Text color="blueBright"> {SPIN_FRAMES[spinTick % SPIN_FRAMES.length]}</Text>}
                </Text>
              ))
            ) : (
              "…"
            )}
          </Text>
        </Text>
      </Box>

      {/* one fixed line so the viewport height stays stable, blank when there's nothing to flag */}
      <Text color="yellow">{connHint || " "}</Text>

      <LedgerView ledger={client.ledger} />

      {/* one fixed line so the viewport height stays stable */}
      <Text color="gray">
        {win.hiddenAbove > 0
          ? `  ↑ ${win.hiddenAbove} earlier${win.hiddenBelow > 0 ? ` · ↓ ${win.hiddenBelow} newer` : ""} · PgUp/PgDn`
          : " "}
      </Text>

      <Box flexDirection="column" paddingY={1}>
        {chat.length === 0 ? (
          <Text color="gray">no messages yet — say something, or /help for thread commands</Text>
        ) : (
          visible.map((e) => (
            <Box key={e.id} flexDirection="column">
              <Text>
                <Text color={colorFor(e.author)}>{safe(e.author)}</Text>
                {e.via ? <Text dimColor> (sent by {safe(e.via)})</Text> : null}
                <Text color="gray"> │ {quote(e)}</Text>
                {safe(e.text)}
                <Text color="gray">{extra(e)}</Text>
              </Text>
              {canDraw && previews.current.get(e.id)?.frames.length
                ? frameAt(previews.current.get(e.id)!.frames, Date.now() - previews.current.get(e.id)!.since).lines.map((l, i) => <Text key={i} wrap="truncate">{l}</Text>)
                : null}
            </Box>
          ))
        )}
      </Box>

      {/* one fixed line, blank when there's no notice */}
      <Text color="yellow">{notice || " "}</Text>
      {box.length > 0 && (
        <Box flexDirection="column" paddingX={1}>
          {box.map((l, i) => (
            <Text key={i} color={question ? "yellow" : "gray"} wrap="hard">
              {l}
            </Text>
          ))}
        </Box>
      )}
      <Box borderStyle="round" borderColor={confirming || question ? "yellow" : status === "denied" ? "red" : "gray"} paddingX={1}>
        {confirming ? (
          <Text color="yellow">{savePrompt()}</Text>
        ) : status === "denied" ? (
          <Text color="gray">room denied — nothing typed here can send · esc to quit</Text>
        ) : question ? (
          <Text color="yellow">
            allow it? ▸ {reply.value}
            <Text inverse> </Text>
          </Text>
        ) : (
          <>
            <Text color={colorFor(client.handle)}>{client.handle} ▸ </Text>
            {(() => {
              const display = maskForDisplay(line.value); // masks a /key secret on screen only
              return (
                <>
                  <Text>{display.slice(0, line.cursor)}</Text>
                  <Text inverse>{display[line.cursor] ?? " "}</Text>
                  <Text>{display.slice(line.cursor + 1)}</Text>
                </>
              );
            })()}
          </>
        )}
      </Box>
      <Text color="gray"> enter: send · ↑↓ history · ←→ move · PgUp/PgDn scroll · esc: quit · /agent to add an AI · /help</Text>
    </Box>
  );
}

export interface RoomViewProps {
  relayUrl: string;
  room: string;
  handle: string;
  key?: string;
  resolver?: MergeResolver;
  /** Called once, when the client first connects — used by `quorum open` to
   *  replay a saved bond into the freshly created room. */
  onFirstOpen?: (client: RoomClient) => void;
  /** Durable store; when set, the client persists frames and restores/re-seeds. */
  store?: RoomStore;
}

export function runTui({ relayUrl, room, handle, key, resolver, onFirstOpen, store }: RoomViewProps): void {
  const client = new RoomClient(relayUrl, room, handle, key);
  client.identity = roomIdentity(relayUrl, room);
  if (store) client.store = store;
  if (onFirstOpen) client.once("open", () => onFirstOpen(client));
  client.connect();
  render(<App client={client} resolver={resolver} />);
}
