# Quorum room protocol

The contract every edge speaks — a surface (terminal, desktop, mobile), a bridge
(Slack, Discord, Twitch), or an external agent. It is deliberately small: the
relay moves opaque, deduped ops; all convergence and all decryption happen on the
replicas. Anything that speaks this protocol and holds the room key is a **seat**,
indistinguishable on the bus from any other.

The reference implementation of both ends is exported from
[`@schady4/quorum`](./src/sdk.ts) (`startRelay`, `RoomClient`, `encode`/`decode`,
`roomCrypto`, …). This document is the wire-level contract those build on.

## Transport

One WebSocket per client. Every frame is a single newline-free JSON object
(`encode`/`decode`). Frames are tagged by a `t` field.

## Handshake

1. Client → server **`hello`**: `{ t, room, handle, auth?, clientId?, resume?, person? }`
   - `auth` — the room auth token (see [Auth](#auth-one-secret-two-keys)); omitted for an open relay.
   - `clientId` — a stable per-client id, unchanged across that client's reconnects. It prefixes op ids, so it is public.
   - `resume` — a random per-client secret, also unchanged across reconnects. When the holder of a live handle sent one, only a `hello` with the same value reclaims it. The relay never forwards it.
   - `person` — an Ed25519 public key (hex), to be known by a person id. The relay then sends **`challenge`** `{ t, nonce }`, and the client answers **`prove`** `{ t, sig }`, a signature over `["quorum/join/v1", room, handle, nonce]`. A wrong or missing answer is denied. Frames sent meanwhile are held until it passes.
2. Server → client, on success **`welcome`**: `{ t, room, participants, ids, ops, ledgerOps, checkpointOps }`
   — the full replay logs so a joiner (or rejoiner) catches up.
3. Server → client, on refusal **`denied`**: `{ t, reason }`, then the socket closes.
   A join is refused for a bad/missing auth token, or a handle already held by a
   different live client. Handles are compared ignoring case, spacing and
   invisible characters. `denied` is terminal — clients must not retry it.

## Frames after joining

Either direction unless noted:

| `t`          | payload                    | meaning |
|--------------|----------------------------|---------|
| `op`         | `{ op }`                   | one chat-surface CRDT op |
| `ledger`     | `{ op }`                   | one decision-ledger op (fork / edit / merge) |
| `checkpoint` | `{ op }`                   | a seat's progress marker |
| `presence`   | `{ participants, ids }`    | server → clients: the roster changed |
| `signal`     | `{ sig, from, data? }`     | an **ephemeral** signal (typing, read receipt) |
| `register-push` | `{ token }`             | client → server: a device push token for this member |
| `set-mute`   | `{ muted }`                | client → server: mute/unmute push for this member in the room |

The relay appends each `op`/`ledger`/`checkpoint` to the room's log (deduped by
`op.id`) and broadcasts it to the other clients. It never inspects payload
content.

**Attribution.** `author` is a claim by the sender. When a chat op's `author` isn't
the handle its sender joined with, or it already carries `via`, the relay sets
`via` to the sender's handle. Restoring a backup does this legitimately, so the op
is kept. Show `via` next to the author and never act on such an op as if the author
sent it. The relay also sets `from` on signals. Ledger ops and checkpoints are not
checked.

**Person ids.** A person id is a UUID made from a hash of the public key, so it lasts as
long as the key does. Clients keep a separate key for each room, so ids don't link rooms.
`ids` maps the handles of those present to their ids; people without one are left out. The
relay puts the id of a proven sender on their chat ops as `who`, and removes a `who` that
isn't the sender's. Use `who` rather than `author` to decide whose message it is, who may
edit it and whom to block. One signature covers a join, not each message, so readers
trust the relay for `who` just as they do for `via`. A relay that sends no `ids` in
`welcome` doesn't check them: ignore any `who` it passes on.

**Retention compaction.** With a persistent store, an optional `maxOpsPerRoom`
keeps only the last N messages: the relay materializes the room's converged
sequence, keeps the last N (preserving their op ids and sealed values), and
re-anchors them into a fresh linear chain. This runs **only while a room is
quiescent** — on boot and when the last member leaves — never on a live room, so
no connected replica can diverge from a rewrite. New joiners then catch up to
just the retained window.

### Signals (ephemeral)

A `signal` is fanned out to the other members and then **forgotten** — never
appended to a log, never in a `welcome` catch-up, never in a saved bond. It's the
channel for transient, high-frequency metadata that must not bloat the durable
history: typing state, read receipts. `sig` names the kind, `from` is the
sender's handle, `data` is kind-specific and travels in the clear (structural
metadata, like op ids and handles, is never hidden — see below).

## Blob channel (large attachments)

Alongside the WebSocket, the relay serves a content-addressed blob store over
HTTP on the same host/port, so large attachments don't have to be inlined into
messages (which would bloat the op log):

| method + path              | meaning |
|----------------------------|---------|
| `PUT /blob/:room/:id`      | store sealed bytes (idempotent; `id` = sha256 of the ciphertext) |
| `GET /blob/:room/:id`      | fetch the sealed bytes |
| `GET /rooms/summary?rooms=a,b` | per-room `{ count, lastTs?, lastAuthor? }` — activity, no content |

