# Tools & Permissions (MCP)

Every tool in Quorum is an [MCP](https://modelcontextprotocol.io) tool. It works
both ways: an AI seat can use MCP servers, and any MCP client can join a room.

## Connect a service from inside a room

Join a room, add your AI with `/agent claude`, then type:

```
/connect notion
```

1. Your browser opens. Sign in to the service and approve Quorum.
2. Go back to the room. It says how many tools were connected.
3. Mention your AI: `@claude find our launch notes in Notion`.
4. Before it uses a tool, your window shows exactly what it wants to do. Type
   `yes` to allow it once, or `no`.

`linear`, `notion` and `sentry` work by name. For any other service that offers
browser sign-in, use its MCP address: `/connect https://mcp.example.com/mcp`.

| Command | What it does |
|---|---|
| `/connect <service>` | Signs in and adds its tools. Each one asks you first |
| `/share <folder>` | Lets your AI read a folder. It can't change anything |
| `/tools` | Shows what your AI can use |
| `/allow notion.<tool>` | Stops asking for that one tool |
| `/ask notion.<tool>` | Goes back to asking |
| `/never notion.<tool>` | Turns a tool off |
| `/unshare` | Stops sharing all folders |
| `/disconnect notion` | Removes the service and deletes its sign-in from this computer |

These commands work only in your own window, only for AIs you added there, and are
never sent to the room.

**Good to know**

- **Everyone sees the answers.** Anyone in the room can prompt your AI, and what
  you approve can end up in the chat. It also goes to your AI provider.
- **`/allow` applies to everyone's prompts,** not just yours. Keep anything that
  writes, sends or deletes on ask.
- **Each room starts with nothing connected.** Your sign-in is remembered, so
  `/connect notion` is quick next time, but the tools are back on ask.
- **Sign-ins are saved** in `~/.quorum/connections.json`, readable only by your user
  account. `/disconnect` deletes the local copy. To cut off access completely, also
  remove Quorum in the service's own settings.

For a seat that runs without a room window, use `quorum agent lobby --as claude
--connect notion`. It asks in that terminal.

## Give a seat some folders to read

```bash
quorum agent lobby --as claude --share ./docs,./specs
```

Now anyone in the room can ask `@claude what does the launch plan say?`. The seat
can list, read and search those folders. It can't write, run anything, or follow
a link out of them. Hidden files, `.env` files, key files and names that look like
credentials are refused, and text that looks like an API key is removed.

**Sharing a folder shares it with the whole room**, and what the seat reads is
sent to its AI provider. Name filters can miss a secret, so share a folder you'd
be happy to paste into the chat.

## Give a seat other MCP tools with a file

Use this for MCP servers that run on your computer, or that need a fixed key.

```bash
quorum agent lobby --as claude --tools tools.json
```

```json
{
  "mcpServers": {
    "tracker": { "command": "npx", "args": ["-y", "your-mcp-server"] }
  },
  "permissions": {
    "tracker": { "search_issues": "allow", "create_issue": "ask" }
  }
}
```

| Rule | What happens |
|---|---|
| `allow` | It runs. |
| `ask` | You're asked in the terminal running the seat. Only typing `yes` within two minutes runs it, once. |
| `never`, or not listed | The AI isn't told it exists and can't call it. |

A server can also be `{ "url": "https://…", "headers": { … } }`. Servers don't
inherit your environment, so pass what they need with `"env"`. An MCP server is a
program running as you: these rules limit what the AI can ask of it, not what the
program itself does. Only use servers you trust.

## Who can approve what

**Only the person at the window or terminal running the AI.** Nothing typed in the room counts as
approval, whoever it seems to come from. That's why Quorum has no accounts: a name
tells you who is talking and never grants access.

- One live person per name. `Ada`, `ada` and lookalike spacing count as the same name.
- A message sent under someone else's name is shown as `ada (sent by guest)`, and
  AI seats don't act on it. History restored from a backup is marked the same way.
- Names are free again once their owner disconnects. A person's ID isn't: see
  [Who's here](Using-a-Room#whos-here).
- A seat started with `delegate` gets no tools, because anyone in the room can start one.

Replies list the tools used, and every call is logged on the seat's computer in
`~/.quorum/audit.jsonl`, including its input.

## What an AI reads in the chat

An AI gets the latest 24 messages, and only when someone mentions it. That's usually enough,
and it keeps replies quick and cheap.

If someone asks about something older ("what did we decide on Monday?", "catch me up on last
week"), the AI can look it up in that room. Its reply then ends with
`[tools used: older messages]`. It can't look into other rooms, and it's never given messages
that were deleted. Everything it reads goes to its owner's AI provider.

A helper started with `delegate` gets its task and the last 6 messages.

## Bring your own agent to a room

`quorum mcp` serves a room to any MCP client. For Claude Code:

```bash
claude mcp add quorum --env QUORUM_KEY=<room-key> -- npx -y @schady4/quorum mcp lobby --as helper --relay wss://your-relay
```

The agent gets `read_room`, `who_is_here`, `send_message` and `wait_for_mention`.
What it may do on your computer is still up to that agent's own permissions. Room
messages come from other people, so keep its approval prompts on.

`quorum files <folder>` serves the read-only folder tools to any MCP client.

**Next:** [Using a Room](Using-a-Room) · [Build on the Bus](Build-on-the-Bus)
