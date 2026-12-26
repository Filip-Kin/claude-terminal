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
Terminal tabs are not in it. `name` is its address (see Names).

## Tools

Every `/app` chat gets the MCP server `chats` (`chats.ts`). A provider chat reaches it through
`mcp-bridge.ts`.

| Tool | Does |
| --- | --- |
| `list_chats()` | The registry rows (the caller has `you: true`) and the model ids. |
| `spawn_chat({model, prompt, name?, cwd?, as?})` | Starts a chat in `/app` on any model and returns at once. |
| `message_chat({chat, message, as?})` | Delivers a message and returns at once. `chat`: name or id. |

- Nothing waits for an answer. An answer is a message too, and starts a turn in the chat that asked.
  Until 2026-12-25 `ask_chat` held the asker's turn until the other chat had finished: two chats that
  asked each other stood still or were refused.
- The target shows the message as a notice: `From chat "<name>": …`. It is never shown as typed.
- Its last line says that only the user reads a normal reply, and gives the id to answer to.
- A busy Claude chat reads it inside its running turn, a busy provider chat as its next turn. A closed
  chat is reopened with it.
- A turn that fails on the message is reported to the sender as a message.
- At most 60 messages an hour between two chats.
- Refused in one line: itself, an unknown chat, a chat a terminal runs, a spent ration or a missing plan
  (the same checks as a typed message).
- With `providerApprovals` on, `spawn_chat` and `message_chat` from a provider chat show an Allow or
  Deny card; `list_chats` does not.

## Names

A chat's address is its id or its name. A name never changes and no two chats share one: the spawn name,
else the one the chat chose with `as` in its first message (kept in `claude-app-chat-names.json`), else
`<provider>-<first 8 of the id>`. Titles are for the person: they change and can repeat.

Claude Code's own `SendMessage` and `ListAgents` are separate and unchanged.

`claude-spawn --model <provider model id>` uses the same model and plan checks.
`tools/claude-agents` is the copy of `claude-agents` that also lists provider chats.
