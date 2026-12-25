# Chats: the registry and the chats tools

One server holds every `/app` chat, Claude and model providers (Gemini). The owner's server and
each guest's server list only their own.

## Registry

`GET /app/api/chats` (same owner check as the other `/app` routes):

```json
{ "chats": [{ "id": "…", "title": "…", "provider": "gemini", "model": "gemini-4-carbon-high",
              "busy": false, "waiting": false, "cwd": "/home/filip", "name": "helper" }] }
```

A chat is listed from its start until its process is closed (idle and unwatched for 30 minutes).
Terminal tabs are not in it. `name` is the spawn name, else null.

## Tools

Every `/app` chat gets the MCP server `chats` (`chats.ts`). A provider chat reaches it through
`mcp-bridge.ts`.

| Tool | Does |
| --- | --- |
| `list_chats()` | The registry rows (the caller has `you: true`) and the model ids. |
| `spawn_chat({model, prompt, name?, cwd?, wait?, timeout_s?})` | Starts a chat in `/app` on any model. `wait: true` returns its first reply ("ask Gemini about X" in one call). |
| `ask_chat({chat, message?, timeout_s?})` | `chat`: id or spawn name. Returns the final text of the turn the message starts. |

- The target shows the message as a notice: `From chat "<title>": …`. It is never shown as typed.
- A busy target takes the message as its own turn after the current one.
- Default wait 600 s, at most 3600. After a timeout (or a stopped turn), `ask_chat` with no
  `message` returns the reply. Replies are held in memory: a server restart drops them.
- Refused in one line: asking itself, a loop of waiting chats, a closed or unknown chat, a spent
  ration or a missing plan (the same checks as a typed message).
- With `providerApprovals` on, `spawn_chat` and `ask_chat` from a provider chat show an Allow or
  Deny card; `list_chats` does not.

Claude Code's own `SendMessage` and `ListAgents` are separate and unchanged.

`claude-spawn --model <provider model id>` uses the same model and plan checks.
`tools/claude-agents` is the copy of `claude-agents` that also lists provider chats.
