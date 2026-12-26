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

## Own usage and triggers

`self-usage.ts`, on the same server, for every chat on every provider, on the host and in a guest.

| Tool | Does |
| --- | --- |
| `my_usage()` | The time, when the chat and the running turn started, tokens, the chat's share of each limit, each plan's total, armed triggers. |
| `set_trigger({when, value, since?, provider?, note?})` | One message to the chat itself when it is reached, in the running turn or as a turn of its own. |
| `cancel_trigger({id})` | Removes one. |

| `when` | Reached at |
| --- | --- |
| `tokens` | New input, cache writes and output. Cached re-reads are not counted. |
| `week`, `five_hour` | Percent of that limit this chat has used (an estimate). |
| `plan_week`, `plan_five_hour` | Percent of that limit used by everyone. |
| `minutes` | Time passed since the turn (default), the chat, or now. |
| `clock` | `HH:MM` in the person's zone, or an ISO time with its offset. |

- A chat's use includes its subagents and the chats it started with `spawn_chat` or `claude-spawn` (which sends its chat's id as `parent`).
- A setup chat also sees its budget for the turn: tool calls used and the time it is stopped.
- Tokens come from the chat's own transcripts (`chat-ledger.ts`), a reply counted once. No usage database.
- **Share on Claude's shared plan** (`limit-rate.ts`): the tokens at list price, over the dollars one percent
  of the limit cost in the last 48 h. The owner's server measures that from its samples and writes
  `<ration dir>/claude-rate.json` every minute, with the last limit reading. Guests read the file. It asks
  Anthropic nothing. List price fitted 28 days of samples better than the ration's weighted output tokens
  (mean error 27 % against 36 %, over steps of 5 points), so the ration's weights are not used here.
- **Share on another provider**: its `plans.share` (docs/plugins.md). Gemini: measured on Carbon on the box's plan.
- **A connected plan**: no share, its size is not measured. Its totals and `plan_*` triggers work.
- Triggers are in `claude-app-triggers.json` beside the other `claude-app-*` files, so they outlast a restart
  and a new guest container. The message that wakes a chat after a restart names those still armed.
- Checked every 5 s (clock) and 10 s (use), from files and readings the app already has: no model tokens.
- A step that is running (a long command, a foreground subagent) ends first; the model reads the message then.

Claude Code's own `SendMessage` and `ListAgents` are separate and unchanged.

`claude-spawn --model <provider model id>` uses the same model and plan checks.
`tools/claude-agents` is the copy of `claude-agents` that also lists provider chats.