Both require the room auth token in an **`x-quorum-auth`** header (the same gate
as the socket). The client seals a file's bytes with the room key **before**
upload, so the relay stores only opaque ciphertext keyed by its own hash — the
same zero-knowledge property as the message stream. A chat message then carries
just a small reference `{ blobId, name, mime, size }`; a receiver `GET`s the
ciphertext and opens it with the room key. A built-in sticker is a GIF sent this way
with `sticker: "<name>"` added, so clients that have it draw their own copy and others
show the file. Per-blob and per-room size caps are
configured on the relay (`maxBlobBytes`, `maxRoomBlobBytes`). With a persistent
store, a room's blobs are bounded by the same per-room cap on disk: past it the
**oldest blobs are evicted**, so an old attachment simply `GET`s a 404 (the
message still shows its file card) while the durable message log is untouched.

## Push notifications (disconnected members)

A client sends `register-push` with its device push token after joining; the
relay keeps it keyed by handle + room, across reconnects. When a chat `op`
arrives, the relay notifies every registered handle that is **not currently
connected** (and never the sender), rate-limited per handle. A member can send
`set-mute { muted: true }` to be **skipped** by offline-notify for that room
(also held across reconnects); the client re-asserts push token and mute state
on every join. This makes mute hold even when the app is closed — unlike a
client-only mute, which the OS can't consult before showing a background push.

The push is **content-free by construction**: the relay is zero-knowledge, so it
can only send metadata it already sees — the sender's handle and the room name
(`{ title: room, body: "<handle> sent a message", data: { room } }`), never the
message text. Delivery defaults to Expo's push API and is injectable
(`sendPush`) for a different gateway or for tests; set `push: false` to disable
outbound push entirely.

## Room summaries (activity without a socket)

`GET /rooms/summary?rooms=a,b,c` (auth-gated by the `x-quorum-auth` header)
returns, per room, `{ count, lastTs?, lastAuthor? }` — the op-log length and the
last op's time + author. A client (a rooms list) compares `count` against the
count it last saw to badge unread/activity, and uses `lastTs`/`lastAuthor` for a
"last active" line, all without opening a socket to each room. Metadata only:
the count includes reaction/edit control ops the relay can't distinguish (treat
it as activity, not an exact message count), and no message content is ever
returned.

### Chat ops (RGA)

`{ type: "insert", id, after, value, author, ts?, via?, who? }` — a message is one element in
a replicated growable array. `after` is the id of the element it follows;
concurrent inserts at the same point order deterministically by `id`. `apply` is
idempotent (dedupe by `id`), so replaying the log converges. `value` is the
message text, **sealed** when the room is keyed (see below). `author` is the
seat's handle (plaintext — presence is not hidden). `ts` is the author's
wall-clock send time (epoch ms), **display-only** — ordering is the causal tree,
never the clock — and optional for back-compat.

### Ledger ops

- `{ type: "fork", id, branches }`
- `{ type: "edit", id, branch, key, value, author }`
- `{ type: "merge", id, branches: [a, b], resolved, author, viaArbitration, rationale? }`

The decision-state is a small key/value store; branches diverge and reconcile by
a deterministic three-way merge. A genuine collision (same key, incompatible
values) is resolved once by an AI arbiter at the initiator, and the resolved
values ride inside the `merge` op so every replica lands identically. `edit.value`
and each value in `merge.resolved` are **sealed** when keyed; branch names and
keys stay plaintext (the merge compares keys).

### Checkpoints

`{ id, seat, handled }` — seat `seat` has finished handling chat entry `handled`.
Replayed in `welcome`, so a reconnecting seat resumes instead of re-acting.

## Auth: one secret, two keys

Friends share one secret **K** (the room key). Each client derives, with no
coordination: `master = scrypt(K)`, then via HKDF an **auth token**
(room-independent) and a per-room **encryption key**.

- The client sends only the **auth token** in `hello`.
- The relay is configured with only the auth token and compares it in constant
  time. It never sees K or the encryption key, so it **cannot decrypt** — it is a
  zero-knowledge mailbox.
- An empty/absent auth token = an open, unencrypted relay.

`deriveAuthToken(K)` and `roomCrypto(K, room)` produce these.

## End-to-end encryption

When keyed, content is sealed with **AES-256-GCM** before it touches the wire.
The sealed form is a string:

```
"e1:" + base64( iv(12 bytes) | authTag(16 bytes) | ciphertext )
```

Sealed: chat `value`, ledger `edit.value`, ledger `merge.resolved` values.
Plaintext (structural, so the relay can order/dedupe and the merge can run):
op ids, `after` pointers, author handles, branch names, decision keys, presence.
A reader without K is refused at the gate, so it never receives ciphertext.

## Liveness

- The relay pings each socket on a heartbeat and terminates one that misses a
  beat (dead sockets leave the roster promptly, freeing the handle).
- The client runs its own heartbeat and, on a silent relay (no traffic for an
  interval), terminates and reconnects with backoff.
- Handle-uniqueness uses `clientId`: the same client reconnecting reclaims its
  handle; a different live client claiming a held handle is refused.

## Versioning

Sealed blobs are versioned by the `e1:` prefix. New frame types and op types may
be **added**; existing shapes are stable. Unknown frame types are ignored by
conforming relays and clients.
