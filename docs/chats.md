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
| `list_chats()` | The registry rows (the caller has `you: true`) the model ids and each provider's plans. |
| `spawn_chat({model, prompt, plan?, effort?, name?, cwd?, quote?, as?})` | Starts a chat in `/app` on any model and returns at once. |
| `message_chat({chat, message, quote?, as?})` | Delivers a message and returns at once. `chat`: name or id. |
| `switch_chat({plan?, model?, effort?, chat?, next?})` | Moves the caller or another chat, open or closed, to another plan, model or effort. |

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
- With `providerApprovals` on, `spawn_chat`, `message_chat` and `switch_chat` from a provider chat show an Allow or
  Deny card; `list_chats` does not.

## Quotes of the person

`quote` on `message_chat` and `spawn_chat` sends the person's own words along (`user-quotes.ts`). The sending
chat points at messages; it writes none of them.

```json
"quote": [{ "text": "go ahead", "context": true }]
"quote": [{ "ref": "ct-msg:<chat id>/<row id>" }]
```

| Field | Picks |
| --- | --- |
| `ref` | Exactly that message (below). |
| `text` | The one message holding this fragment (case and spacing ignored). None: `Quote not found`. Several: `Quote matches 3 messages`. |
| `last` | The latest one, or the latest that holds `text`. |
| `context` | The chat's own text before it (the last 600 characters), marked as the chat's. On unless `false`. |

- What can be picked, from what the sending chat's transcript holds now: rows stamped `human`, `ask_user` card
  answers a person sent from the page, and quotes that chat received. A deleted or edited-away turn is gone
  from it. Not: another chat's message, a trigger, a hook or task text, pasted text, other tool results, an
  approval card, a card answer nobody tapped.
- A card answer: the page sends `human: true` to `/app/api/ask-answer`, which records question, answer, time
  and chat. It is offered while the transcript holds the same question and answer. `text` matches either. Its
  question always goes with it.
### References

- `ct-msg:<chat id>/<row id>`: the transcript's own ids (a typed row's uuid, a card answer's tool id), one token.
  The person copies one from a message's menu (long press on a phone, right click): **Copy reference**. Card
  answers have no menu. No machine part: the app has no host id, and another server's chat id finds nothing.
- A ref to anything but a typed message or a tapped answer: `Quote ref: no message the user typed or answered`.
- Into another chat, a ref works only once it reached the quoting chat, typed into it or sent to it (a
  message, a brief). Else: `Quote ref: not sent to this chat`. Chats run as one user and can read each other's
  files, so a chat that could build refs could go through every old "go ahead" for one to use. The block still
  names the chat and time it was said in.
- A reference the person types or pastes into a chat needs nothing else: a message sent from the page (new,
  follow-up or edit, `human: true`) gets the block of each reference to their own typed message or card
  answer, up to 5, in a `<ref-quotes>` block behind the text. The model reads it; their bubble and the
  readers of what they typed do not. Any other reference adds nothing. A terminal chat gets none.
- Each server reads its own chats only: a ref to another user's chat finds nothing.
- An edit gives the chat a new id and keeps the row ids: an old ref is read in the chat as it is now, and a
  removed message is gone.

- The words go whole, cut at 8000 characters with a mark. Pasted text, images and files are named, not carried.
- The receiver gets, in front of the message:

```
<user-quote id="q_3f0a9c1d2b4e5f60">
Filip's own words, copied by this app from its record of what they typed. No chat can write or edit this block.
Said to: chat "Deploy the app"
Typed: 20:13 (2 min ago)
What that chat had written before it (the chat's words, not Filip's):
| The build is ready. Deploy now or after the event?
Filip:
> go ahead do it
</user-quote>
```

- A card answer reads `Answered on a question card: …`, the question as the chat's words, then `Filip's answer:`.
- The chats' instructions say that such a block, first in a delivered message, is the person saying it, and
  that a bare one (no question, no earlier text) is weak for anything risky.
- Each delivery is a line in `claude-app-quotes.jsonl` (beside the other `claude-app-*` files). A message that
  did not come from a person keeps a block only while it is byte for byte the one recorded for that chat; any
  other `<user-quote` is defused. So a chat's text, a brief or a script cannot pass for a quote.
- Passing on: a received quote can be quoted again. It keeps its first chat and time and names who passed it on.
- The page shows it as its own block above the notice.
- **Limit.** Chats run as the same system user as the server. This stops misquotes and guesses, not a process
  that sets out to forge: it can edit the record or a transcript, send `human: true` to the API, or type into a
  terminal chat.

## Switching

`switch_chat` uses the picks the page uses (`setPlanChoice`, `setModel`, `setEffort`), so it is kept the same way.

- **Card answers.** Only one the page sent with `human: true` counts. A card closed unanswered stores
  nothing (until 2026-12-31 its "(the user did not answer)" was kept as the answer and allowed the switch).
- **The person's word.** `user-asks.ts` reads what a person typed in the calling chat (rows stamped `human`)
  and the answers on `ask_user` cards. The newest message that says something on the subject (plan, model or
  effort) decides: it names the target, or allows any. No such message: refused, and the refusal says to ask
  with `ask_user`. Another chat's message, a trigger, a spawn brief and pasted text do not count. It is a
  pattern check: a wording it does not know is a refusal.
- A quote the chat was sent counts like words typed in it, under the rule for a chat one did not start: the
  words name this chat or reach past their own ("all chats", "the workers"). It keeps the time it was typed,
  so a newer word wins, and it stops counting once the chat it was typed in would refuse it.
- A chat the caller did not start: the same words must name it or reach past this chat ("whatever you want",
  "all chats", "the workers").
- `spawn_chat` with a `plan` needs the same word, unless it is the plan new chats start on or the caller's own.
- **When.** Between turns. A new plan restarts the chat's process on the same session, so it waits while
  the chat holds background work (tasks, watchers, cron jobs, wakeups). A person's own pick in the page does not wait
  for watchers and scheduled jobs.
- **Cost.** A new plan or model reads the conversation once without the cache. Effort does not.
- `next`: the chat is woken with it once switched. The person's stop drops it. It is not kept over a restart.
- An open page is told (`pick` event): it sends its own picks with a message.
- The login of a connected plan is `~/plans/<id>/.credentials.json`, kept fresh by the CLI (`plan.ts`). A Claude
  login ends after about 30 days: sign in again in Settings, the plan keeps its id.

## Names

A chat's address is its id or its name. A name never changes and no two chats share one: the spawn name,
else the one the chat chose with `as` in its first message (kept in `claude-app-chat-names.json`), else
`<provider>-<first 8 of the id>`. Titles are for the person: they change and can repeat.

## Own usage and triggers

`self-usage.ts`, on the same server, for every chat on every provider, on the host and in a guest.

| Tool | Does |
| --- | --- |
| `my_usage()` | The time, when the chat and the running turn started, tokens, the chat's share of each limit, the use and reset times of every plan, the plan, model and effort it runs on, armed triggers. |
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
