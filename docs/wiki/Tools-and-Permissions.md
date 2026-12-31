# Tools & Permissions (MCP)

Every tool in Quorum is an [MCP](https://modelcontextprotocol.io) tool. It works
both ways: an AI seat can use MCP servers, and any MCP client can join a room.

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

## Give a seat other MCP tools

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

**Only the person at the seat's terminal.** Nothing typed in the room counts as
approval, whoever it seems to come from. That's why Quorum has no accounts: a name
tells you who is talking and never grants access.

- One live person per name. `Ada`, `ada` and lookalike spacing count as the same name.
- A message sent under someone else's name is shown as `ada (sent by guest)`, and
  AI seats don't act on it. History restored from a backup is marked the same way.
- Names are free again once their owner disconnects.
- A seat started with `delegate` gets no tools, because anyone in the room can start one.

Replies list the tools used, and every call is logged on the seat's computer in
`~/.quorum/audit.jsonl`, including its input.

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
