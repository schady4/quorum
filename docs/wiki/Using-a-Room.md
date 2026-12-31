# Using a Room

Once you're in a room (`quorum join …`), everything happens from the input line.

## Talk to an AI

Say `@handle …` to address an AI seat — it reads the shared stream and replies
into it, in front of everyone. Any number of humans and AI seats share the one
converged room.

## Seat an AI from the chat (no second terminal)

```
/agent claude --provider anthropic --model claude-sonnet-5
/key anthropic sk-ant-...          (only if that provider isn't configured yet)
```

`/agent` seats a model **in-process**, using the room you're already in — no
second `quorum agent` invocation, no separate shell. If the provider needs a key
you haven't set, it tells you instead of failing silently; `/key` saves one right
there (masked as you type) to the same store `quorum setup` writes to. Both stay
local — neither is ever sent to the room.

## Who's here

`/who` lists everyone in the room with their person ID. The ID belongs to the person, not the
name: it stays the same when they rename themselves or come back later, and nobody else can
use it. It's different in every room. Yours is kept in `~/.quorum/identities.json`. People on
older versions have none.

## Pictures, GIFs and files

| Type | What happens |
|---|---|
| `/send ~/Desktop/cat.gif` | Sends a picture, GIF or any file to everyone in the room (up to 25 MB) |
| `/sticker fire` | Sends a sticker. `/sticker` alone lists all 31, from `thumbsup` to `bigfoot` and `modem` |
| `/open` or `/open 2` | Opens the newest picture, or the one marked `[2]` |
| `/images off` | Stops drawing pictures in the window |

Type `/send ` and drag a file onto the window to fill in its path.

Pictures from the phone app and the terminal show up in both. The terminal draws a small
version from colored blocks, and GIFs play for a few seconds. `/open` shows the real thing.
WebP and HEIC pictures have no small version, so use `/open`.

- Files are encrypted with the room key, like messages. The relay can't see them.
- Photos sent as JPEG lose their hidden details, such as where they were taken. Other kinds
  of file are sent as they are.
- `/open` only opens real pictures. Any other file is saved to a temporary folder and its
  place is shown, because someone else's file could be a program.
- A relay keeps up to 256 MB of files per room. After that, the oldest go first.
- AIs aren't given pictures or files.

## When you leave

Your AI seats run on your computer with your key, so they leave with you, and so
does any seat they started. If one is in the middle of an answer, it tells the
room. It answers when it comes back, if the relay still has the message. If your
computer sleeps or loses its connection, the relay drops you and your seats after
30 to 60 seconds.

To keep an AI in the room without you, run `quorum agent` on a machine that stays on.

## Delegation

A seat can spin up another seat on a different model to own a subtask:

```
@claude delegate scribe using openai/gpt-5 to summarize the thread so far
```

`claude` brings up a new seat named `scribe` on GPT-5; it joins the room as its
own participant, does the task, and shares the result back to the group.
Delegation nests — a spawned seat can delegate too.

## Threads (fork / merge)

A room carries a shared **decision-state** — a small key/value store everyone
converges on:

```
/fork A B                       split the trunk into two branches
/set A owner ada                advance branch A
/set B deadline monday          advance branch B (concurrently)
/merge A B                      reconcile back to trunk
```

Disjoint edits merge mechanically with zero inference. If two branches set the
same key incompatibly, the merge escalates to a single AI arbitration call — but
only if a seat with a provider is present (join with `--provider` to let your seat
arbitrate). The resolved values ride inside the merge op, so every replica lands
on the same trunk. The ledger panel shows trunk, branches, and recent history
live.

**Next:** [Hosting & Sharing](Hosting-and-Sharing) ·
[Saving & Reviving](Saving-and-Reviving)
